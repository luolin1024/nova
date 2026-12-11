//! 附件（ADR-058 图片管线；2026-12-09 修订）：粘贴落盘、nova-asset 协议的路径校验。
//! 「内联（base64）」档已撤除——粘贴/拖入一律落盘到设置的图片存储目录（`image_dir`，缺省
//! `attachments/`，存量引用零迁移）；文件名 = sha256 前 16 hex + 原扩展名，同名已存在即复用
//! （内容寻址天然去重，重复粘贴同图零落盘）。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use sha2::{Digest, Sha256};

use crate::notes;
use crate::state::{self, App};
use crate::util::{safe_join, Res};

/// 库内附件目录（相对路径）
pub const DIR: &str = "attachments";
/// 图片扩展名白名单（PRD 裁定 1：协议与落盘同一清单）
pub const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"];

/// 扩展名是否在图片白名单内（大小写不敏感）
pub fn is_image_ext(ext: &str) -> bool {
    IMAGE_EXTS.iter().any(|e| ext.eq_ignore_ascii_case(e))
}

/// 协议响应的 MIME（白名单内扩展名）
fn mime_of(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        _ => "application/octet-stream",
    }
}

/// nova-asset 路径校验（PRD 裁定 1，协议层的唯一收口）：
/// 解码后的库内相对路径——拒绝绝对路径 / 反斜杠 / 盘符 / 空段 / `.` `..` 与点开头的段；
/// 扩展名必须在白名单内；`canonicalize` 后必须仍在库根内且是文件。违规返回 None（协议回 404）。
pub fn asset_path(root: &str, rel: &str) -> Option<(PathBuf, &'static str)> {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return None;
    }
    let seg_bad = |seg: &str| seg.is_empty() || seg.starts_with('.');
    if rel.contains('\\') || rel.split('/').any(seg_bad) {
        return None;
    }
    let ext = rel.rsplit('.').next()?;
    if !is_image_ext(ext) {
        return None;
    }
    let full = safe_join(Path::new(root), rel).ok()?;
    let canon = full.canonicalize().ok()?;
    if !canon.is_file() {
        return None;
    }
    let root_canon = Path::new(root).canonicalize().ok()?;
    if !canon.starts_with(&root_canon) {
        return None;
    }
    Some((canon, mime_of(ext)))
}

fn decode_data(data: &str) -> Res<Vec<u8>> {
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("图片数据解码失败：{e}"))
}

/// 粘贴落盘：`<dir>/<sha256 前 16 hex>.<ext>`（dir = 设置的图片存储目录，sanitize_folder 已保证库内相对）；
/// 同名已存在即复用。返回库内相对路径。
/// `name` 取不到白名单扩展名时按 png 处理（剪贴板截图常见无名）。
pub fn save(app: &App, root: &str, dir: &str, name: &str, data_b64: &str) -> Res<String> {
    let bytes = decode_data(data_b64)?;
    let ext = name.rsplit('.').next().filter(|e| is_image_ext(e)).unwrap_or("png").to_ascii_lowercase();
    let hash = Sha256::digest(&bytes);
    let hex: String = hash.iter().take(8).map(|b| format!("{b:02x}")).collect();
    let rel = format!("{dir}/{hex}.{ext}");
    let full = safe_join(Path::new(root), &rel)?;
    if full.is_file() {
        return Ok(rel);
    }
    app.mark_self_write(&full);
    notes::write_atomic(&full, &bytes)?;
    Ok(rel)
}

/// 删除前的引用计数（工具条「删除」用）：库里其他笔记正文中引用该附件路径的篇数。
/// LIKE 全文匹配：同一路径字符串出现在多少篇其他笔记里（不含当前篇）。
pub fn ref_count(app: &App, root: &str, rel: &str, exclude: &str) -> Res<i64> {
    let like = format!("%{rel}%");
    app.db()
        .with_read(root, |c| {
            c.query_row(
                "SELECT COUNT(*) FROM notes WHERE body LIKE ?1 AND path != ?2",
                rusqlite::params![like, exclude],
                |r| r.get(0),
            )
            .map_err(|e| format!("引用计数失败：{e}"))
        })
}

#[tauri::command]
pub async fn save_attachment(handle: tauri::AppHandle, root: String, name: String, data: String) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |app| {
        let dir = crate::settings::load(&handle)?.image_dir;
        save(app, &root, &dir, &name, &data)
    })
    .await
}

/// 其他笔记对该附件的引用数（工具条删除的「仅移除本处引用」判定）
#[tauri::command]
pub async fn attachment_ref_count(handle: tauri::AppHandle, root: String, path: String, exclude: String) -> Result<i64, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| ref_count(app, &root, &path, &exclude)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, bytes: impl AsRef<[u8]>) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, bytes).unwrap();
    }

    /// 协议校验：白名单放行；越界（`..`）、绝对路径、盘符、点目录、白名单外扩展名、不存在的文件全拒绝
    #[test]
    fn asset_path_validates_within_root_and_whitelist() {
        let dir = crate::util::test_dir("attachments-asset");
        let root = dir.to_string_lossy().into_owned();
        write(&dir, "attachments/a.png", b"png");
        write(&dir, "sub/pic.webp", b"w");

        let (p, mime) = asset_path(&root, "attachments/a.png").unwrap();
        assert_eq!(p, dir.join("attachments/a.png").canonicalize().unwrap());
        assert_eq!(mime, "image/png");
        assert_eq!(asset_path(&root, "/attachments/a.png").unwrap().0, p, "协议 path 前导 / 剥掉后照常");
        assert!(asset_path(&root, "sub/pic.webp").is_some(), "不限于 attachments/ 目录（存量文档任意相对图）");

        assert!(asset_path(&root, "../escape.png").is_none(), "`..` 越界拒绝");
        assert!(asset_path(&root, "a/../a.png").is_none(), "路径段含 `..` 拒绝");
        assert!(asset_path(&root, "C:/x.png").is_none(), "盘符拒绝");
        assert!(asset_path(&root, "a\\b.png").is_none(), "反斜杠拒绝");
        assert!(asset_path(&root, ".nova/index.png").is_none(), "点目录拒绝");
        assert!(asset_path(&root, "attachments/a.exe").is_none(), "白名单外扩展名拒绝");
        assert!(asset_path(&root, "attachments/a.md").is_none(), ".md 不是图片");
        assert!(asset_path(&root, "attachments/missing.png").is_none(), "不存在的文件拒绝");
        assert!(asset_path(&root, "").is_none(), "空路径拒绝");
        // 大写扩展名：白名单大小写不敏感（真实文件存在即可）
        write(&dir, "attachments/up.PNG", b"p");
        assert!(asset_path(&root, "attachments/up.PNG").is_some());
    }

    /// 粘贴落盘：内容哈希命名、重复粘贴同图零落盘复用、扩展名取自文件名（非白名单回落 png）
    #[test]
    fn save_dedupes_by_content_hash_and_defaults_ext() {
        use base64::Engine as _;
        let dir = crate::util::test_dir("attachments-save");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);

        let rel = save(&app, &root, "attachments", "image.png", &b64(b"hello-image")).unwrap();
        assert!(rel.starts_with("attachments/") && rel.ends_with(".png"), "{rel}");
        assert_eq!(std::fs::read(dir.join(&rel)).unwrap(), b"hello-image");

        // 不同文件名、同字节：同一哈希同一文件（去重复用）
        let again = save(&app, &root, "attachments", "clip.png", &b64(b"hello-image")).unwrap();
        assert_eq!(again, rel);
        // 同扩展名字节不同：新文件
        let other = save(&app, &root, "attachments", "clip.png", &b64(b"other-bytes")).unwrap();
        assert_ne!(other, rel);
        // 无扩展名 / 非白名单扩展名回落 png
        assert!(save(&app, &root, "attachments", "无名", &b64(b"x")).unwrap().ends_with(".png"));
        assert!(save(&app, &root, "attachments", "x.exe", &b64(b"x")).unwrap().ends_with(".png"));
        assert!(save(&app, &root, "attachments", "x.WEBP", &b64(b"x")).unwrap().ends_with(".webp"), "大写扩展名归一小写");
        // 越界数据（非法 base64）报错不落盘
        assert!(save(&app, &root, "attachments", "x.png", "!!").is_err());
    }
    /// 波 C：图片存储目录可配置——自定义目录（如 images/）同样按内容哈希落盘
    #[test]
    fn save_honors_configured_image_dir() {
        use base64::Engine as _;
        let dir = crate::util::test_dir("attachments-image-dir");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);

        let rel = save(&app, &root, "images", "pic.png", &b64(b"custom-dir")).unwrap();
        assert!(rel.starts_with("images/") && rel.ends_with(".png"), "{rel}");
        assert_eq!(std::fs::read(dir.join(&rel)).unwrap(), b"custom-dir");
        // 同图在两个目录各自成文件（目录是引用的一部分）
        let in_default = save(&app, &root, "attachments", "pic.png", &b64(b"custom-dir")).unwrap();
        assert_ne!(in_default, rel);
    }

    /// 引用计数：其他笔记正文引用该路径的篇数；当前篇与未引用的路径不计
    #[test]
    fn ref_count_counts_other_notes_only() {
        let dir = crate::util::test_dir("attachments-refs");
        let root = dir.to_string_lossy().into_owned();
        write(&dir, "attachments/a.png", b"p");
        write(&dir, "b.md", "# 乙\n\n看图 ![](attachments/a.png)\n");
        write(&dir, "c.md", "# 丙\n\n也引 [链接](attachments/a.png)\n");
        write(&dir, "d.md", "# 丁\n\n无关正文\n");
        let app = App::new();
        crate::index::run(&app, &root, &crate::index::scan(&dir), &[], None).unwrap();
        assert_eq!(ref_count(&app, &root, "attachments/a.png", "b.md").unwrap(), 1, "只数其他笔记");
        assert_eq!(ref_count(&app, &root, "attachments/a.png", "").unwrap(), 2);
        assert_eq!(ref_count(&app, &root, "attachments/none.png", "").unwrap(), 0, "路径只是文本：未引用计 0（不存在不再报错）");
    }
}
