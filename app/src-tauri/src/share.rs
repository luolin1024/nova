//! 分享链接（W4 / ADR-051 / PRD 第 9 项）：share_create / share_status / share_revoke 命令。
//! HTTP 全在 Rust 侧（authed_call 沿 W3a/W3c：401 自动刷新重试一次），WebView 不发跨域请求，
//! tauri.conf.json CSP 不动。分享 URL 由前端以 SHARE_BASE 占位常量拼接（`lib/share.ts`）——
//! ADR-051 决策 3 的 CSP 白名单放开推迟到确有 WebView 外链需求时；分享页本就为访客浏览器渲染。
//! 分享仅覆盖文本内容：本地图片等资源在分享页不可见（属预期，PRD 边界）。

use serde_json::{json, Value};

use crate::account::{self, AccountError, Transport};
use crate::cloud_sync::{require_login, run};
use crate::state;

/// share id 形状（与服务端签发一致）：128bit hex 32 位。进 URL 前本地预检，防路径注入。
pub fn share_id_ok(raw: &str) -> bool {
    raw.len() == 32 && raw.chars().all(|c| c.is_ascii_hexdigit())
}

/// 查询串值的最小百分号编码（vault 路径含中文/空格；服务端 serde_urlencoded 解码）。
/// RFC 3986 query 允许 `/`、`?` 原样出现；`&`、`=` 等参数定界符必须转义。
fn query_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b'?' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

// ---------- 端点适配（Transport 注入；403/404 文案由服务端原样透传） ----------

/// POST /v1/shares：同 path 幂等（服务端已有 active 链接时返回同一 id）
pub fn do_create(t: &dyn Transport, base: &str, path: &str) -> Result<Value, AccountError> {
    if path.trim().is_empty() {
        return Err(AccountError::new("INVALID_ARGUMENT", "缺少要分享的笔记路径。"));
    }
    let body = json!({ "path": path }).to_string();
    let resp = account::authed_call(t, base, "POST", "/v1/shares", Vec::new(), Some(body))?;
    account::parse_body(&account::expect_ok(resp)?)
}

/// POST /v1/shares/{id}/revoke：active→revoked 终态不可逆；重复撤销幂等
pub fn do_revoke(t: &dyn Transport, base: &str, share_id: &str) -> Result<Value, AccountError> {
    if !share_id_ok(share_id) {
        return Err(AccountError::new("INVALID_ARGUMENT", "分享链接标识非法。"));
    }
    let resp = account::authed_call(
        t,
        base,
        "POST",
        &format!("/v1/shares/{share_id}/revoke"),
        Vec::new(),
        None,
    )?;
    account::parse_body(&account::expect_ok(resp)?)
}

/// GET /v1/shares?path=…：`{"id":"…"|"null"}`，前端据此渲染面板状态
pub fn do_status(t: &dyn Transport, base: &str, path: &str) -> Result<Value, AccountError> {
    let resp = account::authed_call(
        t,
        base,
        "GET",
        &format!("/v1/shares?path={}", query_encode(path)),
        Vec::new(),
        None,
    )?;
    account::parse_body(&account::expect_ok(resp)?)
}

// ---------- IPC 命令（携带知识库 root 过 B4 授权，沿 cloud_sync 模式） ----------

#[tauri::command]
pub async fn share_create(handle: tauri::AppHandle, root: String, path: String) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_create(&account::transport(), &base, &path)
    })
    .await
}

#[tauri::command]
pub async fn share_status(handle: tauri::AppHandle, root: String, path: String) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_status(&account::transport(), &base, &path)
    })
    .await
}

#[tauri::command]
pub async fn share_revoke(handle: tauri::AppHandle, root: String, share_id: String) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_revoke(&account::transport(), &base, &share_id)
    })
    .await
}

// ---------- 测试（无网络：请求形状 + 响应解析 + 本地预检） ----------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::{test_reset_session, test_set_session, ApiReq, ApiResp};
    use crate::util::lock;
    use std::sync::Mutex;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct Fake {
        script: Mutex<Vec<Result<ApiResp, String>>>,
        calls: Mutex<Vec<ApiReq>>,
    }

    impl Fake {
        fn new(script: Vec<Result<(u16, &str), String>>) -> Self {
            Self {
                script: Mutex::new(script.into_iter().map(|r| r.map(|(status, body)| ApiResp { status, body: body.to_string() })).collect()),
                calls: Mutex::new(Vec::new()),
            }
        }
        fn calls(&self) -> Vec<ApiReq> {
            lock(&self.calls).clone()
        }
    }

    impl Transport for Fake {
        fn call(&self, req: ApiReq) -> Result<ApiResp, String> {
            lock(&self.calls).push(req);
            let mut s = lock(&self.script);
            if s.is_empty() {
                return Err("脚本耗尽".into());
            }
            s.remove(0)
        }
    }

    const ID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn share_id_rule_matches_server_issuance() {
        assert!(share_id_ok(ID));
        assert!(share_id_ok(&"ABCDEF0123456789abcdef0123456789".to_uppercase()));
        assert!(!share_id_ok("short"), "过短拒");
        assert!(!share_id_ok(&format!("{ID}x")), "非 hex 拒");
        assert!(!share_id_ok(&format!("{ID}/evil")), "路径注入拒");
        assert!(!share_id_ok(&"g".repeat(32)));
    }

    #[test]
    fn query_encode_keeps_unreserved_and_escapes_rest() {
        assert_eq!(query_encode("notes/a.md"), "notes/a.md");
        assert_eq!(query_encode("目录/文件 名.md"), "%E7%9B%AE%E5%BD%95/%E6%96%87%E4%BB%B6%20%E5%90%8D.md");
        assert_eq!(query_encode("a?b=c&d"), "a?b%3Dc%26d");
    }

    #[test]
    fn create_posts_path_and_parses_active_share() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((201, r#"{"id":"0123456789abcdef0123456789abcdef","path":"notes/a.md","status":"active"}"#))]);
        let v = do_create(&fake, "http://x", "notes/a.md").unwrap();
        assert_eq!(v["status"], "active");
        let calls = fake.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "POST");
        assert_eq!(calls[0].url, "http://x/v1/shares");
        assert_eq!(calls[0].bearer.as_deref(), Some("a1"));
        let body: Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
        assert_eq!(body, serde_json::json!({ "path": "notes/a.md" }));
        test_reset_session();
    }

    #[test]
    fn create_rejects_empty_path_without_http() {
        let fake = Fake::new(vec![]);
        assert_eq!(
            do_create(&fake, "http://x", "  ").unwrap_err().code,
            "INVALID_ARGUMENT",
            "本地预检不发货"
        );
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn revoke_hits_terminal_endpoint_and_maps_verbatim_errors() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![
            Ok((200, r#"{"id":"0123456789abcdef0123456789abcdef","status":"revoked"}"#)),
            Ok((403, r#"{"code":"SHARE_FORBIDDEN","message":"只能管理自己的分享链接。","request_id":"r"}"#)),
        ]);
        let v = do_revoke(&fake, "http://x", ID).unwrap();
        assert_eq!(v["status"], "revoked", "终态：撤销成功返回 revoked");
        assert_eq!(fake.calls()[0].url, format!("http://x/v1/shares/{ID}/revoke"));
        assert_eq!(fake.calls()[0].method, "POST");
        let err = do_revoke(&fake, "http://x", ID).unwrap_err();
        assert_eq!(err.code, "SHARE_FORBIDDEN");
        assert_eq!(err.message, "只能管理自己的分享链接。", "服务端文案原样透传");
        test_reset_session();
    }

    #[test]
    fn revoke_rejects_bad_id_without_http() {
        let fake = Fake::new(vec![]);
        assert!(do_revoke(&fake, "http://x", "../evil").is_err());
        assert!(do_revoke(&fake, "http://x", "short").is_err());
        assert!(fake.calls().is_empty(), "非法 id 不得出网");
    }

    #[test]
    fn status_queries_encoded_path_and_parses_null_id() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![
            Ok((200, r#"{"id":"0123456789abcdef0123456789abcdef"}"#)),
            Ok((200, r#"{"id":null}"#)),
        ]);
        let v = do_status(&fake, "http://x", "目录/笔记.md").unwrap();
        assert_eq!(v["id"], ID);
        assert_eq!(
            fake.calls()[0].url,
            "http://x/v1/shares?path=%E7%9B%AE%E5%BD%95/%E7%AC%94%E8%AE%B0.md",
            "路径按查询串编码"
        );
        let v = do_status(&fake, "http://x", "a.md").unwrap();
        assert!(v["id"].is_null(), "无分享时 id 为 null（面板渲染未分享态）");
        test_reset_session();
    }

    #[test]
    fn share_without_login_fails_fast() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        let fake = Fake::new(vec![]);
        // do_* 层无令牌即 NEED_RELOGIN；命令包装层另有 require_login 的 NEED_LOGIN 预检（沿 cloud_sync）
        let err = do_status(&fake, "http://x", "a.md").unwrap_err();
        assert_eq!(err.code, "NEED_RELOGIN", "未登录直接报需登录");
        assert!(fake.calls().is_empty());
    }
}
