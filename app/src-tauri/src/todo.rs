//! 任务清单（PRD `docs/prd/2026-12-08-工作模式重构-PRD.md` §0.6 / V19）：库内待办聚合。
//! 来源两路：笔记勾选行（source='note'，索引器随该笔记整行重写，`- [ ]`/`- [x]` 提取）与
//! AI 会话创建 / 手动新建（source='ai'，落库即独立存在）。勾选完成回写：笔记项由前端经
//! saveNote 哈希链改写 .md（重索引后本表自动跟上），AI 项走 [`todo_set_state`]；
//! 来源失效的孤儿行（T-128：路径空/形状非法、来源文件已删除）同样走 [`todo_set_state`] 仅切状态。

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
    /// 来源笔记的库内相对路径；AI 创建项为空串
    pub note_path: String,
    /// 来源笔记里的行号（0 起）；AI 创建项为 -1
    pub line: i64,
    pub text: String,
    pub done: bool,
    /// `note` / `ai` / `manual`（manual = 任务清单手动新建）
    pub source: String,
    /// 截止日 yyyy-mm-dd；无为空串
    pub due: String,
    /// 来源失效（路径空/形状非法、来源文件已删除）：勾选不再回写 .md，仅落库切状态（T-128）
    pub orphan: bool,
    /// 重复规则（V30）：'' 不重复 / `daily` / `weekdays` / `weekly:1,3` / `custom:N`。
    /// 仅落库项（ai/manual）与孤儿行维护——笔记行随 .md 重索引整行重写，恒默认值
    pub recurrence: String,
    /// 四象限「重要」标记（仅落库项 / 孤儿行）
    pub important: bool,
    /// 四象限「紧急」标记（仅落库项 / 孤儿行）
    pub urgent: bool,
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

/// 索引器助手：整行重写某笔记的待办（只动 source='note'，AI 创建项不受影响）；
/// orphan 标记随整行重写清零（INSERT 不带该列 = 默认 0，文件回来了就恢复回写）
pub fn rewrite_note(conn: &Connection, note_path: &str, items: &[(i64, String, bool, String)]) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path])?;
    for (line, text, done, due) in items {
        conn.execute(
            "INSERT INTO todos (note_path, line, text, done, source, due) VALUES (?1, ?2, ?3, ?4, 'note', ?5)",
            params![note_path, line, text, *done as i64, due],
        )?;
    }
    Ok(())
}

/// 删除一个笔记（或目录前缀下所有笔记）的待办：**仅应用内删除**（trash / permanent，明确意图）
/// 随主人清理。外部删除（watcher stale / 幽灵对账）不清——note 待办保留为孤儿候选，
/// 勾选走 [`set_state`] 孤儿分支（AC8：删源后清单仍在、仅更新状态不报错）
pub fn forget(conn: &Connection, note_path: &str, is_dir: bool) -> rusqlite::Result<()> {
    if !is_dir {
        return conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path]).map(|_| ());
    }
    let prefix = format!("{note_path}/");
    conn.execute("DELETE FROM todos WHERE source='note' AND substr(note_path, 1, length(?1)) = ?1", [&prefix]).map(|_| ())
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
        orphan: r.get::<_, i64>(7)? != 0,
        recurrence: r.get(8)?,
        important: r.get::<_, i64>(9)? != 0,
        urgent: r.get::<_, i64>(10)? != 0,
    })
}

/// 全库待办清单（任务清单模式）：未完成在前、旧者先办；同状态内按录入顺序
pub fn list(app: &App, root: &str) -> Res<Vec<TodoItem>> {
    app.db().with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, note_path, line, text, done, source, due, orphan, recurrence, important, urgent FROM todos \
             ORDER BY done ASC, id ASC",
        )?;
        stmt.query_map([], row)?.collect()
    })
}

/// 新建待办（source = 'manual' 任务清单手动新建 / 'ai' AI 会话创建；都是落库独立项）
pub fn create(app: &App, root: &str, text: &str, due: &str, source: &str) -> Res<TodoItem> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let source = match source {
        SOURCE_AI => SOURCE_AI,
        SOURCE_MANUAL => SOURCE_MANUAL,
        _ => SOURCE_MANUAL,
    };
    let due = due.trim();
    app.db().with(root, |c| -> rusqlite::Result<TodoItem> {
        c.execute(
            "INSERT INTO todos (text, done, source, due, created_at) VALUES (?1, 0, ?2, ?3, strftime('%s','now'))",
            params![text, source, due],
        )?;
        Ok(TodoItem { id: c.last_insert_rowid(), note_path: String::new(), line: -1, text: text.to_string(), done: false, source: source.into(), due: due.to_string(), orphan: false, recurrence: String::new(), important: false, urgent: false })
    })
}

/// 落库独立项（manual / ai）与已孤儿化笔记行的完成态切换；未孤儿化的笔记勾选项的回写走 .md
/// （这里不认）。`mark_orphan`：前端发现来源失效（路径空/形状非法、来源文件已删除）时首次落孤儿标记。
/// 勾成完成时按 recurrence 推进 due 到下一期（同一条目推进，不新建行；无规则 / 规则非法 / 无 due 不动）
pub fn set_state(app: &App, root: &str, id: i64, done: bool, mark_orphan: bool) -> Res<()> {
    let row: Option<(String, bool, String, String)> = app.db().with_read(root, |c| {
        c.query_row("SELECT source, orphan, recurrence, due FROM todos WHERE id=?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?))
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
        Some((source, orphan, recurrence, due)) if source == "note" && (orphan || mark_orphan) => {
            let due = next(&recurrence, &due);
            app.db().with(root, |c| c.execute("UPDATE todos SET done=?2, orphan=1, due=?3 WHERE id=?1", params![id, done as i64, due])).map(|_| ())
        }
        Some(_) => Err("笔记勾选项请在来源笔记里勾选，或从任务清单勾选（会自动回写笔记）".into()),
        None => Err("任务不存在".into()),
    }
}

/// 编辑落库项 / 孤儿行（T-130③：改文本 / 到期 / 重复 / 四象限标记）；未孤儿化的笔记勾选项随笔记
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
    let n = app.db().with(root, |c| {
        c.execute(
            "UPDATE todos SET text=?2, due=?3, recurrence=?4, important=?5, urgent=?6 \
             WHERE id=?1 AND (source='ai' OR source='manual' OR (source='note' AND orphan=1))",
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
pub async fn todo_create(handle: tauri::AppHandle, root: String, text: String, due: String, source: String) -> Result<TodoItem, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| create(app, &root, &text, &due, &source)).await
}

#[tauri::command]
pub async fn todo_set_state(handle: tauri::AppHandle, root: String, id: i64, done: bool, orphan: Option<bool>) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| set_state(app, &root, id, done, orphan.unwrap_or(false))).await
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
    important: bool,
    urgent: bool,
) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| edit(app, &root, id, &text, &due, &recurrence, important, urgent)).await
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

    /// T-128 任务回写契约：空路径/文件已删的 note 行 → 孤儿标记 + 仅状态（mark_orphan 落标记后
    /// 不带标记也直接勾选成功）；未孤儿化 note 行仍拒绝（行不匹配语义不变）；ai/manual 不受孤儿参数影响
    #[test]
    fn orphan_contract_state_writeback() {
        let dir = crate::util::test_dir("todo-orphan-contract");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        // 空路径 note 行（陈旧/损坏）：前端读盘守卫命中后 mark_orphan → 落孤儿标记 + 仅更新状态
        let stale = seed(&app, &root, "", 0, "note");
        set_state(&app, &root, stale, true, true).unwrap();
        let rows = list(&app, &root).unwrap();
        let row = rows.iter().find(|t| t.id == stale).unwrap();
        assert!(row.done && row.orphan, "空路径 note 行孤儿化 + 状态落库：{row:?}");

        // 未孤儿化的 note 行（文件在，只是行可能变了）仍拒绝——回写走 .md 的语义不变
        let live = seed(&app, &root, "活着.md", 3, "note");
        let err = set_state(&app, &root, live, true, false).unwrap_err();
        assert!(err.contains("笔记勾选项"), "未孤儿化仍拒绝：{err}");
        assert!(!list(&app, &root).unwrap().iter().find(|t| t.id == live).unwrap().done);

        // 来源文件已删除：首次 mark_orphan 落标记，之后不带标记直接勾选成功（孤儿行回写可达）
        let gone = seed(&app, &root, "没了.md", 1, "note");
        set_state(&app, &root, gone, true, true).unwrap();
        set_state(&app, &root, gone, false, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|t| t.id == gone).unwrap();
        assert!(!row.done && row.orphan, "已孤儿行后续勾选走落库：{row:?}");

        // ai / manual：状态切换不变，孤儿参数不落（落库项没有来源概念）
        let ai = seed(&app, &root, "", -1, "ai");
        let manual = seed(&app, &root, "", -1, "manual");
        set_state(&app, &root, ai, true, true).unwrap();
        set_state(&app, &root, manual, true, false).unwrap();
        let rows = list(&app, &root).unwrap();
        for id in [ai, manual] {
            let row = rows.iter().find(|t| t.id == id).unwrap();
            assert!(row.done && !row.orphan, "落库项仅状态：{row:?}");
        }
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
        let t = create(&app, &root, "迁移探针", "2026-12-20", SOURCE_MANUAL).unwrap();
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

    /// T-130③ 推进 wiring：set_state 勾成完成时按规则推进 due（manual / 孤儿 note 行两分支），
    /// 取消勾选与无规则行不动 due
    #[test]
    fn completing_recurring_todo_advances_due() {
        let dir = crate::util::test_dir("todo-w4-advance");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        // manual：逾期 daily 任务，完成后 due 推到 today 之后（到期过滤走同一条路）
        let t = create(&app, &root, "每日站会", "2020-01-01", SOURCE_MANUAL).unwrap();
        edit(&app, &root, t.id, "每日站会", "2020-01-01", "daily", false, false).unwrap();
        let today = today_iso();
        set_state(&app, &root, t.id, true, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        let expected = next_due("daily", "2020-01-01", &today).unwrap();
        assert!(row.done && row.due == expected && row.due > today, "完成推进下一期：{}", row.due);
        // 取消勾选不推进
        set_state(&app, &root, t.id, false, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        assert!(!row.done && row.due == expected, "取消勾选不动 due：{}", row.due);

        // 无规则：完成不推进 due
        let plain = create(&app, &root, "一次性任务", "2026-12-01", SOURCE_MANUAL).unwrap();
        set_state(&app, &root, plain.id, true, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == plain.id).unwrap();
        assert!(row.done && row.due == "2026-12-01", "无规则不推进：{row:?}");

        // 孤儿 note 行同样推进：先孤儿化 → edit 落规则 → 再完成
        let gone = seed(&app, &root, "没了.md", 1, "note");
        set_state(&app, &root, gone, true, true).unwrap();
        let today = today_iso();
        edit(&app, &root, gone, "每日复盘", &today, "weekdays", false, false).unwrap();
        set_state(&app, &root, gone, false, false).unwrap();
        set_state(&app, &root, gone, true, false).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == gone).unwrap();
        assert!(row.done && row.due > today && row.orphan, "孤儿行完成推进：{}", row.due);
    }

    /// T-130③ 编辑归属：manual / ai / 孤儿 note 行可编辑全字段；未孤儿化 note 行拒绝；
    /// 空文本与未知重复规则拒收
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

        // 孤儿 note 行：可编辑
        let gone = seed(&app, &root, "没了.md", 1, "note");
        set_state(&app, &root, gone, true, true).unwrap();
        edit(&app, &root, gone, "孤儿也改", "2026-12-30", "weekly:5", true, true).unwrap();
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == gone).unwrap();
        assert_eq!((row.text.as_str(), row.recurrence.as_str(), row.important, row.urgent), ("孤儿也改", "weekly:5", true, true));

        // 拒收：空文本 / 未知规则
        assert!(edit(&app, &root, manual, "   ", "", "", false, false).is_err(), "空文本拒收");
        let err = edit(&app, &root, manual, "x", "", "everyday", false, false).unwrap_err();
        assert!(err.contains("重复规则不合法"), "未知规则拒收：{err}");

        // 不存在的 id
        assert!(edit(&app, &root, 999_999, "x", "", "", false, false).is_err());
    }
}
