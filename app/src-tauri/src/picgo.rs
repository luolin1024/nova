//! PicGo 受控桥（T-121 ④c，ADR-062）：宿主 Rust 侧代执行本机 PicGo HTTP API（探活/上传）。
//! 强校验服务地址 host 恰为 127.0.0.1（回环外一律拒）——插件只传 op，不持网络栈，
//! 也不可指定任意主机（配置由宿主从插件存储读取后传入）。

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::util::Res;

/// 缺省服务地址（PicGo 应用内建服务的出厂端口）
pub const DEFAULT_SERVER: &str = "http://127.0.0.1:36677";

/// 桥的一次调用。`op` 区分动作；server 由宿主传入（来源限本插件存储）
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PicgoOp {
    /// GET /heartbeat 探活（3s 不回 = 未运行）
    Heartbeat,
    /// POST /upload 投递 data URL（body 上限 32MB：粘贴图片的 base64 上限）
    Upload { data_url: String },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PicgoResult {
    Heartbeat { live: bool },
    Upload { status: u16, body: String },
}

const UPLOAD_BODY_CAP: usize = 32 * 1024 * 1024;

/// 服务地址清洗 + 强校验：`http://127.0.0.1:<port>` 形态，host 恰为 127.0.0.1（T-121 红线）。
/// 裸 host:port 补 http:// 前缀；空值回落缺省地址；去尾斜杠。
pub fn server_url(server: &str) -> Res<String> {
    let trimmed = server.trim();
    let s = if trimmed.is_empty() { DEFAULT_SERVER } else { trimmed };
    let s = if s.contains("://") { s.to_string() } else { format!("http://{s}") };
    let s = s.trim_end_matches('/').to_string();
    let Some(rest) = s.strip_prefix("http://") else {
        return Err("PicGo 服务地址仅允许 http://127.0.0.1:<port>".into());
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = match authority.rsplit_once(':') {
        Some((h, port)) if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() => h,
        _ => authority,
    };
    if host != "127.0.0.1" {
        return Err("PicGo 服务地址仅允许 127.0.0.1（本机回环）".into());
    }
    Ok(s)
}

/// 桥命令入口：按 op 分发。网络一律本机回环、宿主代执行。
pub fn exec(server: &str, op: PicgoOp) -> Res<PicgoResult> {
    let base = server_url(server)?;
    match op {
        PicgoOp::Heartbeat => {
            let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
            let live = matches!(
                agent.get(&format!("{base}/heartbeat")).call(),
                Ok(_) | Err(ureq::Error::Status(..))
            );
            Ok(PicgoResult::Heartbeat { live })
        }
        PicgoOp::Upload { data_url } => {
            if data_url.len() > UPLOAD_BODY_CAP {
                return Err("图片过大（base64 超 32MB），暂不支持上传".into());
            }
            let body = serde_json::json!({ "list": [data_url] }).to_string();
            let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(30)).build();
            let (status, resp_body) = match agent.post(&format!("{base}/upload")).send_string(&body) {
                Ok(r) => (r.status(), r.into_string().unwrap_or_default()),
                Err(ureq::Error::Status(s, r)) => (s, r.into_string().unwrap_or_default()),
                Err(e) => return Err(format!("无法连接 PicGo 服务：{e}")),
            };
            Ok(PicgoResult::Upload { status, body: resp_body })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_url_accepts_loopback_forms() {
        assert_eq!(server_url("").unwrap(), DEFAULT_SERVER);
        assert_eq!(server_url("127.0.0.1:36677").unwrap(), "http://127.0.0.1:36677");
        assert_eq!(server_url("http://127.0.0.1:36677/").unwrap(), "http://127.0.0.1:36677");
        assert_eq!(server_url(" http://127.0.0.1:5000 ").unwrap(), "http://127.0.0.1:5000");
    }

    #[test]
    fn server_url_rejects_non_loopback_hosts() {
        for s in ["localhost:36677", "http://localhost:36677", "https://127.0.0.1:36677", "http://0.0.0.0:36677", "http://192.168.1.5:36677", "http://example.com:36677", "[::1]:36677"] {
            assert!(server_url(s).is_err(), "{s} 应拒");
        }
    }
}
