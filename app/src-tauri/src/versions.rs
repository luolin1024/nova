//! 历史版本：手动 / 自动快照、时间线、恢复。内容存在索引库的 `versions` 表，按笔记路径归档。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use ts_rs::TS;

use crate::db::Db;
use crate::notes;
use crate::state::{self, App};
use crate::util::{now_secs, safe_join, Res};

/// 覆盖写盘前自动存的快照
pub const AUTO_KIND: &str = "自动";
/// 删除前为内容存的快照（F4：删除笔记前自动快照，删除后仍可在恢复时取回删除前的内容）
pub const DELETE_KIND: &str = "删除前";
/// 恢复前为当前内容存的快照
const BEFORE_RESTORE: &str = "恢复前";
/// 与最近一条快照相差超过这么多字节，才另存一条自动快照
const AUTO_CHANGED_BYTES: usize = 32;
/// ……或者距最近一条快照超过这么多秒
const AUTO_INTERVAL_SECS: i64 = 300;
/// 每篇保留的版本数
const KEEP: i64 = 200;

#[derive(TS, Serialize)]
pub struct VersionInfo {
    pub id: i64,
    pub kind: String,
    pub created_at: i64,
    pub chars: usize,
}

/// 最近一条快照
pub struct Latest {
    pub content: String,
    pub created_at: i64,
}

/// 两段文本的差异字节数（近似）：去掉公共前后缀后剩余长度之和
pub fn changed_bytes(a: &[u8], b: &[u8]) -> usize {
    let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..].iter().rev().zip(b[prefix..].iter().rev()).take_while(|(x, y)| x == y).count();
    a.len() + b.len() - 2 * (prefix + suffix)
}

/// 覆盖写盘前是否另存一条自动快照：还没有快照时存；否则内容要不同，且
/// 与最近一条快照相差超过阈值，或最近一条距今超过间隔
pub fn should_auto_snapshot(latest: Option<&Latest>, disk: &str, now: i64) -> bool {
    let Some(latest) = latest else { return true };
    latest.content != disk
        && (changed_bytes(latest.content.as_bytes(), disk.as_bytes()) > AUTO_CHANGED_BYTES
            || now - latest.created_at > AUTO_INTERVAL_SECS)
}

fn latest(conn: &Connection, path: &str) -> rusqlite::Result<Option<Latest>> {
    conn.query_row(
        "SELECT content, created_at FROM versions WHERE note_path=?1 ORDER BY id DESC LIMIT 1",
        [path],
        |r| Ok(Latest { content: r.get(0)?, created_at: r.get(1)? }),
    )
    .optional()
}

/// 存一条版本；与最近一条内容相同则跳过；每篇只保留最近 `KEEP` 条
pub fn push_version(conn: &Connection, path: &str, content: &str, kind: &str) -> rusqlite::Result<()> {
    if latest(conn, path)?.is_some_and(|l| l.content == content) {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO versions (note_path, content, kind, created_at) VALUES (?1,?2,?3,?4)",
        params![path, content, kind, now_secs()],
    )?;
    conn.execute(
        "DELETE FROM versions WHERE note_path=?1 AND id NOT IN (SELECT id FROM versions WHERE note_path=?1 ORDER BY id DESC LIMIT ?2)",
        params![path, KEEP],
    )?;
    Ok(())
}

/// 覆盖写盘前：按阈值把磁盘现状存为「自动」快照
pub fn auto_snapshot(conn: &Connection, path: &str, disk: &str) -> rusqlite::Result<()> {
    let last = latest(conn, path)?;
    if should_auto_snapshot(last.as_ref(), disk, now_secs()) {
        push_version(conn, path, disk, AUTO_KIND)?;
    }
    Ok(())
}

/// 改名 / 移动（versions 表的主人，S1）：历史版本跟着笔记走。vault::rename 在同一个事务里调用。
pub fn rename_document(conn: &Connection, old: &str, new: &str) -> rusqlite::Result<()> {
    conn.execute("UPDATE versions SET note_path=?1 WHERE note_path=?2", params![new, old])?;
    Ok(())
}

/// 整目录改名：前缀替换
pub fn rename_tree(conn: &Connection, old_prefix: &str, new_prefix: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE versions SET note_path = ?1 || substr(note_path, length(?2) + 1) WHERE substr(note_path, 1, length(?2)) = ?2",
        params![new_prefix, old_prefix],
    )?;
    Ok(())
}

/// 手动「创建版本」：把磁盘现状存为指定类型
pub fn create(db: &Db, root: &str, path: &str, kind: &str) -> Res<()> {
    let text = notes::read_text(&safe_join(Path::new(root), path)?)?;
    db.with(root, |c| push_version(c, path, &text.content, kind))
}

pub fn list(db: &Db, root: &str, path: &str) -> Res<Vec<VersionInfo>> {
    db.with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, kind, created_at, length(content) FROM versions WHERE note_path=?1 ORDER BY id DESC",
        )?;
        let rows = stmt.query_map([path], |r| {
            Ok(VersionInfo { id: r.get(0)?, kind: r.get(1)?, created_at: r.get(2)?, chars: r.get::<_, i64>(3)? as usize })
        })?;
        rows.collect()
    })
}

/// 读一条版本内容。归属校验（S19①）：版本必须属于 `path`，拿别的笔记的 id 一律「版本不存在」，
/// 防止跨笔记读/恢复版本（前端目前总传对，接口层补上这道校验）
pub fn read(db: &Db, root: &str, path: &str, id: i64) -> Res<String> {
    db.with_read(root, |c| {
        c.query_row("SELECT content FROM versions WHERE id=?1 AND note_path=?2", params![id, path], |r| r.get(0)).optional()
    })?
    .ok_or_else(|| format!("版本不存在：{id}"))
}

/// 恢复：当前内容先存一条「恢复前」，再原子写回，并重建该文件的索引
pub fn restore(app: &App, root: &str, path: &str, id: i64) -> Res<()> {
    let content = read(app.db(), root, path, id)?;
    notes::save(app, root, path, &content, None, Some(BEFORE_RESTORE))?;
    Ok(())
}

#[tauri::command]
pub async fn create_version(handle: tauri::AppHandle, root: String, path: String, kind: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| create(app.db(), &root, &path, &kind)).await
}

#[tauri::command]
pub async fn list_versions(handle: tauri::AppHandle, root: String, path: String) -> Result<Vec<VersionInfo>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| list(app.db(), &root, &path)).await
}

#[tauri::command]
pub async fn read_version(handle: tauri::AppHandle, root: String, path: String, id: i64) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| read(app.db(), &root, &path, id)).await
}

#[tauri::command]
pub async fn restore_version(handle: tauri::AppHandle, root: String, path: String, id: i64) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| restore(app, &root, &path, id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    #[test]
    fn changed_bytes_measures_the_differing_region() {
        assert_eq!(changed_bytes(b"abc", b"abc"), 0);
        assert_eq!(changed_bytes(b"abcd", b"ab"), 2);
        assert_eq!(changed_bytes(b"abc", b"xbc"), 2, "等长替换也算差异");
        assert_eq!(changed_bytes(b"", "中".as_bytes()), 3);
    }

    #[test]
    fn auto_snapshot_thresholds() {
        let now = 1000;
        assert!(should_auto_snapshot(None, "disk", now), "还没有快照时存一条");

        let latest = Latest { content: "a".repeat(100), created_at: now };
        assert!(!should_auto_snapshot(Some(&latest), &latest.content, now + 1000), "内容没变不存");
        assert!(!should_auto_snapshot(Some(&latest), &format!("{}b", "a".repeat(100)), now), "只差 1 字节不存");
        assert!(!should_auto_snapshot(Some(&latest), &format!("{}{}", "a".repeat(100), "b".repeat(32)), now), "正好 32 字节不存");
        assert!(should_auto_snapshot(Some(&latest), &format!("{}{}", "a".repeat(100), "b".repeat(33)), now), "超过 32 字节存");
        assert!(!should_auto_snapshot(Some(&latest), &format!("{}b", "a".repeat(100)), now + AUTO_INTERVAL_SECS), "满 5 分钟不存");
        assert!(should_auto_snapshot(Some(&latest), &format!("{}b", "a".repeat(100)), now + AUTO_INTERVAL_SECS + 1), "超过 5 分钟存");
    }

    #[test]
    fn keeps_latest_200_and_skips_duplicates() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init(&conn).unwrap();
        push_version(&conn, "a.md", "same", "手动").unwrap();
        push_version(&conn, "a.md", "same", "手动").unwrap();
        assert_eq!(latest(&conn, "a").map(|l| l.is_none()), Ok(true));
        for i in 0..KEEP + 5 {
            push_version(&conn, "a.md", &format!("v{i}"), if i % 2 == 0 { "自动" } else { "手动" }).unwrap();
        }
        let (count, newest): (i64, String) = conn
            .query_row("SELECT COUNT(*), (SELECT content FROM versions ORDER BY id DESC LIMIT 1) FROM versions", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!((count, newest.as_str()), (KEEP, "v204"));
    }

    #[test]
    fn restore_saves_current_content_first_and_auto_snapshots_follow_thresholds() {
        let dir = test_dir("versions");
        let root = dir.to_string_lossy().into_owned();
        let file = dir.join("a.md");
        let app = App::new();
        let kinds = || list(app.db(), &root, "a.md").unwrap().into_iter().map(|v| v.kind).collect::<Vec<_>>();

        fs::write(&file, "first\n").unwrap();
        notes::save(&app, &root, "a.md", "second\n", None, Some(AUTO_KIND)).unwrap();
        // 这次要覆盖的磁盘内容与最近一条快照只差十来个字节、且不到 5 分钟：不另存
        let big = format!("{}\n", "x".repeat(40));
        notes::save(&app, &root, "a.md", &big, None, Some(AUTO_KIND)).unwrap();
        assert_eq!(kinds(), ["自动"], "小改动不另存自动快照");
        // 磁盘内容与最近一条快照相差超过 32 字节：覆盖前先存下来
        notes::save(&app, &root, "a.md", "fourth\n", None, Some(AUTO_KIND)).unwrap();
        assert_eq!(kinds(), ["自动", "自动"], "超过阈值才另存");

        let first_id = list(app.db(), &root, "a.md").unwrap().last().unwrap().id;
        restore(&app, &root, "a.md", first_id).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "first\n");
        assert_eq!(kinds(), ["恢复前", "自动", "自动"]);

        let gone = read(app.db(), &root, "a.md", 9999);
        assert!(gone.is_err());
    }

    /// S19①：版本按笔记路径归属，拿别的笔记的 id 读/恢复都要落空（防跨笔记读版本）
    #[test]
    fn read_and_restore_reject_versions_from_other_notes() {
        let dir = test_dir("versions-ownership");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        fs::write(dir.join("a.md"), "a\n").unwrap();
        fs::write(dir.join("b.md"), "b\n").unwrap();
        notes::save(&app, &root, "a.md", "a2\n", None, Some(AUTO_KIND)).unwrap();
        let a_id = list(app.db(), &root, "a.md").unwrap().first().unwrap().id;

        assert_eq!(read(app.db(), &root, "a.md", a_id).unwrap(), "a\n", "归属路径正常读");
        assert!(read(app.db(), &root, "b.md", a_id).is_err(), "别的笔记读不到这篇的版本");

        // 恢复同样受限：b.md 拿 a.md 的版本 id 恢复 → 报错且 b.md 不动
        assert!(restore(&app, &root, "b.md", a_id).is_err());
        assert_eq!(fs::read_to_string(dir.join("b.md")).unwrap(), "b\n");
        let kinds = || list(app.db(), &root, "b.md").unwrap().into_iter().map(|v| v.kind).collect::<Vec<_>>();
        assert!(kinds().is_empty(), "失败的恢复不给 b.md 留下「恢复前」快照");

        restore(&app, &root, "a.md", a_id).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.md")).unwrap(), "a\n");
    }

    use std::fs;
}
