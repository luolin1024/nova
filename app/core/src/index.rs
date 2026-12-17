//! 扫描、解析、分词与增量索引。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::thread::JoinHandle;

use regex::Regex;
use ts_rs::TS;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::db::Db;
use crate::state::App;
use crate::util::{blake3_hex, is_md, mtime_millis, par_map, rel_path, stem_of, Res, Tokenizer};

/// 不进入索引的目录（点目录另行跳过）
pub const SKIP_DIRS: &[&str] = &[".git", "node_modules", ".obsidian", ".trash", ".nova", ".venv", "target"];
/// 每批一个事务：解析与分词在锁外做完，写库时才占连接，批间释放
const BATCH: usize = 200;
/// 热路径（保存、新建、重命名 ≤ 此数的变更面）走增量解析；更大的批量（首次同步、迁移重扫）
/// 保持全量重解。两态都 ≡ 全量语义，增量只为省掉与库规模成正比的悬空重解（容量门①），
/// 且目标集不随批量累积（大库全量同步不吃内存）。
const RESOLVE_INCREMENTAL_LIMIT: usize = 1000;
/// 悬空设计值：指向未建笔记的占位链接在正常库里合法滞留的量级（与 [`RESOLVE_INCREMENTAL_LIMIT`] 同量级）。
/// 开库收口发现 pending 行远超它，视为 resolve 收尾段被中断的残留（HANDOFF §17：行已 indexed=1、
/// 快照口径「无事可索引」，后续轮次永远轮不到重解），补跑一轮解析。
pub(crate) const BACKLOG_PENDING_MAX: usize = 1000;

pub(crate) static WIKILINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]").unwrap());
/// 行内 md 链接 `[文字](目标)`（ADR-058）：`!` 前缀是图片不算；目标排除 http(s)、绝对路径
/// 与非库内 `.md` 扩展名（在 `md_link_target` 里判，正则只管形状）。与 WIKILINK_RE 产出同构目标。
pub(crate) static MD_LINK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?P<img>!)?\[(?P<text>[^\]\n]*)\]\((?P<target>[^)\s]+)(?:\s+"[^"]*")?\)"#).unwrap());
/// 标签：`#` 前面必须是空白（半角/全角空格、Tab）或行首，后面只收文字、数字与 `_ / -`。
/// - 用户裁定（2026-11-27，修订 ADR-045）：标签必须与正文用空格隔开，「今天记下#想法」不再算标签；
/// - 标点把标签截断，否则「#标签，后面还是正文」会把后半句都吞进标签；
/// - `C#`、`abc#def`、`（#括号）` 都不算。与前端 `links.ts` / `editorWiki.ts` 同一语义。
static TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|\s)#([\p{L}\p{N}_/-]+)").unwrap());

#[derive(TS, Serialize, Clone)]
pub struct NoteMeta {
    pub path: String,
    pub title: String,
    pub size: u64,
    /// 秒
    pub mtime: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 扫描到的文件及其 stat
#[derive(Clone)]
pub struct Scanned {
    pub full: PathBuf,
    pub rel: String,
    /// 毫秒
    pub mtime: i64,
    pub size: u64,
}

pub fn skip_dir(name: &str) -> bool {
    name.starts_with('.') || SKIP_DIRS.contains(&name)
}

/// 遍历库内全部 .md：跳过点目录、点文件（S15②：`.hidden.md` 这类 safe_join 拒读，扫了也读不了）、
/// SKIP_DIRS 与符号链接，取 mtime / size
pub fn scan(root: &Path) -> Vec<Scanned> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            let name = entry.file_name().to_string_lossy().into_owned();
            if ft.is_symlink() {
                continue;
            }
            let full = entry.path();
            if ft.is_dir() {
                if !skip_dir(&name) {
                    stack.push(full);
                }
            } else if ft.is_file() && is_md(&name) && !name.starts_with('.') {
                if let Ok(md) = entry.metadata() {
                    out.push(Scanned { rel: rel_path(root, &full), full, mtime: mtime_millis(&md), size: md.len() });
                }
            }
        }
    }
    out
}

/// 已知库内相对路径时取 stat（写盘、新建、重命名后重新索引用）
pub fn stat(root: &Path, rel: &str) -> Option<Scanned> {
    let full = root.join(rel);
    let md = fs::metadata(&full).ok()?;
    Some(Scanned { rel: rel.to_string(), full, mtime: mtime_millis(&md), size: md.len() })
}

/// 一次扫描的结论
pub struct Plan {
    /// 直接可用的清单，按 updated_at 倒序
    pub metas: Vec<NoteMeta>,
    /// 需要索引的文件（新增，或内容确实变了）
    pub changed: Vec<Scanned>,
    /// 库里有、磁盘上已消失的路径
    pub stale: Vec<String>,
}

struct Row {
    title: String,
    mtime: i64,
    size: i64,
    created_at: i64,
    updated_at: i64,
    hash: String,
    indexed: bool,
}

fn is_current(row: Option<&Row>, f: &Scanned) -> bool {
    match row {
        Some(r) => r.indexed && r.mtime == f.mtime && r.size == f.size as i64,
        None => false,
    }
}

/// 快路径：stat 比对。mtime / size 与库里一致且已建索引的文件直接用库中元数据；其余读文件取标题，
/// 内容确实变了的交给索引，只是被 touch（内容未变）的仅刷新 stat。全程不分词。
pub fn plan(db: &Db, root: &str) -> Res<Plan> {
    let root_dir = Path::new(root);
    if !root_dir.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    let files = scan(root_dir);
    let rows: HashMap<String, Row> = db.with(root, |c| {
        let mut stmt = c.prepare(
            "SELECT path, title, mtime, size, created_at, updated_at, content_hash, indexed FROM notes",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                Row {
                    title: r.get(1)?,
                    mtime: r.get(2)?,
                    size: r.get(3)?,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                    hash: r.get(6)?,
                    indexed: r.get::<_, i64>(7)? != 0,
                },
            ))
        })?;
        rows.collect::<rusqlite::Result<_>>()
    })?;

    let pending: Vec<usize> = (0..files.len()).filter(|&i| !is_current(rows.get(&files[i].rel), &files[i])).collect();
    // S7④：首次打开读待判定文件只为算哈希——读完即算即弃，内存峰值从 O(全库正文) 降到 O(单篇)。
    // 标题现在是文件名，正文在 plan 里已无别的用途。
    let hashes: Vec<Option<String>> = {
        let parts =
            par_map(pending.len(), |k: usize| read_content(&files[pending[k]].full).map(|c| blake3_hex(c.as_bytes())));
        let mut hashes = vec![None; files.len()];
        for (k, part) in parts.into_iter().enumerate() {
            hashes[pending[k]] = part;
        }
        hashes
    };

    let on_disk: HashSet<&str> = files.iter().map(|f| f.rel.as_str()).collect();
    let stale: Vec<String> = rows.iter().filter(|(p, _)| !on_disk.contains(p.as_str())).map(|(p, _)| p.clone()).collect();

    let mut metas = Vec::with_capacity(files.len());
    let mut changed = Vec::new();
    let mut touched = Vec::new();
    for (i, f) in files.into_iter().enumerate() {
        let row = rows.get(&f.rel);
        let at = f.mtime / 1000;
        let meta = |title: String, created_at: i64, updated_at: i64| NoteMeta {
            path: f.rel.clone(),
            title,
            size: f.size,
            mtime: at,
            created_at,
            updated_at,
        };
        if let Some(r) = row {
            if is_current(Some(r), &f) {
                metas.push(meta(r.title.clone(), r.created_at, r.updated_at));
                continue;
            }
        }
        let created_at = row.map(|r| r.created_at).unwrap_or(at);
        let title = stem_of(&f.rel);
        let same = match (row, &hashes[i]) {
            (Some(r), Some(h)) => r.indexed && r.hash == *h,
            _ => false,
        };
        if same {
            touched.push((f.rel.clone(), f.mtime, f.size as i64));
        } else {
            changed.push(f.clone());
        }
        metas.push(meta(title, created_at, at));
    }
    metas.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.path.cmp(&b.path)));

    if !touched.is_empty() {
        db.with(root, |c| {
            let tx = c.unchecked_transaction()?;
            for (rel, mtime, size) in &touched {
                tx.execute("UPDATE notes SET mtime=?1, size=?2 WHERE path=?3", params![mtime, size, rel])?;
            }
            tx.commit()
        })?;
    }
    Ok(Plan { metas, changed, stale })
}

/// 读为文本：去掉 BOM。不存在、无权限或不是 UTF-8 时返回 None。
pub fn read_content(path: &Path) -> Option<String> {
    let mut s = fs::read_to_string(path).ok()?;
    if s.starts_with('\u{feff}') {
        s.replace_range(..3, "");
    }
    Some(s)
}

/// 标题 = 文件名去扩展名（Obsidian 标准，用户裁定 2026-11-27）：
/// 正文首行 `## Mysql 库` 这类小节标题不再冒充笔记名。内容参数保留以稳定调用方签名。
pub fn title_of(rel: &str, _content: &str) -> String {
    stem_of(rel)
}

/// 双链目标 `路径#标题`：两段都去掉首尾空白，路径去掉末尾的 `.md`。
/// 只有标题的 `[[#标题]]` 指向本文，不入库。
fn split_target(raw: &str) -> Option<(String, String)> {
    let (path, anchor) = raw.split_once('#').unwrap_or((raw, ""));
    let mut path = path.trim().to_string();
    if is_md(&path) {
        path.truncate(path.len() - 3);
    }
    if path.is_empty() {
        return None;
    }
    Some((path, anchor.trim().to_string()))
}

/// 百分号解码（md 链接目标 `%20` / `%E4%BD%A0` 等写法）；非法序列原样保留。
/// `%` 后不足两位或非十六进制时逐字复制，不丢字符。
pub(crate) fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).is_ascii_hexdigit().then(|| (c as char).to_digit(16).unwrap() as u8);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// md 链接目标的库内判定（ADR-058 边界）：百分号解码后，
/// 排除 http(s)、绝对路径（`/`、盘符、反斜杠）、`.` 起头或 `..` 路径段与非 `.md` 扩展名；
/// 通过后与 `split_target` 同形归一（剥 `.md`、拆 `#` 锚点）。
pub(crate) fn md_link_target(raw: &str) -> Option<(String, String)> {
    let decoded = percent_decode(raw);
    let lower = decoded.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    let path = decoded.split('#').next().unwrap_or("");
    if path.starts_with('/') || path.contains('\\') || path.contains(':') {
        return None;
    }
    if path.split('/').any(|seg| seg.is_empty() || seg.starts_with('.')) {
        return None;
    }
    if !is_md(path) {
        return None;
    }
    split_target(&decoded)
}

struct Parsed {
    /// (路径, 标题锚点)
    links: Vec<(String, String)>,
    tags: Vec<String>,
    /// 勾选行待办（行号/文本/完成态/截止/重复/旗标，todo::TodoLine）：任务清单模式的数据源
    todos: Vec<crate::todo::TodoLine>,
}

/// 文件开头是 `---` 行时，取开栏与收栏（`---` / `...`）行之间的 YAML 文本；否则 None。
/// 与 `mask_non_prose` 的屏蔽段同界：屏蔽逻辑对围栏 / 行内代码不变，frontmatter 照旧不参与双链与 `#标签`。
pub fn frontmatter_of(content: &str) -> Option<&str> {
    let rest = content.strip_prefix("---\r\n").or_else(|| content.strip_prefix("---\n"))?;
    let end = ["\n---\r\n", "\n---\n", "\n...\r\n", "\n...\n"]
        .iter()
        .filter_map(|m| rest.find(m))
        .min()?;
    Some(&rest[..end])
}

/// frontmatter 解析结果（ADR-047）：`tags:` 计入标签，其余键值属性入库
#[derive(Default)]
pub struct Frontmatter {
    pub tags: Vec<String>,
    /// (键, 值)；值统一转成可读文本（数组拼成空格分隔、嵌套结构回退 YAML 原文）
    pub props: Vec<(String, String)>,
}

fn yaml_scalar(v: &serde_yaml::Value) -> String {
    match v {
        serde_yaml::Value::String(s) => s.clone(),
        serde_yaml::Value::Bool(b) => b.to_string(),
        serde_yaml::Value::Number(n) => n.to_string(),
        serde_yaml::Value::Sequence(xs) => xs.iter().map(yaml_scalar).collect::<Vec<_>>().join(" "),
        serde_yaml::Value::Null => String::new(),
        // 嵌套映射等：回退 YAML 原文（检索与面板都按文本处理）
        other => serde_yaml::to_string(other).unwrap_or_default().trim().to_string(),
    }
}

fn collect_fm_tags(v: &serde_yaml::Value, out: &mut Vec<String>) {
    match v {
        serde_yaml::Value::Sequence(xs) => xs.iter().for_each(|x| collect_fm_tags(x, out)),
        serde_yaml::Value::String(s) => {
            // 行内 `[甲, 乙]` 已被 YAML 解析成数组走到这里；裸标量 `tags: 甲` 单独算一个。
            // 纯数字不算标签，与正文 `#标签` 同语义
            let t = s.trim();
            if !t.is_empty() && !t.chars().all(|c| c.is_numeric()) && !out.iter().any(|x| x == t) {
                out.push(t.to_string());
            }
        }
        _ => {}
    }
}

/// 解析失败（非标准 YAML）时降级为纯文本属性：整个 frontmatter 作为一条属性入库，不阻断（ADR-047 决策 2）
pub fn parse_frontmatter(yaml: &str) -> Frontmatter {
    let Ok(value) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return Frontmatter { tags: vec![], props: vec![("frontmatter".into(), yaml.trim().into())] };
    };
    let Some(map) = value.as_mapping() else {
        return Frontmatter::default();
    };
    let mut out = Frontmatter::default();
    for (k, v) in map {
        let Some(key) = k.as_str().map(str::trim).filter(|k| !k.is_empty()) else { continue };
        if key == "tags" {
            collect_fm_tags(v, &mut out.tags);
        } else {
            out.props.push((key.to_string(), yaml_scalar(v)));
        }
    }
    out
}

fn parse_note(content: &str) -> Parsed {
    let prose = mask_non_prose(content);
    let mut links: Vec<(String, String)> = Vec::new();
    let mut wiki_ranges: Vec<(usize, usize)> = Vec::new();
    for cap in WIKILINK_RE.captures_iter(&prose) {
        let Some(m0) = cap.get(0) else { continue };
        wiki_ranges.push((m0.start(), m0.end()));
        let Some(raw) = cap.get(1) else { continue };
        if let Some(t) = split_target(raw.as_str()) {
            if !links.iter().any(|(p, _)| *p == t.0) {
                links.push(t);
            }
        }
    }
    // ADR-058：行内 md 链接 `[文字](目标.md)` 与 `[[目标]]` 归一化后同形，进同一 links 集合（按目标去重）
    let mut md_ranges: Vec<(usize, usize)> = Vec::new();
    for cap in MD_LINK_RE.captures_iter(&prose) {
        let Some(m0) = cap.get(0) else { continue };
        if cap.get(1).is_some() {
            continue;
        }
        md_ranges.push((m0.start(), m0.end()));
        let Some(raw) = cap.get(3) else { continue };
        if let Some(t) = md_link_target(raw.as_str()) {
            if !links.iter().any(|(p, _)| *p == t.0) {
                links.push(t);
            }
        }
    }
    let mut tags = Vec::new();
    for cap in TAG_RE.captures_iter(&prose) {
        if let Some(m0) = cap.get(0) {
            // `[[目标#标题]]` 里的 # 是标题锚点，不是标签（Obsidian 同语义）；md 链接 `x.md#锚点` 同理
            let hash_at = m0.start() + m0.as_str().find('#').unwrap_or(0);
            if wiki_ranges.iter().chain(md_ranges.iter()).any(|(a, b)| hash_at >= *a && hash_at < *b) {
                continue;
            }
            if let Some(t) = cap.get(1) {
                let t = t.as_str().trim();
                // Obsidian 语义：纯数字不是标签（#123 不算，#12a 算）
                if !t.is_empty() && !t.chars().all(|c| c.is_numeric()) && !tags.iter().any(|x| x == t) {
                    tags.push(t.to_string());
                }
            }
        }
    }
    // ADR-047（推翻 ADR-045 的 frontmatter 条款）：`tags:` 计入标签（行内数组与列表两种写法）；
    // 属性可检索走最省路径——frontmatter 原文随 `prepare` 的 tokenize 输入（title + content）已进 FTS，
    // 非标准 YAML 的降级文本同样覆盖，不再拼第二份输入或加列
    if let Some(yaml) = frontmatter_of(content) {
        for t in parse_frontmatter(yaml).tags {
            if !tags.contains(&t) {
                tags.push(t);
            }
        }
    }
    // 任务清单（PRD §0.6）：勾选行在屏蔽后的正文里识别（代码块内不识别）
    let todos = crate::todo::extract(&prose);
    Parsed { links, tags, todos }
}

/// 把 YAML frontmatter、围栏代码块与行内代码替换成等长的空白（保留换行）：
/// `[[双链]]` 和 `#标签` 都不该从代码里识别出来（Obsidian 同语义）。
/// ponytail: 全文一次 O(n) 扫描；未覆盖的极少数围栏变体（缩进tab开栏等）会多屏蔽，不会误识别。
pub(crate) fn mask_non_prose(content: &str) -> String {
    let chars: Vec<char> = content.chars().collect();
    let n = chars.len();
    let mut masked = vec![false; n];

    // 行起点表，用于围栏判定
    let mut line_start: Vec<usize> = Vec::new();
    let mut prev_is_nl = true;
    for (i, &c) in chars.iter().enumerate() {
        if prev_is_nl {
            line_start.push(i);
        }
        prev_is_nl = c == '\n';
    }

    // 1) frontmatter：文件以 --- 行开头时，到下一行 --- / ... 为止全部屏蔽
    if line_start.first().is_some_and(|&s| {
        chars.get(s) == Some(&'-') && chars.get(s + 1) == Some(&'-') && chars.get(s + 2) == Some(&'-')
    }) {
        let mut i = 1; // 跳过开栏行
        while i < line_start.len() {
            let s = line_start[i];
            let end = line_start.get(i + 1).copied().unwrap_or(n);
            let trimmed: String = chars[s..end].iter().collect();
            let t = trimmed.trim();
            if t == "---" || t == "..." {
                break;
            }
            i += 1;
        }
        let from = 0;
        let to = line_start.get(i + 1).copied().unwrap_or(n);
        for c in masked.iter_mut().take(to).skip(from) {
            *c = true;
        }
    }

    // 2) 围栏代码块：``` / ~~~ 开栏（至多 3 个空格缩进），同字符等长以上收栏
    let mut fence: Option<(char, usize)> = None;
    for (li, &s) in line_start.iter().enumerate() {
        let end = line_start.get(li + 1).copied().unwrap_or(n);
        let indent = chars[s..end].iter().take_while(|&&c| c == ' ').count();
        let rest = &chars[s + indent..end];
        let fence_ch = rest.first().copied();
        let run = match fence_ch {
            Some('`') | Some('~') => rest.iter().take_while(|&&c| c == fence_ch.unwrap()).count(),
            _ => 0,
        };
        if let Some((ch, len)) = fence {
            // 围栏内的行整行屏蔽；本行是收栏（同字符等长以上）时收起围栏
            for c in masked.iter_mut().take(end).skip(s) {
                *c = true;
            }
            if fence_ch == Some(ch) && run >= len {
                fence = None;
            }
            continue;
        }
        if run >= 3 {
            fence = Some((fence_ch.unwrap(), run));
            for c in masked.iter_mut().take(end).skip(s) {
                *c = true;
            }
        }
    }

    // 3) 行内代码：同一行内成对的反引号串（围栏外；跨行的不配对，行首的留给围栏逻辑）
    let mut i = 0;
    while i < n {
        if masked[i] || chars[i] != '`' {
            i += 1;
            continue;
        }
        let run = (i..n).take_while(|&k| chars[k] == '`').count();
        let line_end = i + (i..n).take_while(|&k| chars[k] != '\n').count();
        let mut j = i + run;
        while j < line_end {
            if chars[j] == '`' {
                let r2 = (j..line_end).take_while(|&k| chars[k] == '`').count();
                if r2 == run {
                    for c in masked.iter_mut().take(j + r2).skip(i) {
                        *c = true;
                    }
                    i = j + r2;
                    break;
                }
                j += r2;
            } else {
                j += 1;
            }
        }
        if j >= line_end {
            i += run;
        }
    }

    let mut out = String::with_capacity(content.len());
    for (i, &c) in chars.iter().enumerate() {
        out.push(if masked[i] && c != '\n' { ' ' } else { c });
    }
    out
}

/// 一个待入库文件解析后的全部字段
struct Prepared {
    rel: String,
    mtime: i64,
    size: i64,
    hash: String,
    title: String,
    h1: String,
    content: String,
    tokens: String,
    links: Vec<(String, String)>,
    tags: Vec<String>,
    todos: Vec<crate::todo::TodoLine>,
}

/// stat 由调用方在读取之前取好（`Scanned`）：期间文件又被改写时，库里记的是旧 stat，下次扫描仍会判定为变化。
/// 读取失败（已删除 / 无权限）返回 None；非 UTF-8 按空正文索引，标题仍可用。
/// frontmatter 键值属性的可检索走最省路径（ADR-047）：属性原文就在 `content` 里，随这里拼进
/// tokenize 输入已进 FTS——不再复制一份键值对进输入，也不给 notes_fts 加列（两者只增重复词元与迁移成本）。
fn prepare(tok: &Tokenizer, s: &Scanned) -> Option<Prepared> {
    let content = read_content(&s.full)?;
    let hash = blake3_hex(content.as_bytes());
    let title = title_of(&s.rel, &content);
    let parsed = parse_note(&content);
    let tokens = tok.tokenize(&format!("{} {}", title, content));
    Some(Prepared {
        rel: s.rel.clone(),
        mtime: s.mtime,
        size: s.size as i64,
        hash,
        title,
        h1: h1_of(&content),
        content,
        tokens,
        links: parsed.links,
        tags: parsed.tags,
        todos: parsed.todos,
    })
}

/// FTS 行重建（rowid = 笔记 id）：先删后插
fn fts_replace(conn: &Connection, id: i64, tokens: &str, title: &str) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM notes_fts WHERE rowid = ?1", [id])?;
    conn.execute(
        "INSERT INTO notes_fts (rowid, tokens, title) VALUES (?1, ?2, ?3)",
        params![id, tokens, title],
    )?;
    Ok(())
}
/// tf-index（V22）词键：纯 ASCII 字母数字（ASCII 小写折叠）或 CJK 统一表意文字。
/// 其余词形（标点、变音字母、其他文字）不建账——与 unicode61 的折叠语义（去变音符、
/// 非 ASCII 大小写）有分歧空间；查询期遇到这类词直接回退原 FTS walk（search::tf_candidates），
/// 正确性从不依赖这里的近似。
pub(crate) fn tf_key(run: &str) -> Option<String> {
    let mut out = String::with_capacity(run.len());
    for c in run.chars() {
        let u = c as u32;
        if c.is_ascii() {
            if !c.is_ascii_alphanumeric() {
                return None;
            }
            out.push(c.to_ascii_lowercase());
        } else if (0x3400..=0x4DBF).contains(&u) || (0x4E00..=0x9FFF).contains(&u) || (0x20000..=0x2EBEF).contains(&u) {
            out.push(c);
        } else {
            return None;
        }
    }
    Some(out)
}

/// unicode61 等价词元切分：字母/数字连续段为一个词元，其余字符是分隔符。
/// 与 SQLite unicode61 的类别分歧只影响不建账的词形（tf_key 拒收或对账回退兜底）。
fn for_each_u61_run(text: &str, mut f: impl FnMut(&str)) {
    let mut start = None;
    for (i, c) in text.char_indices() {
        if c.is_alphanumeric() {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            f(&text[s..i]);
        }
    }
    if let Some(s) = start {
        f(&text[s..]);
    }
}

/// 一篇文档（FTS 两列内容）的词元账目：term → tf，及 dl = 全部词元数（= bm25 的 D）。
/// tokens 列（标题+正文分词）与 title 列（标题原文）两份词元都计——FTS 里就是两列各算一次。
fn tf_ledger(tokens: &str, title: &str) -> (HashMap<String, i64>, i64) {
    let mut map = HashMap::new();
    let mut dl = 0i64;
    for text in [tokens, title] {
        for_each_u61_run(text, |run| {
            dl += 1;
            if let Some(key) = tf_key(run) {
                *map.entry(key).or_insert(0) += 1;
            }
        });
    }
    (map, dl)
}

/// 写路径维护（V22，与 `fts_replace` 同一事务）：FTS 行重建的同时重写 tf-index 三表账目
/// （postings / doc_len / stats）。`old` = 改写前的 (tokens, title)，None = 新文档。
/// dl_min/dl_max 只收紧不回退（删除后保持旧界）：界偏松只让早停多扫几行，不会不成立。
/// dl=0 的文档不进 dl_min（它没有任何 posting，任何词的候选界都不该被它放宽）。
fn tf_replace(conn: &Connection, id: i64, old: Option<(&str, &str)>, tokens: &str, title: &str) -> rusqlite::Result<()> {
    let old_dl: i64 = match old {
        Some(_) => conn
            .query_row("SELECT dl FROM doc_len WHERE docid=?1", [id], |r| r.get(0))
            .optional()?
            .unwrap_or(0),
        None => 0,
    };
    if let Some((ot, ti)) = old {
        let (omap, _) = tf_ledger(ot, ti);
        // 带上 tf：PK 是 (term, tf DESC, docid)，只给 term+docid 时退化为 term 全域扫描
        // （每个旧词扫过它自己的全部 posting，热词一删就是几十万行——300k 库实测 77ms/篇）
        let mut del = conn.prepare("DELETE FROM term_tf WHERE term=?1 AND tf=?2 AND docid=?3")?;
        for (term, tf) in &omap {
            del.execute(params![term, tf, id])?;
        }
    }
    let (nmap, dl) = tf_ledger(tokens, title);
    {
        let mut ins = conn.prepare("INSERT INTO term_tf(term, tf, dl, docid) VALUES(?1, ?2, ?3, ?4)")?;
        for (term, tf) in &nmap {
            ins.execute(params![term, tf, dl, id])?;
        }
    }
    conn.execute(
        "INSERT INTO doc_len(docid, dl) VALUES(?1, ?2) ON CONFLICT(docid) DO UPDATE SET dl=excluded.dl",
        params![id, dl],
    )?;
    let (n0, t0, lo, hi): (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT n_row, total_dl, dl_min, dl_max FROM term_stats WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .unwrap_or((0, 0, i64::MAX, 0));
    conn.execute(
        "INSERT INTO term_stats(id, n_row, total_dl, dl_min, dl_max) VALUES(1, ?1, ?2, ?3, ?4) \
         ON CONFLICT(id) DO UPDATE SET n_row=excluded.n_row, total_dl=excluded.total_dl, dl_min=excluded.dl_min, dl_max=excluded.dl_max",
        params![
            n0 + i64::from(old.is_none()),
            t0 - old_dl + dl,
            if dl >= 1 { lo.min(dl) } else { lo },
            hi.max(dl)
        ],
    )?;
    Ok(())
}

/// 删除文档的账目（postings / doc_len / stats；dl_min/dl_max 保持旧界，见 [`tf_replace`]）
fn tf_remove(conn: &Connection, id: i64, old: (&str, &str)) -> rusqlite::Result<()> {
    let (omap, old_dl) = tf_ledger(old.0, old.1);
    // 带 tf 点删（PK 前缀），理由同 [`tf_replace`]
    let mut del = conn.prepare("DELETE FROM term_tf WHERE term=?1 AND tf=?2 AND docid=?3")?;
    for (term, tf) in &omap {
        del.execute(params![term, tf, id])?;
    }
    conn.execute("DELETE FROM doc_len WHERE docid=?1", [id])?;
    conn.execute("UPDATE term_stats SET n_row = n_row - 1, total_dl = total_dl - ?1 WHERE id = 1", params![old_dl])?;
    Ok(())
}

/// 存量库首开回填（迁移 V22，沿迁移链在 `db::init` 触发）：全库重扫 notes.tokens/title
/// 建三表账目。按 2 万篇一批提交——亿级 posting 单事务会把 WAL 撑到几十 GB，事务内
/// WAL 也无法 checkpoint。先清后填，中断重走安全（user_version 门保证只会重入这里）。
pub(crate) fn backfill_tf(conn: &Connection) -> Res<()> {
    let started = std::time::Instant::now();
    conn.execute_batch("DELETE FROM term_tf; DELETE FROM doc_len; DELETE FROM term_stats;").map_err(|e| e.to_string())?;
    let (mut n_row, mut total_dl, mut dl_min, mut dl_max, mut postings) = (0i64, 0i64, i64::MAX, 0i64, 0i64);
    let mut done = 0i64;
    loop {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let rows: Vec<(i64, String, String)> = tx
            .prepare("SELECT id, tokens, title FROM notes WHERE id > ?1 ORDER BY id LIMIT 20000")
            .map_err(|e| e.to_string())?
            .query_map([done], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())?;
        if rows.is_empty() {
            tx.commit().map_err(|e| e.to_string())?;
            break;
        }
        {
            let mut ins_tf = tx.prepare("INSERT INTO term_tf(term, tf, dl, docid) VALUES(?1, ?2, ?3, ?4)").map_err(|e| e.to_string())?;
            let mut ins_dl = tx.prepare("INSERT INTO doc_len(docid, dl) VALUES(?1, ?2)").map_err(|e| e.to_string())?;
            for (id, tokens, title) in &rows {
                let (map, dl) = tf_ledger(tokens, title);
                for (term, tf) in &map {
                    ins_tf.execute(params![term, tf, dl, id]).map_err(|e| e.to_string())?;
                }
                ins_dl.execute(params![id, dl]).map_err(|e| e.to_string())?;
                postings += map.len() as i64;
                n_row += 1;
                total_dl += dl;
                if dl >= 1 {
                    dl_min = dl_min.min(dl);
                }
                dl_max = dl_max.max(dl);
            }
        }
        done = rows.last().map_or(done, |(id, _, _)| *id);
        tx.commit().map_err(|e| e.to_string())?;
        tracing::info!("tf-index 回填进度：{done} 篇 / {postings} posting");
    }
    conn.execute(
        "INSERT INTO term_stats(id, n_row, total_dl, dl_min, dl_max) VALUES(1, ?1, ?2, ?3, ?4)",
        params![n_row, total_dl, if n_row == 0 { 0 } else { dl_min }, dl_max],
    )
    .map_err(|e| e.to_string())?;
    tracing::info!("tf-index 回填完成：{n_row} 篇 / {postings} posting / {} ms", started.elapsed().as_millis());
    Ok(())
}

/// 重写某笔记的 links（目标先留空，稍后统一解析）与 tags
fn rewrite_links_tags(conn: &Connection, id: i64, links: &[(String, String)], tags: &[String]) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM links WHERE src_note=?1", [id])?;
    conn.execute("DELETE FROM tags WHERE note_id=?1", [id])?;
    for tag in tags {
        conn.execute("INSERT INTO tags (note_id, tag) VALUES (?1, ?2)", params![id, tag])?;
    }
    for (target, anchor) in links {
        conn.execute("INSERT INTO links (src_note, target, anchor) VALUES (?1, ?2, ?3)", params![id, target, anchor])?;
    }
    Ok(())
}

/// 返回本轮提交的 todos 影响行数（rewrite_note 的删+增）：run() 汇总后在提交后发 todos-changed
fn upsert(conn: &Connection, p: &Prepared) -> rusqlite::Result<usize> {
    let at = p.mtime / 1000;
    let id: Option<i64> = conn
        .query_row("SELECT id FROM notes WHERE path=?1", [&p.rel], |r| r.get(0))
        .optional()?;
    let old: Option<(String, String)> = match id {
        Some(id) => conn
            .query_row("SELECT tokens, title FROM notes WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?,
        None => None,
    };
    let id = match id {
        Some(id) => {
            conn.execute(
                "UPDATE notes SET title=?1, mtime=?2, size=?3, content_hash=?4, updated_at=?5, body=?6, tokens=?7, h1=?8, indexed=1 WHERE id=?9",
                params![p.title, p.mtime, p.size, p.hash, at, p.content, p.tokens, p.h1, id],
            )?;
            id
        }
        None => {
            conn.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) VALUES (?1,?2,?3,?4,?5,?6,?6,?7,?8,?9,1)",
                params![p.rel, p.title, p.mtime, p.size, p.hash, at, p.content, p.tokens, p.h1],
            )?;
            conn.last_insert_rowid()
        }
    };
    fts_replace(conn, id, &p.tokens, &p.title)?;
    tf_replace(conn, id, old.as_ref().map(|(t, ti)| (t.as_str(), ti.as_str())), &p.tokens, &p.title)?;
    rewrite_links_tags(conn, id, &p.links, &p.tags)?;
    // 任务清单（PRD §0.6）：勾选行整行重写（只动 source='note'）
    let todos_touched = crate::todo::rewrite_note(conn, &p.rel, &p.todos)?;
    // S7②：登记「待切片」。AI 侧只处理这份待办，不再每次检索全库扫正文
    conn.execute("INSERT INTO chunk_pending (doc_path) VALUES (?1) ON CONFLICT (doc_path) DO NOTHING", [&p.rel])?;
    Ok(todos_touched)
}

/// 删除一个笔记行及其 FTS 行（links 入链由外键 `ON DELETE SET NULL` 退回待解析，
/// 出链随 `src_note` 级联删除）；AI 衍生表由它们的主人清理（S1）。
/// 删除牵动的目标集就地增量重解（容量门①）：退回 NULL 的入链当场转正给重名接替者。
/// 返回清掉的 note 待办行数：run() 汇总后在提交后发 todos-changed（T-142 缺陷 A）
fn remove(conn: &Connection, rel: &str) -> rusqlite::Result<usize> {
    let targets = removed_targets(conn, rel, false)?;
    let gone: Option<(i64, String, String)> = conn
        .query_row("SELECT id, tokens, title FROM notes WHERE path=?1", [rel], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    conn.execute("DELETE FROM notes_fts WHERE rowid IN (SELECT id FROM notes WHERE path=?1)", [rel])?;
    if let Some((id, tokens, title)) = &gone {
        tf_remove(conn, *id, (tokens, title))?;
    }
    conn.execute("DELETE FROM notes WHERE path=?1", [rel])?;
    // 源删则任务删（T-142）：外部删除（watcher stale / 幽灵对账）的 note 待办随行清理；
    // 应用内 trash/permanent 在 vault 层显式调 todo::forget（与这里同一条路）
    let forgotten = crate::todo::forget(conn, rel, false)?;
    crate::ai::store::forget_document(conn, rel)?;
    resolve_targets(conn, &targets)?;
    Ok(forgotten)
}

/// 一轮删除牵动的目标集（删前取、删后由 `resolve_targets` 重解）：
/// 将被退回 NULL 的入链目标 + 被删笔记的身份形态（标题 / H1；文件情形再补路径形——
/// 目录情形不收路径形：指向它们的 pending 行只可能是各自主人的自链，随 `src_note` 级联消失，无行可救）。
fn removed_targets(conn: &Connection, rel: &str, is_dir: bool) -> rusqlite::Result<HashSet<String>> {
    let mut targets: HashSet<String> = HashSet::new();
    if !is_dir {
        if let Some(stem) = rel.strip_suffix(".md") {
            targets.insert(stem.to_string());
        }
    }
    let (cond, key) =
        if is_dir { ("substr(n.path, 1, length(?1)) = ?1", format!("{rel}/")) } else { ("n.path = ?1", rel.to_string()) };
    let mut stmt = conn.prepare(&format!(
        "SELECT l.target FROM links l JOIN notes n ON n.id = l.dst_note WHERE {cond} \
         UNION SELECT title FROM notes n WHERE {cond} \
         UNION SELECT h1 FROM notes n WHERE {cond} AND h1 <> ''"
    ))?;
    let rows = stmt.query_map([&key], |r| r.get::<_, String>(0))?;
    targets.extend(rows.flatten());
    Ok(targets)
}

/// 删除一个路径下的全部笔记行：文件删自身，目录删其下所有笔记（悬空集增量重解同 [`remove`]）
pub fn remove_tree(conn: &Connection, rel: &str, is_dir: bool) -> rusqlite::Result<usize> {
    if !is_dir {
        return remove(conn, rel);
    }
    let targets = removed_targets(conn, rel, true)?;
    let prefix = format!("{rel}/");
    let gone: Vec<(i64, String, String)> = conn
        .prepare("SELECT id, tokens, title FROM notes WHERE substr(path, 1, length(?1)) = ?1")?
        .query_map([&prefix], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    conn.execute(
        "DELETE FROM notes_fts WHERE rowid IN (SELECT id FROM notes WHERE substr(path, 1, length(?1)) = ?1)",
        [&prefix],
    )?;
    for (id, tokens, title) in &gone {
        tf_remove(conn, *id, (tokens, title))?;
    }
    conn.execute("DELETE FROM notes WHERE substr(path, 1, length(?1)) = ?1", [&prefix])?;
    // 同 remove()：目录删除同样源删则任务删（T-142）
    let forgotten = crate::todo::forget(conn, rel, true)?;
    crate::ai::store::forget_tree(conn, &prefix)?;
    resolve_targets(conn, &targets)?;
    Ok(forgotten)
}

/// 改名 / 移动（notes 表的主人，S1）：只改路径，id 不变——FTS 行与链接都按 id 引用，不用动。
/// vault::rename 在同一个事务里调用各表的主人。
pub fn rename_document(conn: &Connection, old: &str, new: &str) -> rusqlite::Result<()> {
    conn.execute("UPDATE notes SET path=?1 WHERE path=?2", params![new, old])?;
    conn.execute("UPDATE todos SET note_path=?1 WHERE note_path=?2 AND source='note'", params![new, old])?;
    Ok(())
}
/// 整目录改名：前缀替换
pub fn rename_tree(conn: &Connection, old_prefix: &str, new_prefix: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE notes SET path = ?1 || substr(path, length(?2) + 1) WHERE substr(path, 1, length(?2)) = ?2",
        params![new_prefix, old_prefix],
    )?;
    conn.execute(
        "UPDATE todos SET note_path = ?1 || substr(note_path, length(?2) + 1) WHERE source='note' AND substr(note_path, 1, length(?2)) = ?2",
        params![new_prefix, old_prefix],
    )?;
    Ok(())
}

/// 正文首个 H1（`# 标题` 行，S7① 起索引时存成列）；没有为空串。
/// 标题现在是文件名，H1 仍是链接目标的最低优先级来源（`09` 的解析链）。
fn h1_of(content: &str) -> String {
    match content.lines().find(|l| l.starts_with("# ")) {
        Some(l) => l[2..].trim().to_string(),
        None => String::new(),
    }
}

/// 单个链接目标的解析（S7①）：按「相对路径 → 文件名（=标题）→ 正文 H1」精确匹配，与 Obsidian 一致；
/// 重名取先入库的（`ORDER BY id LIMIT 1`）。每一步都是索引查找，只查目标本身——
/// 不再为解析几条链接把全部笔记的正文读一遍（旧的 `Targets::load` 全量重建）。
pub fn resolve_target(conn: &Connection, target: &str) -> rusqlite::Result<Option<i64>> {
    // 完整相对路径：`[[a/b/笔记]]` ↔ a/b/笔记.md
    let by_path: Option<i64> =
        conn.query_row("SELECT id FROM notes WHERE path = ?1 || '.md'", [target], |r| r.get(0)).optional()?;
    if by_path.is_some() {
        return Ok(by_path);
    }
    // 文件名：标题 = 文件名去扩展名，旧的 by_stem 与 by_title 是同一份数据
    let by_stem: Option<i64> =
        conn.query_row("SELECT id FROM notes WHERE title = ?1 ORDER BY id LIMIT 1", [target], |r| r.get(0)).optional()?;
    if by_stem.is_some() {
        return Ok(by_stem);
    }
    conn.query_row("SELECT id FROM notes WHERE h1 = ?1 ORDER BY id LIMIT 1", [target], |r| r.get(0)).optional()
}

/// 把尚未解析的链接目标解析为笔记 id。只处理待解析的行：已解析的不复查，
/// 每个目标走 `resolve_target` 的索引查找，代价与待解析数成正比而不是与全库大小成正比（S7①）
/// 大批量路径（`run` 的非增量分支）与测试参照用它做全量重解；保存等热路径走 `resolve_targets` 增量。
pub fn resolve_links(conn: &Connection) -> rusqlite::Result<()> {
    let pending: Vec<(i64, i64, String)> = {
        let mut stmt = conn.prepare("SELECT rowid, src_note, target FROM links WHERE dst_note IS NULL")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut update = conn.prepare("UPDATE links SET dst_note=?1 WHERE rowid=?2")?;
    for (rowid, src, target) in pending {
        // 指向自己的链接不构成边
        if let Some(dst) = resolve_target(conn, &target)?.filter(|dst| *dst != src) {
            update.execute(params![dst, rowid])?;
        }
    }
    Ok(())
}

/// 一篇笔记身份的可被链接指向形态，与 `resolve_target` 的三级匹配一一对应：
/// 完整相对路径（去 `.md`）、文件名（=标题）、正文 H1（空不算）。
fn identity_targets(rel: &str, title: &str, h1: &str) -> Vec<String> {
    let mut forms = vec![rel.strip_suffix(".md").unwrap_or(rel).to_string(), title.to_string()];
    if !h1.is_empty() {
        forms.push(h1.to_string());
    }
    forms
}

/// 增量解析（容量门①）：只重解受影响的目标集——每个目标一次 `resolve_target` 点查，
/// 命中则一条批量 UPDATE（走 `idx_links_pending` 部分索引，只摸 `dst_note IS NULL` 行）。
/// 与全量 `resolve_links` 同语义：解析命中且不指向自己才转正，其余保持 NULL。
///
/// 等价性（增量 ≡ 全量）：pending 行的目标只有解析结果变化时才需重解，而结果只会被本轮
/// notes 变化牵动——受控目标集 = 变更笔记的身份（悬空转正 / 身份易主）∪ 变更笔记的新链接目标
/// （新增悬空）∪ 删除笔记的入链目标与身份（退回 NULL / 重名接替，见 `removed_targets`）。
/// 指向变更笔记旧身份的 pending 行必是它自己的自链（解析到自己才悬空），随重写一并重试；
/// 目标集之外的 pending 行解析结果不变，全量对它们也不动。
fn resolve_targets(conn: &Connection, targets: &HashSet<String>) -> rusqlite::Result<()> {
    let mut update = conn.prepare("UPDATE links SET dst_note=?1 WHERE dst_note IS NULL AND target=?2 AND src_note<>?1")?;
    for target in targets {
        if let Some(dst) = resolve_target(conn, target)? {
            update.execute(params![dst, target])?;
        }
    }
    Ok(())
}

/// 悬空链接：尚未解析到目标、且也不是指向自己的 (源笔记 id, 目标文本)（与 `resolve_links` 同语义）。
/// 删除目标笔记后，指向它的链接以这种形态存在（V8 起 `ON DELETE SET NULL`），笔记恢复后自动接回。
pub fn dangling_links(conn: &Connection) -> rusqlite::Result<Vec<(i64, String)>> {
    let mut stmt =
        conn.prepare("SELECT DISTINCT src_note, target FROM links WHERE dst_note IS NULL ORDER BY target, src_note")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    let pending = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(pending
        .into_iter()
        // 指向自己的链接永远待解析（不构成边），不算悬空
        .filter(|(src, target)| resolve_target(conn, target).ok().flatten() != Some(*src))
        .collect())
}

/// §17 开库收口的积压补跑：resolve 收尾段被中断（进程被杀）后重开库，行已 indexed=1、快照口径
/// 「无事可索引」，pending 行永久滞留（1M bench 实证 1057 万链接 0 resolved）。收口路径发现
/// pending 行远超悬空设计值（[`BACKLOG_PENDING_MAX`]）时，后台按 DISTINCT target 分批补跑一轮
/// 解析（幂等：`resolve_targets` 只 UPDATE `dst_note IS NULL` 的命中行，重跑同目标零效果），
/// 进度复用 `vault-index-progress/done`。每进程每库至多一轮（合法悬空库不反复空转）；
/// 只在后台线程跑，不占开库关键路径。返回句柄供测试等待，正式调用直接丢弃。
pub fn spawn_backlog_resolve(app: &App, root: &str) -> Option<JoinHandle<()>> {
    let (pending, total) = match app.db().with(root, |c| {
        c.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT target) FROM links WHERE dst_note IS NULL",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )
    }) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("backlog count {root}: {e}");
            return None;
        }
    };
    if (pending as usize) <= BACKLOG_PENDING_MAX || total == 0 {
        return None;
    }
    if !app.begin_backlog(root) {
        return None;
    }
    let total = total as usize;
    let app = app.clone();
    let root = root.to_string();
    std::thread::Builder::new()
        .name("nova-resolve-backlog".into())
        .spawn(move || {
            app.emit_progress(&root, 0, total);
            if let Err(e) = backlog_resolve(&app, &root, total) {
                tracing::error!("backlog resolve {root}: {e}");
            }
            app.emit_done(&root);
        })
        .ok()
}

/// 补跑一轮：target 字典序游标分批（每批 [`BATCH`] 个 DISTINCT target、一个事务），批间发进度。
/// 游标只进不退、解析掉的行退出 pending 集——必然终止且天然幂等；空目标（`target > ''` 排除）
/// 不可能命中任何身份形态，跳过与现状同语义。
fn backlog_resolve(app: &App, root: &str, total: usize) -> Res<()> {
    let mut done = 0usize;
    let mut cursor = String::new();
    loop {
        let targets: Vec<String> = app.db().with(root, |c| {
            let mut stmt = c.prepare(
                "SELECT DISTINCT target FROM links WHERE dst_note IS NULL AND target > ?1 ORDER BY target LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![cursor, BATCH as i64], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<_>>()
        })?;
        if targets.is_empty() {
            return Ok(());
        }
        cursor = targets.last().expect("批非空").clone();
        let set: HashSet<String> = targets.into_iter().collect();
        app.db().with(root, |c| {
            let tx = c.unchecked_transaction()?;
            resolve_targets(c, &set)?;
            tx.commit()
        })?;
        done += set.len();
        app.emit_progress(root, done.min(total), total);
    }
}

/// 执行一轮索引：每批 `BATCH` 个文件一个事务，最后清理消失的行并解析链接。
/// `generation` 是后台任务代号：被更新的任务取代时，在批边界提前结束（剩余文件由新任务的扫描覆盖），
/// 并逐批发 `vault-index-progress`。`None` 是同步索引（保存、新建、重命名之后，或变化很少的同步）：
/// 发进度而没有配对的 `vault-index-done`，前端状态栏会一直停在「索引 n/n」，所以不发事件。
pub fn run(app: &App, root: &str, changed: &[Scanned], stale: &[String], generation: Option<u64>) -> Res<()> {
    let total = changed.len();
    let mut done = 0;
    let mut skipped = 0;
    // T-142 缺陷 A：汇总本轮提交的 todos 行变更（rewrite/forget），提交后发一次 todos-changed——
    // UI 据此在数据变更后再 refetch，不依赖 fs-changed 与提交的到达顺序（此前只有 60s 轮询兜底）
    let mut todos_touched = 0usize;
    let emit_todos = |app: &App, root: &str, touched: usize| {
        if touched > 0 {
            app.emit_value("todos-changed", serde_json::json!({ "root": root }));
        }
    };
    let superseded = || generation.is_some_and(|g| app.index_gen() != g);
    let incremental = changed.len() <= RESOLVE_INCREMENTAL_LIMIT;
    let mut targets: HashSet<String> = HashSet::new();
    for batch in changed.chunks(BATCH) {
        if superseded() {
            finish_targets(app, root, &targets)?;
            emit_todos(app, root, todos_touched);
            return Ok(());
        }
        let prepared = par_map(batch.len(), |i: usize| prepare(app.tokenizer(), &batch[i]));
        // S15①：读取失败（主要是非 UTF-8）静默跳过，但首次出现时汇总提示一次
        skipped += batch.len() - prepared.iter().flatten().count();
        app.db().with(root, |c| {
            let tx = c.unchecked_transaction()?;
            for p in prepared.into_iter().flatten() {
                todos_touched += upsert(&tx, &p)?;
                if incremental {
                    // 本轮牵动的目标：笔记自身身份（别人的悬空链接由此转正）+ 新链接目标（新增悬空）
                    for form in identity_targets(&p.rel, &p.title, &p.h1) {
                        if !form.is_empty() {
                            targets.insert(form);
                        }
                    }
                    targets.extend(p.links.iter().map(|(t, _)| t.clone()));
                }
            }
            tx.commit()
        })?;
        done += batch.len();
        if generation.is_some() {
            app.emit_progress(root, done, total);
        }
    }
    if superseded() {
        finish_targets(app, root, &targets)?;
        emit_todos(app, root, todos_touched);
        return Ok(());
    }
    app.notify_skipped_files(root, skipped);
    app.db().with(root, |c| {
        let tx = c.unchecked_transaction()?;
        for rel in stale {
            todos_touched += remove(&tx, rel)?; // 删除自洽：入链退回与重名接替由 remove 内的增量重解处理
        }
        if incremental {
            resolve_targets(&tx, &targets)?;
        } else {
            resolve_links(&tx)?;
        }
        tx.commit()
    })?;
    emit_todos(app, root, todos_touched);
    Ok(())
}

/// 被新一代任务取代时的半程收尾：把已提交批次牵动的目标解析掉再退出。
/// 旧的全量兜底没有之后，不做这一步，这批链接要等下一次恰好触及相关身份的索引才会被解析
///（新任务只覆盖尚未入库的文件，补不了已提交批次的解析）。
fn finish_targets(app: &App, root: &str, targets: &HashSet<String>) -> Res<()> {
    if targets.is_empty() {
        return Ok(());
    }
    app.db().with(root, |c| {
        let tx = c.unchecked_transaction()?;
        resolve_targets(c, targets)?;
        tx.commit()
    })
}

/// 对指定文件（写盘、新建、重命名之后）同步重新索引
pub fn index_paths(app: &App, root: &str, rels: &[String]) -> Res<()> {
    let root_dir = Path::new(root);
    let files: Vec<Scanned> = rels.iter().filter_map(|rel| stat(root_dir, rel)).collect();
    run(app, root, &files, &[], None)
}

/// 派发后台索引任务。新一代任务开始即取代旧任务；没有待办时返回 None 且不发事件。
/// 事件只来自后台任务：先发一次 `vault-index-progress { done: 0, total }`，逐批更新，最后 `vault-index-done`。
pub fn spawn(app: &App, root: &str, changed: Vec<Scanned>, stale: Vec<String>) -> Option<JoinHandle<()>> {
    if changed.is_empty() && stale.is_empty() {
        return None;
    }
    let generation = app.next_gen();
    let app = app.clone();
    let root = root.to_string();
    std::thread::Builder::new()
        .name("nova-index".into())
        .spawn(move || {
            if !changed.is_empty() {
                app.emit_progress(&root, 0, changed.len());
            }
            if let Err(e) = run(&app, &root, &changed, &stale, Some(generation)) {
                tracing::error!("index error: {e}");
            }
            if app.index_gen() == generation {
                app.emit_done(&root);
            }
        })
        .ok()
}

const META_SQL: &str = "SELECT path, title, size, mtime, created_at, updated_at FROM notes";

fn meta_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<NoteMeta> {
    Ok(NoteMeta {
        path: r.get(0)?,
        title: r.get(1)?,
        size: r.get::<_, i64>(2)? as u64,
        mtime: r.get::<_, i64>(3)? / 1000,
        created_at: r.get(4)?,
        updated_at: r.get(5)?,
    })
}

/// 清单：按 updated_at 倒序
pub fn list_notes(db: &Db, root: &str) -> Res<Vec<NoteMeta>> {
    db.with_read(root, |c| {
        let mut stmt = c.prepare(&format!("{META_SQL} ORDER BY updated_at DESC, path"))?;
        let rows = stmt.query_map([], meta_row)?;
        rows.collect()
    })
}

pub fn meta_of(db: &Db, root: &str, rel: &str) -> Res<Option<NoteMeta>> {
    db.with_read(root, |c| c.query_row(&format!("{META_SQL} WHERE path=?1"), [rel], meta_row).optional())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(conn: &Connection, path: &str, title: &str) -> i64 {
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES (?1, ?2, 0, 0, '', 0, 0)",
            params![path, title],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    /// T-142 回归（源删则任务删）：外部删除（watcher stale / 幽灵对账）经 remove / remove_tree
    /// 清 notes 行时同步清 note 待办；应用内 trash/permanent 在 vault 层显式调 todo::forget
    /// （同一条路，行为不变）
    #[test]
    fn note_todos_die_with_note_deletion() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        note(&conn, "a.md", "甲");
        crate::todo::rewrite_note(&conn, "a.md", &[crate::todo::TodoLine { line: 2, text: "任务甲".into(), ..Default::default() }]).unwrap();
        let count = || -> rusqlite::Result<i64> {
            conn.query_row("SELECT COUNT(*) FROM todos WHERE note_path='a.md' AND source='note'", [], |r| r.get(0))
        };
        assert_eq!(count().unwrap(), 1, "前置：勾选任务已随索引落库");

        remove(&conn, "a.md").unwrap();
        assert_eq!(count().unwrap(), 0, "外部删除：任务随源删行");

        // 文件回来重建（幂等重入不误伤别的行）；目录删除同样源删则任务删
        note(&conn, "a.md", "甲");
        crate::todo::rewrite_note(&conn, "a.md", &[crate::todo::TodoLine { line: 2, text: "任务甲".into(), ..Default::default() }]).unwrap();
        remove_tree(&conn, "a.md", false).unwrap();
        assert_eq!(count().unwrap(), 0, "remove_tree 同语义删行");
    }

    /// T-142 缺陷 A 回归：扫描聚合（run）提交了 todos 行变更后必须发 todos-changed——
    /// UI 在数据变更后再 refetch 的唯一依据（此前只有 60s 轮询兜底，外删源的行滞留清单）；
    /// 零 todos 变更的轮不发射（保存无关笔记不惊扰清单）
    #[test]
    fn run_emits_todos_changed_after_commit() {
        let dir = crate::util::test_dir("index-todos-changed");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink_seen = seen.clone();
        app.set_event_sink(std::sync::Arc::new(move |name: &str, payload: &serde_json::Value| {
            if name == "todos-changed" {
                sink_seen.lock().unwrap().push(payload.clone());
            }
        }));

        // 前置：带勾选行的笔记随扫描落库（rewrite 影响行数 > 0 → 提交后发一次）
        std::fs::write(dir.join("a.md"), "# 甲\n\n- [ ] 任务甲\n").unwrap();
        let scanned = stat(&dir, "a.md").unwrap();
        run(&app, &root, &[scanned], &[], None).unwrap();
        let count = |note_path: &str| -> i64 {
            app.db()
                .with(&root, |c| -> rusqlite::Result<i64> {
                    c.query_row("SELECT COUNT(*) FROM todos WHERE note_path=?1 AND source='note'", [note_path], |r| r.get(0))
                })
                .unwrap()
        };
        assert_eq!(count("a.md"), 1, "前置：勾选任务落库");
        assert_eq!(seen.lock().unwrap().len(), 1, "rewrite 提交后发 todos-changed");
        assert_eq!(seen.lock().unwrap()[0]["root"], root, "payload 带 root（前端同库过滤）");

        // 缺陷场景：外删源 → run(stale) 提交删行 → 再发一次（数据层已正确，事件补 UI 保鲜）
        std::fs::remove_file(dir.join("a.md")).unwrap();
        run(&app, &root, &[], &["a.md".into()], None).unwrap();
        assert_eq!(count("a.md"), 0, "源删则任务删（数据层，既有行为）");
        assert_eq!(seen.lock().unwrap().len(), 2, "删行提交后再发一次 todos-changed");

        // 无 todos 变更的轮（普通笔记索引）不发
        std::fs::write(dir.join("b.md"), "# 乙\n\n正文无勾选\n").unwrap();
        let scanned = stat(&dir, "b.md").unwrap();
        run(&app, &root, &[scanned], &[], None).unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2, "零 todos 变更不发事件");
    }

    #[test]
    fn link_targets_are_normalized() {
        assert_eq!(split_target("Note.md").unwrap(), ("Note".into(), String::new()));
        assert_eq!(split_target(" a/b/Note # 标题 ").unwrap(), ("a/b/Note".into(), "标题".into()));
        assert_eq!(split_target("#只有标题"), None);
        assert_eq!(split_target("   "), None);
    }

    /// ADR-058：行内 md 链接与 `[[ ]]` 归一化后同形入库；边界按 PRD 裁定排除
    #[test]
    fn md_links_parse_same_shape_as_wikilinks_with_boundaries() {
        let p = |s: &str| parse_note(s).links;
        // 基本形：入库目标与 [[ ]] 同构（剥 .md、拆锚点），文字部分不影响目标
        assert_eq!(p("[文字](甲.md)\n"), vec![("甲".to_string(), String::new())]);
        assert_eq!(p("[文字](a/b/乙.md#标题)\n"), vec![("a/b/乙".to_string(), "标题".to_string())]);
        // 与 wiki 同目标只算一条（归一化同形去重）
        assert_eq!(p("[[甲]] [文字](甲.md)\n"), vec![("甲".to_string(), String::new())]);
        // 百分号解码后入库
        assert_eq!(p("[文字](a%20b/%E4%B8%89.md)\n"), vec![("a b/三".to_string(), String::new())]);
        // 图片不算链接
        assert_eq!(p("![说明](img.png)\n"), Vec::<(String, String)>::new());
        // http(s) 排除
        assert_eq!(p("[外部](https://example.com/x.md)\n[外部2](http://example.com/甲.md)\n"), Vec::<(String, String)>::new());
        // 绝对路径（`/` 开头、盘符、反斜杠）排除
        assert_eq!(p("[绝对](/etc/甲.md)\n[盘符](C:/甲.md)\n[反斜杠](a\\b/甲.md)\n"), Vec::<(String, String)>::new());
        // 非 .md 扩展名排除；`..` 与点目录段排除
        assert_eq!(p("[图片](img.png)\n[文档](doc.pdf)\n[越界](../甲.md)\n[点目录](.nova/甲.md)\n"), Vec::<(String, String)>::new());
        // 空文字的 `[](x.md)` 也是链接；带标题串的形状照常解析
        assert_eq!(p("[](丁.md)\n"), vec![("丁".to_string(), String::new())]);
        assert_eq!(p("[文字](戊.md \"标题串\")\n"), vec![("戊".to_string(), String::new())]);
        // 代码块与行内代码里不识别（与 wiki 同屏蔽语义）
        assert_eq!(p("正文\n```\n[x](y.md)\n```\n`[a](b.md)` 之后 [c](d.md)\n"), vec![("d".to_string(), String::new())]);
        // md 链接锚点里的 # 不算标签
        let parsed = parse_note("[文字](己.md#锚点) #真标签\n");
        assert_eq!(parsed.links, vec![("己".to_string(), "锚点".to_string())]);
        assert_eq!(parsed.tags, vec!["真标签"]);
    }

    /// 百分号解码：常规序列、非法序列原样保留、混合中英文
    #[test]
    fn percent_decode_handles_valid_and_invalid_sequences() {
        assert_eq!(percent_decode("a%20b"), "a b");
        assert_eq!(percent_decode("%E4%BD%A0%E5%A5%BD"), "你好");
        assert_eq!(percent_decode("10%25"), "10%");
        assert_eq!(percent_decode("%2"), "%2", "残缺序列原样保留");
        assert_eq!(percent_decode("%zz"), "%zz", "非法十六进制原样保留");
        assert_eq!(percent_decode("普通"), "普通");
    }

    #[test]
    fn title_is_first_nonempty_heading_else_file_name() {
        assert_eq!(title_of("a/b.md", "intro\n\n## 标题\n# 后来"), "b", "标题 = 文件名，与正文无关");
        assert_eq!(title_of("a/b.md", "# \n正文"), "b");
        assert_eq!(title_of("a/b.md", ""), "b");
    }

    #[test]
    fn links_resolve_by_path_then_file_name_then_title() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        // 标题 = 文件名去扩展名（HANDOFF §10.2，2026-11-27 起），测试数据遵守这一不变量
        let a = note(&conn, "x/Note.md", "Note");
        let b = note(&conn, "y/Note.md", "Note");
        let c = note(&conn, "z/Third.md", "Third");
        let src = note(&conn, "src.md", "src");
        rewrite_links_tags(
            &conn,
            src,
            &[
                ("x/Note".into(), String::new()),
                ("y/Note".into(), String::new()),
                ("Note".into(), String::new()),
                ("Third".into(), String::new()),
                ("Missing".into(), String::new()),
                ("src".into(), String::new()),
            ],
            &[],
        )
        .unwrap();
        resolve_links(&conn).unwrap();

        let dst = |target: &str| -> Option<i64> {
            conn.query_row("SELECT dst_note FROM links WHERE target=?1", [target], |r| r.get(0)).unwrap()
        };
        assert_eq!(dst("x/Note"), Some(a), "完整相对路径优先");
        assert_eq!(dst("y/Note"), Some(b));
        assert_eq!(dst("Note"), Some(a), "文件名重复时取先入库的（ORDER BY id LIMIT 1）");
        assert_eq!(dst("Third"), Some(c), "文件名（=标题）解析");
        assert_eq!(dst("Missing"), None, "目标不存在时保持待解析");
        assert_eq!(dst("src"), None, "指向自己的链接不构成边");
    }

    #[test]
    fn links_resolve_by_h1_of_body() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        // H1 现在是索引时提取的列（S7①），插入行时等价模拟 upsert 的结果
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
             VALUES ('sql.md', 'sql', 0, 0, '', 0, 0, '## 小节\n\n# 数据库速查\n\n正文', '', '数据库速查', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
             VALUES ('other.md', 'other', 0, 0, '', 0, 0, '引用 [[数据库速查]]', '', '', 1)",
            [],
        )
        .unwrap();
        let sql_id: i64 = conn.query_row("SELECT id FROM notes WHERE path='sql.md'", [], |r| r.get(0)).unwrap();
        conn.execute("INSERT INTO links (src_note, target, anchor) VALUES (2, '数据库速查', '')", []).unwrap();
        resolve_links(&conn).unwrap();
        let dst: Option<i64> = conn.query_row("SELECT dst_note FROM links WHERE target='数据库速查'", [], |r| r.get(0)).unwrap();
        assert_eq!(dst, Some(sql_id), "正文 H1 仍可作为链接目标（09 的解析链）");
        assert_eq!(h1_of("## 小节\n\n# 数据库速查 \n"), "数据库速查", "H1 取首个 `# ` 行并去空白");
        assert_eq!(h1_of("## 只有二级\n正文"), "", "没有 H1 为空串");
    }

    /// S7①：目标解析按需查索引——大库里只有少数待解析链接时，解析结果与全量重建完全一致
    #[test]
    fn per_target_resolution_matches_a_full_rebuild_at_scale() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        let n = 300;
        for i in 0..n {
            note(&conn, &format!("dir{}/笔记-{i:03}.md", i % 10), &format!("笔记{i:03}"));
        }
        // 一篇带 H1 的笔记：按 H1 写的链接也能解析
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
             VALUES ('ref.md', 'ref', 0, 0, '', 0, 0, '# 独一份的标题\n', '', '独一份的标题', 1)",
            [],
        )
        .unwrap();
        // 每篇 3 条待解析链接：路径形、文件名形、H1 形
        for i in 0..n {
            let by_path = (i + 1) % n;
            rewrite_links_tags(
                &conn,
                i + 1,
                &[
                    (format!("dir{}/笔记-{:03}", by_path % 10, by_path), String::new()),
                    (format!("笔记{:03}", (i + 7) % n), String::new()),
                    ("独一份的标题".into(), String::new()),
                ],
                &[],
            )
            .unwrap();
        }
        resolve_links(&conn).unwrap();
        let (resolved, pending): (i64, i64) = conn
            .query_row("SELECT COUNT(dst_note), COUNT(*) - COUNT(dst_note) FROM links", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((resolved, pending), (3 * n, 0), "全部解析成功，没有误判成悬空");

        // 再来一批新的待解析链接，只解析这些：结果与上面同一语义
        let src = note(&conn, "late.md", "后来");
        rewrite_links_tags(&conn, src, &[("笔记001".into(), String::new()), ("没有这篇".into(), String::new())], &[]).unwrap();
        resolve_links(&conn).unwrap();
        let dst: Option<i64> = conn
            .query_row("SELECT dst_note FROM links WHERE src_note = ?1 AND target = '笔记001'", [src], |r| r.get(0))
            .unwrap();
        assert!(dst.is_some(), "新链接解析到已有笔记");
        let dst: Option<i64> = conn
            .query_row("SELECT dst_note FROM links WHERE src_note = ?1 AND target = '没有这篇'", [src], |r| r.get::<_, Option<i64>>(0))
            .unwrap();
        assert_eq!(dst, None, "不存在的目标保持待解析（悬空）");
    }

    /// B3 回归：删除目标笔记时指向它的链接退回「待解析」而不是被删，笔记恢复后反链自动接回
    #[test]
    fn deleting_the_target_pends_inbound_links_and_restore_heals() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        let b = note(&conn, "b.md", "乙");
        let a = note(&conn, "a.md", "甲");
        rewrite_links_tags(&conn, a, &[("乙".into(), String::new())], &[]).unwrap();
        resolve_links(&conn).unwrap();
        let dst: Option<i64> =
            conn.query_row("SELECT dst_note FROM links WHERE target = '乙'", [], |r| r.get::<_, Option<i64>>(0)).unwrap();
        assert_eq!(dst, Some(b), "索引后链接已解析");

        // trash 对索引做的事：删笔记行。链接行还在，dst_note 退回 NULL
        remove(&conn, "b.md").unwrap();
        let (rows, dst): (i64, Option<i64>) = conn
            .query_row("SELECT COUNT(*), dst_note FROM links WHERE target = '乙'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((rows, dst), (1, None), "链接退回待解析，不随目标删除");

        // b.md 回来（重新入库拿到新 id）再解析：反链恢复
        let b2 = note(&conn, "b.md", "乙");
        resolve_links(&conn).unwrap();
        let backlinks: Vec<String> = {
            let mut stmt = conn.prepare("SELECT n.path FROM links l JOIN notes n ON n.id = l.src_note WHERE l.dst_note = ?1").unwrap();
            let rows = stmt.query_map([b2], |r| r.get(0)).unwrap();
            rows.collect::<rusqlite::Result<_>>().unwrap()
        };
        assert_eq!(backlinks, ["a.md"]);
    }

    /// S15②：点开头的 .md（如 `.hidden.md`）不进扫描——safe_join 拒读，扫了也读不了
    #[test]
    fn dot_md_files_are_not_scanned() {
        let dir = crate::util::test_dir("index-dot-md");
        fs::write(dir.join("a.md"), "正文").unwrap();
        fs::write(dir.join(".hidden.md"), "不该被扫到").unwrap();
        let found = scan(&dir);
        assert_eq!(found.iter().map(|f| f.rel.as_str()).collect::<Vec<_>>(), ["a.md"]);
    }

    /// S15①：非 UTF-8 文件静默跳过，但首次出现时汇总提示一次；之后再跳过不再重复打扰
    #[test]
    fn non_utf8_files_are_skipped_but_reported_once() {
        let dir = crate::util::test_dir("index-non-utf8");
        let root = dir.to_string_lossy().into_owned();
        fs::write(dir.join("ok.md"), "# 甲\n\n正文").unwrap();
        fs::write(dir.join("bad.md"), [0xff, 0xfe, b'b']).unwrap();
        let db = Db::new();
        let app = App::new();

        let first = plan(&db, &root).unwrap();
        assert_eq!(first.metas.len(), 2, "非 UTF-8 文件仍在清单里，只是正文不进索引");
        run(&app, &root, &first.changed, &first.stale, None).unwrap();
        let events = app.events();
        let notices: Vec<_> = events.iter().filter(|(n, _)| n == "vault-index-done").collect();
        let names: Vec<_> = events.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(notices.len(), 1, "{names:?}");
        let message = notices[0].1.message.clone();
        assert!(message.as_deref().is_some_and(|m| m.contains("1 个文件")), "{message:?}");

        // 同一个文件再次跳过：不再重复提示
        let second = plan(&db, &root).unwrap();
        assert_eq!(second.changed.len(), 1, "没索引进库的文件每轮都会被重读一遍");
        run(&app, &root, &second.changed, &second.stale, None).unwrap();
        let done_again = app.events().iter().filter(|(n, _)| n == "vault-index-done").count();
        assert_eq!(done_again, 1, "汇总提示只发一次");
    }

    #[test]
    fn changed_file_is_indexed_once_then_skipped() {
        let dir = crate::util::test_dir("index-plan");
        let root = dir.to_string_lossy().into_owned();
        fs::write(dir.join("a.md"), "# 甲\n\n正文").unwrap();
        let db = Db::new();
        let app = App::new();

        let first = plan(&db, &root).unwrap();
        assert_eq!(first.changed.len(), 1);
        run(&app, &root, &first.changed, &first.stale, None).unwrap();

        let second = plan(&db, &root).unwrap();
        assert!(second.changed.is_empty() && second.stale.is_empty());
        assert_eq!(second.metas[0].title, "a", "标题 = 文件名，正文首行的小节标题不冒充笔记名");

        // 只 touch（内容未变）：刷新 stat，不进入索引
        let touched = dir.join("a.md");
        let later = fs::metadata(&touched).unwrap().modified().unwrap() + std::time::Duration::from_secs(10);
        fs::File::options().write(true).open(&touched).unwrap().set_modified(later).unwrap();
        let third = plan(&db, &root).unwrap();
        assert!(third.changed.is_empty());

        fs::write(&touched, "# 乙\n\n新正文").unwrap();
        let fourth = plan(&db, &root).unwrap();
        assert_eq!(fourth.changed.len(), 1);
        assert_eq!(fourth.metas[0].title, "a", "内容变化只影响正文，标题仍是文件名");
        assert_eq!(fourth.metas[0].created_at, second.metas[0].created_at, "created_at 保持首次入库值");
    }

    #[test]
    fn parser_is_obsidian_strict_about_tags_and_code() {
        // Obsidian 语义（ADR-045 及其 2026-11-27 修订）：`#` 前必须有空白或行首；
        // 代码里不识别，纯数字不算标签，空格处截断
        let p = |s: &str| parse_note(s).tags;
        assert_eq!(p("#标签 正文\n```rust\n#代码内标签\nlet x = 1;\n```\n"), vec!["标签"], "行首算");
        assert_eq!(p("第一行\n#行首标签\n"), vec!["行首标签"], "换行后的行首也算（用户回归 2026-11-30）");
        assert_eq!(p("上一段\n\n#独占一行的标签\n"), vec!["独占一行的标签"]);
        assert_eq!(p("行内 `#行内不算` 之后 #算\n"), vec!["算"]);
        assert_eq!(p("#123 不算标签\n"), Vec::<String>::new());
        assert_eq!(p("#12a 算标签\n"), vec!["12a"]);
        assert_eq!(p("今天记下#想法。\n"), Vec::<String>::new(), "紧贴正文不算（修订后）");
        assert_eq!(p("（#括号紧跟）也不算\n"), Vec::<String>::new());
        assert_eq!(p("**#加粗紧贴**不算\n"), Vec::<String>::new());
        assert_eq!(p("空格后 #算\t制表符后 #也算　全角空格后 #还算\n"), vec!["算", "也算", "还算"]);
        assert_eq!(p("#甲/乙 #带-连字符 #带_下划线\n"), vec!["甲/乙", "带-连字符", "带_下划线"]);
        assert_eq!(p("# 空格后是标题\n##二级标题也不算\n"), Vec::<String>::new());
        assert_eq!(
            p("---\ntags: 前置元数据\n---\n\n正文 #正文标签\n"),
            vec!["正文标签", "前置元数据"],
            "ADR-047：frontmatter tags 计入标签；正文 #标签 照旧"
        );
        assert_eq!(p("~~~\n#波浪围栏\n~~~\n\n#围栏外\n"), vec!["围栏外"]);
        assert_eq!(p("[[链接里的#锚点]] #真标签\n"), vec!["真标签"], "锚点不是标签");
    }

    #[test]
    fn code_blocks_do_not_count_as_links_either() {
        let p = |s: &str| parse_note(s).links;
        assert_eq!(p("正文 [[甲]]\n```\n[[代码里的链接]]\n```\n"), vec![("甲".to_string(), String::new())]);
        assert_eq!(p("`[[行内代码链接]]` 与 [[乙|别名]]\n"), vec![("乙".to_string(), String::new())], "别名只在编辑器展示，不入库");
        assert_eq!(p("---\n---\n\n[[前置元数据后]]\n").len(), 1);
    }

    /// ADR-047：frontmatter `tags:` 计入标签（行内数组与列表两种写法），双链照旧不识别，去重
    #[test]
    fn frontmatter_tags_count_in_both_syntaxes() {
        let p = |s: &str| parse_note(s).tags;
        // PRD 验收 5：行内写法
        assert_eq!(p("---\ntags: [甲, 乙]\n---\n\n正文\n"), vec!["甲", "乙"]);
        // 列表写法
        assert_eq!(p("---\ntags:\n  - 丙\n  - 丁\n---\n\n正文\n"), vec!["丙", "丁"]);
        // 与正文标签去重（正文先收集，frontmatter 追加）
        assert_eq!(p("---\ntags: [x/y]\n---\n\n#x/y #只正文\n"), vec!["x/y", "只正文"]);
        // 纯数字不算，与正文 #标签 同语义
        assert_eq!(p("---\ntags: [123, 12a]\n---\n\n正文\n"), vec!["12a"]);
        // 双链、代码屏蔽条款不变：frontmatter 里的 [[..]] 与 #.. 不识别
        let parsed = parse_note("---\nlinks: [[某页]]\ntags: [甲]\n---\n\n正文 [[乙]]\n```rust\n#代码标签\n```\n");
        assert_eq!(parsed.links, vec![("乙".to_string(), String::new())]);
        assert_eq!(parsed.tags, vec!["甲"]);
        // 收栏用 `...` 也认
        assert_eq!(p("---\ntags: [戊]\n...\n\n正文\n"), vec!["戊"]);
    }

    /// 非标准 YAML 降级为纯文本属性（ADR-047 决策 2）：不阻断入库，正文标签照常
    #[test]
    fn nonstandard_frontmatter_degrades_to_plain_text() {
        let yaml = "\t缩进开头的键: 值\n坏行没有冒号结构 ][";
        let fm = parse_frontmatter(yaml);
        assert_eq!(fm.tags, Vec::<String>::new());
        assert_eq!(fm.props.len(), 1);
        assert_eq!(fm.props[0].0, "frontmatter");
        let tags = parse_note(&format!("---\n{yaml}\n---\n\n#正文标签\n")).tags;
        assert_eq!(tags, vec!["正文标签"], "降级只影响属性，不吞正文标签");
    }

    /// 标准写法解析：键值入库、tags 两种写法、值是数组 / 标量 / 嵌套
    #[test]
    fn frontmatter_props_are_parsed_into_key_values() {
        let fm = parse_frontmatter("title: 笔记名\nstatus: draft\nreviewed: true\nweight: 3\nrelated: [a, b]\ntags:\n  - 甲\nempty:\n");
        assert_eq!(fm.tags, vec!["甲"]);
        let props = fm.props;
        assert!(props.contains(&("title".into(), "笔记名".into())));
        assert!(props.contains(&("status".into(), "draft".into())));
        assert!(props.contains(&("reviewed".into(), "true".into())));
        assert!(props.contains(&("weight".into(), "3".into())));
        assert!(props.contains(&("related".into(), "a b".into())), "数组拼成空格分隔：{:?}", props);
        assert!(props.contains(&("empty".into(), String::new())));
        // 首尾空白键、无键行不产生属性
        let fm2 = parse_frontmatter("ok: 1");
        assert_eq!(fm2.props.len(), 1);
    }

    /// frontmatter_of 与屏蔽段同界：只在文件开头识别，第一个收栏行生效
    #[test]
    fn frontmatter_detection_only_at_file_head() {
        assert_eq!(frontmatter_of("---\na: 1\n---\n正文"), Some("a: 1"));
        assert_eq!(frontmatter_of("正文\n---\na: 1\n---\n"), None, "不在文件开头不算 frontmatter");
        assert_eq!(frontmatter_of("---\na: 1\n```\n---\n```\n---\n正文"), Some("a: 1\n```"), "第一个收栏行生效，围栏不影响");
        assert_eq!(frontmatter_of("---\na: 1\n...\n正文"), Some("a: 1"));
        assert_eq!(frontmatter_of(""), None);
    }
    /// 带 H1 的笔记行（链接解析的第三级目标源）
    fn note_h1(conn: &Connection, path: &str, title: &str, h1: &str) -> i64 {
        conn.execute(
            "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, h1, indexed) \
             VALUES (?1, ?2, 0, 0, '', 0, 0, ?3, 1)",
            params![path, title, h1],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    fn dst_of(conn: &Connection, src: i64, target: &str) -> Option<i64> {
        conn.query_row("SELECT dst_note FROM links WHERE src_note=?1 AND target=?2", params![src, target], |r| r.get(0)).unwrap()
    }

    fn dump_links(conn: &Connection) -> Vec<(String, String, Option<i64>)> {
        let mut stmt = conn
            .prepare("SELECT n.path, l.target, l.dst_note FROM links l JOIN notes n ON n.id = l.src_note ORDER BY 1, 2")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    fn dump_notes(conn: &Connection) -> Vec<(String, String, String)> {
        let mut stmt = conn.prepare("SELECT path, title, h1 FROM notes ORDER BY path").unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    /// 容量门①四形态固定用例：新增悬空 / 悬空转正 / 重命名路径变更 / 删除消悬空（重名接替）。
    /// 增量解析 `resolve_targets` 每一步都必须与全量 `resolve_links` 同结果。
    #[test]
    fn incremental_resolution_covers_the_four_dangling_forms() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();

        // ① 新增悬空：新笔记的链接解不到的保持 NULL，解到自己的不构成边
        let a = note(&conn, "a.md", "甲");
        rewrite_links_tags(&conn, a, &[("没有".into(), String::new()), ("甲".into(), String::new())], &[]).unwrap();
        resolve_targets(&conn, &HashSet::from(["a".to_string(), "甲".to_string(), "没有".to_string()])).unwrap();
        assert_eq!(dst_of(&conn, a, "没有"), None, "不存在的目标保持悬空");
        assert_eq!(dst_of(&conn, a, "甲"), None, "自链不构成边");

        // ② 悬空转正：别人的悬空链接以新笔记身份为入口转正；身份之外的目标不被触碰
        let b = note(&conn, "b.md", "乙");
        rewrite_links_tags(&conn, b, &[("后来".into(), String::new()), ("没有".into(), String::new())], &[]).unwrap();
        resolve_targets(
            &conn,
            &HashSet::from(["b".to_string(), "乙".to_string(), "后来".to_string(), "没有".to_string()]),
        )
        .unwrap();
        assert_eq!(dst_of(&conn, b, "后来"), None, "目标未入库，仍悬空");
        let later = note(&conn, "later.md", "后来");
        resolve_targets(&conn, &HashSet::from(["later".to_string(), "后来".to_string()])).unwrap();
        assert_eq!(dst_of(&conn, b, "后来"), Some(later), "目标入库即转正（身份入口）");
        assert_eq!(dst_of(&conn, b, "没有"), None, "不受本轮身份影响的目标保持悬空");

        // ③ 重命名路径变更：已解析行不被复查（全量语义），新路径目标转正，旧自链身份悬空
        let c = note(&conn, "c.md", "丙");
        rewrite_links_tags(&conn, c, &[("c".into(), String::new())], &[]).unwrap();
        let e = note(&conn, "e.md", "戊");
        rewrite_links_tags(&conn, e, &[("c".into(), String::new()), ("d".into(), String::new())], &[]).unwrap();
        resolve_targets(
            &conn,
            &HashSet::from(["c".to_string(), "丙".to_string(), "e".to_string(), "戊".to_string(), "d".to_string()]),
        )
        .unwrap();
        assert_eq!(dst_of(&conn, e, "c"), Some(c), "路径形链接已解析");
        rename_document(&conn, "c.md", "d.md").unwrap();
        conn.execute("UPDATE notes SET title='d' WHERE id=?1", [c]).unwrap();
        // index_paths 在新路径重索引的增量口径：新身份 ∪ 重写后的自身链接
        rewrite_links_tags(&conn, c, &[("c".into(), String::new())], &[]).unwrap();
        resolve_targets(&conn, &HashSet::from(["d".to_string(), "c".to_string()])).unwrap();
        assert_eq!(dst_of(&conn, e, "c"), Some(c), "全量语义不复查已解析行：旧文本目标保持原值");
        assert_eq!(dst_of(&conn, e, "d"), Some(c), "新路径目标转正");
        assert_eq!(dst_of(&conn, c, "c"), None, "旧路径自链身份已让空，保持悬空");

        // ④ 删除消悬空：重复 H1 的接替者当场接转入链
        let x = note_h1(&conn, "x.md", "x", "独同");
        let y = note_h1(&conn, "y.md", "y", "独同");
        let f = note(&conn, "f.md", "f");
        rewrite_links_tags(&conn, f, &[("独同".into(), String::new())], &[]).unwrap();
        resolve_targets(
            &conn,
            &HashSet::from(["f".to_string(), "独同".to_string(), "x".to_string(), "y".to_string()]),
        )
        .unwrap();
        assert_eq!(dst_of(&conn, f, "独同"), Some(x), "重名取先入库");
        remove(&conn, "x.md").unwrap();
        assert_eq!(dst_of(&conn, f, "独同"), Some(y), "删除后重名接替者当场转正（删除消悬空）");

        // 终态再跑一遍全量重解必须零变更：增量终态 ≡ 全量终态
        let before = dump_links(&conn);
        resolve_links(&conn).unwrap();
        assert_eq!(dump_links(&conn), before, "增量终态 ≡ 全量重解终态");
    }

    /// 等价性质（容量门①语义锁）：同一确定性操作序列打在两张同构库上——
    /// 左库走生产增量路径（index_paths / rename_document+index_paths / remove_tree），
    /// 右库每步之后补一道全量 `resolve_links`；每步之后 notes 与 links 必须逐行一致。
    /// 目标混合标题形 / 路径形 / H1 形 / 不存在 / 自链，跨重名 H1 与跨目录同名标题，
    /// 覆盖新增悬空、悬空转正、重命名路径变更、删除消悬空及其任意叠加；固定种子可重放。
    #[test]
    fn incremental_path_stays_equivalent_to_full_reresolution_under_random_ops() {
        let dir_a = crate::util::test_dir("index-prop-a");
        let dir_b = crate::util::test_dir("index-prop-b");
        fs::create_dir_all(dir_a.join("sub")).unwrap();
        fs::create_dir_all(dir_b.join("sub")).unwrap();
        let (root_a, root_b) = (dir_a.to_string_lossy().into_owned(), dir_b.to_string_lossy().into_owned());
        let (app_a, app_b) = (App::new(), App::new());
        let mut seed = 0xC0FFEE_u64;
        // 固定种子 LCG：失败可用种子重放
        let mut rand = move |n: usize| -> usize {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) % n as u64) as usize
        };

        let pool: Vec<String> =
            (0..8).map(|i| format!("笔记{i}.md")).chain((0..4).map(|i| format!("sub/笔记{i}.md"))).collect();
        let mut live: Vec<String> = Vec::new();
        let mut counter = 0usize;
        let mut left = (Vec::<(String, String, String)>::new(), Vec::<(String, String, Option<i64>)>::new());

        for step in 0..300 {
            let kind = rand(20);
            let (mut rel, mut content) = (String::new(), String::new());
            let mut rn = (String::new(), String::new());
            if kind <= 13 {
                // 编辑已有 / 新建复活（复活即「删除消悬空」的反向形态：同标题在新路径接替）
                rel = if !live.is_empty() && rand(3) > 0 { live[rand(live.len())].clone() } else { pool[rand(pool.len())].clone() };
                if !live.contains(&rel) {
                    live.push(rel.clone());
                }
                let h1 = format!("标{}", rand(3));
                let mut targets = HashSet::new();
                for _ in 0..1 + rand(4) {
                    let t = match rand(10) {
                        0..=2 => stem_of(&live[rand(live.len())]),
                        3..=4 => live[rand(live.len())].trim_end_matches(".md").to_string(),
                        5..=6 => format!("标{}", rand(3)),
                        7..=8 => format!("缺{}", rand(4)),
                        _ => pool[rand(pool.len())].trim_end_matches(".md").to_string(),
                    };
                    targets.insert(t);
                }
                content =
                    format!("# {h1}\n\n{}\n", targets.into_iter().map(|t| format!("[[{t}]]")).collect::<Vec<_>>().join(" 与 "));
            } else if kind <= 16 {
                if live.is_empty() {
                    continue;
                }
                let at = rand(live.len());
                counter += 1;
                rn = (live[at].clone(), if rand(2) == 0 { format!("挪{counter}.md") } else { format!("sub/挪{counter}.md") });
                live[at] = rn.1.clone();
            } else {
                if live.is_empty() {
                    continue;
                }
                rel = live.swap_remove(rand(live.len()));
            }

            for side in 0..2 {
                let (dir, app, root) = if side == 0 { (&dir_a, &app_a, &root_a) } else { (&dir_b, &app_b, &root_b) };
                match kind {
                    0..=13 => {
                        let full = dir.join(&rel);
                        fs::create_dir_all(full.parent().unwrap()).unwrap();
                        fs::write(&full, &content).unwrap();
                        index_paths(app, root, &[rel.clone()]).unwrap();
                    }
                    14..=16 => {
                        fs::rename(dir.join(&rn.0), dir.join(&rn.1)).unwrap();
                        app.db()
                            .with(root, |c| {
                                let tx = c.unchecked_transaction()?;
                                rename_document(&tx, &rn.0, &rn.1)?;
                                tx.commit()
                            })
                            .unwrap();
                        index_paths(app, root, &[rn.1.clone()]).unwrap();
                    }
                    _ => {
                        fs::remove_file(dir.join(&rel)).unwrap();
                        app.db()
                            .with(root, |c| {
                                let tx = c.unchecked_transaction()?;
                                remove_tree(&tx, &rel, false)?;
                                tx.commit()
                            })
                            .unwrap();
                    }
                }
                if side == 1 {
                    app.db().with(root, |c| resolve_links(c)).unwrap();
                }
                let state = app.db().with(root, |c| -> rusqlite::Result<_> { Ok((dump_notes(c), dump_links(c))) }).unwrap();
                if side == 0 {
                    left = state;
                } else {
                    assert_eq!(left, state, "step {step} kind {kind}：增量与全量漂移（{}）", match kind {
                        0..=13 => format!("写 {rel}"),
                        14..=16 => format!("改名 {:?} → {:?}", rn.0, rn.1),
                        _ => format!("删除 {rel}"),
                    });
                }
            }
        }
    }
    /// tf 账目与 SQLite 真值（fts5vocab）零偏差：dl 合计、每 (term, doc) 的 tf。
    /// 语料覆盖中英混排、大小写、数字带点、下划线、纯标点、空文档。
    /// 边界（登记备查）：unicode61 对非 ASCII 变音字母还会去变音折叠（café→cafe），
    /// 这类词形不建账（tf_key 拒收），查询期靠 df 对账回退，不在本测的口径内。
    #[test]
    fn tf_ledger_matches_fts_vocab_ground_truth() {
        let dir = crate::util::test_dir("tf-ledger");
        let bodies = [
            "# 混合标题\n\n热点 数据 CPU cpu 3.14 版本号 v2 [[链接]] #标签\n",
            "# CPU 手册\n\ncpu cpu CPU 架构 x86_64 热点\n",
            "# 纯中文\n\n批量词元切分测试，标点，句号。热点热点热点\n",
            "# 空\n\n\n",
        ];
        for (i, b) in bodies.iter().enumerate() {
            fs::write(dir.join(format!("{i}.md")), b).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        run(&app, &root, &scan(&dir), &[], None).unwrap();
        // fts5vocab 虚表与比对全程走写连接（fts5vocab 的列快照绑定在它的连接上）
        app.db()
            .with(&root, |c| -> rusqlite::Result<()> {
                c.execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS fsi USING fts5vocab('notes_fts', 'instance')")?;
                // instance 模式：逐词元实例一行 (term, col, doc, offset)——按 (term, doc) 计数即真值 tf
                let total_cnt: i64 = c.query_row("SELECT COALESCE(COUNT(*), 0) FROM fsi", [], |r| r.get(0))?;
                let my_dl: i64 = c.query_row("SELECT COALESCE(SUM(dl), 0) FROM doc_len", [], |r| r.get(0))?;
                assert_eq!(my_dl, total_cnt, "Σdl 必须等于 FTS 全量词元数（D 口径一致）");
                let mut fsv = c.prepare("SELECT term, doc, COUNT(*) FROM fsi GROUP BY term, doc ORDER BY term, doc")?;
                let truth: Vec<(String, i64, i64)> = fsv
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())?;
                let rows: Vec<(String, i64, i64)> = c
                    .prepare("SELECT term, docid, tf FROM term_tf ORDER BY term, docid")?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())?;
                assert_eq!(rows, truth, "倒排账目必须与 FTS 逐 (term, doc) 一致");
                Ok(())
            })
            .unwrap();
    }
}
