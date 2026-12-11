//! 任务清单（PRD `docs/prd/2026-12-08-工作模式重构-PRD.md` §0.6 / V19）：库内待办聚合。
//! 来源两路：笔记勾选行（source='note'，索引器随该笔记整行重写，`- [ ]`/`- [x]` 提取）与
//! AI 会话创建 / 手动新建（source='ai'，落库即独立存在）。勾选完成回写：笔记项由前端经
//! saveNote 哈希链改写 .md（重索引后本表自动跟上），AI 项走 [`todo_set_state`]。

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
    /// `note` / `ai`
    pub source: String,
    /// 截止日 yyyy-mm-dd；无为空串
    pub due: String,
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

/// 索引器助手：整行重写某笔记的待办（只动 source='note'，AI 创建项不受影响）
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

/// 删除一个笔记（或目录前缀下所有笔记）的待办：笔记删除 / 移出库时随主人清理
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
    })
}

/// 全库待办清单（任务清单模式）：未完成在前、旧者先办；同状态内按录入顺序
pub fn list(app: &App, root: &str) -> Res<Vec<TodoItem>> {
    app.db().with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, note_path, line, text, done, source, due FROM todos \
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
        Ok(TodoItem { id: c.last_insert_rowid(), note_path: String::new(), line: -1, text: text.to_string(), done: false, source: source.into(), due: due.to_string() })
    })
}

/// 落库独立项（manual / ai）的完成态切换；笔记勾选项的回写走 .md（这里不认 source='note'）
pub fn set_state(app: &App, root: &str, id: i64, done: bool) -> Res<()> {
    let source: Option<String> = app.db().with_read(root, |c| {
        c.query_row("SELECT source FROM todos WHERE id=?1", [id], |r| r.get::<_, String>(0)).optional()
    })?;
    match source.as_deref() {
        Some(SOURCE_AI) | Some(SOURCE_MANUAL) => {
            app.db().with(root, |c| c.execute("UPDATE todos SET done=?2 WHERE id=?1", params![id, done as i64])).map(|_| ())
        }
        Some(_) => Err("笔记勾选项请在来源笔记里勾选，或从任务清单勾选（会自动回写笔记）".into()),
        None => Err("任务不存在".into()),
    }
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
pub async fn todo_set_state(handle: tauri::AppHandle, root: String, id: i64, done: bool) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| set_state(app, &root, id, done)).await
}

#[tauri::command]
pub async fn todo_delete(handle: tauri::AppHandle, root: String, id: i64) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| delete(app, &root, id)).await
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
}
