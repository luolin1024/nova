//! 智能体推荐存放位置（W4Rec）：本地向量模型对库结构的理解 → 新建/移动笔记的建议目录。
//! 信号 = 既有混合检索（T-21/T-90）的相似笔记 Top-K 按目录聚合；不出网、免费（规则 9(1)）。
//! AI 只产建议不落盘：返回目录 + 两条可读理由，写盘仍走用户确认链路。

use std::collections::HashMap;
use std::path::Path;

use rusqlite::Connection;
use serde::Serialize;

use crate::state::App;
use crate::util::Res;

use super::store::Hit;
use super::Config;

/// 库内笔记不足此数不出建议：信号太弱，推荐 = 噪声（前端入口同步隐藏，backend.MIN_LIBRARY_NOTES 同口径）
pub const MIN_LIBRARY_NOTES: usize = 10;

/// 相似候选取多少条：目录聚合的窗口（DEFAULT_HITS=8 偏窄，看目录分布要宽一点）
const CANDIDATE_K: usize = 12;

/// content_hint 截断：嵌入模型 512 token 上限内，FTS 的 OR 词串也不至于爆炸
const HINT_CAP: usize = 300;

/// 建议结果：目标目录（'' = 库根）+ 恰好两条可读理由
#[derive(Debug, PartialEq, Serialize)]
pub struct Recommendation {
    pub dir: String,
    pub reasons: Vec<String>,
}

/// 聚合出的头号目录：titles = 该目录里相似度最高的前两篇笔记标题
#[derive(Debug, PartialEq, Eq)]
pub struct TopDir {
    pub dir: String,
    pub titles: Vec<String>,
}

/// 目录 = doc_path 的父目录；'' = 库根
pub fn parent_dir(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[..i],
        None => "",
    }
}

/// 查询拼装：标题优先、正文摘录补位；两边都空 = 无信号（调用方直接短路返回 None）
pub fn query_of(title: Option<&str>, content_hint: Option<&str>) -> String {
    let mut q = title.unwrap_or("").trim().to_string();
    if let Some(h) = content_hint.map(str::trim).filter(|h| !h.is_empty()) {
        if !q.is_empty() {
            q.push(' ');
        }
        q.extend(h.chars().take(HINT_CAP));
    }
    q
}

/// 头号目录：每篇笔记取最高分切片（同篇多切片只算一篇），按目录聚合不同笔记数；
/// 同数比 RRF 总分、再比目录名（稳定确定性）。`exclude` = 上次建议的目录
/// （[换个位置] 换信号重算：直接取下一梯队）；无候选或候选全被排除 = None
pub fn pick_dir(hits: &[Hit], exclude: Option<&str>) -> Option<TopDir> {
    // doc_path -> (最高分, 标题)
    let mut best: HashMap<&str, (f32, &str)> = HashMap::new();
    for h in hits {
        let e = best.entry(h.doc_path.as_str()).or_insert((h.score, h.title.as_str()));
        if h.score > e.0 {
            *e = (h.score, h.title.as_str());
        }
    }
    // dir -> (不同笔记数, RRF 总分, (标题, 最高分) 序)
    let mut dirs: HashMap<&str, (usize, f32, Vec<(&str, f32)>)> = HashMap::new();
    for (path, (score, title)) in &best {
        let e = dirs.entry(parent_dir(path)).or_default();
        e.0 += 1;
        e.1 += score;
        e.2.push((title, *score));
    }
    let mut ranked: Vec<(String, usize, f32, Vec<String>)> = dirs
        .into_iter()
        .map(|(dir, (similar, total, mut notes))| {
            notes.sort_by(|a, b| b.1.total_cmp(&a.1));
            (dir.to_string(), similar, total, notes.into_iter().take(2).map(|(t, _)| t.to_string()).collect())
        })
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(b.2.total_cmp(&a.2)).then(a.0.cmp(&b.0)));
    ranked
        .into_iter()
        .filter(|(dir, ..)| Some(dir.as_str()) != exclude)
        .next()
        .map(|(dir, _, _, titles)| TopDir { dir, titles })
}

/// 两条可读理由：①与最相似的笔记同主题；②目标目录的现有体量（库根单独措辞）
pub fn reasons(top: &TopDir, dir_note_count: usize) -> Vec<String> {
    let names = top.titles.iter().map(|t| format!("「{t}」")).collect::<Vec<_>>().join("");
    let place = if top.dir.is_empty() { "库根".to_string() } else { format!("目录「{}」", top.dir) };
    vec![
        format!("与{names}同主题（本地语义相似度最高）"),
        format!("{place}现有 {dir_note_count} 篇笔记"),
    ]
}

/// 库内笔记总数（notes 表 = 全量已扫描笔记，与前端 metas 同口径）
fn note_count(conn: &Connection) -> rusqlite::Result<usize> {
    conn.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
}

/// 目录内笔记数（前缀精确比对，不走 LIKE：目录名可能含 %/_ 通配符）；'' = 库根级散篇
fn dir_note_count(conn: &Connection, dir: &str) -> rusqlite::Result<usize> {
    if dir.is_empty() {
        conn.query_row("SELECT COUNT(*) FROM notes WHERE instr(path, '/') = 0", [], |r| r.get(0))
    } else {
        conn.query_row(
            "SELECT COUNT(*) FROM notes WHERE substr(path, 1, length(?1) + 1) = ?1 || '/'",
            [dir],
            |r| r.get(0),
        )
    }
}

/// 推荐存放位置（W4Rec 管线）：title/content_hint 拼查询 → 既有混合检索 → 目录聚合 → 两条理由。
/// 查询为空、库 <10 篇、无候选、候选全被排除都返回 None（无信号不出卡）；检索失败向上抛
pub fn recommend_location_dir(
    app: &App,
    dir: &Path,
    root: &str,
    title: Option<&str>,
    content_hint: Option<&str>,
    exclude: Option<&str>,
) -> Res<Option<Recommendation>> {
    let question = query_of(title, content_hint);
    if question.is_empty() {
        return Ok(None);
    }
    let total = app.db().with_read(root, note_count)?;
    if total < MIN_LIBRARY_NOTES {
        return Ok(None);
    }
    let config = Config::load(dir);
    let hits = super::retrieve(app, &config, dir, &dir.join("models"), root, &question, CANDIDATE_K)?;
    let Some(top) = pick_dir(&hits, exclude) else {
        return Ok(None);
    };
    let in_dir = app.db().with_read(root, |c| dir_note_count(c, &top.dir))?;
    Ok(Some(Recommendation { reasons: reasons(&top, in_dir), dir: top.dir }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn hit(path: &str, title: &str, score: f32) -> Hit {
        Hit {
            chunk_id: String::new(),
            doc_path: path.into(),
            heading_path: String::new(),
            text: String::new(),
            title: title.into(),
            content_hash: String::new(),
            score,
        }
    }

    #[test]
    fn query_prefers_title_and_caps_hint() {
        assert_eq!(query_of(None, None), "");
        assert_eq!(query_of(Some(" 甲 "), Some("  ")), "甲");
        assert_eq!(query_of(Some("标题"), Some("正文")), "标题 正文");
        let long = "字".repeat(HINT_CAP + 50);
        assert_eq!(query_of(None, Some(&long)).chars().count(), HINT_CAP);
    }

    #[test]
    fn parent_dir_handles_root_and_nest() {
        assert_eq!(parent_dir("a.md"), "");
        assert_eq!(parent_dir("a/b/c.md"), "a/b");
    }

    #[test]
    fn aggregate_counts_distinct_notes_and_excludes_last_pick() {
        // 同篇两切片算一篇；「项目」2 篇相似 vs「日志」1 篇 → 项目 胜出，标题按相似度排
        let hits = vec![
            hit("项目/方案.md", "方案", 0.9),
            hit("项目/方案.md", "方案", 0.5), // 同篇第二切片
            hit("项目/评审.md", "评审", 0.4),
            hit("日志/周一.md", "周一", 0.8),
        ];
        let top = pick_dir(&hits, None).unwrap();
        assert_eq!(top.dir, "项目");
        assert_eq!(top.titles, vec!["方案", "评审"]);
        // [换个位置]：排除头号目录 → 下一梯队
        let next = pick_dir(&hits, Some("项目")).unwrap();
        assert_eq!(next.dir, "日志");
        assert_eq!(next.titles, vec!["周一"]);
        // 唯一目录被排除 / 空候选 = 无信号
        let solo = vec![hit("唯一/a.md", "a", 1.0)];
        assert!(pick_dir(&solo, Some("唯一")).is_none());
        assert!(pick_dir(&[], None).is_none());
    }

    #[test]
    fn tie_breaks_by_total_score_then_dir_name() {
        // 两目录各 1 篇：RRF 总分高的胜
        let by_score = vec![hit("b/x.md", "x", 0.2), hit("a/y.md", "y", 0.3)];
        assert_eq!(pick_dir(&by_score, None).unwrap().dir, "a");
        // 分数也同：目录名字典序，保证确定性
        let by_name = vec![hit("b/x.md", "x", 0.3), hit("a/y.md", "y", 0.3)];
        assert_eq!(pick_dir(&by_name, None).unwrap().dir, "a");
    }

    #[test]
    fn reasons_are_two_and_readable() {
        let top = TopDir { dir: "项目".into(), titles: vec!["方案".into(), "评审".into()] };
        let r = reasons(&top, 7);
        assert_eq!(r.len(), 2);
        assert!(r[0].contains("「方案」") && r[0].contains("「评审」"), "{}", r[0]);
        assert!(r[1].contains("目录「项目」") && r[1].contains("7"), "{}", r[1]);
        // 库根措辞
        let root = TopDir { dir: String::new(), titles: vec!["随记".into()] };
        let r = reasons(&root, 3);
        assert!(r[1].starts_with("库根"), "{}", r[1]);
    }

    #[test]
    fn dir_note_count_matches_prefix_exactly() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        let note = |path: &str| {
            conn.execute(
                "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, indexed)
                 VALUES (?1, 't', 0, 0, '', 0, 0, '', 1)",
                params![path],
            )
            .unwrap();
        };
        note("项目/方案.md");
        note("项目/评审.md");
        note("日志/周一.md");
        note("根级.md");
        note("项目/子/更深.md");
        note("项目x/混淆.md");
        assert_eq!(note_count(&conn).unwrap(), 6);
        // 前缀精确到目录边界：「项目」不把「项目/子」算丢，也不让「项目x」混入
        assert_eq!(dir_note_count(&conn, "项目").unwrap(), 3);
        assert_eq!(dir_note_count(&conn, "").unwrap(), 1);
        assert_eq!(dir_note_count(&conn, "没有这个目录").unwrap(), 0);
    }
}
