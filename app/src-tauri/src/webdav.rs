//! WebDAV 受控网络桥（ADR-052）：宿主 Rust 侧代执行全部网络 I/O（ureq），
//! 插件只传配置与收到结果，不直接持网络栈。最小 XML 解析（PROPFIND）。
//! 应用密码存系统钥匙串（沿 ai key 的写法），不进配置文件与日志。

use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::state;
use crate::util::Res;

const PASSWORD_SERVICE: &str = "Nova";
const PASSWORD_ACCOUNT: &str = "webdav-password";
/// 单次目录列举允许的远端条目上限：防失控的服务器把整盘目录拽下来
pub const MAX_ENTRIES: usize = 5000;

/// 远端配置（服务器地址 + 账号）；密码只在钥匙串里
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DavConfig {
    pub base_url: String,
    pub username: String,
}

impl DavConfig {
    /// 地址必须是 http(s)；末尾统一成一个 `/`
    pub fn normalize(base_url: &str, username: &str) -> Res<Self> {
        let url = base_url.trim();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("服务器地址必须以 http:// 或 https:// 开头".into());
        }
        Ok(Self { base_url: format!("{}/", url.trim_end_matches('/')), username: username.trim().to_string() })
    }

    fn ready(&self) -> bool {
        !self.base_url.trim().is_empty() && !self.username.trim().is_empty()
    }
}

pub fn password_set() -> bool {
    key_entry().ok().and_then(|e| e.get_password().ok()).is_some()
}

fn key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(PASSWORD_SERVICE, PASSWORD_ACCOUNT).map_err(|e| format!("无法打开系统钥匙串：{e}"))
}

/// 保存应用密码；空串 = 清除
pub fn password_save(password: &str) -> Res<()> {
    let entry = key_entry()?;
    if password.trim().is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("无法从系统钥匙串删除".to_string()),
        };
    }
    entry.set_password(password).map_err(|_| "无法写入系统钥匙串".to_string())
}

fn password_read() -> Res<String> {
    key_entry()?.get_password().map_err(|_| "尚未配置应用密码".to_string())
}

/// 远端条目（PROPFIND 解析结果；mtime 秒）
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DavEntry {
    pub name: String,
    pub is_dir: bool,
    pub mtime: i64,
    pub size: i64,
    pub etag: Option<String>,
}

/// 桥的一次调用。`op` 区分动作；网络动作需要已配置的地址与账号。
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DavOp {
    Propfind { path: String },
    Get { path: String },
    Put { path: String, text: String },
    Delete { path: String },
    Mkcol { path: String },
    SetPassword { password: String },
    PasswordStatus,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DavResult {
    Entries { entries: Vec<DavEntry> },
    Text { text: String, mtime: i64, etag: Option<String> },
    Put { mtime: i64, etag: Option<String> },
    Done,
    PasswordStatus { set: bool },
}

/// 百分号编码路径段：保留 RFC 3986 unreserved 与 `/`，其余按 UTF-8 编码
pub fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 百分号解码（非法序列原样保留）
pub fn decode_percent(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 服务器返回的 href → 相对 `dir` 的路径。目录自身（正好等于 dir）与库外路径返回 None。
/// 服务器可能回整段服务路径（`/dav/<dir>/a.md`）或绝对 URL，按「最后一个 `<dir>/`」取后缀。
pub fn rel_of(href: &str, dir: &str) -> Option<String> {
    let mut h = decode_percent(href);
    if let Some((_, rest)) = h.split_once("://") {
        let (_, path) = rest.split_once('/')?;
        h = format!("/{path}");
    }
    let h = h.trim_end_matches('/');
    let dir = dir.trim_matches('/');
    let rel = if dir.is_empty() {
        h.strip_prefix('/')
    } else {
        // 前缀自带前导 '/'，命中即说明 `<dir>/` 是完整的独立段，`X<dir>/` 不会误配
        let prefix = format!("/{dir}/");
        h.rfind(&prefix).map(|idx| &h[idx + prefix.len()..])
    };
    rel.filter(|s| !s.is_empty()).map(|s| s.to_string())
}

fn last_segment(path: &str) -> String {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

/// RFC 1123（`Wed, 21 Oct 2015 07:28:00 GMT`）→ 秒；解析失败为 0
pub fn parse_http_date(text: &str) -> i64 {
    chrono::DateTime::parse_from_rfc2822(text.trim()).map(|d| d.timestamp()).unwrap_or(0)
}

/// 一个 `<d:response>` 块 → 条目。`dir` 是请求的目录：目录自身与库外路径的块被丢弃（None）。
pub fn parse_response_block(block: &str, dir: &str) -> Option<DavEntry> {
    let href = xml_first(&XML_HREF, block)?;
    let rel = rel_of(&href, dir)?;
    let is_dir = block.contains("collection");
    let mtime = xml_first(&XML_DATE, block).map(|s| parse_http_date(&s)).unwrap_or(0);
    let size = xml_first(&XML_LEN, block).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    let etag = xml_first(&XML_ETAG, block);
    Some(DavEntry { name: last_segment(&rel), is_dir, mtime, size, etag })
}

/// 按标签名抓首个匹配的文本；标签带任意命名空间前缀（`<d:href>`、`<D:href>`、`<href>` 都认）
fn xml_tag_re(tag: &str) -> Regex {
    Regex::new(&format!(r"(?s)<(?:[\w-]+:)?{tag}>\s*(.*?)\s*</(?:[\w-]+:)?{tag}>")).unwrap()
}

fn xml_first(re: &Regex, response: &str) -> Option<String> {
    re.captures(response).map(|c| c[1].trim().to_string())
}

static XML_HREF: LazyLock<Regex> = LazyLock::new(|| xml_tag_re("href"));
static XML_LEN: LazyLock<Regex> = LazyLock::new(|| xml_tag_re("getcontentlength"));
static XML_DATE: LazyLock<Regex> = LazyLock::new(|| xml_tag_re("getlastmodified"));
static XML_ETAG: LazyLock<Regex> = LazyLock::new(|| xml_tag_re("getetag"));

static RESPONSE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<(?:[\w-]+:)?response\b[^>]*>(.*?)</(?:[\w-]+:)?response\s*>").unwrap());

/// PROPFIND 响应文本 → `dir` 之下的条目列表（按出现顺序；目录自身与库外条目已剔除）
pub fn parse_propfind(body: &str, dir: &str) -> Vec<DavEntry> {
    RESPONSE_RE
        .captures_iter(body)
        .filter_map(|c| parse_response_block(c.get(1).unwrap().as_str(), dir))
        .collect()
}

fn client() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(120)).user_agent("Nova-WebDAV").build()
}

fn dav_url(config: &DavConfig, path: &str) -> Res<String> {
    let clean = path.trim_start_matches('/');
    if clean.split('/').any(|seg| seg == ".." || seg.starts_with('.')) {
        return Err(format!("远端路径不合法：{path}"));
    }
    Ok(format!("{}{}", config.base_url, encode_path(clean)))
}

fn dav_request(config: &DavConfig, method: &str, path: &str) -> Res<ureq::Request> {
    let password = password_read()?;
    let creds = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", config.username, password));
    Ok(client()
        .request(method, &dav_url(config, path)?)
        .set("Authorization", &format!("Basic {creds}")))
}

/// 单个文件级 PROPFIND（对父目录 Depth 1 再按名字取）：PUT 之后取回服务器真实的
/// mtime/etag，供下次变更检测（服务器回写的 mtime 与本地不一致）。
/// v0 里引擎在 TS 侧直接按父目录 propfind 取（见 `lib/sync/engine.ts`）；Rust 侧留给后续复用。
#[allow(dead_code)]
pub fn stat_entry(config: &DavConfig, path: &str) -> Res<Option<DavEntry>> {
    let trimmed = path.trim_end_matches('/');
    let dir = match trimmed.rfind('/') {
        Some(i) => &trimmed[..=i],
        None => "",
    };
    let name = trimmed.rsplit('/').next().unwrap_or("");
    Ok(propfind(config, dir)?.into_iter().find(|e| !e.is_dir && e.name == name))
}

/// 目录级 PROPFIND（Depth 1）。`dir` 为空 = 服务器根目录；目录不存在返回空列表（首同步自行 MKCOL）。
pub fn propfind(config: &DavConfig, dir: &str) -> Res<Vec<DavEntry>> {
    let body = r#"<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:resourcetype/></d:prop></d:propfind>"#;
    let response = match dav_request(config, "PROPFIND", dir)?.set("Depth", "1").send_string(body) {
        Ok(r) if r.status() == 207 => r,
        Ok(r) => return Err(format!("PROPFIND 失败（HTTP {}）", r.status())),
        Err(ureq::Error::Status(404, _)) => return Ok(Vec::new()),
        Err(ureq::Error::Status(code, _)) => return Err(format!("PROPFIND 失败（HTTP {code}）")),
        Err(e) => return Err(format!("PROPFIND 请求失败：{e}")),
    };
    let text = response.into_string().map_err(|e| format!("读取 PROPFIND 响应失败：{e}"))?;
    let entries = parse_propfind(&text, dir);
    if entries.len() > MAX_ENTRIES {
        return Err(format!("远端目录条目超过 {MAX_ENTRIES}，已中止"));
    }
    Ok(entries)
}

/// GET 文本内容 + 服务器 mtime/etag
pub fn get(config: &DavConfig, path: &str) -> Res<(String, i64, Option<String>)> {
    let response = match dav_request(config, "GET", path)?.call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return Err(format!("GET 失败（HTTP {code}）")),
        Err(e) => return Err(format!("GET 请求失败：{e}")),
    };
    let mtime = response.header("last-modified").map(parse_http_date).unwrap_or(0);
    let etag = response.header("etag").map(|s| s.to_string());
    let text = response.into_string().map_err(|e| format!("读取文件内容失败：{e}"))?;
    Ok((text, mtime, etag))
}

pub fn put(config: &DavConfig, path: &str, text: &str) -> Res<(i64, Option<String>)> {
    let response = match dav_request(config, "PUT", path)?
        .set("Content-Type", "text/markdown; charset=utf-8")
        .send_string(text)
    {
        Ok(r) if r.status() == 201 || r.status() == 204 => r,
        Ok(r) => return Err(format!("PUT 失败（HTTP {}）", r.status())),
        Err(ureq::Error::Status(code, _)) => return Err(format!("PUT 失败（HTTP {code}）")),
        Err(e) => return Err(format!("PUT 请求失败：{e}")),
    };
    let etag = response.header("etag").map(|s| s.to_string());
    let mtime = response.header("last-modified").map(parse_http_date).unwrap_or(0);
    Ok((mtime, etag))
}

/// 删除；远端已不存在（404）视为目标状态达成
pub fn delete(config: &DavConfig, path: &str) -> Res<()> {
    match dav_request(config, "DELETE", path)?.call() {
        Ok(r) if r.status() == 204 || r.status() == 200 => Ok(()),
        Ok(r) => Err(format!("DELETE 失败（HTTP {}）", r.status())),
        Err(ureq::Error::Status(404, _)) => Ok(()),
        Err(ureq::Error::Status(code, _)) => Err(format!("DELETE 失败（HTTP {code}）")),
        Err(e) => Err(format!("DELETE 请求失败：{e}")),
    }
}

/// MKCOL；目录已存在（405）正是想要的状态
pub fn mkcol(config: &DavConfig, path: &str) -> Res<()> {
    match dav_request(config, "MKCOL", path)?.call() {
        Ok(r) if r.status() == 201 => Ok(()),
        Ok(r) => Err(format!("MKCOL 失败（HTTP {}）", r.status())),
        Err(ureq::Error::Status(405, _)) => Ok(()),
        Err(ureq::Error::Status(code, _)) => Err(format!("MKCOL 失败（HTTP {code}）")),
        Err(e) => Err(format!("MKCOL 请求失败：{e}")),
    }
}

/// 桥命令入口：按 op 分发。网络动作需要已配置的地址与账号；密码动作只碰钥匙串（不依赖配置）。
pub fn exec(config: DavConfig, op: DavOp) -> Res<DavResult> {
    if matches!(op, DavOp::SetPassword { .. } | DavOp::PasswordStatus) {
        return match op {
            DavOp::SetPassword { password } => {
                password_save(&password)?;
                Ok(DavResult::PasswordStatus { set: password_set() })
            }
            DavOp::PasswordStatus => Ok(DavResult::PasswordStatus { set: password_set() }),
            _ => unreachable!(),
        };
    }
    let config = DavConfig::normalize(&config.base_url, &config.username)?;
    if !config.ready() {
        return Err("尚未配置服务器地址与账号".into());
    }
    match op {
        DavOp::Propfind { path } => Ok(DavResult::Entries { entries: propfind(&config, &path)? }),
        DavOp::Get { path } => {
            let (text, mtime, etag) = get(&config, &path)?;
            Ok(DavResult::Text { text, mtime, etag })
        }
        DavOp::Put { path, text } => {
            let (mtime, etag) = put(&config, &path, &text)?;
            Ok(DavResult::Put { mtime, etag })
        }
        DavOp::Delete { path } => {
            delete(&config, &path)?;
            Ok(DavResult::Done)
        }
        DavOp::Mkcol { path } => {
            mkcol(&config, &path)?;
            Ok(DavResult::Done)
        }
        _ => Ok(DavResult::Done),
    }
}

/// 桥命令：插件经宿主代执行 WebDAV I/O（ADR-052）
#[tauri::command]
pub async fn webdav_exec(handle: tauri::AppHandle, config: DavConfig, op: DavOp) -> Result<DavResult, String> {
    state::blocking(handle, move |_| exec(config, op)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_normalizes_url_and_rejects_non_http() {
        assert_eq!(DavConfig::normalize("https://dav.jianguoyun.com/dav/", "user").unwrap().base_url, "https://dav.jianguoyun.com/dav/");
        assert_eq!(DavConfig::normalize("https://x.com/dav", "u").unwrap().base_url, "https://x.com/dav/");
        assert!(DavConfig::normalize("ftp://x.com", "u").is_err());
        assert!(DavConfig::normalize("", "u").is_err());
        let c = DavConfig::normalize("https://x.com/dav", " u ").unwrap();
        assert_eq!(c.username, "u");
        assert!(c.ready());
        assert!(!DavConfig::normalize("https://x.com", "").unwrap().ready(), "没填账号不算就绪");
    }

    #[test]
    fn dav_url_encodes_unicode_and_blocks_traversal() {
        let c = DavConfig::normalize("https://dav.example.com/dav", "u").unwrap();
        assert_eq!(
            dav_url(&c, "NovaVault/日志/甲.md").unwrap(),
            "https://dav.example.com/dav/NovaVault/%E6%97%A5%E5%BF%97/%E7%94%B2.md"
        );
        assert!(!dav_url(&c, "/NovaVault/a.md").unwrap()["https://".len()..].contains("//"), "路径部分不出现双斜杠");
        assert!(dav_url(&c, "../etc").is_err());
        assert!(dav_url(&c, ".nova/x").is_err());
    }

    #[test]
    fn percent_round_trip_and_rel_of_strips_dir() {
        assert_eq!(decode_percent("%E7%94%B2.md"), "甲.md");
        assert_eq!(decode_percent("a%2zb"), "a%2zb", "非法序列原样保留");
        assert_eq!(encode_path("a b/丙.md"), "a%20b/%E4%B8%99.md");
        assert_eq!(encode_path("NovaVault/a~b.md"), "NovaVault/a~b.md");

        assert_eq!(rel_of("/dav/NovaVault/a.md", "NovaVault"), Some("a.md".into()));
        assert_eq!(rel_of("/dav/NovaVault/sub/b.md", "NovaVault"), Some("sub/b.md".into()));
        assert_eq!(rel_of("/dav/NovaVault/", "NovaVault"), None, "目录自身不是条目");
        assert_eq!(rel_of("/dav/XNovaVault/x.md", "NovaVault"), None, "前缀必须独立成段");
        assert_eq!(rel_of("https://x.com/dav/NovaVault/c.md", "NovaVault"), Some("c.md".into()), "绝对 URL 形式");
        assert_eq!(rel_of("/a.md", ""), Some("a.md".into()), "根目录列举");
        assert_eq!(rel_of("/dav/其他/NovaVault/x.md", "NovaVault"), Some("x.md".into()), "取最后一个 <dir>/ 段");
        assert_eq!(last_segment("sub/b.md"), "b.md");
        assert_eq!(last_segment("a.md"), "a.md");
    }

    #[test]
    fn http_date_parses_rfc1123() {
        assert_eq!(parse_http_date("Wed, 21 Oct 2015 07:28:00 GMT"), 1_445_412_480);
        assert_eq!(parse_http_date("nonsense"), 0);
    }

    const PROPFIND: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/NovaVault/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype>
      <d:getlastmodified>Wed, 21 Oct 2015 07:28:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/NovaVault/%E7%94%B2.md</d:href>
    <d:propstat><d:prop><d:resourcetype/>
      <d:getcontentlength>42</d:getcontentlength>
      <d:getlastmodified>Thu, 22 Oct 2015 08:00:00 GMT</d:getlastmodified>
      <d:getetag>"abc123"</d:getetag></d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/NovaVault/sub/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;

    #[test]
    fn propfind_parse_keeps_files_and_dirs_with_meta() {
        // 目录自身的块被剔除：剩下的是 NovaVault 的直接子项
        let entries = parse_propfind(PROPFIND, "NovaVault");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "甲.md");
        assert!(!entries[0].is_dir);
        assert_eq!(entries[0].size, 42);
        assert_eq!(entries[0].mtime, 1_445_500_800);
        assert_eq!(entries[0].etag.as_deref(), Some("\"abc123\""));
        assert_eq!(entries[1].name, "sub");
        assert!(entries[1].is_dir);
        assert_eq!(parse_propfind("not xml", "NovaVault").len(), 0);
        // 库外条目不混进来
        assert!(parse_propfind(r#"<d:response><d:href>/dav/Other/x.md</d:href></d:response>"#, "NovaVault").is_empty());
    }
}
