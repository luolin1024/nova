//! 切片（`12` §2）：按标题切，目标 600 字、最小 120、最大 1,200，重叠 80。
//! 标题本身不成切片，只改变 `heading_path`；不同标题下的内容不合并；代码块与表格整体保留。

/// 正文块：段落 / 列表 / 引用（Text）、代码块（Code）、表格（Table），连同它所在的标题路径
pub struct Block {
    pub heading_path: String,
    pub text: String,
    pub kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Text,
    Code,
    Table,
}

/// 一个切片：同标题下连续的若干块
pub struct Chunk {
    pub heading_path: String,
    /// 文档内顺序，从 0 起
    pub ordinal: usize,
    pub text: String,
}

pub const TARGET: usize = 600;
pub const MIN: usize = 120;
pub const MAX: usize = 1_200;
pub const OVERLAP: usize = 80;
pub const HARD: usize = 8_000;

use std::sync::LazyLock;

use regex::Regex;

use crate::util::blake3_hex;

static HEADING_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(#{1,6})\s+(.*?)\s*#*\s*$").unwrap());

/// 各段之间的分隔符：不会出现在路径与标题里，拼起来不会撞
const SEP: char = '\u{1f}';

fn heading_of(levels: &[(usize, String)]) -> String {
    levels.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join(" > ")
}

/// 把正文切成块：跳过 Frontmatter；围栏代码与表格各成一块；标题只更新当前路径；其余相邻的非空行并成一段
pub fn blocks(content: &str) -> Vec<Block> {
    let lines: Vec<&str> = content.lines().collect();
    let mut out = Vec::new();
    let mut levels: Vec<(usize, String)> = Vec::new();
    let mut para = String::new();
    let mut i = 0;
    let flush = |para: &mut String, out: &mut Vec<Block>, levels: &[(usize, String)]| {
        if !para.is_empty() {
            out.push(Block { heading_path: heading_of(levels), text: std::mem::take(para), kind: Kind::Text });
        }
    };
    while i < lines.len() {
        let line = lines[i];
        let t = line.trim_start();
        // 只认开头的 Frontmatter
        if i == 0 && t == "---" {
            i = 1;
            while i < lines.len() && lines[i].trim() != "---" {
                i += 1;
            }
            i += 1;
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            flush(&mut para, &mut out, &levels);
            let fence = &t[..3];
            let mut body = vec![line.trim_end()];
            while {
                i += 1;
                i < lines.len()
            } {
                body.push(lines[i].trim_end());
                if lines[i].trim_start().starts_with(fence) {
                    break;
                }
            }
            out.push(Block { heading_path: heading_of(&levels), text: body.join("\n"), kind: Kind::Code });
            i += 1;
            continue;
        }
        if t.starts_with('|') {
            flush(&mut para, &mut out, &levels);
            let mut body = vec![line.trim_end()];
            while i + 1 < lines.len() && lines[i + 1].trim_start().starts_with('|') {
                i += 1;
                body.push(lines[i].trim_end());
            }
            out.push(Block { heading_path: heading_of(&levels), text: body.join("\n"), kind: Kind::Table });
            i += 1;
            continue;
        }
        if let Some(cap) = HEADING_RE.captures(line) {
            flush(&mut para, &mut out, &levels);
            let level = cap[1].len();
            levels.retain(|(l, _)| *l < level);
            levels.push((level, cap[2].trim().to_string()));
            i += 1;
            continue;
        }
        if line.trim().is_empty() {
            flush(&mut para, &mut out, &levels);
        } else if !para.is_empty() {
            para.push('\n');
            para.push_str(line.trim_end());
        } else {
            para.push_str(line.trim_end());
        }
        i += 1;
    }
    flush(&mut para, &mut out, &levels);
    out
}

/// 把一段超长文字按 `max` 切开，相邻两片重叠 `overlap` 个字符
fn split_overlap(text: &str, max: usize, overlap: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    while start < chars.len() {
        let end = (start + max).min(chars.len());
        out.push(chars[start..end].iter().collect());
        if end == chars.len() {
            break;
        }
        start = end - overlap;
    }
    out
}

/// 超过硬上限的围栏代码：按行切开，每一片仍是完整的代码块（重复开头的语言标识）
fn split_code(text: &str, limit: usize) -> Vec<String> {
    let mut lines = text.lines();
    let Some(open) = lines.next() else { return Vec::new() };
    let open = open.trim_end();
    let mut body: Vec<&str> = lines.map(str::trim_end).collect();
    if body.last().is_some_and(|l| l.trim_start().starts_with("```")) {
        body.pop();
    }
    let budget = limit.saturating_sub(open.chars().count() + 5);
    let mut out = Vec::new();
    let mut cur = String::new();
    for line in body {
        if !cur.is_empty() && cur.chars().count() + line.chars().count() + 1 > budget {
            out.push(format!("{open}\n{cur}\n```"));
            cur = String::new();
        }
        if !cur.is_empty() {
            cur.push('\n');
        }
        cur.push_str(line);
    }
    if !cur.is_empty() {
        out.push(format!("{open}\n{cur}\n```"));
    }
    out
}

/// 超过硬上限的表格：按行切开，每一片重复表头与分隔行
fn split_table(text: &str, limit: usize) -> Vec<String> {
    let lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    if lines.len() < 2 {
        return vec![text.to_string()];
    }
    let head = format!("{}\n{}", lines[0], lines[1]);
    let budget = limit.saturating_sub(head.chars().count() + 1);
    let mut out = Vec::new();
    let mut cur = String::new();
    for line in &lines[2..] {
        if !cur.is_empty() && cur.chars().count() + line.chars().count() + 1 > budget {
            out.push(format!("{head}\n{cur}"));
            cur = String::new();
        }
        if !cur.is_empty() {
            cur.push('\n');
        }
        cur.push_str(line);
    }
    if !cur.is_empty() {
        out.push(format!("{head}\n{cur}"));
    }
    out
}

/// 攒着的正文收成一片
fn push_piece(cur: &mut String, pieces: &mut Vec<(String, bool)>) {
    if !cur.is_empty() {
        pieces.push((std::mem::take(cur), true));
    }
}

/// 同一标题下连续的块合成切片。第二项标记这片是否来自正文（只有正文片才参与「最小长度」合并）
fn group(run: &[&Block]) -> Vec<(String, bool)> {
    let mut pieces: Vec<(String, bool)> = Vec::new();
    let mut cur = String::new();
    for b in run {
        let n = b.text.chars().count();
        match b.kind {
            // 单个超长块才重叠切分，不跨标题
            Kind::Text if n > MAX => {
                push_piece(&mut cur, &mut pieces);
                pieces.extend(split_overlap(&b.text, MAX, OVERLAP).into_iter().map(|p| (p, true)));
            }
            Kind::Text => {
                let added = cur.chars().count() + if cur.is_empty() { 0 } else { 2 } + n;
                if added > MAX {
                    push_piece(&mut cur, &mut pieces);
                }
                if !cur.is_empty() {
                    cur.push_str("

");
                }
                cur.push_str(&b.text);
                if cur.chars().count() >= TARGET {
                    push_piece(&mut cur, &mut pieces);
                }
            }
            // 代码与表格整体保留，超过 1,200 也不切；到硬上限才按行切
            Kind::Code | Kind::Table => {
                push_piece(&mut cur, &mut pieces);
                let split: Vec<String> = if n <= HARD {
                    vec![b.text.clone()]
                } else if b.kind == Kind::Code {
                    split_code(&b.text, HARD)
                } else {
                    split_table(&b.text, HARD)
                };
                pieces.extend(split.into_iter().map(|p| (p, false)));
            }
        }
    }
    push_piece(&mut cur, &mut pieces);
    // 最小长度：不足 120 字的正文片并回同标题的上一片；并进去会超过上限就留着
    let mut merged: Vec<(String, bool)> = Vec::new();
    for (text, from_text) in pieces {
        if from_text && text.chars().count() < MIN {
            if let Some(last) = merged.last_mut() {
                if last.1 && last.0.chars().count() + 2 + text.chars().count() <= MAX {
                    last.0.push_str("

");
                    last.0.push_str(&text);
                    continue;
                }
            }
        }
        merged.push((text, from_text));
    }
    merged
}

pub fn chunks(content: &str) -> Vec<Chunk> {
    let blocks = blocks(content);
    let mut out = Vec::new();
    let mut run: Vec<&Block> = Vec::new();
    for b in &blocks {
        if run.last().is_some_and(|first| first.heading_path != b.heading_path) {
            extend(&mut out, &run);
            run.clear();
        }
        run.push(b);
    }
    extend(&mut out, &run);
    out
}

fn extend(out: &mut Vec<Chunk>, run: &[&Block]) {
    let Some(first) = run.first() else { return };
    for (text, _) in group(run) {
        out.push(Chunk { heading_path: first.heading_path.clone(), ordinal: out.len(), text });
    }
}

/// `blake3(标题路径 ‖ 序号 ‖ 正文)` 前 16 位十六进制；FTS 与向量共用这一个 id。
/// S12 内容寻址：不含 doc_path——改名 / 移动后切片 id 不变，向量全部保留（云向量模型
/// 不再因改名重新付费）；标题路径、序号与正文三者相同才是同一切片，同标题下的重复正文由序号区分
pub fn chunk_id(heading_path: &str, ordinal: usize, text: &str) -> String {
    let mut input = String::with_capacity(heading_path.len() + text.len() + 12);
    input.push_str(heading_path);
    input.push(SEP);
    input.push_str(&ordinal.to_string());
    input.push(SEP);
    input.push_str(text);
    blake3_hex(input.as_bytes())[..16].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(content: &str) -> Vec<(String, usize)> {
        chunks(content).into_iter().map(|c| (c.heading_path, c.text.chars().count())).collect()
    }

    #[test]
    fn headings_build_a_path_and_keep_sections_apart() {
        let out = shape("# 甲\n\n第一段。\n\n## 小节\n\n第二段。\n\n### 更小\n\n第三段。\n");
        assert_eq!(
            out,
            [("甲".to_string(), 4), ("甲 > 小节".to_string(), 4), ("甲 > 小节 > 更小".to_string(), 4)],
            "标题路径是各级标题用「 > 」连起来，不同标题下的内容不合并"
        );
    }

    #[test]
    fn short_paragraphs_merge_until_the_target_length() {
        let para = "字".repeat(150);
        let out = shape(&format!("# 甲\n\n{}\n\n{}\n\n{}\n\n{}\n\n{}\n", para, para, para, para, para));
        assert_eq!(out, [("甲".to_string(), 4 * 150 + 3 * 2), ("甲".to_string(), 150)], "满 600 就收一个切片；最后一段 150 字不小于 120，单独成片");
        let joined = chunks(&format!("# 甲\n\n{}\n\n{}\n", para, para));
        assert!(joined[0].text.contains("\n\n"), "段落之间用空行连接");
    }

    #[test]
    fn trailing_short_paragraph_merges_into_the_previous_chunk() {
        let out = shape(&format!("# 甲\n\n{}\n\n{}", "字".repeat(700), "尾".repeat(50)));
        assert_eq!(out, [("甲".to_string(), 700 + 2 + 50)], "不足 120 字的尾巴并回同标题的上一片");
    }

    #[test]
    fn trailing_short_paragraph_is_kept_when_merging_would_exceed_the_max() {
        let out = shape(&format!("# 甲\n\n{}\n\n{}", "字".repeat(1_150), "尾".repeat(100)));
        assert_eq!(out.len(), 2, "并进去会超过 1,200：宁可留一个短切片");
        assert_eq!(out[1].1, 100);
    }

    #[test]
    fn oversized_paragraph_is_split_with_overlap_inside_the_same_heading() {
        let long = "字".repeat(3_000);
        let out = chunks(&format!("# 甲\n\n## 小节\n\n{}", long));
        assert_eq!(out.len(), 3, "3,000 字按 1,200 − 80 的步长切成 3 片");
        assert!(out.iter().all(|c| c.heading_path == "甲 > 小节" && c.text.chars().count() <= MAX));
        let overlap: String = out[0].text.chars().skip(MAX - OVERLAP).collect();
        assert!(out[1].text.starts_with(&overlap), "相邻两片重叠 80 字");
        assert_eq!(out.iter().map(|c| c.ordinal).collect::<Vec<_>>(), [0, 1, 2], "序号在文档内连续");
    }

    #[test]
    fn code_blocks_and_tables_stay_whole() {
        let code_lines: Vec<String> = (0..150).map(|i| format!("    let x{i} = {i}; // 说明")).collect();
        let code = format!("```rust\n{}\n```\n", code_lines.join("\n"));
        assert!(code.chars().count() > MAX, "这段代码超过 1,200 字");
        let table = "| 列一 | 列二 |\n|---|---|\n| 值 | 值 |\n";
        let out = chunks(&format!("# 甲\n\n{code}\n\n{table}"));
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].text, code.trim_end(), "代码块超过 1,200 也不切，原文一字不改");
        assert_eq!(out[1].text, table.trim_end());
    }

    #[test]
    fn huge_code_block_is_split_on_line_boundaries() {
        let line = format!("// {}\n", "注".repeat(99));
        let code = format!("```js\n{}```", line.repeat(100));
        assert!(code.chars().count() > HARD);
        let out = chunks(&format!("# 甲\n\n{code}"));
        assert!(out.len() >= 2);
        assert!(out.iter().all(|c| c.text.chars().count() <= HARD), "每片不超过 8,000 字");
        assert!(out.iter().all(|c| c.text.starts_with("```js\n") && c.text.ends_with("```")), "每一片都是完整的代码块，语言标识跟着走");
        fn body(c: &Chunk) -> &str {
            c.text.trim_start_matches("```js\n").trim_end_matches("```")
        }
        let glued: String = out.iter().map(body).collect::<Vec<_>>().join("");
        assert_eq!(glued, line.repeat(100), "按行切开，内容不丢也不重复");
    }

    #[test]
    fn frontmatter_is_not_chunked() {
        let out = shape("---\ntitle: 元数据\n tags: [a]\n---\n\n# 甲\n\n正文。\n");
        assert_eq!(out, [("甲".to_string(), 3)], "Frontmatter 不进切片");
    }

    #[test]
    fn chunk_id_is_16_hex_and_content_addressed() {
        let a = chunk_id("甲 > 小节", 0, "正文");
        assert_eq!(a.len(), 16);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, chunk_id("甲 > 小节", 0, "正文"), "同样的内容得到同样的 id");
        assert_ne!(a, chunk_id("甲 > 小节", 1, "正文"), "序号参与：同标题下的重复正文不撞");
        assert_ne!(a, chunk_id("甲", 0, "正文"), "标题路径参与");
        assert_ne!(a, chunk_id("甲 > 小节", 0, "正文二"), "正文参与");
        assert_ne!(chunk_id("a", 0, "bc"), chunk_id("ab", 0, "c"), "各段之间有分隔，拼起来不撞");
        // S12：路径不再是输入——改名前后 id 不变；两篇文档内容相同则共享切片 id（向量也共享）
        assert_eq!(chunk_id("甲", 0, "正文"), chunk_id("甲", 0, "正文"));
        assert_eq!(a, chunk_id("甲 > 小节", 0, "正文"), "与 doc_path 无关，只看内容");
    }

    #[test]
    fn empty_and_heading_only_documents_have_no_chunks() {
        assert!(chunks("").is_empty());
        assert!(chunks("# 只有标题\n\n## 以及小标题\n").is_empty());
        assert!(chunks("---\na: 1\n---\n").is_empty());
    }

    #[test]
    fn blocks_carry_their_heading_and_kind() {
        let out = blocks("# 甲\n\n段落一\n行二\n\n```sh\nls\n```\n\n| a |\n|---|\n| b |\n");
        let kinds: Vec<Kind> = out.iter().map(|b| b.kind).collect();
        assert_eq!(kinds, [Kind::Text, Kind::Code, Kind::Table]);
        assert_eq!(out[0].text, "段落一\n行二", "相邻的非空行属于同一段");
        assert!(out.iter().all(|b| b.heading_path == "甲"));
    }
}
