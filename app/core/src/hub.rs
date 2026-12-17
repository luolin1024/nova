//! 信息中心受控抓取桥（T-121 ④c，ADR-062）：宿主 Rust 侧代执行 RSS/GitHub HTTPS 抓取，
//! 沿 webdav.rs 先例——沙箱插件零直连（CSP connect-src 'none' 保持），URL 校验 + 尺寸/时长帽在宿主。
//! 目标校验与壳侧 hubGuard（desktop/src/main/hubGuard.ts）同口径：https 限定 + 主机名拒绝内网/保留段。

use std::io::Read;
use std::net::IpAddr;
use std::time::Duration;

use serde::Serialize;

use crate::util::Res;

/// 响应体上限（10MiB，与壳侧 hub_fetch 帽一致）
pub const MAX_BODY_BYTES: u64 = 10 * 1024 * 1024;
/// 单次抓取时长帽
const TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FetchResult {
    pub status: u16,
    pub body: String,
}

/// 目标校验（信任边界）：https 限定 + 主机名拒绝内网/保留段。
pub fn url_ok(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("https://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let Some(host) = host_of(authority) else { return false };
    !host.trim_end_matches('.').is_empty() && !blocked_host(&host.to_ascii_lowercase())
}

/// authority → host（去 userinfo、去端口；IPv6 字面量取 [] 内段）
fn host_of(authority: &str) -> Option<String> {
    let no_user = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
    if let Some(v6) = no_user.strip_prefix('[') {
        return v6.split(']').next().map(str::to_string);
    }
    no_user.split(':').next().map(str::to_string)
}

/// 主机名/IP 拒绝集（与 hubGuard 同面：环回/私网/链路本地/本机名后缀；解析后直连公网交由 https+https 校验兜底，
/// 重定向不重校验与壳侧口径一致）
fn blocked_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".internal") {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast()
            }
            IpAddr::V6(v6) => {
                v6.is_loopback() || v6.is_unspecified() || (v6.segments()[0] & 0xfe) == 0xfc || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
    }
    false
}

/// 一次抓取：https + 内网拒绝 + 10MiB/30s 帽；非 2xx 原样返回 status 供调用方判定（RSS 侧按 HTTP 码分支）
pub fn exec(url: &str) -> Res<FetchResult> {
    if !url_ok(url) {
        return Err("hub_fetch：URL 不合法或指向内网地址".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .user_agent("Nova-Hub")
        .build();
    let (status, resp) = match agent.get(url).call() {
        Ok(r) => (r.status(), r),
        Err(ureq::Error::Status(s, r)) => (s, r),
        Err(e) => return Err(format!("hub_fetch：网络请求失败：{e}")),
    };
    let mut buf = Vec::new();
    resp.into_reader()
        .take(MAX_BODY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("hub_fetch：读取响应失败：{e}"))?;
    if buf.len() as u64 > MAX_BODY_BYTES {
        return Err("hub_fetch：响应超过 10MB 上限".into());
    }
    Ok(FetchResult { status, body: String::from_utf8_lossy(&buf).into_owned() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_ok_accepts_public_https_and_rejects_rest() {
        assert!(url_ok("https://example.com/feed.xml"));
        assert!(url_ok("https://api.github.com/repos/octocat/Hello-World/releases"));
        assert!(url_ok("https://rsshub.example:8443/feed"));
        assert!(!url_ok("http://example.com/feed.xml"), "非 https 拒");
        assert!(!url_ok("ftp://example.com"));
        assert!(!url_ok("example.com/feed"), "无协议拒");
        assert!(!url_ok(""));
    }

    #[test]
    fn url_ok_rejects_internal_hosts() {
        for u in [
            "https://localhost/feed",
            "https://a.localhost/feed",
            "https://box.local/feed",
            "https://svc.internal/feed",
            "https://127.0.0.1:8080/feed",
            "https://10.0.0.5/feed",
            "https://192.168.1.10/feed",
            "https://172.16.0.9/feed",
            "https://169.254.1.2/feed",
            "https://[::1]/feed",
            "https://0.0.0.0/feed",
        ] {
            assert!(!url_ok(u), "{u} 应拒");
        }
    }

    #[test]
    fn host_of_strips_userinfo_port_and_ipv6() {
        assert_eq!(host_of("user:pass@example.com:8443").as_deref(), Some("example.com"));
        assert_eq!(host_of("example.com").as_deref(), Some("example.com"));
        assert_eq!(host_of("[::1]:443").as_deref(), Some("::1"));
    }
}
