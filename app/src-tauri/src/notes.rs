//! 笔记文件读写：解码（BOM / 行尾）、冲突判定、原子写、保存协议。

use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::index;
use crate::state::{self, App};
use crate::util::{blake3_hex, mtime_millis, safe_join, Res};
use crate::versions;

const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];
/// 临时文件名的序号：同一路径的并发保存各写各的临时文件
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原文件的行尾与 BOM；写回时保持
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Style {
    pub crlf: bool,
    pub bom: bool,
}

/// 读到的文本：给编辑器的 `content`（LF、无 BOM）与它的 blake3
pub struct Text {
    pub content: String,
    pub hash: String,
    pub style: Style,
}

#[derive(TS, Serialize)]
pub struct ReadResult {
    pub content: String,
    /// 读到时内容的 blake3；保存时原样传回做冲突检测
    pub hash: String,
    /// 读到时文件的 mtime（秒）与字节数：同步扫描据此核对「清单 → 读取」间隙是否被改过（B2）。
    /// 读取不改 mtime，两者不符 = 间隙里有写入，读到的哈希不能当同步基线。
    pub mtime: i64,
    pub size: u64,
}

#[derive(TS, Debug, Serialize, Deserialize)]
pub struct SaveResult {
    /// 保存后文件内容的 blake3
    pub hash: String,
    /// true = 文件在读取之后被外部改过，本次未写盘，`current` 为磁盘现状
    pub conflict: bool,
    pub current: Option<String>,
}

pub fn decode(bytes: Vec<u8>) -> Res<Text> {
    let bom = bytes.starts_with(&BOM);
    let s = if bom {
        String::from_utf8(bytes[3..].to_vec())
    } else {
        String::from_utf8(bytes)
    }
    .map_err(|_| "文件不是 UTF-8 编码".to_string())?;
    // 行尾多数决：混用时按占多数的那种
    let (mut crlf, mut lf, mut prev_cr) = (0usize, 0usize, false);
    for b in s.bytes() {
        if b == b'\n' {
            if prev_cr {
                crlf += 1;
            } else {
                lf += 1;
            }
        }
        prev_cr = b == b'\r';
    }
    let crlf = crlf > lf;
    let content = if s.contains("\r\n") { s.replace("\r\n", "\n") } else { s };
    let hash = blake3_hex(content.as_bytes());
    Ok(Text { content, hash, style: Style { crlf, bom } })
}

/// 内容归一成 LF，再按风格还原行尾与 BOM
pub fn encode(style: Style, content: &str) -> Vec<u8> {
    let norm = if content.contains("\r\n") { content.replace("\r\n", "\n") } else { content.to_string() };
    let mut bytes = Vec::with_capacity(norm.len() + BOM.len());
    if style.bom {
        bytes.extend_from_slice(&BOM);
    }
    if style.crlf {
        bytes.extend_from_slice(norm.replace('\n', "\r\n").as_bytes());
    } else {
        bytes.extend_from_slice(norm.as_bytes());
    }
    bytes
}

pub fn read_text(path: &Path) -> Res<Text> {
    decode(fs::read(path).map_err(|e| format!("无法读取文件：{e}"))?)
}

/// 临时文件名的标记；文件监听据此认出自身写入（见 `is_temp_file`）
const TMP_MARK: &str = ".nova-tmp-";

/// IPC 允许读的扩展名（B4 §3：不信任 WebView 传来的路径，笔记只可能是这三种）
const READ_EXTS: [&str; 3] = ["md", "txt", "csv"];

/// 扩展名白名单（不区分大小写）
fn ext_ok(path: &Path, allowed: &[&str]) -> Res<()> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if allowed.contains(&ext.as_str()) {
        Ok(())
    } else {
        Err(format!("不支持的文件类型：{}", path.display()))
    }
}

/// 是不是 `write_atomic` 的临时文件：它在目标文件旁边建、改名后消失，
/// 监听器看到的这些事件全是自身写入的副产物。
pub fn is_temp_file(path: &Path) -> bool {
    path.file_name().is_some_and(|n| n.to_string_lossy().contains(TMP_MARK))
}

/// 启动清理崩溃残留的临时文件（S15③；18 §5 第 4 条：只删超过 `max_age` 的孤儿）。
/// `write_atomic` 的临时文件随 rename 消失，正常不会有存活的；留下来的就是上次崩溃的孤儿，
/// 按名识别（都带 `TMP_MARK`、建在笔记旁边），递归扫描全库。返回删除数；单个删除失败不拦截
/// （下次打开再试），清理失败本身也不阻断打开。
pub fn clean_orphan_temp(root: &Path, max_age: std::time::Duration) -> Res<usize> {
    let cutoff = std::time::SystemTime::now() - max_age;
    let mut removed = 0;
    clean_temp_in(root, &cutoff, &mut removed)?;
    Ok(removed)
}

fn clean_temp_in(dir: &Path, cutoff: &std::time::SystemTime, removed: &mut usize) -> Res<()> {
    let read = fs::read_dir(dir).map_err(|e| format!("无法读取目录 {}：{e}", dir.display()))?;
    for entry in read {
        let Ok(entry) = entry else { continue }; // 目录项刚被外部动过：跳过，下次再清
        let path = entry.path();
        if path.file_name().is_some_and(|n| n == ".nova") {
            continue; // 索引库目录：write_atomic 的临时文件不写在这里
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            clean_temp_in(&path, cutoff, removed)?;
        } else if is_temp_file(&path) && meta.modified().is_ok_and(|m| m < *cutoff) {
            if fs::remove_file(&path).is_ok() {
                *removed += 1;
            }
        }
    }
    Ok(())
}

/// 原子写（09 §3 保存协议）：同目录临时文件 → fsync → rename 覆盖。失败时清掉临时文件，原文件不动。
/// 父目录不存在就建：新笔记落在还没建的文件夹里，或外部删掉整个目录后用户选择「覆盖」。
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Res<()> {
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(dir).map_err(|e| format!("写入失败：无法创建目录 {}：{e}", dir.display()))?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "note".into());
    let tmp = dir.join(format!(".{name}{TMP_MARK}{}-{}", std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed)));
    let result = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        #[cfg(unix)]
        if let Ok(md) = fs::metadata(path) {
            fs::set_permissions(&tmp, md.permissions())?;
        }
        fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入失败：{e}"));
    }
    Ok(())
}

pub enum Outcome {
    /// 读取之后被外部改过，且本次内容不是要覆盖成磁盘现状：不写盘
    Conflict,
    /// 与磁盘内容相同：不写盘
    Unchanged,
    Write,
}

/// 冲突判定：磁盘内容与 `expected` 不同、且与新内容也不同 → 冲突；内容相同 → 不写
pub fn decide(expected: Option<&str>, disk: &str, new: &str) -> Outcome {
    if expected.is_some_and(|h| h != blake3_hex(disk.as_bytes())) && disk != new {
        Outcome::Conflict
    } else if disk == new {
        Outcome::Unchanged
    } else {
        Outcome::Write
    }
}

/// 全量读取（编辑器等正路；悬浮预览走 read_capped 截 IPC 回传）
pub fn read(root: &str, path: &str) -> Res<ReadResult> {
    read_capped(root, path, None)
}

/// 带字节上限的读取（MemCrashDiag ⑤：悬浮预览此前整文件过 IPC）：`max_bytes = Some(cap)` 只截
/// 回传内容、不动磁盘原文件，截断点回退到 UTF-8 字符边界（decode 严格校验 UTF-8）；
/// None = 全量，既有调用零影响。截断后的 hash 只对应回传内容（预览只读不回写，不进保存冲突检测）。
pub fn read_capped(root: &str, path: &str, max_bytes: Option<u64>) -> Res<ReadResult> {
    let full = safe_join(Path::new(root), path)?;
    ext_ok(&full, &READ_EXTS)?;
    let meta = fs::metadata(&full).map_err(|e| format!("无法读取文件：{e}"))?;
    let bytes = match max_bytes {
        None => fs::read(&full).map_err(|e| format!("无法读取文件：{e}"))?,
        Some(cap) => {
            use std::io::Read as _;
            let f = File::open(&full).map_err(|e| format!("无法读取文件：{e}"))?;
            let mut buf = Vec::new();
            f.take(cap).read_to_end(&mut buf).map_err(|e| format!("无法读取文件：{e}"))?;
            let mut end = buf.len();
            while end > 0 && std::str::from_utf8(&buf[..end]).is_err() {
                end -= 1;
            }
            buf.truncate(end);
            buf
        }
    };
    let text = decode(bytes)?;
    Ok(ReadResult { content: text.content, hash: text.hash, mtime: mtime_millis(&meta) / 1000, size: meta.len() })
}

/// 来源文件存在性探测（任务回写孤儿判定）：路径形状校验同 read_capped，存在 = 常规文件。
/// 独立于 read_note：删源后勾选需要确定性的存在直判，而不是解析读盘错误文案（FuncTest AC8）。
pub fn note_exists(root: &str, path: &str) -> Res<bool> {
    let full = safe_join(Path::new(root), path)?;
    if ext_ok(&full, &READ_EXTS).is_err() {
        return Ok(false);
    }
    Ok(full.is_file())
}

/// 写盘协议：冲突判定 → 覆盖前快照 → 原子写 → 同步索引该文件。
/// `snapshot`：`Some("自动")` 按阈值自动快照；`Some(其它)` 强制存一条该类型；`None` 不快照。
/// 快照或索引失败都不阻断保存本身（索引会在下次扫描时追平）。
pub fn save(
    app: &App,
    root: &str,
    path: &str,
    content: &str,
    expected: Option<&str>,
    snapshot: Option<&str>,
) -> Res<SaveResult> {
    let full = safe_join(Path::new(root), path)?;
    ext_ok(&full, &["md"])?;
    let disk = match read_text(&full) {
        Ok(text) => Some(text),
        // 文件在但读不了（不是 UTF-8 等）：不盲目覆盖
        Err(e) if full.exists() => return Err(e),
        Err(_) => None,
    };
    let disk_content = disk.as_ref().map(|t| t.content.as_str()).unwrap_or("");
    let new = if content.contains("\r\n") { content.replace("\r\n", "\n") } else { content.to_string() };
    let unchanged = SaveResult { hash: blake3_hex(disk_content.as_bytes()), conflict: false, current: None };
    match decide(expected, disk_content, &new) {
        Outcome::Conflict => {
            return Ok(SaveResult { conflict: true, current: Some(disk_content.to_string()), ..unchanged });
        }
        Outcome::Unchanged => return Ok(unchanged),
        Outcome::Write => {}
    }

    if let (Some(kind), Some(text)) = (snapshot, &disk) {
        let result = app.db().with(root, |c| {
            if kind == versions::AUTO_KIND {
                versions::auto_snapshot(c, path, &text.content)
            } else {
                versions::push_version(c, path, &text.content, kind)
            }
        });
        if let Err(e) = result {
            tracing::warn!("snapshot {path}: {e}");
        }
    }

    let style = disk.as_ref().map(|t| t.style).unwrap_or_default();
    app.mark_self_write(&full);
    write_atomic(&full, &encode(style, &new))?;
    if let Err(e) = index::index_paths(app, root, std::slice::from_ref(&path.to_string())) {
        tracing::warn!("index {path}: {e}");
    }
    Ok(SaveResult { hash: blake3_hex(new.as_bytes()), conflict: false, current: None })
}

#[tauri::command]
pub async fn read_note(handle: tauri::AppHandle, root: String, path: String, max_bytes: Option<u64>) -> Result<ReadResult, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |_| read_capped(&root, &path, max_bytes)).await
}

/// IPC 保存（S3）：`expected_hash` 必填，「不覆盖外部修改」从前端纪律变成类型约束。
/// 空串 = 新建语义（create_only）：目标已存在就报错，绝不静默覆盖——防丢写；
/// 非空 = 冲突检测基线（读取时拿到的 hash）。内部写路径（改写反链、恢复版本等）仍走 `save`。
/// 成功写入后发射 doc.saved（PRD 2026-12-07 §2；发射失败不阻塞保存）
pub fn save_strict(app: &App, root: &str, path: &str, content: &str, expected_hash: &str) -> Res<SaveResult> {
    if expected_hash.trim().is_empty() {
        let full = safe_join(Path::new(root), path)?;
        ext_ok(&full, &["md"])?;
        if full.exists() {
            return Err(format!("新建失败，文件已存在：{path}"));
        }
        let result = save(app, root, path, content, None, Some(versions::AUTO_KIND))?;
        crate::automation::emit_event(app, root, crate::automation::EVT_DOC_SAVED, "notes", serde_json::json!({ "path": path, "created": true }), path);
        return Ok(result);
    }
    let result = save(app, root, path, content, Some(expected_hash), Some(versions::AUTO_KIND))?;
    if !result.conflict {
        crate::automation::emit_event(app, root, crate::automation::EVT_DOC_SAVED, "notes", serde_json::json!({ "path": path, "created": false }), path);
    }
    Ok(result)
}

#[tauri::command]
pub async fn save_note(
    handle: tauri::AppHandle,
    root: String,
    path: String,
    content: String,
    expected_hash: String,
) -> Result<SaveResult, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| save_strict(app, &root, &path, &content, &expected_hash)).await
}
/// 清单分页（容量门③）：LIMIT/OFFSET 下沉 SQL，lib 不再全量物化再由调用方截片。
/// 列与排序和 `index::list_notes` 同一口径（updated_at 倒序、path 升序），页面之外零额外行。
/// 直达索引不可少：没有它 LIMIT 只是「全表排序后截 200」（300k 档 ~1.2s/页）。
/// IF NOT EXISTS 幂等、不迁 user_version——db.rs 迁移面不动，老 binary 打库无感；
/// 只读模式（nova-mcp 默认）建不了索引：忽略失败，查询退回全表排序的慢路。
pub fn list_notes_page(db: &crate::db::Db, root: &str, limit: u64, offset: u64) -> Res<Vec<index::NoteMeta>> {
    let _ = db.with(root, |c| {
        c.execute_batch("CREATE INDEX IF NOT EXISTS idx_notes_listing ON notes (updated_at DESC, path)")
    });
    let sql = "SELECT path, title, size, mtime, created_at, updated_at FROM notes \
               ORDER BY updated_at DESC, path LIMIT ?1 OFFSET ?2";
    db.with_read(root, |c| -> rusqlite::Result<Vec<index::NoteMeta>> {
        let mut stmt = c.prepare(sql)?;
        let rows = stmt.query_map(rusqlite::params![limit as i64, offset as i64], |r| {
            Ok(index::NoteMeta {
                path: r.get(0)?,
                title: r.get(1)?,
                size: r.get::<_, i64>(2)? as u64,
                mtime: r.get::<_, i64>(3)? / 1000,
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?;
        rows.collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    #[test]
    fn note_exists_probes_shape_and_file() {
        let root = test_dir("note-exists");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.md"), "# 甲\n").unwrap();
        std::fs::write(root.join("b.pdf"), "乙").unwrap();
        assert!(note_exists(&root.to_string_lossy(), "a.md").unwrap(), "存在的 md = true");
        assert!(!note_exists(&root.to_string_lossy(), "missing.md").unwrap(), "缺失 = false（孤儿直判依据）");
        assert!(!note_exists(&root.to_string_lossy(), "b.pdf").unwrap(), "非白名单扩展 = false（read 同一 READ_EXTS 口径）");
        assert!(note_exists(&root.to_string_lossy(), "../逃逸.md").is_err(), "越界路径照 safe_join 拒绝");
    }

    #[test]
    fn conflict_decision_matrix() {
        let disk = "disk";
        let current = blake3_hex(disk.as_bytes());
        assert!(matches!(decide(None, disk, "new"), Outcome::Write));
        assert!(matches!(decide(None, disk, disk), Outcome::Unchanged));
        // 读取后被外部改过，且本次不是要写成磁盘现状：冲突
        assert!(matches!(decide(Some("stale"), disk, "new"), Outcome::Conflict));
        // 外部改动恰好等于本次内容：不冲突也不写
        assert!(matches!(decide(Some("stale"), disk, disk), Outcome::Unchanged));
        assert!(matches!(decide(Some(current.as_str()), disk, "new"), Outcome::Write));
        // 文件被外部删除后带着旧 hash 保存：冲突，磁盘现状为空
        assert!(matches!(decide(Some("stale"), "", "new"), Outcome::Conflict));
    }

    #[test]
    fn decode_encode_round_trip_keeps_line_endings_and_bom() {
        let text = decode(b"\xEF\xBB\xBF# A\r\n\r\nline\r\n".to_vec()).unwrap();
        assert_eq!(text.content, "# A\n\nline\n");
        assert_eq!(text.style, Style { bom: true, crlf: true });
        assert_eq!(encode(text.style, &text.content), b"\xEF\xBB\xBF# A\r\n\r\nline\r\n");
        // 多数决：混用的文件按占多数的行尾
        let mixed = decode(b"a\r\nb\nc\nd\n".to_vec()).unwrap();
        assert_eq!(mixed.style, Style { bom: false, crlf: false });
        assert_eq!(encode(Style { crlf: true, bom: false }, "x\r\ny\n"), b"x\r\ny\r\n");
        assert_eq!(encode(Style::default(), "x\n"), b"x\n");
        assert!(decode(vec![0xFF, 0xFE]).is_err(), "非 UTF-8 报错");
    }

    /// 容量门③：分页下沉与全量清单的切片逐条一致（同序同内容）；越界 offset 返回空
    #[test]
    fn list_notes_page_matches_full_listing_slice() {
        let dir = test_dir("list-page");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        for (i, name) in ["甲", "乙", "丙"].iter().enumerate() {
            save(&app, &root, &format!("{name}.md"), &format!("# {name} {i}\n"), None, None).unwrap();
        }
        let full = index::list_notes(app.db(), &root).unwrap();
        assert_eq!(full.len(), 3);
        let page = list_notes_page(app.db(), &root, 2, 1).unwrap();
        assert_eq!(
            serde_json::to_value(&page).unwrap(),
            serde_json::to_value(&full[1..3]).unwrap(),
            "LIMIT/OFFSET 与全量切片同序同内容"
        );
        assert!(list_notes_page(app.db(), &root, 2, 99).unwrap().is_empty(), "越界 offset 返回空");
        assert_eq!(list_notes_page(app.db(), &root, 0, 0).unwrap().len(), 0, "limit=0 语义与 SQL 一致：空页");
    }

    #[test]
    fn save_detects_conflict_and_snapshots_before_overwrite() {
        let dir = test_dir("save");
        let root = dir.to_string_lossy().into_owned();
        let file = dir.join("a.md");
        let app = App::new();
        fs::write(&file, "v1").unwrap();

        let saved = save(&app, &root, "a.md", "v2", None, Some("自动")).unwrap();
        assert_eq!((saved.conflict, saved.hash.as_str()), (false, blake3_hex(b"v2").as_str()));
        let read = read(&root, "a.md").unwrap();

        // 外部改动后带着旧 hash 保存：冲突，磁盘不动
        fs::write(&file, "external").unwrap();
        let conflict = save(&app, &root, "a.md", "v3", Some(&read.hash), Some("自动")).unwrap();
        assert!(conflict.conflict);
        assert_eq!(conflict.current.as_deref(), Some("external"));
        assert_eq!(conflict.hash, blake3_hex(b"external"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "external");

        // 内容与磁盘相同：不写，mtime 不变
        let before = fs::metadata(&file).unwrap().modified().unwrap();
        let same = save(&app, &root, "a.md", "external", None, Some("自动")).unwrap();
        assert!(!same.conflict && same.current.is_none());
        assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), before);

        // 覆盖写盘前存了一条「自动」快照（v1）
        let kinds: Vec<String> = app
            .db()
            .with(&root, |c| {
                let mut stmt = c.prepare("SELECT content FROM versions ORDER BY id")?;
                let rows = stmt.query_map([], |r| r.get(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(kinds, ["v1"]);
        assert!(app.events().is_empty(), "保存后的同步索引不发事件：没有配对的完成事件，状态栏会停在「索引 n/n」");
    }

    #[test]
    fn save_creates_missing_parent_folder() {
        let dir = test_dir("save-new-dir");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let saved = save(&app, &root, "新目录/新笔记.md", "# 新\n", None, Some("自动")).unwrap();
        assert_eq!(saved.hash, blake3_hex("# 新\n".as_bytes()));
        assert_eq!(read(&root, "新目录/新笔记.md").unwrap().content, "# 新\n");
    }

    #[test]
    fn own_temp_files_are_recognized_by_name() {
        assert!(is_temp_file(Path::new("v/notes/.甲.md.nova-tmp-4321-7")));
        assert!(!is_temp_file(Path::new("v/notes/甲.md")));
    }

    /// S15③ / 18 §5 第 4 条：崩溃残留的临时文件按 24 小时阈值清理，正常笔记与新鲜临时文件不动
    #[test]
    fn orphan_temp_files_are_cleaned_after_the_threshold() {
        use std::fs::File;
        use std::fs::FileTimes;
        use std::time::{Duration, SystemTime};

        let dir = test_dir("notes-clean-temp");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join(".a.md.nova-tmp-1-0"), b"x").unwrap();
        fs::write(dir.join("sub/.b.md.nova-tmp-1-1"), b"x").unwrap();
        fs::write(dir.join("a.md"), b"# A").unwrap();

        let day = Duration::from_secs(24 * 3600);
        assert_eq!(clean_orphan_temp(&dir, day).unwrap(), 0, "刚留下的临时文件不到 24 小时：保留");
        assert!(dir.join(".a.md.nova-tmp-1-0").exists());

        // 把其中一个的修改时间拨到 25 小时前：只清它，子目录里的新鲜孤儿和正常笔记都不动
        let old = File::options().write(true).open(dir.join(".a.md.nova-tmp-1-0")).unwrap();
        old.set_times(FileTimes::new().set_modified(SystemTime::now() - day - Duration::from_secs(3600))).unwrap();
        drop(old);
        assert_eq!(clean_orphan_temp(&dir, day).unwrap(), 1);
        assert!(!dir.join(".a.md.nova-tmp-1-0").exists());
        assert!(dir.join("sub/.b.md.nova-tmp-1-1").exists());
        assert!(dir.join("a.md").exists());

        // 阈值为 0：剩下的孤儿全清
        assert_eq!(clean_orphan_temp(&dir, Duration::ZERO).unwrap(), 1);
        assert!(!dir.join("sub/.b.md.nova-tmp-1-1").exists());
    }

    #[test]
    fn save_restores_original_line_endings() {
        let dir = test_dir("save-crlf");
        let root = dir.to_string_lossy().into_owned();
        fs::write(dir.join("a.md"), b"\xEF\xBB\xBF# A\r\nfirst\r\n").unwrap();
        let app = App::new();
        let text = read(&root, "a.md").unwrap();
        assert_eq!(text.content, "# A\nfirst\n");
        save(&app, &root, "a.md", "# A\nsecond\n", Some(&text.hash), None).unwrap();
        assert_eq!(fs::read(dir.join("a.md")).unwrap(), b"\xEF\xBB\xBF# A\r\nsecond\r\n");
    }

    #[test]
    fn read_reports_the_stat_of_the_moment() {
        let dir = test_dir("read-stat");
        let root = dir.to_string_lossy().into_owned();
        fs::write(dir.join("a.md"), "# A\n").unwrap();
        let r = read(&root, "a.md").unwrap();
        assert_eq!(r.size, 4, "size 是磁盘字节数");
        assert_eq!(r.mtime, mtime_millis(&fs::metadata(dir.join("a.md")).unwrap()) / 1000, "mtime 秒级、与文件元数据一致");
    }

    #[test]
    fn read_and_save_limit_extensions() {
        let dir = test_dir("notes-ext");
        let root = dir.to_string_lossy().into_owned();
        fs::write(dir.join("a.md"), "# A\n").unwrap();
        fs::write(dir.join("a.txt"), "t").unwrap();
        fs::write(dir.join("a.csv"), "k,v").unwrap();
        fs::write(dir.join("a.bat"), "@echo off").unwrap();
        // 读：md / txt / csv 允许，大小写不敏感；其它一律拒绝（B4 §3）
        assert!(read(&root, "a.md").is_ok());
        assert!(read(&root, "a.MD").is_ok());
        assert!(read(&root, "a.txt").is_ok());
        assert!(read(&root, "a.csv").is_ok());
        assert!(read(&root, "a.bat").is_err());
        assert!(read(&root, "noext").is_err());
        // 写：只允许 .md
        let app = App::new();
        assert!(save(&app, &root, "b.md", "# B\n", None, None).is_ok());
        assert!(save(&app, &root, "b.txt", "t", None, None).is_err());
        assert!(save(&app, &root, "b.bat", "@x", None, None).is_err());
        assert!(!dir.join("b.bat").exists());
    }

    /// S3：IPC 保存的哈希必填语义——空串 = 只能新建（文件已存在报错），非空 = 冲突检测基线
    #[test]
    fn strict_save_requires_a_hash_and_refuses_to_create_over_an_existing_file() {
        let dir = test_dir("save-strict");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        fs::write(dir.join("a.md"), "v1").unwrap();

        // 空哈希 + 文件已存在：拒绝，磁盘现状不动（旧契约的 null 会在这里静默覆盖——丢写的根）
        let err = save_strict(&app, &root, "a.md", "v2", "").unwrap_err();
        assert!(err.contains("已存在"), "{err}");
        assert_eq!(fs::read_to_string(dir.join("a.md")).unwrap(), "v1");

        // 空哈希 + 新路径：新建成功（目录树「新建」与 [[ 补全新建的正路）
        let created = save_strict(&app, &root, "新.md", "# 新\n", "").unwrap();
        assert!(!created.conflict);
        assert_eq!(fs::read_to_string(dir.join("新.md")).unwrap(), "# 新\n");

        // 非空哈希：冲突检测照常
        let read = read(&root, "a.md").unwrap();
        let ok = save_strict(&app, &root, "a.md", "v2", &read.hash).unwrap();
        assert!(!ok.conflict);
        fs::write(dir.join("a.md"), "external").unwrap();
        let conflict = save_strict(&app, &root, "a.md", "v3", &read.hash).unwrap();
        assert!(conflict.conflict, "外部改动照常撞出冲突，不写盘");
    }

    /// MemCrashDiag ⑤：预览通道的 IPC 回传上限——截断在 UTF-8 字符边界、size 仍是盘上原文件
    #[test]
    fn read_capped_truncates_at_a_utf8_boundary() {
        let dir = test_dir("read-capped");
        let root = dir.to_string_lossy().into_owned();
        // 1000 个 3 字节 CJK 字符；256 上限（256 = 3×85 + 1）必劈开一个字符
        fs::write(dir.join("长文.md"), "汉".repeat(1000)).unwrap();
        let full = read(&root, "长文.md").unwrap();
        assert_eq!(full.content.chars().count(), 1000);
        let capped = read_capped(&root, "长文.md", Some(256)).unwrap();
        assert!(capped.content.len() <= 256, "{}", capped.content.len());
        assert!(full.content.starts_with(&capped.content), "截断内容是原文前缀");
        assert_eq!(capped.content.chars().last(), Some('汉'), "截断点回退到字符边界");
        assert_eq!(capped.size, 3000, "size 报盘上原文件大小");
        assert!(read_capped(&root, "长文.md", None).unwrap().content.chars().count() == 1000, "None = 全量");
    }
}
