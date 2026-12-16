//! 任务清单（PRD `docs/prd/2026-12-08-工作模式重构-PRD.md` §0.6 / V19 / T-142 契约 v2）：库内待办聚合。
//! 任务与来源 md 强绑定：笔记勾选行（source='note'，索引器随该笔记整行重写，`- [ ]`/`- [x]` 提取）
//! 与手动新建（source='manual'，落库独立项，无文件来源）。AI 会话创建（T-142）物理追加 `- [ ]`
//! 进当日日志/指定文档并绑定来源，即 note 行（见 [`create_bound`]）。源删则任务删：外部删除
//! （watcher stale / 幽灵对账）经 index::remove 汇到 [`forget`]，勾选时发现源缺失（[`set_state`]）
//! 同样删行；存量悬空行由 V31 迁移一次性收敛。勾选完成回写：笔记项由前端经 saveNote 哈希链
//! 改写 .md（重索引后本表自动跟上），独立项（manual / ai 遗留）走 [`todo_set_state`]。

use std::path::{Path, PathBuf};

use chrono::{Datelike, NaiveDate, Weekday};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::state::{self, App};
use crate::util::Res;

pub const SOURCE_AI: &str = "ai";
pub const SOURCE_MANUAL: &str = "manual";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TodoItem {
    pub id: i64,
    /// 来源文档的库内相对路径；独立项（manual / ai 遗留）为空串
    pub note_path: String,
    /// 来源文档里的行号（0 起）；独立项为 -1
    pub line: i64,
    pub text: String,
    pub done: bool,
    /// `note` / `manual` / `ai`（遗留独立项：T-142 起 AI 创建落来源文档，即 note 行）
    pub source: String,
    /// 截止日 yyyy-mm-dd；无为空串
    pub due: String,
    /// 重复规则（V30）：'' 不重复 / `daily` / `weekdays` / `weekly:1,3` / `custom:N`。
    /// 仅落库项（manual / ai 遗留）维护——笔记行随 .md 重索引整行重写，恒默认值
    pub recurrence: String,
    /// 四象限「重要」标记（仅落库项）
    pub important: bool,
    /// 四象限「紧急」标记（仅落库项）
    pub urgent: bool,
    /// 提醒时刻 HH:MM（md 行尾 `@HH:MM`，T-153）；空 = 缺省 09:00
    pub remind: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Rule {
    Daily,
    Weekdays,
    /// 下标 0=周一 … 6=周日
    Weekly([bool; 7]),
    Custom(i64),
}

/// 重复规则语法解析：`daily` 每天；`weekdays` 工作日（周一~五）；`weekly:1,3` 每周选星期
/// （ISO：1=周一…7=周日，逗号分隔）；`custom:N` 每 N 天（N≥1）。空串 = 不重复 = None；
/// 未知串 None（edit 拒收、推进跳过）
fn parse_rule(s: &str) -> Option<Rule> {
    match s {
        "daily" => return Some(Rule::Daily),
        "weekdays" => return Some(Rule::Weekdays),
        _ => {}
    }
    if let Some(rest) = s.strip_prefix("weekly:") {
        let mut days = [false; 7];
        for p in rest.split(',') {
            let n: usize = p.trim().parse().ok()?;
            if !(1..=7).contains(&n) {
                return None;
            }
            days[n - 1] = true;
        }
        return Some(Rule::Weekly(days));
    }
    if let Some(rest) = s.strip_prefix("custom:") {
        let n: i64 = rest.trim().parse().ok()?;
        return (n >= 1).then_some(Rule::Custom(n));
    }
    None
}

/// 严格 ISO 日期形状（YYYY-MM-DD，补零）：chrono 的 %Y-%m-%d 容忍非补零串，库内 due 只收规范形状
/// （与 [`extract`] 的行尾 @日期 同一口径）
fn is_iso_date(s: &str) -> bool {
    s.len() == 10
        && s.as_bytes()[4] == b'-'
        && s.as_bytes()[7] == b'-'
        && s.bytes().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

/// 严格 HH:MM 形状（提醒时刻，T-153）：两位补零，时 00-23 / 分 00-59（`@9:00` 不收、留在文本里）
fn is_hm(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && (0..5).all(|i| i == 2 || b[i].is_ascii_digit())
        && (b[0] - b'0') * 10 + (b[1] - b'0') <= 23
        && (b[3] - b'0') * 10 + (b[4] - b'0') <= 59
}

/// 下一期到期日（完成时推进用）。基点 = max(due, today)（ISO 字典序即日序）：逾期的从今天起算，
/// 下一期不落回过去（到期过滤）；未逾期（含 due==today 完成）从 due 严格后推。
/// 空规则 / 规则非法 / due 非规范日期 → None（调用方保持原 due）
fn next_due(rule: &str, due: &str, today: &str) -> Option<String> {
    let rule = parse_rule(rule)?;
    if !is_iso_date(due) || !is_iso_date(today) {
        return None;
    }
    let base = if due >= today { due } else { today };
    let d0 = NaiveDate::parse_from_str(base, "%Y-%m-%d").ok()?;
    if let Rule::Custom(n) = rule {
        return d0.checked_add_signed(chrono::Duration::days(n)).map(|d| d.format("%Y-%m-%d").to_string());
    }
    let mut d = d0;
    loop {
        d = d.succ_opt()?;
        let hit = match rule {
            Rule::Daily => true,
            Rule::Weekdays => !matches!(d.weekday(), Weekday::Sat | Weekday::Sun),
            Rule::Weekly(days) => days[d.weekday().num_days_from_monday() as usize],
            Rule::Custom(_) => unreachable!(),
        };
        if hit {
            return Some(d.format("%Y-%m-%d").to_string());
        }
    }
}

fn today_iso() -> String {
    chrono::Local::now().date_naive().format("%Y-%m-%d").to_string()
}

/// 从屏蔽非正文后的 markdown 里提取勾选行：`- [ ]` / `- [x]`（`*`/`+` 同形）。
/// 返回 (行号, 文本, 完成态, 截止日)。代码块 / 行内代码已在屏蔽层替换成空白，不会识别。
/// 截止日约定：行尾 `@yyyy-mm-dd`，从文本里剥出（PRD 字段表「截止?」，应用内统一写法）。
pub fn extract(masked: &str) -> Vec<(i64, String, bool, String)> {
    let mut out = Vec::new();
    for (i, raw) in masked.lines().enumerate() {
        let t = raw.trim_start();
        let rest = match t.strip_prefix("- [").or_else(|| t.strip_prefix("* [")).or_else(|| t.strip_prefix("+ [")) {
            Some(r) => r,
            None => continue,
        };
        let (mark, text) = match rest.split_once(']') {
            Some((m, r)) => (m, r.trim()),
            None => continue,
        };
        let done = match mark {
            "x" | "X" => true,
            " " => false,
            _ => continue,
        };
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        // 行尾 @日期 剥成截止日；@ 后不是完整日期的（如邮箱）原样保留
        let (text, due) = match text.rfind('@') {
            Some(at) => {
                let cand = &text[at + 1..];
                let ok = cand.len() >= 10
                    && cand.bytes().take(10).enumerate().all(|(k, b)| if k == 4 || k == 7 { b == b'-' } else { b.is_ascii_digit() })
                    && (cand.len() == 10 || !cand.as_bytes()[10].is_ascii_alphanumeric());
                if ok {
                    (text[..at].trim_end().to_string(), cand[..10].to_string())
                } else {
                    (text.to_string(), String::new())
                }
            }
            _ => (text.to_string(), String::new()),
        };
        if text.is_empty() {
            continue;
        }
        out.push((i as i64, text, done, due));
    }
    out
}

/// 索引器助手：整行重写某笔记的待办（只动 source='note'，落库独立项不受影响）。
/// 返回影响行数（删 + 增）：调用方据此在提交后发 todos-changed（T-142 缺陷 A，UI 保鲜事件）
pub fn rewrite_note(conn: &Connection, note_path: &str, items: &[(i64, String, bool, String)]) -> rusqlite::Result<usize> {
    let mut touched = conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path])?;
    for (line, text, done, due) in items {
        touched += conn.execute(
            "INSERT INTO todos (note_path, line, text, done, source, due) VALUES (?1, ?2, ?3, ?4, 'note', ?5)",
            params![note_path, line, text, *done as i64, due],
        )?;
    }
    Ok(touched)
}

/// 删除一个笔记（或目录前缀下所有笔记）的全部待办行：源删则任务删（T-142）。应用内删除
/// （trash / permanent，明确意图）随主人清理不变；外部删除（watcher stale / 幽灵对账）
/// 经 index::remove / remove_tree 汇到同一条路；存量悬空行由 V31 迁移一次性收敛。
/// 返回删掉的行数（0 = 该路径没有 note 待办）：调用方据此在提交后发 todos-changed（缺陷 A）
pub fn forget(conn: &Connection, note_path: &str, is_dir: bool) -> rusqlite::Result<usize> {
    if !is_dir {
        return conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path]);
    }
    let prefix = format!("{note_path}/");
    conn.execute("DELETE FROM todos WHERE source='note' AND substr(note_path, 1, length(?1)) = ?1", [&prefix])
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TodoItem> {
    Ok(TodoItem {
        id: r.get(0)?,
        note_path: r.get(1)?,
        line: r.get(2)?,
        text: r.get(3)?,
        done: r.get::<_, i64>(4)? != 0,
        source: r.get(5)?,
        due: r.get(6)?,
        recurrence: r.get(7)?,
        remind: r.get(8)?,
        important: r.get::<_, i64>(9)? != 0,
        urgent: r.get::<_, i64>(10)? != 0,
    })
}

/// 全库待办清单（任务清单模式）：未完成在前、旧者先办；同状态内按录入顺序
pub fn list(app: &App, root: &str) -> Res<Vec<TodoItem>> {
    app.db().with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, note_path, line, text, done, source, due, recurrence, remind, important, urgent FROM todos \
             ORDER BY done ASC, id ASC",
        )?;
        stmt.query_map([], row)?.collect()
    })
}

/// 新建待办（任务清单手动新建，落库独立项）；AI 会话创建走 [`create_bound`]（绑定来源文档）
pub fn create(app: &App, root: &str, text: &str, due: &str) -> Res<TodoItem> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let due = due.trim();
    app.db().with(root, |c| -> rusqlite::Result<TodoItem> {
        c.execute(
            "INSERT INTO todos (text, done, source, due, created_at) VALUES (?1, 0, ?2, ?3, strftime('%s','now'))",
            params![text, SOURCE_MANUAL, due],
        )?;
        Ok(TodoItem { id: c.last_insert_rowid(), note_path: String::new(), line: -1, text: text.to_string(), done: false, source: SOURCE_MANUAL.into(), due: due.to_string(), recurrence: String::new(), important: false, urgent: false })
    })
}

/// 确保目标笔记文件在盘上：不存在则按笔记创建惯例落 `# 标题` 头（vault::create 同款），
/// 登记自写盘防 watcher 回环。返回全路径。
fn ensure_note_file(app: &App, root_dir: &Path, rel: &str) -> Res<PathBuf> {
    let full = crate::util::safe_join(root_dir, rel)?;
    if !full.exists() {
        let title = crate::index::title_of(rel, "");
        app.mark_self_write(&full);
        crate::notes::write_atomic(&full, &crate::notes::encode(crate::notes::Style::default(), &format!("# {title}\n\n")))?;
    }
    Ok(full)
}

/// T-142 任务来源契约 v2：AI 会话创建待办 → 物理追加 `- [ ]` 进来源文档并绑定它（即 note 行，
/// 源删则任务删由此自然成立）。`target` 缺省 / 空 = 当日日志（`{journal_folder}/{today}.md`，
/// 无则按笔记创建惯例创建）；指定文档 = 绑定该路径（无目录成分落 pages/，缺 .md 后缀补齐，
/// 不存在则创建）。返回重索引后清单里的该行。
pub fn create_bound(app: &App, root: &str, text: &str, due: &str, target: Option<&str>, config: &crate::settings::AppSettings) -> Res<TodoItem> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let due = due.trim();
    let root_dir = Path::new(root);
    let rel = match target.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => {
            let mut p = t.replace('\\', "/");
            if !p.to_ascii_lowercase().ends_with(".md") {
                p.push_str(".md");
            }
            if !p.contains('/') {
                p = format!("{}/{p}", config.pages_folder);
            }
            p
        }
        None => format!("{}/{}.md", config.journal_folder, today_iso()),
    };
    let full = ensure_note_file(app, root_dir, &rel)?;
    // 追加任务行（行尾 @日期 同 [`extract`] 口径），按读到的风格写回（BOM/CRLF 保真）
    let mut t = crate::notes::read_text(&full)?;
    let line = if due.is_empty() { format!("- [ ] {text}") } else { format!("- [ ] {text} @{due}") };
    if !t.content.is_empty() && !t.content.ends_with('\n') {
        t.content.push('\n');
    }
    t.content.push_str(&line);
    t.content.push('\n');
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, &crate::notes::encode(t.style, &t.content))?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    let found = list(app, root)?
        .into_iter()
        .find(|x| x.source == "note" && x.note_path == rel && x.text == text);
    // 尾部续登记：list 前的索引耗时可能吃满 1s 自写窗口，盖住 watcher 事件到达
    app.mark_self_write(&full);
    found.ok_or_else(|| "任务已写入来源文档但索引未捕获".to_string())
}

/// 独立项（manual / ai 遗留）完成态切换；在盘的笔记勾选项回写走 .md（这里不认）。
/// T-142 源删则任务删：勾选时发现来源文件不在盘上（外部删除 / 路径空或非法）即删行，
/// 不报错（前端即时消失、不打扰）。勾成完成时按 recurrence 推进 due 到下一期
/// （同一条目推进，不新建行；无规则 / 规则非法 / 无 due 不动）
pub fn set_state(app: &App, root: &str, id: i64, done: bool) -> Res<()> {
    let row: Option<(String, String, String, String)> = app.db().with_read(root, |c| {
        c.query_row("SELECT source, note_path, recurrence, due FROM todos WHERE id=?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()
    })?;
    // 完成时推进下一期；取消勾选不动 due
    let next = |recurrence: &str, due: &str| -> String {
        if done { next_due(recurrence, due, &today_iso()).unwrap_or_else(|| due.to_string()) } else { due.to_string() }
    };
    match row {
        Some((source, _, recurrence, due)) if source == SOURCE_AI || source == SOURCE_MANUAL => {
            let due = next(&recurrence, &due);
            app.db().with(root, |c| c.execute("UPDATE todos SET done=?2, due=?3 WHERE id=?1", params![id, done as i64, due])).map(|_| ())
        }
        Some((_, note_path, _, _)) => {
            // safe_join 过非法形状（空串 / 绝对路径 / .. 逃逸 / 点开头条），不在盘上 → 删行
            let on_disk = crate::util::safe_join(Path::new(root), &note_path).map(|p| p.is_file()).unwrap_or(false);
            if on_disk {
                Err("笔记勾选项请在来源笔记里勾选，或从任务清单勾选（会自动回写笔记）".into())
            } else {
                app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1 AND source='note'", [id])).map(|_| ())
            }
        }
        None => Err("任务不存在".into()),
    }
}

/// 编辑落库项（manual / ai 遗留；T-130③：改文本 / 到期 / 重复 / 四象限标记）；笔记勾选项随笔记
/// 维护（在 .md 里改），这里不认。recurrence 语法校验：未知串拒收（防止静默死规则）
pub fn edit(app: &App, root: &str, id: i64, text: &str, due: &str, recurrence: &str, important: bool, urgent: bool) -> Res<()> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let recurrence = recurrence.trim();
    if !recurrence.is_empty() && parse_rule(recurrence).is_none() {
        return Err(format!("重复规则不合法：{recurrence}"));
    }
    let remind = remind.trim();
    if !remind.is_empty() && !is_hm(remind) {
        return Err(format!("提醒时刻不合法：{remind}（两位 HH:MM）"));
    }
    let n = app.db().with(root, |c| {
        c.execute(
            "UPDATE todos SET text=?2, due=?3, recurrence=?4, important=?5, urgent=?6 \
             WHERE id=?1 AND (source='ai' OR source='manual')",
            params![id, text, due.trim(), recurrence, important as i64, urgent as i64],
        )
    })?;
    if n == 0 {
        return Err("任务不存在或不可编辑（笔记勾选项请在来源笔记里改）".into());
    }
    Ok(())
}

/// 删除落库独立项（manual / ai，任务清单行内操作）；笔记项随笔记管理，不在这里删
pub fn delete(app: &App, root: &str, id: i64) -> Res<()> {
    let n = app.db()
        .with(root, |c| c.execute("DELETE FROM todos WHERE id=?1 AND (source='ai' OR source='manual')", [id]))?;
    if n == 0 {
        return Err("任务不存在或不来自独立录入".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn todo_list(handle: tauri::AppHandle, root: String) -> Result<Vec<TodoItem>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| list(app, &root)).await
}

#[tauri::command]
pub async fn todo_create(handle: tauri::AppHandle, root: String, text: String, due: String, source: String, note_path: Option<String>) -> Result<TodoItem, String> {
    state::authorize_root(&handle, &root)?;
    let config = crate::settings::load(&handle).unwrap_or_default();
    state::blocking(handle, move |app| {
        if source == SOURCE_AI {
            // T-142：AI 会话创建绑定来源文档（缺省当日日志）
            create_bound(app, &root, &text, &due, note_path.as_deref(), &config)
        } else {
            create(app, &root, &text, &due)
        }
    })
    .await
}

#[tauri::command]
pub async fn todo_set_state(handle: tauri::AppHandle, root: String, id: i64, done: bool) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| set_state(app, &root, id, done)).await
}

#[tauri::command]
pub async fn todo_delete(handle: tauri::AppHandle, root: String, id: i64) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| delete(app, &root, id)).await
}

#[tauri::command]
pub async fn todo_edit(
    handle: tauri::AppHandle,
    root: String,
    id: i64,
    text: String,
    due: String,
    recurrence: String,
    remind: String,
    important: bool,
    urgent: bool,
) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| edit(app, &root, id, &text, &due, &recurrence, &remind, important, urgent)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_checkboxes_with_boundaries() {
        // extract 吃的是 mask_non_prose 之后的正文（代码块屏蔽见下一个用例）
        let masked = "- [ ] 甲任务\n* [x] 乙任务\n+ [ ] 丙任务\n普通列表 - 不是任务\n- [ ]\n- [ ] 带截止 @2026-12-09\n正文 - [ ] 不在行首不算\n- [ ]  邮箱里 a@2026.com 不误剥\n";
        let items = extract(masked);
        assert_eq!(items.len(), 5, "空文本行不收、非行首不收：{items:?}");
        assert_eq!(items[0], (0, "甲任务".into(), false, "".into()));
        assert_eq!(items[1], (1, "乙任务".into(), true, "".into()));
        assert_eq!(items[2], (2, "丙任务".into(), false, "".into()));
        assert_eq!(items[3], (5, "带截止".into(), false, "2026-12-09".into()), "行尾 @日期 剥成截止");
        let mail = items.iter().find(|(_, t, _, _)| t.contains("a@2026.com"));
        assert!(mail.is_some(), "邮箱误剥保护：{items:?}");
        assert_eq!(extract("- [X] 大写也完成"), vec![(0, "大写也完成".into(), true, "".into())]);
    }

    #[test]
    fn extraction_masks_code_via_indexer_path() {
        // 与索引器同一入口：mask_non_prose 后代码里的勾选行不可见
        let masked = crate::index::mask_non_prose("正文\n```\n- [ ] 代码内任务\n```\n\n- [ ] 真任务\n");
        assert_eq!(extract(&masked), vec![(5, "真任务".into(), false, "".into())]);
    }

    fn seed(app: &App, root: &str, note_path: &str, line: i64, source: &str) -> i64 {
        app.db()
            .with(root, |c| -> rusqlite::Result<i64> {
                c.execute(
                    "INSERT INTO todos (note_path, line, text, done, source, due) VALUES (?1, ?2, '任务', 0, ?3, '')",
                    params![note_path, line, source],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap()
    }

    /// T-142 契约 v2：源删则任务删——来源文件不在盘上（外部删除 / 空路径 / 非法路径）时
    /// set_state 删行且 Ok（前端即时消失，不报错不打扰）；来源在盘上的 note 行仍拒绝
    /// （回写走 .md 语义不变）；ai/manual 落库项状态切换不受影响
    #[test]
    fn source_missing_deletes_row() {
        let dir = crate::util::test_dir("todo-t142-source-gone");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        // 外部删除：盘上无文件 → 勾选即删行
        let gone = seed(&app, &root, "没了.md", 1, "note");
        set_state(&app, &root, gone, true).unwrap();
        assert!(!list(&app, &root).unwrap().iter().any(|t| t.id == gone), "源删则任务删");

        // 空路径 note 行（陈旧/损坏）：同样删行
        let stale = seed(&app, &root, "", 0, "note");
        set_state(&app, &root, stale, false).unwrap();
        assert!(!list(&app, &root).unwrap().iter().any(|t| t.id == stale), "空路径删行");

        // 非法路径（.. 逃逸）同样删行
        let bad = seed(&app, &root, "../逃逸.md", 2, "note");
        set_state(&app, &root, bad, true).unwrap();
        assert!(!list(&app, &root).unwrap().iter().any(|t| t.id == bad), "非法路径删行");

        // 来源在盘上的 note 行仍拒绝——回写走 .md 的语义不变
        std::fs::write(dir.join("活着.md"), "# 活着\n\n- [ ] 现存任务\n").unwrap();
        let live = seed(&app, &root, "活着.md", 3, "note");
        let err = set_state(&app, &root, live, true).unwrap_err();
        assert!(err.contains("笔记勾选项"), "来源在盘上仍拒绝：{err}");
        assert!(list(&app, &root).unwrap().iter().any(|t| t.id == live), "来源在盘上的行保留");

        // ai / manual：状态切换不变
        let ai = seed(&app, &root, "", -1, "ai");
        let manual = seed(&app, &root, "", -1, "manual");
        set_state(&app, &root, ai, true).unwrap();
        set_state(&app, &root, manual, true).unwrap();
        let rows = list(&app, &root).unwrap();
        for id in [ai, manual] {
            assert!(rows.iter().find(|t| t.id == id).unwrap().done, "落库项仅状态");
        }
    }

    /// T-142：AI 创建默认物理追加进当日日志并绑定该日志（note 行，@日期 剥成截止）；
    /// 指定文档绑定指定文档（裸标题落 pages/、缺 .md 补齐、不存在则按笔记创建惯例创建）
    #[test]
    fn ai_create_binds_journal_and_target_doc() {
        let dir = crate::util::test_dir("todo-t142-ai-bind");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();

        // 默认：当日日志文件出现 `- [ ]` 行，任务绑定该日志
        let t = create_bound(&app, &root, "买牛奶", "2026-12-20", None, &config).unwrap();
        let journal = format!("journal/{}.md", today_iso());
        let content = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(content.contains("- [ ] 买牛奶 @2026-12-20"), "日志有任务行：{content}");
        assert_eq!((t.source.as_str(), t.note_path.as_str()), ("note", journal.as_str()), "任务绑定当日日志");
        assert_eq!(t.due, "2026-12-20", "@日期 剥成截止");

        // 再建一条（日志已在）：追加不重建
        let t2 = create_bound(&app, &root, "写周报", "", None, &config).unwrap();
        assert_eq!(t2.note_path, journal, "第二条同样落当日日志");
        let content = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(content.contains("- [ ] 买牛奶") && content.contains("- [ ] 写周报"), "两条都在日志里：{content}");

        // 指定文档：存在即追加绑定
        std::fs::create_dir_all(dir.join("项目")).unwrap();
        std::fs::write(dir.join("项目/计划.md"), "# 计划\n\n").unwrap();
        let t3 = create_bound(&app, &root, "评审", "", Some("项目/计划.md"), &config).unwrap();
        assert_eq!(t3.note_path, "项目/计划.md", "绑定指定文档");
        assert!(std::fs::read_to_string(dir.join("项目/计划.md")).unwrap().contains("- [ ] 评审"));

        // 指定文档不存在：裸标题落 pages/，带目录路径原样落（均按笔记创建惯例补 `# 标题` 头）
        let t4 = create_bound(&app, &root, "新文档任务", "", Some("会议纪要"), &config).unwrap();
        assert_eq!(t4.note_path, "pages/会议纪要.md", "裸标题落 pages/");
        assert!(dir.join("pages/会议纪要.md").exists(), "不存在则创建");
        let t5 = create_bound(&app, &root, "带路径任务", "", Some("notes/子/目标"), &config).unwrap();
        assert_eq!(t5.note_path, "notes/子/目标.md", "带目录路径原样落");
        assert!(dir.join("notes/子/目标.md").exists());

        // 空 text 拒收
        assert!(create_bound(&app, &root, "  ", "", None, &config).is_err());
    }

    /// W4Fix5 回归（UIUX R3-4）：编辑器增量保存（notes::save → index::index_paths → upsert →
    /// rewrite_note，与全量扫描同一提取函数）含 `- [ ]` 的笔记后，todos 必须有 source='note' 行；
    /// 首建（INSERT）与再存（UPDATE）两个分支都要落库——此前增量保存 0 行、全量扫描才有行
    #[test]
    fn incremental_save_lands_note_todos() {
        let dir = crate::util::test_dir("todo-incremental-save");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let save = |content: &str| crate::notes::save(&app, &root, "笔记.md", content, None, None).unwrap();
        save("# 笔记\n\n- [ ] 买牛奶 @2026-12-20\n- [x] 已办\n");
        let rows = list(&app, &root).unwrap();
        assert_eq!(rows.len(), 2, "首次保存（INSERT 分支）勾选行落库：{rows:?}");
        assert!(rows.iter().any(|t| t.source == "note" && t.note_path == "笔记.md" && t.text == "买牛奶" && t.due == "2026-12-20" && !t.done));
        assert!(rows.iter().any(|t| t.done));

        save("# 笔记\n\n- [ ] 买牛奶 @2026-12-20\n- [x] 已办\n- [ ] 新增任务\n");
        let rows = list(&app, &root).unwrap();
        assert_eq!(rows.len(), 3, "再存（UPDATE 分支）整行重写：{rows:?}");
        assert!(rows.iter().any(|t| t.text == "新增任务"), "增量补进的勾选行在清单");
    }

    /// T-130③ 迁移：新库直接带 recurrence / important / urgent 三列，默认 = 不重复 / 不标旗；
    /// edit 写入后 list 原样带回（往返契约）
    #[test]
    fn migration_adds_recurrence_and_flag_columns() {
        let dir = crate::util::test_dir("todo-w4-migration");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let t = create(&app, &root, "迁移探针", "2026-12-20").unwrap();
        assert_eq!((t.recurrence.as_str(), t.important, t.urgent), ("", false, false), "默认值：不重复 / 不标旗");
        let (rec, imp, urg): (String, i64, i64) = app
            .db()
            .with_read(&root, |c| {
                c.query_row("SELECT recurrence, important, urgent FROM todos WHERE id=?1", [t.id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
            })
            .unwrap();
        assert_eq!((rec.as_str(), imp, urg), ("", 0, 0), "迁移落库三列存在且默认 0/空");
        edit(&app, &root, t.id, "迁移探针", "2026-12-21", "weekly:1,3", true, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        assert_eq!((row.due.as_str(), row.recurrence.as_str(), row.important, row.urgent), ("2026-12-21", "weekly:1,3", true, false));
    }

    /// T-130③ 重复推进纯规则 + 到期过滤：逾期 due 一律从 today 之后的下一个匹配日推
    /// （不落回过去）；未逾期从 due 严格后推；空/非法规则与非法日期 = None
    #[test]
    fn next_due_rules_filter_past_due() {
        // 到期过滤：逾期任务的下一期不落回过去（2026-12-16 = 周三）
        assert_eq!(next_due("daily", "2020-01-01", "2026-12-16"), Some("2026-12-17".into()));
        // 未逾期：从 due 严格后推；due == today 完成 → 明天
        assert_eq!(next_due("daily", "2026-12-20", "2026-12-16"), Some("2026-12-21".into()));
        assert_eq!(next_due("daily", "2026-12-16", "2026-12-16"), Some("2026-12-17".into()));
        // 工作日：周五完成 → 跳过周末到下周一
        assert_eq!(next_due("weekdays", "2026-12-18", "2026-12-16"), Some("2026-12-21".into()));
        // 每周选星期（周一/周三）：周三完成 → 下一个命中是下周一；仅周三 → 下周三
        assert_eq!(next_due("weekly:1,3", "2026-12-16", "2026-12-16"), Some("2026-12-21".into()));
        assert_eq!(next_due("weekly:3", "2026-12-16", "2026-12-16"), Some("2026-12-23".into()));
        // 自定义间隔 N 天（同样从 max(due, today) 起）
        assert_eq!(next_due("custom:3", "2026-12-16", "2026-12-16"), Some("2026-12-19".into()));
        assert_eq!(next_due("custom:3", "2020-01-01", "2026-12-16"), Some("2026-12-19".into()));
        // 空规则 / 非法规则 / 非法日期
        assert_eq!(next_due("", "2026-12-16", "2026-12-16"), None);
        assert_eq!(next_due("nonsense", "2026-12-16", "2026-12-16"), None);
        assert_eq!(next_due("weekly:0", "2026-12-16", "2026-12-16"), None, "星期越界");
        assert_eq!(next_due("weekly:", "2026-12-16", "2026-12-16"), None, "空星期集");
        assert_eq!(next_due("custom:0", "2026-12-16", "2026-12-16"), None, "间隔须 ≥1");
        assert_eq!(next_due("daily", "2026-1-1", "2026-12-16"), None, "非 ISO 形状");
    }

    /// T-130③ 推进 wiring：set_state 勾成完成时按规则推进 due（manual 落库项），
    /// 取消勾选与无规则行不动 due
    #[test]
    fn completing_recurring_todo_advances_due() {
        let dir = crate::util::test_dir("todo-w4-advance");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        // manual：逾期 daily 任务，完成后 due 推到 today 之后（到期过滤走同一条路）
        let t = create(&app, &root, "每日站会", "2020-01-01").unwrap();
        edit(&app, &root, t.id, "每日站会", "2020-01-01", "daily", false, false).unwrap();
        let today = today_iso();
        set_state(&app, &root, t.id, true).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        let expected = next_due("daily", "2020-01-01", &today).unwrap();
        assert!(row.done && row.due == expected && row.due > today, "完成推进下一期：{}", row.due);
        // 取消勾选不推进
        set_state(&app, &root, t.id, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        assert!(!row.done && row.due == expected, "取消勾选不动 due：{}", row.due);

        // 无规则：完成不推进 due
        let plain = create(&app, &root, "一次性任务", "2026-12-01").unwrap();
        set_state(&app, &root, plain.id, true).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == plain.id).unwrap();
        assert!(row.done && row.due == "2026-12-01", "无规则不推进：{row:?}");

        // ai 落库项（遗留独立项）同样推进：edit 落规则 → 完成 → 取消勾选不动
        let t = seed(&app, &root, "", -1, "ai");
        let today = today_iso();
        edit(&app, &root, t, "每日复盘", &today, "weekdays", false, false).unwrap();
        set_state(&app, &root, t, true).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t).unwrap();
        assert!(row.done && row.due > today, "落库项完成推进：{}", row.due);
        set_state(&app, &root, t, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t).unwrap();
        assert!(!row.done && row.due > today, "取消勾选不动 due：{}", row.due);
    }

    /// T-130③/T-142 编辑归属：manual（与 ai 遗留独立项）可编辑全字段；note 行一律拒绝
    /// （随 .md 维护，孤儿语义已退役）；空文本与未知重复规则拒收
    #[test]
    fn edits_hit_falling_back_rows_only() {
        let dir = crate::util::test_dir("todo-w4-edit");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        let manual = seed(&app, &root, "", -1, "manual");
        edit(&app, &root, manual, "改过的任务", "2026-12-25", "custom:2", false, true).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == manual).unwrap();
        assert_eq!((row.text.as_str(), row.due.as_str(), row.recurrence.as_str(), row.important, row.urgent), ("改过的任务", "2026-12-25", "custom:2", false, true));

        // 未孤儿化 note 行：编辑拒绝、内容原样
        let live = seed(&app, &root, "活着.md", 3, "note");
        let err = edit(&app, &root, live, "试图改", "", "", false, false).unwrap_err();
        assert!(err.contains("笔记勾选项"), "未孤儿化仍拒绝：{err}");
        assert_eq!(list(&app, &root).unwrap().into_iter().find(|x| x.id == live).unwrap().text, "任务");

        // 来源已删的 note 行（T-142 下为悬空行）：编辑同样拒绝（删行走 set_state / forget / V31 收敛）
        let gone = seed(&app, &root, "没了.md", 1, "note");
        let err = edit(&app, &root, gone, "试图改悬空行", "", "", false, false).unwrap_err();
        assert!(err.contains("不可编辑"), "悬空 note 行拒绝编辑：{err}");

        // 拒收：空文本 / 未知规则
        assert!(edit(&app, &root, manual, "   ", "", "", false, false).is_err(), "空文本拒收");
        let err = edit(&app, &root, manual, "x", "", "everyday", false, false).unwrap_err();
        assert!(err.contains("重复规则不合法"), "未知规则拒收：{err}");

        // 不存在的 id
        assert!(edit(&app, &root, 999_999, "x", "", "", false, false).is_err());
    }
}
