//! 账号域（W3a / ADR-049）：注册、登录、刷新轮换、设备管理、注销冷静期。
//! 全部 HTTP 经 ureq 在 Rust 侧执行——WebView 不发跨域请求，CSP 不动（tauri.conf.json）。
//! refresh token 存系统钥匙串（沿 ai/mod.rs 写法，service=Nova account=refresh-token）；
//! access token 只在内存；设备 ID 首次生成后持久化到配置目录 `account.json`。
//! 未登录一切本地功能零影响（ADR-042）：登录失败/断网不阻塞编辑器任何路径。

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::util::{lock, Res};

/// 官方云 API base 占位默认（PRD server.api_base：配置常量注入，禁硬编码；负责人后续填真值）
pub const DEFAULT_API_BASE: &str = "http://127.0.0.1:8787";

const KEY_ACCOUNT: &str = "refresh-token";
const DEVICE_FILE: &str = "account.json";
/// 单次请求超时：账号接口都是小请求，网络不可达时快速失败
const TIMEOUT_SECS: u64 = 15;

// ---------- 传输抽象：生产用 ureq，测试用 Fake ----------

#[derive(Clone)]
pub struct ApiReq {
    pub method: &'static str,
    pub url: String,
    pub bearer: Option<String>,
    pub body: Option<String>,
    /// 额外请求头（云同步 push 的 Idempotency-Key 等）；按序追加
    pub headers: Vec<(&'static str, String)>,
}

pub struct ApiResp {
    pub status: u16,
    pub body: String,
}

/// 二进制体请求/响应（T-121：云同步大文件 blob 直传；String 通道会损坏非 UTF-8 字节）
pub struct BytesReq {
    pub method: &'static str,
    pub url: String,
    pub bearer: Option<String>,
    pub body: Option<Vec<u8>>,
}

pub struct BytesResp {
    pub status: u16,
    pub body: Vec<u8>,
}

/// 二进制响应读取安全上限（256MiB：100MiB 上传上限 × 余量的兜底，防失控响应吃满内存）
const MAX_BYTES_RESP: u64 = 256 * 1024 * 1024;
/// 大文件传输的专用时长帽（100MiB 上传/下载；比普通 API 的 15s 宽两个量级）
const BYTES_TIMEOUT_SECS: u64 = 600;

/// HTTP 传输。`Err` 只代表网络层失败（连不上/超时）；HTTP 状态码一律进 `ApiResp`
pub trait Transport: Send + Sync {
    fn call(&self, req: ApiReq) -> Result<ApiResp, String>;
    /// 二进制请求（云同步大文件 blob 直传）。默认不支持：只有真实传输实现（测试替身按需覆写）
    fn call_bytes(&self, _req: BytesReq) -> Result<BytesResp, String> {
        Err("当前传输不支持二进制传输".into())
    }
}

pub struct UreqTransport;

impl Transport for UreqTransport {
    fn call(&self, req: ApiReq) -> Result<ApiResp, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(TIMEOUT_SECS))
            .user_agent("Nova-Account")
            .build();
        let mut r = agent.request(req.method, &req.url);
        if let Some(bearer) = &req.bearer {
            r = r.set("Authorization", &format!("Bearer {bearer}"));
        }
        for (name, value) in &req.headers {
            r = r.set(name, value);
        }
        let result = match &req.body {
            Some(body) => r.set("Content-Type", "application/json").send_string(body),
            None => r.call(),
        };
        match result {
            Ok(resp) => read_body(resp.status(), resp),
            Err(ureq::Error::Status(status, resp)) => read_body(status, resp),
            Err(e) => Err(format!("网络请求失败：{e}")),
        }
    }

    fn call_bytes(&self, req: BytesReq) -> Result<BytesResp, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(BYTES_TIMEOUT_SECS))
            .user_agent("Nova-Sync-Blob")
            .build();
        let mut r = agent.request(req.method, &req.url);
        if let Some(bearer) = &req.bearer {
            r = r.set("Authorization", &format!("Bearer {bearer}"));
        }
        let result = match &req.body {
            Some(bytes) => r.set("Content-Type", "application/octet-stream").send_bytes(bytes),
            None => r.call(),
        };
        match result {
            Ok(resp) => read_bytes_body(resp.status(), resp),
            Err(ureq::Error::Status(status, resp)) => read_bytes_body(status, resp),
            Err(e) => Err(format!("网络请求失败：{e}")),
        }
    }
}

fn read_body(status: u16, resp: ureq::Response) -> Result<ApiResp, String> {
    let body = resp.into_string().map_err(|e| format!("读取响应失败：{e}"))?;
    Ok(ApiResp { status, body })
}

fn read_bytes_body(status: u16, resp: ureq::Response) -> Result<BytesResp, String> {
    use std::io::Read;
    let mut buf = Vec::new();
    resp.into_reader()
        .take(MAX_BYTES_RESP)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取响应失败：{e}"))?;
    Ok(BytesResp { status, body: buf })
}

// ---------- 错误：统一返回给前端（code 供程序判断，message 供展示） ----------

#[derive(Debug, Clone, Serialize)]
pub struct AccountError {
    pub code: String,
    pub message: String,
    /// AUTH_DEVICE_LIMIT 时服务器带回的已绑定设备列表（PRD：列出设备并引导解绑）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<DeviceItem>>,
}

impl AccountError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), devices: None }
    }
    fn relogin() -> Self {
        Self::new("NEED_RELOGIN", "登录已失效，请重新登录")
    }
    pub(crate) fn internal() -> Self {
        Self::new("INTERNAL", "服务内部错误，请稍后再试。")
    }
}

/// 网络不可达：不区分 DNS/超时等细节，统一引导检查网络
fn network_err(_: String) -> AccountError {
    AccountError::new("NETWORK", "无法连接服务器，请检查网络后重试。")
}

/// 服务端统一错误体 `{"code","message","request_id"}`（16 号 §11）→ 前端错误。
/// message 原样透传——服务端文案即 PRD 报错文案。
pub(crate) fn map_status(status: u16, body: &str) -> AccountError {
    #[derive(Deserialize)]
    struct ErrBody {
        code: Option<String>,
        message: Option<String>,
        details: Option<serde_json::Value>,
    }
    let parsed = serde_json::from_str::<ErrBody>(body).ok();
    let code = parsed.as_ref().and_then(|b| b.code.as_deref()).filter(|c| !c.is_empty());
    let message = parsed
        .as_ref()
        .and_then(|b| b.message.clone())
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| format!("请求失败（HTTP {status}）"));
    let mut err = AccountError::new(code.unwrap_or("HTTP_ERROR"), message);
    if err.code == "AUTH_DEVICE_LIMIT" {
        err.devices = parsed
            .as_ref()
            .and_then(|b| b.details.as_ref())
            .and_then(|d| d.get("devices").cloned())
            .and_then(|v| serde_json::from_value::<Vec<DeviceItem>>(v).ok());
    }
    err
}

/// 2xx 之外一律走 map_status；返回 body 供成功路径继续解析
pub(crate) fn expect_ok(resp: ApiResp) -> Result<ApiResp, AccountError> {
    if (200..300).contains(&resp.status) {
        Ok(resp)
    } else {
        Err(map_status(resp.status, &resp.body))
    }
}

pub(crate) fn parse_body<T: for<'de> Deserialize<'de>>(resp: &ApiResp) -> Result<T, AccountError> {
    serde_json::from_str(&resp.body).map_err(|_| AccountError::new("BAD_RESPONSE", "服务响应格式异常，请稍后再试。"))
}

/// 2xx 之外一律走 map_status（错误体是 JSON 文本，按 lossy 解析）
pub(crate) fn expect_ok_bytes(resp: BytesResp) -> Result<BytesResp, AccountError> {
    if (200..300).contains(&resp.status) {
        Ok(resp)
    } else {
        Err(map_status(resp.status, &String::from_utf8_lossy(&resp.body)))
    }
}

pub(crate) fn parse_body_bytes<T: for<'de> Deserialize<'de>>(resp: &BytesResp) -> Result<T, AccountError> {
    serde_json::from_slice(&resp.body).map_err(|_| AccountError::new("BAD_RESPONSE", "服务响应格式异常，请稍后再试。"))
}

// ---------- 会话：access/refresh token 只在内存；refresh 镜像进钥匙串供冷启动恢复 ----------

#[derive(Default)]
struct Session {
    access: Option<String>,
    refresh: Option<String>,
    email: Option<String>,
}

static SESSION: Mutex<Session> = Mutex::new(Session { access: None, refresh: None, email: None });

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AccountState {
    /// PRD 字段表 account.state：logged_out / logged_in
    pub state: &'static str,
    pub email: Option<String>,
}

pub fn logged_in_state() -> AccountState {
    let s = lock(&SESSION);
    AccountState { state: "logged_in", email: s.email.clone() }
}

fn apply_tokens(resp: &TokenResp) {
    let mut s = lock(&SESSION);
    s.access = Some(resp.access_token.clone());
    s.refresh = Some(resp.refresh_token.clone());
    s.email = Some(resp.user.email.clone());
}

fn clear_session() {
    *lock(&SESSION) = Session::default();
    refresh_token_clear();
}

// ---------- 钥匙串：refresh token（service=Nova account=refresh-token，沿 ai/mod.rs） ----------

fn key_entry() -> Result<keyring::Entry, String> {
    // 服务名随 NOVA_HOME 命名空间（T-144）：测试形态凭据不覆盖真实用户凭据
    keyring::Entry::new(&crate::ai::key_service(), KEY_ACCOUNT).map_err(|e| format!("无法打开系统钥匙串：{e}"))
}


/// 单元测试目标（`unit`）不碰真实钥匙串：流程测试只验证会话与请求形状（与 ai/webdav 的钥匙串同不测）
fn refresh_token_save(token: &str) -> Res<()> {
    if cfg!(test) {
        return Ok(());
    }
    key_entry()?.set_password(token).map_err(|_| "无法写入系统钥匙串".to_string())
}

fn refresh_token_take() -> Option<String> {
    if cfg!(test) {
        return None;
    }
    key_entry().ok()?.get_password().ok()
}

fn refresh_token_clear() {
    if cfg!(test) {
        return;
    }
    if let Ok(entry) = key_entry() {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => {}
        }
    }
}

// ---------- 设备 ID：首次生成后持久化到配置目录 ----------

#[derive(Serialize, Deserialize)]
struct DeviceFile {
    device_id: String,
}

static DEVICE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 时间纳秒 + pid + 进程内序号经 blake3 → 8-4-4-4-12 十六进制（app 依赖里没有 uuid，零新依赖）
fn new_device_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = DEVICE_SEQ.fetch_add(1, Ordering::SeqCst);
    let raw = format!("{nanos}-{}-{seq}", std::process::id());
    let hex = blake3::hash(raw.as_bytes()).to_hex();
    let h = &hex.as_str()[..32];
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// 读取持久化的设备 ID；没有（或文件损坏）则生成并写回
pub fn device_id(dir: &Path) -> Res<String> {
    let path = dir.join(DEVICE_FILE);
    if let Ok(bytes) = fs::read(&path) {
        if let Ok(df) = serde_json::from_slice::<DeviceFile>(&bytes) {
            if !df.device_id.trim().is_empty() {
                return Ok(df.device_id);
            }
        }
    }
    let id = new_device_id();
    fs::create_dir_all(dir).map_err(|e| format!("无法创建配置目录：{e}"))?;
    let bytes = serde_json::to_vec_pretty(&DeviceFile { device_id: id.clone() }).map_err(|e| e.to_string())?;
    crate::notes::write_atomic(&path, &bytes)?;
    Ok(id)
}

fn device_name() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
}

// ---------- 请求/响应形状（与服务端 routes/auth.rs、routes/account.rs 一一对应） ----------

#[derive(Deserialize)]
struct TokenResp {
    access_token: String,
    refresh_token: String,
    user: UserRef,
}

#[derive(Deserialize)]
struct UserRef {
    #[allow(dead_code)]
    id: String,
    email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DeviceItem {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub last_active_at: String,
    pub created_at: String,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DeletionInfo {
    /// pending_deletion：进入 7 天冷静期
    pub status: String,
    pub purge_at: String,
}

#[derive(Deserialize)]
struct DevicesResp {
    devices: Vec<DeviceItem>,
}

/// POST /v1/auth/register 响应（只取前端要的字段：user_id/email 客户端已知，不透传）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RegisterOutcome {
    pub email_verified: bool,
}

/// GET /v1/entitlements 响应（routes/commerce.rs 原样；字段名前端不改，展示映射在 TS 纯函数）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entitlements {
    pub plan: String,
    pub subscription_status: Option<String>,
    pub current_period_end: Option<String>,
    pub hosted_ai: HostedAi,
    pub credits: Credits,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HostedAi {
    pub enabled: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Credits {
    pub balance: i64,
    pub period_key: String,
    pub granted: i64,
    pub used: i64,
}

// ---------- 业务流程（Transport 注入，命令层薄包装） ----------

pub fn do_register(t: &dyn Transport, base: &str, email: &str, password: &str) -> Result<RegisterOutcome, AccountError> {
    let body = json!({ "email": email.trim(), "password": password }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/register"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    let resp = expect_ok(resp)?;
    parse_body(&resp)
}

pub fn do_login(t: &dyn Transport, base: &str, email: &str, password: &str, device_id: &str) -> Result<AccountState, AccountError> {
    let body = json!({
        "email": email.trim(),
        "password": password,
        "device_id": device_id,
        "device_name": device_name(),
        "platform": std::env::consts::OS,
    })
    .to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/login"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    let resp = expect_ok(resp)?;
    let tokens: TokenResp = parse_body(&resp)?;
    refresh_token_save(&tokens.refresh_token).map_err(|e| AccountError::new("KEYRING", e))?;
    apply_tokens(&tokens);
    Ok(AccountState { state: "logged_in", email: Some(tokens.user.email) })
}

/// POST /v1/auth/refresh：刷新轮换。只做网络与会话更新，不落钥匙串
fn do_refresh(t: &dyn Transport, base: &str) -> Result<TokenResp, AccountError> {
    let token = lock(&SESSION)
        .refresh
        .clone()
        .or_else(refresh_token_take)
        .ok_or_else(AccountError::relogin)?;
    let body = json!({ "refresh_token": token }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/refresh"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    // 401（刷新令牌无效/被吊销）等 → 会话终止；网络错误已在上一行转 NETWORK
    let resp = expect_ok(resp).map_err(|_| AccountError::relogin())?;
    parse_body(&resp)
}

/// 刷新并轮换：新 refresh token 落钥匙串（旧令牌服务端已吊销，失败只影响下次冷启动恢复）。
/// 刷新被拒（令牌吊销/过期等，非 NETWORK）→ 本地会话即告终止：clear_session 下沉在这里，
/// 一处同时覆盖 authed_call 的自动刷新与 account_refresh 的显式刷新两条路。
pub fn refresh_and_persist(t: &dyn Transport, base: &str) -> Result<String, AccountError> {
    let tokens = match do_refresh(t, base) {
        Ok(tokens) => tokens,
        Err(e) => {
            if e.code == "NETWORK" {
                return Err(e); // 断网 ≠ 会话失效，不清登录态（ADR-042）
            }
            clear_session();
            return Err(AccountError::relogin());
        }
    };
    let _ = refresh_token_save(&tokens.refresh_token);
    apply_tokens(&tokens);
    Ok(tokens.access_token)
}

/// 401 自动 refresh 重试一次的封装：带 bearer 的请求先直发；401 → 刷新一次 → 用新令牌重试一次。
/// 刷新失败（令牌被吊销/过期）或重试后仍 401（如 JWT 密钥轮换）→ 停手：清会话、返回 NEED_RELOGIN
/// （前端据此置 logged_out、提示重登），不无限重试、不留假登录态。
pub(crate) fn authed_call(
    t: &dyn Transport,
    base: &str,
    method: &'static str,
    path: &str,
    headers: Vec<(&'static str, String)>,
    body: Option<String>,
) -> Result<ApiResp, AccountError> {
    let access = lock(&SESSION)
        .access
        .clone()
        .filter(|a| !a.trim().is_empty())
        .ok_or_else(AccountError::relogin)?;
    let mut resp = t
        .call(ApiReq { method, url: format!("{base}{path}"), bearer: Some(access), body: body.clone(), headers: headers.clone() })
        .map_err(network_err)?;
    if resp.status == 401 {
        let new_access = refresh_and_persist(t, base)?;
        resp = t
            .call(ApiReq { method, url: format!("{base}{path}"), bearer: Some(new_access), body, headers })
            .map_err(network_err)?;
        if resp.status == 401 {
            clear_session();
            return Err(AccountError::relogin());
        }
    }
    Ok(resp)
}

/// 二进制版 authed_call（T-121）：同「401 → 刷新一次 → 重试一次」语义，载荷为原始字节。
pub(crate) fn authed_call_bytes(
    t: &dyn Transport,
    base: &str,
    method: &'static str,
    path: &str,
    body: Option<Vec<u8>>,
) -> Result<BytesResp, AccountError> {
    let access = lock(&SESSION)
        .access
        .clone()
        .filter(|a| !a.trim().is_empty())
        .ok_or_else(AccountError::relogin)?;
    let mut resp = t
        .call_bytes(BytesReq { method, url: format!("{base}{path}"), bearer: Some(access), body: body.clone() })
        .map_err(network_err)?;
    if resp.status == 401 {
        let new_access = refresh_and_persist(t, base)?;
        resp = t
            .call_bytes(BytesReq { method, url: format!("{base}{path}"), bearer: Some(new_access), body })
            .map_err(network_err)?;
        if resp.status == 401 {
            clear_session();
            return Err(AccountError::relogin());
        }
    }
    Ok(resp)
}

pub fn do_logout(t: &dyn Transport, base: &str) -> AccountState {
    let session = lock(&SESSION);
    let refresh = session.refresh.clone().or_else(refresh_token_take);
    let access = session.access.clone();
    drop(session);
    // 尽力通知服务器吊销当前 refresh；失败不阻塞本地登出（ADR-042：断网不得阻塞任何路径）
    if let Some(token) = refresh {
        let body = json!({ "refresh_token": token }).to_string();
        let _ = t.call(ApiReq { method: "POST", url: format!("{base}/v1/auth/logout"), bearer: access, body: Some(body), headers: Vec::new() });
    }
    clear_session();
    AccountState { state: "logged_out", email: None }
}

pub fn do_devices(t: &dyn Transport, base: &str) -> Result<Vec<DeviceItem>, AccountError> {
    let resp = authed_call(t, base, "GET", "/v1/auth/devices", Vec::new(), None)?;
    let parsed: DevicesResp = parse_body(&expect_ok(resp)?)?;
    Ok(parsed.devices)
}

pub fn do_unbind(t: &dyn Transport, base: &str, device_id: &str) -> Result<Vec<DeviceItem>, AccountError> {
    let resp = authed_call(t, base, "DELETE", &format!("/v1/auth/devices/{device_id}"), Vec::new(), None)?;
    expect_ok(resp)?;
    do_devices(t, base)
}

pub fn do_delete_account(t: &dyn Transport, base: &str) -> Result<DeletionInfo, AccountError> {
    let resp = authed_call(t, base, "POST", "/v1/account/delete", Vec::new(), None)?;
    let info: DeletionInfo = parse_body(&expect_ok(resp)?)?;
    Ok(info)
}

pub fn do_cancel_delete(t: &dyn Transport, base: &str) -> Result<AccountState, AccountError> {
    let resp = authed_call(t, base, "POST", "/v1/account/delete/cancel", Vec::new(), None)?;
    expect_ok(resp)?;
    Ok(logged_in_state())
}

/// 权益查询（PRD 2026-12-05，客户端权益感知面板唯一数据源）：沿 authed_call（401→刷新→重试内建；
/// 未登录短路返回 NEED_RELOGIN 不发请求；刷新失败清会话停手不重试）。任何 Err → 前端静默 `--`。
pub fn do_entitlements(t: &dyn Transport, base: &str) -> Result<Entitlements, AccountError> {
    let resp = authed_call(t, base, "GET", "/v1/entitlements", Vec::new(), None)?;
    parse_body(&expect_ok(resp)?)
}

/// POST /v1/auth/devices/unbind/request：免登录解绑验证码请求（6 位码 10 分钟；邮件/dev 态打服务端控制台）。
/// 登录被 409 设备超限拒后的唯一死锁出口（ADR-049：拒新登录不踢旧设备，用户自助解绑一台）。
pub fn do_unbind_request(t: &dyn Transport, base: &str, email: &str, device_id: &str) -> Result<(), AccountError> {
    let body = json!({ "email": email.trim(), "device_id": device_id.trim() }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/devices/unbind/request"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    expect_ok(resp).map(|_| ())
}

/// POST /v1/auth/devices/unbind/confirm：核销验证码并删除设备行（refresh 随 FK 级联吊销）
pub fn do_unbind_confirm(t: &dyn Transport, base: &str, email: &str, device_id: &str, code: &str) -> Result<(), AccountError> {
    let body = json!({ "email": email.trim(), "device_id": device_id.trim(), "code": code.trim() }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/devices/unbind/confirm"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    expect_ok(resp).map(|_| ())
}

/// POST /v1/auth/recover/request：找回令牌（1 小时有效；服务端响应为固定文案，不泄露注册状态）
pub fn do_recover_request(t: &dyn Transport, base: &str, email: &str) -> Result<(), AccountError> {
    let body = json!({ "email": email.trim() }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/recover/request"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    expect_ok(resp).map(|_| ())
}

/// POST /v1/auth/recover/confirm：令牌 + 新密码重置（改密即吊销全部 refresh，全部设备重登）
pub fn do_recover_confirm(t: &dyn Transport, base: &str, token: &str, new_password: &str) -> Result<(), AccountError> {
    let body = json!({ "token": token.trim(), "new_password": new_password }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/recover/confirm"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    expect_ok(resp).map(|_| ())
}

/// POST /v1/auth/verify-email：邮箱验证令牌核销（生产态注册返回 email_verified=false 后的验证路径）
pub fn do_verify_email(t: &dyn Transport, base: &str, token: &str) -> Result<(), AccountError> {
    let body = json!({ "token": token.trim() }).to_string();
    let resp = t
        .call(ApiReq { method: "POST", url: format!("{base}/v1/auth/verify-email"), bearer: None, body: Some(body), headers: Vec::new() })
        .map_err(network_err)?;
    expect_ok(resp).map(|_| ())
}

pub fn get_state() -> AccountState {
    let s = lock(&SESSION);
    if s.access.as_deref().is_some_and(|a| !a.trim().is_empty()) {
        AccountState { state: "logged_in", email: s.email.clone() }
    } else {
        AccountState { state: "logged_out", email: None }
    }
}

// ---------- IPC 命令 ----------
// 账号域命令不携带知识库 root，不在 B4 root 校验范围（B4 只管知识库路径授权）。
// 全部经 spawn_blocking 执行，不占主线程（沿 state::blocking 模式；错误类型是 AccountError 故单独包装）。

async fn run<T: Send + 'static>(
    handle: tauri::AppHandle,
    f: impl FnOnce(&tauri::AppHandle) -> Result<T, AccountError> + Send + 'static,
) -> Result<T, AccountError> {
    tauri::async_runtime::spawn_blocking(move || f(&handle))
        .await
        .unwrap_or_else(|_| Err(AccountError::internal()))
}

pub(crate) fn api_base(handle: &tauri::AppHandle) -> Result<String, AccountError> {
    let mut base = crate::settings::load(handle)
        .map_err(|_| AccountError::internal())?
        .account
        .api_base;
    base_of(&mut base);
    Ok(base)
}

/// dir 形态的 API base（nova-core sidecar）：读 settings.json 的 account.api_base，空值回落默认
pub fn api_base_dir(home: &Path) -> Result<String, AccountError> {
    let mut base = crate::settings::load_dir(home).account.api_base;
    base_of(&mut base);
    Ok(base)
}

fn base_of(base: &mut String) {
    if base.trim().is_empty() {
        *base = DEFAULT_API_BASE.to_string();
    }
    *base = base.trim().trim_end_matches('/').to_string();
}

pub fn transport() -> UreqTransport {
    UreqTransport
}

#[tauri::command]
pub async fn account_register(handle: tauri::AppHandle, email: String, password: String) -> Result<RegisterOutcome, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_register(&transport(), &base, &email, &password)
    })
    .await
}

#[tauri::command]
pub async fn account_login(handle: tauri::AppHandle, email: String, password: String) -> Result<AccountState, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        let dir = crate::settings::config_dir(h).map_err(|e| AccountError::new("KEYRING", e))?;
        let device = device_id(&dir).map_err(|e| AccountError::new("KEYRING", e))?;
        do_login(&transport(), &base, &email, &password, &device)
    })
    .await
}

#[tauri::command]
pub async fn account_logout(handle: tauri::AppHandle) -> Result<AccountState, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        Ok(do_logout(&transport(), &base))
    })
    .await
}

/// 显式刷新（设置页打开时的静默会话恢复也走这里）；无令牌或刷新失败 → NEED_RELOGIN
#[tauri::command]
pub async fn account_refresh(handle: tauri::AppHandle) -> Result<AccountState, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        refresh_and_persist(&transport(), &base)?;
        Ok(logged_in_state())
    })
    .await
}

#[tauri::command]
pub async fn account_devices(handle: tauri::AppHandle) -> Result<Vec<DeviceItem>, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_devices(&transport(), &base)
    })
    .await
}

/// 解绑设备；返回解绑后的设备列表（省一次往返）
#[tauri::command]
pub async fn account_unbind(handle: tauri::AppHandle, device_id: String) -> Result<Vec<DeviceItem>, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_unbind(&transport(), &base, device_id.trim())
    })
    .await
}

/// 申请注销：进入 7 天冷静期（可撤销），到期删云端数据；本地库不受影响（ADR-049）
#[tauri::command]
pub async fn account_delete_account(handle: tauri::AppHandle) -> Result<DeletionInfo, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_delete_account(&transport(), &base)
    })
    .await
}

#[tauri::command]
pub async fn account_cancel_delete(handle: tauri::AppHandle) -> Result<AccountState, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_cancel_delete(&transport(), &base)
    })
    .await
}

#[tauri::command]
pub fn account_get_state() -> AccountState {
    get_state()
}

/// 权益查询（设置·账号组三只读行数据源，PRD 2026-12-05）
#[tauri::command]
pub async fn account_entitlements(handle: tauri::AppHandle) -> Result<Entitlements, AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_entitlements(&transport(), &base)
    })
    .await
}

/// 免登录解绑·验证码请求（409 设备超限死锁出口，ADR-049）
#[tauri::command]
pub async fn account_unbind_request(handle: tauri::AppHandle, email: String, device_id: String) -> Result<(), AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_unbind_request(&transport(), &base, &email, &device_id)
    })
    .await
}

/// 免登录解绑·确认（成功后到登录表单重登）
#[tauri::command]
pub async fn account_unbind_confirm(handle: tauri::AppHandle, email: String, device_id: String, code: String) -> Result<(), AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_unbind_confirm(&transport(), &base, &email, &device_id, &code)
    })
    .await
}

/// 密码找回·请求找回令牌（邮件/dev 态服务端控制台；1 小时有效）
#[tauri::command]
pub async fn account_recover_request(handle: tauri::AppHandle, email: String) -> Result<(), AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_recover_request(&transport(), &base, &email)
    })
    .await
}

/// 密码找回·令牌 + 新密码重置（服务端吊销全部 refresh）
#[tauri::command]
pub async fn account_recover_confirm(handle: tauri::AppHandle, token: String, new_password: String) -> Result<(), AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_recover_confirm(&transport(), &base, &token, &new_password)
    })
    .await
}

/// 邮箱验证令牌核销（生产态注册流程；dev 恒已验证不出现）
#[tauri::command]
pub async fn account_verify_email(handle: tauri::AppHandle, token: String) -> Result<(), AccountError> {
    run(handle, move |h| {
        let base = api_base(h)?;
        do_verify_email(&transport(), &base, &token)
    })
    .await
}

// ---------- 测试 ----------

/// （仅测试）伪造登录态：cloud_sync 的请求形状测试也要会话
#[cfg(test)]
pub(crate) fn test_set_session(access: &str, refresh: &str, email: &str) {
    let mut s = lock(&SESSION);
    s.access = Some(access.into());
    s.refresh = Some(refresh.into());
    s.email = Some(email.into());
}

/// （仅测试）清空会话
#[cfg(test)]
pub(crate) fn test_reset_session() {
    *lock(&SESSION) = Session::default();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 串行化所有触碰 SESSION 的测试，避免并行互踩
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 脚本化 Fake：按序弹出响应；记录每个请求供断言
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

    fn reset_session() {
        test_reset_session();
    }

    fn set_session(access: &str, refresh: &str, email: &str) {
        test_set_session(access, refresh, email);
    }

    const LOGIN_RESP: &str =
        r#"{"access_token":"a1","expires_in":900,"refresh_token":"r1","user":{"id":"u1","email":"user@x.com"},"device_id":"d1"}"#;
    const REFRESH_RESP: &str =
        r#"{"access_token":"a2","expires_in":900,"refresh_token":"r2","user":{"id":"u1","email":"user@x.com"},"device_id":"d1"}"#;
    const DEVICES_RESP: &str = r#"{"devices":[{"id":"d-9","name":"办公机","platform":"windows","last_active_at":"2026-12-01T00:00:00Z","created_at":"2026-11-01T00:00:00Z","current":true}]}"#;

    #[test]
    fn register_sends_exact_shape() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        let fake = Fake::new(vec![Ok((201, r#"{"user_id":"u1","email":"a@b.c","email_verified":true}"#))]);
        let out = do_register(&fake, "http://x:8787", " a@b.c ", "pw123456").unwrap();
        assert!(out.email_verified, "dev 态注册即已验证；生产态 false 走 verify-email 流程");
        let calls = fake.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "POST");
        assert_eq!(calls[0].url, "http://x:8787/v1/auth/register");
        assert_eq!(calls[0].bearer, None);
        let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({ "email": "a@b.c", "password": "pw123456" }), "请求体就是服务端 RegisterReq 的两个字段");
    }

    #[test]
    fn login_sends_device_fields_and_stores_session() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        let fake = Fake::new(vec![Ok((200, LOGIN_RESP))]);
        let st = do_login(&fake, "http://x", " A@B.C ", "pw123456", "dev-1").unwrap();
        assert_eq!(st.state, "logged_in");
        assert_eq!(st.email.as_deref(), Some("user@x.com"));
        let calls = fake.calls();
        assert_eq!(calls[0].url, "http://x/v1/auth/login");
        let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
        assert_eq!(v["email"], "A@B.C", "登录邮箱按原样上送（服务端大小写不敏感）");
        assert_eq!(v["device_id"], "dev-1");
        assert_eq!(v["platform"], std::env::consts::OS);
        assert!(v["device_name"].is_null() || v["device_name"].is_string());
        let s = lock(&SESSION);
        assert_eq!(s.access.as_deref(), Some("a1"), "access token 只在内存");
        assert_eq!(s.refresh.as_deref(), Some("r1"));
        drop(s);
        assert_eq!(get_state(), AccountState { state: "logged_in", email: Some("user@x.com".into()) });
        reset_session();
    }

    #[test]
    fn device_limit_error_carries_device_list() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        let body = r#"{"code":"AUTH_DEVICE_LIMIT","message":"已达设备数量上限，请先在账号设置中解绑一台设备后再登录。","request_id":"r1","details":{"devices":[{"id":"d1","name":"甲","platform":"windows","last_active_at":"","created_at":"","current":false},{"id":"d2","name":"乙","platform":"macos","last_active_at":"","created_at":"","current":false}]}}"#;
        let fake = Fake::new(vec![Ok((409, body))]);
        let err = do_login(&fake, "http://x", "a@b.c", "pw123456", "dev-1").unwrap_err();
        assert_eq!(err.code, "AUTH_DEVICE_LIMIT");
        assert_eq!(err.message, "已达设备数量上限，请先在账号设置中解绑一台设备后再登录。", "文案沿 PRD");
        assert_eq!(err.devices.as_ref().unwrap().len(), 2, "超限响应携带设备列表供引导解绑");
        assert_eq!(get_state().state, "logged_out", "登录被拒不留会话");
    }

    #[test]
    fn server_error_message_is_passed_through_verbatim() {
        let _g = lock(&TEST_LOCK);
        let fake = Fake::new(vec![Ok((409, r#"{"code":"EMAIL_ALREADY_EXISTS","message":"该邮箱已注册。","request_id":"r"}"#))]);
        let err = do_register(&fake, "http://x", "a@b.c", "pw123456").unwrap_err();
        assert_eq!(err.code, "EMAIL_ALREADY_EXISTS");
        assert_eq!(err.message, "该邮箱已注册。");
    }

    #[test]
    fn unauthorized_refreshes_once_then_retries_with_new_token() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((401, r#"{"code":"AUTH_TOKEN_EXPIRED","message":"登录已过期，请刷新令牌。","request_id":"r"}"#)), Ok((200, REFRESH_RESP)), Ok((200, DEVICES_RESP))]);
        let devices = do_devices(&fake, "http://x").unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].id, "d-9");
        assert!(devices[0].current);
        let calls = fake.calls();
        assert_eq!(calls.len(), 3, "原请求 + 刷新 + 重试一次");
        assert_eq!(calls[0].url, "http://x/v1/auth/devices");
        assert_eq!(calls[0].bearer.as_deref(), Some("a1"));
        assert_eq!(calls[1].url, "http://x/v1/auth/refresh");
        assert_eq!(calls[1].bearer, None);
        let v: serde_json::Value = serde_json::from_str(calls[1].body.as_ref().unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({ "refresh_token": "r1" }));
        assert_eq!(calls[2].bearer.as_deref(), Some("a2"), "重试带新令牌");
        assert_eq!(lock(&SESSION).refresh.as_deref(), Some("r2"), "轮换出的新 refresh 已入会话");
        reset_session();
    }

    #[test]
    fn refresh_invalid_clears_session_and_asks_relogin() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r-dead", "user@x.com");
        let fake = Fake::new(vec![
            Ok((401, r#"{"code":"AUTH_TOKEN_INVALID","message":"令牌无效，请重新登录。","request_id":"r"}"#)),
            Ok((401, r#"{"code":"AUTH_TOKEN_INVALID","message":"刷新令牌无效，请重新登录。","request_id":"r"}"#)),
        ]);
        let err = do_devices(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "NEED_RELOGIN");
        assert_eq!(get_state().state, "logged_out", "刷新失败清会话");
    }

    #[test]
    fn retry_still_401_clears_session_and_stops() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        // 原请求 401 → 刷新成功（拿到 r2）→ 重试仍 401（如 JWT 密钥轮换）：停手清会话
        let fake = Fake::new(vec![
            Ok((401, r#"{"code":"AUTH_TOKEN_EXPIRED","message":"登录已过期，请刷新令牌。","request_id":"r"}"#)),
            Ok((200, REFRESH_RESP)),
            Ok((401, r#"{"code":"AUTH_TOKEN_INVALID","message":"令牌无效，请重新登录。","request_id":"r"}"#)),
        ]);
        let err = do_devices(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "NEED_RELOGIN");
        assert_eq!(get_state(), AccountState { state: "logged_out", email: None }, "重试仍 401 不留假登录态");
        assert_eq!(fake.calls().len(), 3, "只重试一次：原请求 + 刷新 + 重试，然后停手");
    }

    #[test]
    fn network_failure_during_refresh_keeps_session() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        // 原请求 401 → 刷新时断网：会话保留（断网 ≠ 失效，ADR-042），错误透传 NETWORK
        let fake = Fake::new(vec![Ok((401, r#"{"code":"AUTH_TOKEN_EXPIRED","message":"登录已过期，请刷新令牌。","request_id":"r"}"#)), Err("down".into())]);
        let err = do_devices(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "NETWORK");
        assert_eq!(get_state().state, "logged_in", "断网不清会话");
        reset_session();
    }

    #[test]
    fn network_failure_maps_to_friendly_message_without_clearing_session() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Err("connection refused".into())]);
        let err = do_devices(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "NETWORK");
        assert_eq!(err.message, "无法连接服务器，请检查网络后重试。");
        assert_eq!(get_state().state, "logged_in", "断网不登出（ADR-042）");
        reset_session();
    }

    #[test]
    fn logout_revokes_then_clears_even_when_offline() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let down = Fake::new(vec![Err("server down".into())]);
        let st = do_logout(&down, "http://x");
        assert_eq!(st.state, "logged_out");
        assert_eq!(get_state(), AccountState { state: "logged_out", email: None }, "断网也能本地登出");
        // 在线时：先通知服务器吊销当前 refresh，再清本地
        set_session("a1", "r1", "user@x.com");
        let online = Fake::new(vec![Ok((204, ""))]);
        do_logout(&online, "http://x");
        let calls = online.calls();
        assert_eq!(calls[0].url, "http://x/v1/auth/logout");
        assert_eq!(calls[0].bearer.as_deref(), Some("a1"));
        let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({ "refresh_token": "r1" }), "只吊销本机的 refresh token");
        assert_eq!(get_state().state, "logged_out");
        reset_session();
    }

    #[test]
    fn delete_and_cancel_hit_exact_paths() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((200, r#"{"status":"pending_deletion","purge_at":"2026-12-09T00:00:00Z"}"#)), Ok((204, ""))]);
        let info = do_delete_account(&fake, "http://x").unwrap();
        assert_eq!(info.status, "pending_deletion");
        assert_eq!(info.purge_at, "2026-12-09T00:00:00Z");
        let st = do_cancel_delete(&fake, "http://x").unwrap();
        assert_eq!(st.state, "logged_in");
        let calls = fake.calls();
        assert_eq!(calls[0].method, "POST");
        assert_eq!(calls[0].url, "http://x/v1/account/delete");
        assert_eq!(calls[1].url, "http://x/v1/account/delete/cancel");
        reset_session();
    }

    #[test]
    fn unbind_hits_device_path_and_returns_fresh_list() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((204, "")), Ok((200, DEVICES_RESP))]);
        let devices = do_unbind(&fake, "http://x", "d-2").unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(fake.calls()[0].method, "DELETE");
        assert_eq!(fake.calls()[0].url, "http://x/v1/auth/devices/d-2");
        reset_session();
    }

    /// 权益响应形状 = routes/commerce.rs entitlements() 的 json! 原样（pr 字段名不改）
    const ENTITLEMENTS_RESP: &str = r#"{"plan":"pro","subscription_status":"active","current_period_end":"2026-12-31T00:00:00+00:00","hosted_ai":{"enabled":true,"reason":null},"credits":{"balance":2000,"period_key":"2026-12","granted":2000,"used":3}}"#;

    #[test]
    fn entitlements_not_logged_in_short_circuits_without_request() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        // 空脚本 Fake：任何一次网络调用都会「脚本耗尽」panic——零调用才能走到断言
        let fake = Fake::new(vec![]);
        let err = do_entitlements(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "NEED_RELOGIN");
        assert!(fake.calls().is_empty(), "未登录不发请求（PRD：未登录直接返回未登录态）");
        assert_eq!(get_state().state, "logged_out");
    }

    #[test]
    fn entitlements_hits_exact_path_and_parses_full_response() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((200, ENTITLEMENTS_RESP))]);
        let e = do_entitlements(&fake, "http://x").unwrap();
        let calls = fake.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "GET");
        assert_eq!(calls[0].url, "http://x/v1/entitlements");
        assert_eq!(calls[0].bearer.as_deref(), Some("a1"));
        assert!(calls[0].body.is_none(), "GET 无请求体");
        assert_eq!(e.plan, "pro");
        assert_eq!(e.subscription_status.as_deref(), Some("active"));
        assert_eq!(e.current_period_end.as_deref(), Some("2026-12-31T00:00:00+00:00"));
        assert!(e.hosted_ai.enabled);
        assert_eq!(e.hosted_ai.reason, None);
        assert_eq!(e.credits.balance, 2000);
        assert_eq!(e.credits.period_key, "2026-12");
        assert_eq!(e.credits.granted, 2000);
        assert_eq!(e.credits.used, 3);
        reset_session();
    }

    #[test]
    fn entitlements_free_response_with_reason_parses() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let body = r#"{"plan":"free","subscription_status":null,"current_period_end":null,"hosted_ai":{"enabled":false,"reason":"此功能需要 Pro 订阅。本地模型与自带密钥不受影响。"},"credits":{"balance":0,"period_key":"2026-12","granted":0,"used":0}}"#;
        let fake = Fake::new(vec![Ok((200, body))]);
        let e = do_entitlements(&fake, "http://x").unwrap();
        assert_eq!(e.plan, "free");
        assert_eq!(e.subscription_status, None);
        assert!(!e.hosted_ai.enabled);
        assert_eq!(e.hosted_ai.reason.as_deref(), Some("此功能需要 Pro 订阅。本地模型与自带密钥不受影响。"), "reason 原文透传");
        assert_eq!(e.credits.balance, 0);
        reset_session();
    }

    #[test]
    fn entitlements_error_status_maps_to_server_message() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((500, r#"{"code":"INTERNAL","message":"服务内部错误。","request_id":"r"}"#))]);
        let err = do_entitlements(&fake, "http://x").unwrap_err();
        assert_eq!(err.code, "INTERNAL");
        assert_eq!(get_state().state, "logged_in", "5xx 不清会话（前端静默 --）");
        reset_session();
    }

    #[test]
    fn device_id_is_generated_once_and_persisted() {
        let unique = format!("nova-account-test-{}-{}", std::process::id(), DEVICE_SEQ.fetch_add(1, Ordering::SeqCst) + 1);
        let dir = std::env::temp_dir().join(unique);
        let _ = fs::remove_dir_all(&dir);
        let a = device_id(&dir).unwrap();
        let b = device_id(&dir).unwrap();
        assert_eq!(a, b, "第二次读取不再生成");
        assert_eq!(a.len(), 36);
        assert_eq!(a.matches('-').count(), 4);
        let text = fs::read_to_string(dir.join(DEVICE_FILE)).unwrap();
        assert!(text.contains(&a), "设备 ID 已落盘");
        // 换目录 = 视作新设备
        let other = device_id(&dir.join("other")).unwrap();
        assert_ne!(other, a);
        // 文件损坏：重新生成，不 panic
        fs::write(dir.join(DEVICE_FILE), "not json").unwrap();
        let c = device_id(&dir).unwrap();
        assert_ne!(c, a);
        assert_ne!(c, "");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_state_reflects_session_transitions() {
        let _g = lock(&TEST_LOCK);
        reset_session();
        assert_eq!(get_state(), AccountState { state: "logged_out", email: None });
        set_session("a", "r", "me@x.com");
        assert_eq!(get_state(), AccountState { state: "logged_in", email: Some("me@x.com".into()) });
        // access 为空串视为未登录
        {
            let mut s = lock(&SESSION);
            s.access = Some("  ".into());
        }
        assert_eq!(get_state().state, "logged_out");
        reset_session();
    }
/// ---- 免登录解绑 / 找回 / 邮箱验证（全部免登录端点，请求形状与错误码透传） ----

#[test]
fn unbind_request_and_confirm_send_exact_shapes() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![Ok((200, r#"{"message":"如邮箱与设备信息无误，解绑验证码已发送，请按邮件指引操作。"}"#)), Ok((204, ""))]);
    do_unbind_request(&fake, "http://x", " a@b.c ", " d-uuid ").unwrap();
    do_unbind_confirm(&fake, "http://x", " a@b.c ", "d-uuid", " 654321 ").unwrap();
    let calls = fake.calls();
    assert_eq!(calls[0].url, "http://x/v1/auth/devices/unbind/request");
    assert_eq!(calls[0].bearer, None);
    let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(v, serde_json::json!({ "email": "a@b.c", "device_id": "d-uuid" }), "邮箱/设备号 trim 后上送");
    assert_eq!(calls[1].url, "http://x/v1/auth/devices/unbind/confirm");
    let v: serde_json::Value = serde_json::from_str(calls[1].body.as_ref().unwrap()).unwrap();
    assert_eq!(v, serde_json::json!({ "email": "a@b.c", "device_id": "d-uuid", "code": "654321" }));
}

#[test]
fn unbind_error_codes_pass_through_with_rate_limit() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![
        Ok((400, r#"{"code":"UNBIND_CODE_INVALID","message":"验证码不正确或已过期，请重新申请。","request_id":"r"}"#)),
        Ok((404, r#"{"code":"DEVICE_NOT_FOUND","message":"设备不存在或已被解绑。","request_id":"r"}"#)),
        Ok((429, r#"{"code":"RATE_LIMITED","message":"请求过于频繁，请稍后再试。","request_id":"r"}"#)),
    ]);
    let err = do_unbind_confirm(&fake, "http://x", "a@b.c", "d-uuid", "000000").unwrap_err();
    assert_eq!(err.code, "UNBIND_CODE_INVALID");
    let err = do_unbind_request(&fake, "http://x", "a@b.c", "d-dead").unwrap_err();
    assert_eq!(err.code, "DEVICE_NOT_FOUND");
    let err = do_unbind_request(&fake, "http://x", "a@b.c", "d-uuid").unwrap_err();
    assert_eq!(err.code, "RATE_LIMITED", "429 限流码透传（文案原样展示，不自动重试）");
}

#[test]
fn recover_request_and_confirm_send_exact_shapes() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![Ok((200, r#"{"message":"如邮箱已注册，找回邮件已发送，请按邮件指引操作。"}"#)), Ok((204, ""))]);
    do_recover_request(&fake, "http://x", " a@b.c ").unwrap();
    do_recover_confirm(&fake, "http://x", " tok-1 ", "npw12345").unwrap();
    let calls = fake.calls();
    assert_eq!(calls[0].url, "http://x/v1/auth/recover/request");
    let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(v, serde_json::json!({ "email": "a@b.c" }));
    assert_eq!(calls[1].url, "http://x/v1/auth/recover/confirm");
    let v: serde_json::Value = serde_json::from_str(calls[1].body.as_ref().unwrap()).unwrap();
    assert_eq!(v, serde_json::json!({ "token": "tok-1", "new_password": "npw12345" }), "找回令牌 trim；新密码原样上送");
}

#[test]
fn recover_error_codes_pass_through() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![
        Ok((400, r#"{"code":"WEAK_PASSWORD","message":"密码至少 8 位，且同时包含字母与数字。","request_id":"r"}"#)),
        Ok((400, r#"{"code":"RECOVERY_TOKEN_INVALID","message":"找回链接无效或已过期，请重新申请。","request_id":"r"}"#)),
    ]);
    let err = do_recover_confirm(&fake, "http://x", "tok", "short").unwrap_err();
    assert_eq!(err.code, "WEAK_PASSWORD");
    let err = do_recover_confirm(&fake, "http://x", "tok", "GoodPass1").unwrap_err();
    assert_eq!(err.code, "RECOVERY_TOKEN_INVALID");
}

#[test]
fn verify_email_sends_exact_shape() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![Ok((204, ""))]);
    do_verify_email(&fake, "http://x", " vtok ").unwrap();
    let calls = fake.calls();
    assert_eq!(calls[0].url, "http://x/v1/auth/verify-email");
    let v: serde_json::Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
    assert_eq!(v, serde_json::json!({ "token": "vtok" }));
    let bad = Fake::new(vec![Ok((400, r#"{"code":"VERIFICATION_TOKEN_INVALID","message":"验证链接无效或已过期，请重新注册。","request_id":"r"}"#))]);
    let err = do_verify_email(&bad, "http://x", "dead").unwrap_err();
    assert_eq!(err.code, "VERIFICATION_TOKEN_INVALID");
}

#[test]
fn register_parses_email_verified_false_for_smtp_mode() {
    let _g = lock(&TEST_LOCK);
    let fake = Fake::new(vec![Ok((201, r#"{"user_id":"u1","email":"a@b.c","email_verified":false}"#))]);
    let out = do_register(&fake, "http://x", "a@b.c", "pw123456").unwrap();
    assert!(!out.email_verified, "SMTP 配置态注册未验证：前端据此出验证面板");
}
}
