//! 通用工具：错误类型、时间、路径、哈希、并行映射、分词器。

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::UNIX_EPOCH;

use jieba_rs::Jieba;

/// 命令与内部函数统一用可读字符串报错，经 IPC 原样返回前端
pub type Res<T> = Result<T, String>;

pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// mtime，毫秒：秒级粒度会漏掉同一秒内的两次保存
pub fn mtime_millis(md: &fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn is_md(name: &str) -> bool {
    name.get(name.len().saturating_sub(3)..).is_some_and(|s| s.eq_ignore_ascii_case(".md"))
}

/// 库内相对路径：'/' 分隔
pub fn rel_path(root: &Path, full: &Path) -> String {
    full.strip_prefix(root).unwrap_or(full).to_string_lossy().replace('\\', "/")
}

/// 去掉扩展名的文件名
pub fn stem_of(rel: &str) -> String {
    Path::new(rel)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel.to_string())
}

/// 去掉末尾 `.md` 与分隔符的相对路径（双链目标的形式）
pub fn no_ext(rel: &str) -> String {
    let r = rel.trim_end_matches(['/', '\\']);
    if is_md(r) {
        r[..r.len() - 3].to_string()
    } else {
        r.to_string()
    }
}

/// 拼接库内相对路径：只接受普通路径段——拒绝绝对路径、`..`、点开头的目录，
/// 以及 Windows 下的盘符与备用数据流（`a:b`）
pub fn safe_join(root: &Path, rel: &str) -> Res<PathBuf> {
    let mut full = root.to_path_buf();
    let mut count = 0;
    for c in Path::new(rel).components() {
        let Component::Normal(seg) = c else {
            return Err(format!("非法路径：{rel}"));
        };
        let name = seg.to_string_lossy();
        if name.starts_with('.') || bad_segment(&name) {
            return Err(format!("非法路径：{rel}"));
        }
        full.push(seg);
        count += 1;
    }
    if count == 0 {
        return Err(format!("非法路径：{rel}"));
    }
    Ok(full)
}

#[cfg(windows)]
fn bad_segment(name: &str) -> bool {
    name.contains(':')
}

#[cfg(not(windows))]
fn bad_segment(_: &str) -> bool {
    false
}

pub fn blake3_hex(data: &[u8]) -> String {
    blake3::hash(data).to_string()
}

/// 知识库根的标识：忽略末尾分隔符。`C:` 这类盘符根保留原样，否则会变成盘符相对路径。
pub fn root_key(root: &str) -> String {
    let trimmed = root.trim_end_matches(['\\', '/']);
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        root.to_string()
    } else {
        trimmed.to_string()
    }
}

/// 取锁。持锁线程崩溃（中毒）后继续使用原数据，不让一次崩溃级联。
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// 并行映射：按下标分块，各线程处理一块，结果保持原顺序。任务很少或单核时直接串行。
pub fn par_map<T: Send>(len: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let f = &f;
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(8);
    if len < 64 || threads < 2 {
        return (0..len).map(f).collect();
    }
    let chunk = len.div_ceil(threads);
    let parts: Vec<Vec<T>> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                let (start, end) = (t * chunk, ((t + 1) * chunk).min(len));
                s.spawn(move || (start..end).map(f).collect::<Vec<T>>())
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().expect("par_map worker panicked"))
            .collect()
    });
    parts.into_iter().flatten().collect()
}

/// jieba 词典全进程只加载一次（首次用到时，约几百毫秒）。调用方只有索引任务与搜索命令，都跑在工作线程上。
static JIEBA: LazyLock<Jieba> = LazyLock::new(Jieba::new);

pub fn jieba() -> &'static Jieba {
    &JIEBA
}

#[derive(Default)]
pub struct Tokenizer {
    /// 已分词的正文数，用来验证「未变化的文件不重新分词」
    pub tokenized: AtomicU64,
}

impl Tokenizer {
    pub fn new() -> Self {
        Self::default()
    }

    /// 正文分词：cut_for_search，词元空格拼接（ADR-1：淘汰 trigram）
    pub fn tokenize(&self, text: &str) -> String {
        self.tokenized.fetch_add(1, Ordering::Relaxed);
        jieba().cut_for_search(text, false).join(" ")
    }

    /// 查询分词：每个词元一个 FTS5 短语；`"短语"` 段整段保留为一个短语词（SRCH-KW-01/T-148：
    /// 引号曾随整串被 jieba 吃掉，短语退化成 OR——现整段交给 FTS5 做 token 相邻匹配）
    pub fn query_terms(&self, query: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = query;
        loop {
            let Some(open) = rest.find('"') else {
                out.extend(self.plain_terms(rest));
                break;
            };
            let after = &rest[open + 1..];
            match after.find('"') {
                // 不闭合（或空短语）：整段含引号原样交给 jieba，与旧行为一致
                None | Some(0) => {
                    out.extend(self.plain_terms(rest));
                    break;
                }
                Some(close) => {
                    out.extend(self.plain_terms(&rest[..open]));
                    // 短语内容先按索引同款 jieba 切词再空格拼接：FTS5 短语 = 逐 token 相邻匹配，
                    // 而索引正文是切词空格拼接入库（ADR-1）——整串塞给 unicode61 会被当成
                    // 一个连续 CJK token，永远对不上。空短语（纯标点）跳过，防 MATCH 语法错
                    let phrase = jieba()
                        .cut_for_search(&after[..close], false)
                        .into_iter()
                        .filter(|w| !w.trim().is_empty())
                        .collect::<Vec<_>>()
                        .join(" ");
                    if !phrase.is_empty() {
                        out.push(format!("\"{}\"", phrase.replace('"', "\"\"")));
                    }
                    rest = &after[close + 1..];
                }
            }
        }
        out
    }

    /// 引号外的普通段：jieba 切词，每词一个 FTS5 短语（引号转义）
    fn plain_terms(&self, text: &str) -> Vec<String> {
        jieba()
            .cut_for_search(text, false)
            .into_iter()
            .filter(|w| !w.trim().is_empty())
            .map(|w| format!("\"{}\"", w.replace('"', "\"\"")))
            .collect()
    }
}

// ---------- DPAPI 落盘加密（T-20：MCP stdio 环境变量，本地单用户 scope） ----------

/// 加密值的落盘标记前缀（settings.json 里一眼可辨；旧明文无前缀）
pub const DPAPI_PREFIX: &str = "dpapi:v1:";

/// 明文 → `dpapi:v1:<base64>`。非 Windows 无 DPAPI，原样返回（行为与历史上明文落盘一致）。
#[cfg(windows)]
pub fn dpapi_protect(plain: &str) -> Res<String> {
    use base64::Engine as _;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};

    let mut bytes = plain.as_bytes().to_vec();
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_mut_ptr() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    // flags 0 = 当前用户作用域（本机本用户可解），无 prompt、无额外 entropy
    let ok = unsafe { CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output) };
    if ok == 0 {
        return Err("DPAPI 加密失败".into());
    }
    let blob = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let out = format!("{DPAPI_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(blob));
    unsafe { LocalFree(output.pbData.cast()) };
    Ok(out)
}

/// `dpapi:v1:<base64>` → 明文；无前缀（旧明文）原样返回，迁移在读取侧一次性完成。
#[cfg(windows)]
pub fn dpapi_unprotect(stored: &str) -> Res<String> {
    use base64::Engine as _;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let Some(blob64) = stored.strip_prefix(DPAPI_PREFIX) else {
        return Ok(stored.to_string());
    };
    let mut bytes = base64::engine::general_purpose::STANDARD.decode(blob64).map_err(|e| format!("DPAPI 数据解码失败：{e}"))?;
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_mut_ptr() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let ok = unsafe { CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output) };
    if ok == 0 {
        return Err("DPAPI 解密失败（数据可能由另一台机器或另一用户加密）".into());
    }
    let blob = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let out = String::from_utf8_lossy(blob).into_owned();
    unsafe { LocalFree(output.pbData.cast()) };
    Ok(out)
}

#[cfg(not(windows))]
pub fn dpapi_protect(plain: &str) -> Res<String> {
    Ok(plain.to_string())
}

#[cfg(not(windows))]
pub fn dpapi_unprotect(stored: &str) -> Res<String> {
    Ok(stored.to_string())
}

#[cfg(test)]
pub fn test_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("nova-rig").join("tests").join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create test dir");
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_join_accepts_relative_and_rejects_escapes() {
        let root = Path::new("/v");
        assert_eq!(safe_join(root, "a/b.md").unwrap(), PathBuf::from("/v/a/b.md"));
        for bad in ["", "../x.md", "/etc/passwd", "a/../../x", ".nova/index.db", "a/.hidden.md"] {
            assert!(safe_join(root, bad).is_err(), "{bad} should be rejected");
        }
        #[cfg(windows)]
        assert!(safe_join(root, "C:/x.md").is_err());
    }

    #[test]
    fn root_key_ignores_trailing_separator() {
        assert_eq!(root_key("C:\\v\\"), "C:\\v");
        assert_eq!(root_key("/home/me/v/"), "/home/me/v");
        assert_eq!(root_key("C:\\"), "C:\\");
    }

    #[test]
    fn par_map_keeps_order() {
        let out = par_map(1000, |i| i * 2);
        assert_eq!(out.len(), 1000);
        assert!(out.iter().enumerate().all(|(i, v)| i * 2 == *v));
    }

    #[test]
    fn md_detection_is_case_insensitive_and_boundary_safe() {
        assert!(is_md("a.MD") && is_md(".md"));
        assert!(!is_md("中") && !is_md("md") && !is_md("😀"));
    }

    /// DPAPI 往返（T-20，Windows 专有）：加密值带前缀、可解回原文；旧明文原样通过（迁移语义）
    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_legacy_passthrough() {
        let secret = "sk-test-token-🔑";
        let stored = dpapi_protect(secret).unwrap();
        assert!(stored.starts_with(DPAPI_PREFIX), "落盘格式要带前缀：{stored}");
        assert!(!stored.contains(secret), "密文不得回显明文");
        assert_eq!(dpapi_unprotect(&stored).unwrap(), secret);
        // 旧明文（无前缀）解密 = 原样返回，读取侧一次性迁移靠它兼容
        assert_eq!(dpapi_unprotect("legacy-plain").unwrap(), "legacy-plain");
    }

}
