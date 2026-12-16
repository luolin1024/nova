//! 消息通道引擎（T-107 A1）：用户自配 IM 机器人凭据（飞书 / QQ 开放平台官方长连接），
//! 入站消息落 `ai_conversations`（runtime 跟随设置默认、会话级可切）→ 前端现有对话环跑 AI →
//! 回复经 `msg_reply` 命令发回渠道。
//!
//! 红线（1214 确认单 §12 / CLAUDE.md 9③）：
//! - 入站消息 = 不可信输入面：只作对话文本进会话（前端标渠道来源），不驱动任何静默写盘；
//!   AI 写盘唯一通道仍是既有 Diff 门，本模块无任何写盘能力。
//! - 渠道凭据只存系统钥匙串（`msg-key:<id>` 账户，与 ai-key 同一服务名），零上传零采集；
//!   出站载荷只有回复文本本身（不附带笔记内容/文件名/查询词）。
//! - 无凭据 = 零网络：连接线程只在凭据齐备时才发起请求，未配置时纯本地等待。
//!
//! 通道注册表（T-107 A2）：`CHANNEL_KINDS` 五类全部实现——feishu/qq 官方长连接收发；
//! wecom/mp 为回调依赖型渠道，按负责人裁定降级为「仅发送」驻留（不引第三方公网服务）；
//! wxpersonal 走本机微信桥（WeChatFerry 类，Windows）。
//! 假服务测试缝：环境变量 `NOVA_MSG_FEISHU_API` / `NOVA_MSG_FEISHU_WS` / `NOVA_MSG_QQ_API` /
//! `NOVA_MSG_QQ_TOKEN` / `NOVA_MSG_QQ_WS` / `NOVA_MSG_WECOM_API` / `NOVA_MSG_MP_API`
//! 覆盖默认官方端点（E2E 指到本地假服务，零真网）；wxpersonal 桥地址在凭据里，无需环境缝。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tungstenite::{Message, WebSocket};

use crate::settings::{self, ChannelConfig};
use crate::util::{Res, lock, now_secs};

/// 渠道类型枚举（sanitize 白名单；五渠道全部实现）
pub const CHANNEL_KINDS: [&str; 5] = ["feishu", "qq", "wecom", "mp", "wxpersonal"];

/// 渠道展示名（设置页与状态卡用；未知原样回显）
pub fn kind_label(kind: &str) -> String {
    match kind {
        "feishu" => "飞书机器人",
        "qq" => "QQ 机器人",
        "wecom" => "企业微信",
        "mp" => "公众号",
        "wxpersonal" => "个人微信",
        other => return other.to_string(),
    }
    .to_string()
}

// ---------- 凭据：系统钥匙串（msg-key:<id>） ----------

const KEY_PREFIX: &str = "msg-key:";

/// 渠道凭据（serde default 增量，旧存量兼容）：app_id/app_secret 为飞书/QQ/公众号通用两项；
/// wecom 用 corpid/agentid；wxpersonal 的 bridge_url 是本机桥地址、app_secret 位复用作可选桥 Token
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Creds {
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub app_secret: String,
    #[serde(default)]
    pub corpid: String,
    #[serde(default)]
    pub agentid: String,
    #[serde(default)]
    pub bridge_url: String,
}

impl Creds {
    pub fn complete(&self) -> bool {
        !self.app_id.trim().is_empty() && !self.app_secret.trim().is_empty()
    }
    /// 按渠道列出缺失的凭据项（空 = 齐备）：upsert 校验与渠道自检共用一份口径
    pub fn missing_for(&self, kind: &str) -> &'static str {
        let has = |s: &str| !s.trim().is_empty();
        match kind {
            "wecom" if !has(&self.corpid) => "企业 ID（corpid）",
            "wecom" if !has(&self.app_secret) => "应用 Secret",
            "wecom" if !has(&self.agentid) => "AgentId",
            "wecom" => "",
            "wxpersonal" if !has(&self.bridge_url) => "微信桥地址",
            "wxpersonal" => "",
            _ if !has(&self.app_id) => "App ID",
            _ if !has(&self.app_secret) => "Secret",
            _ => "",
        }
    }
    /// 按渠道判凭据齐备
    pub fn complete_for(&self, kind: &str) -> bool {
        self.missing_for(kind).is_empty()
    }
}

fn key_entry(id: &str) -> Result<keyring::Entry, String> {
    // 服务名随 NOVA_HOME 命名空间（T-144）：测试形态凭据不覆盖真实用户凭据
    keyring::Entry::new(&crate::ai::key_service(), &format!("{KEY_PREFIX}{id}"))
        .map_err(|e| format!("无法打开系统钥匙串：{e}"))
}


/// 取通道凭据；没存过或钥匙串不可用 = None（未配置 = 零网络）
pub fn creds_get(id: &str) -> Option<Creds> {
    key_entry(id)
        .ok()?
        .get_password()
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

/// 存通道凭据（JSON 序列化进钥匙串）
pub fn creds_set(id: &str, creds: &Creds) -> Res<()> {
    let raw = serde_json::to_string(creds).map_err(|e| format!("凭据序列化失败：{e}"))?;
    key_entry(id)?
        .set_password(&raw)
        .map_err(|_| "无法写入系统钥匙串".to_string())
}

/// 清通道凭据（删除通道时随档清；没存过也算成功）
pub fn creds_clear(id: &str) {
    if let Ok(entry) = key_entry(id) {
        let _ = entry.delete_credential();
    }
}

// ---------- 入站与回复上下文 ----------

/// 一条入站消息（渠道 → Nova；text 空 = 不支持的类型，回固定提示语，不进会话）
#[derive(Debug, Clone)]
pub struct InboundMsg {
    pub peer: String,
    pub group: bool,
    pub sender: String,
    pub text: String,
    pub reply: ReplyCtx,
    /// 渠道侧消息 id（认领去重键；终审 B1：会话级键会吞同会话第二条消息）
    pub event_id: String,
}

/// 回复定位（按渠道序列化进 msg_peers.reply_json，回复时读回）：飞书 = chat_id；
/// QQ = 被动回复（用户 openid / 群 openid + 来源消息 msg_id，官方限 5 次回复/条）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ReplyCtx {
    pub peer: String,
    pub group: bool,
    pub msg_id: String,
}

/// 非文本入站的固定回复（不进会话、不污染对话记录）
const UNSUPPORTED_TEXT: &str = "我暂时只能阅读文字消息，请把内容用文字发给我。";

// ---------- 通道 trait 与注册表（A2 扩展位） ----------

/// rusqlite 连接别名（db.rs 的私有 re-export 不复用）
type Conn = rusqlite::Connection;

/// 渠道传输实现。实现必须 Send + Sync（连接线程 / 命令线程并发调用）
pub trait ChannelTransport: Sync {
    fn kind(&self) -> &'static str;
    /// 凭据有效性探测（test_channel / 保存后即测）：一次轻量 REST 往返，不建长连接
    fn detect(&self, creds: &Creds) -> Result<(), String>;
    /// 阻塞式长连接会话：鉴权成功后保持读循环；返回 = 本次连接结束（断线/鉴权失败）。
    /// 断线重连由外层 run_loop 管（含退避），会话内部只负责一次完整连接。
    /// `stop` = 停机信号（重启/停用/删除时置位）：会话应尽快返回，不挂到连接自然断
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String>;
    /// 出站：把回复文本发给某个 peer
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String>;
}

/// 飞书官方长连接（open.feishu.cn）：endpoint 申请 → wss 鉴权 → 事件分发
struct FeishuChannel;

/// QQ 开放平台机器人（api.sgroup.qq.com wss 网关）：Hello → Identify → 心跳 → C2C/群事件
struct QqChannel;

/// 企业微信（应用消息，qyapi.weixin.qq.com）：回调依赖型，按裁定降级为「仅发送」驻留
struct WecomChannel;

/// 微信公众号（客服消息，api.weixin.qq.com）：回调依赖型，同 wecom 的「仅发送」驻留
struct MpChannel;

/// 个人微信（非官方接口）：本机微信桥客户端（WeChatFerry 类，Windows），桥协议见实现段常量注
struct WxPersonalChannel;

static REGISTRY: [&dyn ChannelTransport; 5] = [
    &FeishuChannel,
    &QqChannel,
    &WecomChannel,
    &MpChannel,
    &WxPersonalChannel,
];

/// 按渠道类型取实现（未知渠道返回明确文案）
pub fn transport_of(kind: &str) -> Result<&'static dyn ChannelTransport, String> {
    REGISTRY
        .iter()
        .find(|t| t.kind() == kind)
        .copied()
        .ok_or_else(|| format!("未支持的消息渠道：{kind}"))
}

// ---------- HTTP 与 WS 公共件 ----------

fn client() -> &'static ureq::Agent {
    static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
        ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build()
    });
    &AGENT
}

/// 解析 JSON 响应体（ureq 未开 json 特性，字符串中转）
fn parse_json(resp: ureq::Response) -> Res<Value> {
    let text = resp
        .into_string()
        .map_err(|e| format!("响应读取失败：{e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))
}

/// env 测试缝：读环境变量（空/缺省回落官方端点）
fn seam(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => v.trim().trim_end_matches('/').to_string(),
        _ => default.to_string(),
    }
}

/// 同步 WS 连接（ws:// 明文直连，wss:// 走 native-tls）；假服务 E2E 走明文本地端口
type WsStream = WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

fn ws_connect(url: &str) -> Res<WsStream> {
    let (ws, _resp) = tungstenite::connect(url).map_err(|e| format!("连接失败：{e}"))?;
    Ok(ws)
}

fn ws_read_timeout(ws: &WsStream, secs: u64) {
    use tungstenite::stream::MaybeTlsStream;
    match ws.get_ref() {
        MaybeTlsStream::Plain(tcp) => {
            let _ = tcp.set_read_timeout(Some(Duration::from_secs(secs)));
        }
        MaybeTlsStream::NativeTls(tls) => {
            let _ = tls
                .get_ref()
                .set_read_timeout(Some(Duration::from_secs(secs)));
        }
        _ => {}
    }
}

fn ws_send(ws: &mut WsStream, value: &Value) -> Res<()> {
    ws.send(Message::text(value.to_string()))
        .map_err(|e| format!("发送失败：{e}"))?;
    ws.flush().map_err(|e| format!("发送失败：{e}"))
}

static WS_SEQ: AtomicU64 = AtomicU64::new(1);

fn frame_id() -> String {
    format!(
        "nova-{}-{}",
        now_secs(),
        WS_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// 读循环骨架：Text 帧交回调解析；Ping 回 Pong；读超时触发 keepalive（心跳）；
/// 其余错误断开（run_loop 重连）。返回 Err = 本次连接结束
fn ws_loop(
    mut ws: WsStream,
    timeout_secs: u64,
    stop: &AtomicBool,
    mut on_text: impl FnMut(&mut WsStream, &Value) -> Res<()>,
    mut keepalive: impl FnMut(&mut WsStream),
) -> Result<(), String> {
    ws_read_timeout(&ws, timeout_secs);
    loop {
        // 停机信号在循环顶检查：停用/删除/重启后阻塞读立即退出（终审 B2）
        if stop.load(Ordering::SeqCst) {
            return Err("通道已停用".into());
        }
        match ws.read() {
            Ok(Message::Text(t)) => {
                let v: Value = match serde_json::from_slice(t.as_bytes()) {
                    Ok(v) => v,
                    Err(_) => continue, // 非 JSON 帧（协议外的测试探针）忽略
                };
                on_text(&mut ws, &v)?;
            }
            Ok(Message::Ping(d)) => {
                ws.send(Message::Pong(d))
                    .map_err(|e| format!("心跳应答失败：{e}"))?;
                ws.flush().map_err(|e| format!("心跳应答失败：{e}"))?;
            }
            Ok(Message::Close(f)) => {
                return Err(format!(
                    "连接被服务端关闭（{}）",
                    f.map(|f| u16::from(f.code)).unwrap_or(0)
                ));
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                keepalive(&mut ws);
            }
            Err(e) => return Err(format!("连接中断：{e}")),
        }
    }
}

// ---------- 飞书 ----------

const FEISHU_API: &str = "https://open.feishu.cn/open-apis";
/// 长连接 endpoint 申请基地（POST /callback/ws/endpoint）
const FEISHU_WS: &str = "https://open.feishu.cn";
const READ_TIMEOUT_SECS: u64 = 10;
/// 无事件时主动心跳间隔（读超时次数累积，~60s）
const KEEPALIVE_TICKS: u32 = 6;

fn feishu_api() -> String {
    seam("NOVA_MSG_FEISHU_API", FEISHU_API)
}

fn feishu_ws_base() -> String {
    seam("NOVA_MSG_FEISHU_WS", FEISHU_WS)
}

/// tenant_access_token 缓存：飞书签发约 2h，提前 20 分钟刷新（T-106 同口径）
fn feishu_token(creds: &Creds) -> Res<String> {
    static TOKENS: LazyLock<Mutex<HashMap<String, (String, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let cache_key = format!("{}|{}", feishu_api(), creds.app_id);
    if let Some((token, at)) = lock(&TOKENS).get(&cache_key) {
        if at.elapsed() < Duration::from_secs(100 * 60) {
            return Ok(token.clone());
        }
    }
    let resp = client()
        .post(&format!(
            "{}/auth/v3/tenant_access_token/internal",
            feishu_api()
        ))
        .send_string(&json!({ "app_id": creds.app_id, "app_secret": creds.app_secret }).to_string())
        .map_err(|e| format!("飞书 token 申请失败：{e}"))?;
    let body = parse_json(resp)?;
    let token = body
        .get("tenant_access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            format!(
                "飞书 token 未签发：{}",
                body.get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            )
        })?
        .to_string();
    lock(&TOKENS).insert(cache_key, (token.clone(), Instant::now()));
    Ok(token)
}

impl ChannelTransport for FeishuChannel {
    fn kind(&self) -> &'static str {
        "feishu"
    }
    fn detect(&self, creds: &Creds) -> Result<(), String> {
        if !creds.complete() {
            return Err("请先填写 App ID 与 App Secret".into());
        }
        feishu_token(creds).map(|_| ())
    }
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String> {
        if !creds.complete() {
            return Err("凭据不完整：需要 App ID 与 App Secret".into());
        }
        // ① 申请长连接 endpoint（URL 有效期约 120s，当场连）
        let resp = client()
            .post(&format!("{}/callback/ws/endpoint", feishu_ws_base()))
            .send_string(
                &json!({ "AppID": creds.app_id, "AppSecret": creds.app_secret, "Surl": false })
                    .to_string(),
            )
            .map_err(|e| format!("飞书长连接申请失败：{e}"))?;
        let body = parse_json(resp)?;
        if body.get("code").and_then(Value::as_i64).unwrap_or(-1) != 0 {
            return Err(format!(
                "飞书长连接申请被拒（code {}）：{}——请核对 App ID / App Secret",
                body.get("code").and_then(Value::as_i64).unwrap_or(0),
                body.get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            ));
        }
        let url = body
            .pointer("/data/URL")
            .and_then(Value::as_str)
            .ok_or("飞书长连接申请未返回连接地址")?
            .to_string();
        let service_id = body
            .pointer("/data/ServiceID")
            .and_then(Value::as_i64)
            .unwrap_or(12);
        // ② wss 连接 + 应用身份鉴权帧
        let mut ws = ws_connect(&url)?;
        ws_send(
            &mut ws,
            &json!({
                "type": "auth",
                "headers": { "auth_type": "app", "app_id": creds.app_id, "app_secret": creds.app_secret, "service_id": service_id },
                "frame_id": frame_id(),
            }),
        )?;
        on_status("已连接");
        // ③ 读循环：auth 确认 / 事件分发 / 服务端 ping→pong / 空闲主动心跳
        let idle_ticks = std::cell::Cell::new(0u32);
        ws_loop(
            ws,
            READ_TIMEOUT_SECS,
            stop,
            |ws, v| {
                idle_ticks.set(0);
                match v.get("type").and_then(Value::as_str) {
                    Some("auth") => {
                        if v.get("code").and_then(Value::as_i64).unwrap_or(-1) != 0 {
                            return Err(format!(
                                "飞书鉴权失败：{}",
                                v.get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("未知错误")
                            ));
                        }
                    }
                    Some("event") => {
                        let ev_type = v
                            .pointer("/headers/event_type")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if ev_type == "im.message.receive_v1" {
                            if let Some(msg) = feishu_event(v) {
                                on_inbound(msg);
                            }
                        }
                    }
                    Some("ping") => {
                        ws_send(
                            ws,
                            &json!({ "type": "pong", "headers": { "service_id": service_id }, "frame_id": frame_id() }),
                        )?;
                    }
                    _ => {}
                }
                Ok(())
            },
            |ws| {
                idle_ticks.set(idle_ticks.get() + 1);
                if idle_ticks.get() >= KEEPALIVE_TICKS {
                    idle_ticks.set(0);
                    let _ = ws_send(
                        ws,
                        &json!({ "type": "ping", "headers": { "service_id": service_id }, "frame_id": frame_id() }),
                    );
                }
            },
        )
    }
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String> {
        if !creds.complete() {
            return Err("凭据不完整：需要 App ID 与 App Secret".into());
        }
        let token = feishu_token(creds).map_err(|e| format!("飞书发送失败：{e}"))?;
        let resp = client()
            .post(&format!(
                "{}/im/v1/messages?receive_id_type=chat_id",
                feishu_api()
            ))
            .set("Authorization", &format!("Bearer {token}"))
            .send_string(
                &json!({
                    "receive_id": reply.peer,
                    "msg_type": "text",
                    "content": json!({ "text": text }).to_string(),
                })
                .to_string(),
            )
            .map_err(|e| format!("飞书发送失败：{e}"))?;
        let body = parse_json(resp).map_err(|e| format!("飞书发送失败：{e}"))?;
        if body.get("code").and_then(Value::as_i64).unwrap_or(-1) != 0 {
            return Err(format!(
                "飞书发送失败（code {}）：{}",
                body.get("code").and_then(Value::as_i64).unwrap_or(0),
                body.get("msg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            ));
        }
        Ok(())
    }
}

/// 飞书 im.message.receive_v1 事件 → InboundMsg。规则：
/// - 只收文本；其他类型回固定提示（text 空 = 不支持，见 ingest）
/// - 群聊必须 @ 机器人才响应（内容含 `<at` 判定），@ 片段从正文剔除
/// - 其余事件类型 / 解析失败 = None（忽略，不算错误）
fn feishu_event(v: &Value) -> Option<InboundMsg> {
    let event = v.pointer("/payload/event")?;
    let message = event.get("message")?;
    let chat_type = message
        .get("chat_type")
        .and_then(Value::as_str)
        .unwrap_or("p2p");
    let group = chat_type == "group";
    let peer = message.get("chat_id").and_then(Value::as_str)?.to_string();
    let msg_id = message
        .get("message_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let sender = event
        .pointer("/sender/sender_id/open_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let raw = message.get("content").and_then(Value::as_str).unwrap_or("");
    let Some(msg_type) = message.get("message_type").and_then(Value::as_str) else {
        return None;
    };
    let is_text = msg_type == "text";
    if group && !raw.contains("<at") {
        return None; // 群聊未 @ 机器人：忽略（不是错误）
    }
    // 只收文本；非文本保持空 text（ingest 回固定提示语、不进会话）；文本被 @ 剔空则不响应
    let text = match is_text {
        true => {
            let body = serde_json::from_str::<Value>(raw)
                .ok()
                .and_then(|c| c.get("text").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_default();
            let stripped = strip_at_tags(&body)
                .trim()
                .chars()
                .take(TEXT_MAX)
                .collect::<String>();
            if stripped.is_empty() {
                return None;
            }
            stripped
        }
        false => String::new(),
    };
    Some(InboundMsg {
        reply: ReplyCtx {
            peer: peer.clone(),
            group,
            msg_id: msg_id.clone(),
        },
        peer,
        group,
        sender,
        text,
        event_id: msg_id,
    })
}

/// 入站正文上限（超长截断，防大载荷）
const TEXT_MAX: usize = 8000;

/// 剔除飞书 at 片段（`<at user_id="…">名字</at>` / 自闭合 `<at …/>`）
fn strip_at_tags(text: &str) -> String {
    static AT_RE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"<at[^>]*>[^<]*</at>|<at[^>]*/>").unwrap());
    AT_RE.replace_all(text, "").to_string()
}

// ---------- QQ 开放平台 ----------

const QQ_API: &str = "https://api.sgroup.qq.com";
const QQ_TOKEN: &str = "https://bots.qq.com";
const QQ_WS: &str = "wss://api.sgroup.qq.com/websocket";
/// 群与单聊事件 intent（官方 GROUP_AND_C2C_EVENT = 1<<25）
const QQ_INTENT_GROUP_C2C: i64 = 1 << 25;

fn qq_api() -> String {
    seam("NOVA_MSG_QQ_API", QQ_API)
}

fn qq_token_base() -> String {
    seam("NOVA_MSG_QQ_TOKEN", QQ_TOKEN)
}

fn qq_ws_url() -> String {
    seam("NOVA_MSG_QQ_WS", QQ_WS)
}

/// app_access_token：POST /app/getAppAccessToken（form-urlencoded：appId / clientSecret）
fn qq_token(creds: &Creds) -> Res<String> {
    static TOKENS: LazyLock<Mutex<HashMap<String, (String, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let cache_key = format!("{}|{}", qq_token_base(), creds.app_id);
    if let Some((token, at)) = lock(&TOKENS).get(&cache_key) {
        if at.elapsed() < Duration::from_secs(110 * 60) {
            return Ok(token.clone());
        }
    }
    let resp = client()
        .post(&format!("{}/app/getAppAccessToken", qq_token_base()))
        .set("Content-Type", "application/x-www-form-urlencoded")
        .send_string(&format!(
            "appId={}&clientSecret={}",
            creds.app_id, creds.app_secret
        ))
        .map_err(|e| format!("QQ token 申请失败：{e}"))?;
    let body = parse_json(resp)?;
    let token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            format!(
                "QQ token 未签发：{}",
                body.get("message")
                    .or_else(|| body.get("msgcode"))
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "未知错误".into())
            )
        })?
        .to_string();
    lock(&TOKENS).insert(cache_key, (token.clone(), Instant::now()));
    Ok(token)
}

impl ChannelTransport for QqChannel {
    fn kind(&self) -> &'static str {
        "qq"
    }
    fn detect(&self, creds: &Creds) -> Result<(), String> {
        if !creds.complete() {
            return Err("请先填写 AppID 与 AppSecret".into());
        }
        qq_token(creds).map(|_| ())
    }
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String> {
        if !creds.complete() {
            return Err("凭据不完整：需要 AppID 与 AppSecret".into());
        }
        let token = qq_token(creds).map_err(|e| format!("QQ 鉴权失败：{e}"))?;
        let mut ws = ws_connect(&qq_ws_url())?;
        // ① 等服务端 Hello（op 10，带 heartbeat_interval）→ Identify（op 2）
        let hello = ws.read().map_err(|e| format!("QQ 网关握手失败：{e}"))?;
        let interval = match &hello {
            Message::Text(t) => serde_json::from_slice::<Value>(t.as_bytes())
                .ok()
                .filter(|v| v.get("op").and_then(Value::as_i64) == Some(10))
                .and_then(|v| v.pointer("/d/heartbeat_interval").and_then(Value::as_i64))
                .unwrap_or(30_000),
            _ => return Err("QQ 网关握手帧不符合预期".into()),
        };
        ws_send(
            &mut ws,
            &json!({
                "op": 2,
                "d": { "token": format!("QQBot {token}"), "intents": QQ_INTENT_GROUP_C2C, "shard": [0, 1] },
            }),
        )?;
        on_status("已连接");
        // ② 读循环：op 0 事件分发（READY/C2C/GROUP）、op 11 心跳确认；空闲按网关节拍回 op 1
        let last_seq = std::cell::Cell::new(-1i64);
        ws_loop(
            ws,
            READ_TIMEOUT_SECS.min(((interval / 1000).clamp(5, 60)) as u64),
            stop,
            |_ws, v| {
                match v.get("op").and_then(Value::as_i64) {
                    Some(0) => {
                        last_seq.set(v.get("s").and_then(Value::as_i64).unwrap_or(last_seq.get()));
                        match v.get("t").and_then(Value::as_str) {
                            Some("READY") | Some("RESUMED") => {}
                            Some("C2C_MESSAGE_CREATE") => {
                                if let Some(msg) = qq_dispatch(v, false) {
                                    on_inbound(msg);
                                }
                            }
                            Some("GROUP_AT_MESSAGE_CREATE") => {
                                if let Some(msg) = qq_dispatch(v, true) {
                                    on_inbound(msg);
                                }
                            }
                            _ => {}
                        }
                    }
                    Some(11) => {}
                    Some(10) => return Err("QQ 网关要求重连".into()),
                    _ => {}
                }
                Ok(())
            },
            |ws| {
                let _ = ws_send(ws, &json!({ "op": 1, "d": last_seq.get() }));
            },
        )
    }
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String> {
        if !creds.complete() {
            return Err("凭据不完整：需要 AppID 与 AppSecret".into());
        }
        let token = qq_token(creds).map_err(|e| format!("QQ 发送失败：{e}"))?;
        let path = if reply.group {
            format!("/v2/groups/{}/messages", reply.peer)
        } else {
            format!("/v2/users/{}/messages", reply.peer)
        };
        let resp = client()
            .post(&format!("{}{path}", qq_api()))
            .set("Authorization", &format!("QQBot {token}"))
            .send_string(
                &json!({
                    "content": text,
                    "msg_type": 0,
                    "msg_id": reply.msg_id,
                    "msg_seq": WS_SEQ.fetch_add(1, Ordering::Relaxed),
                })
                .to_string(),
            )
            .map_err(|e| format!("QQ 发送失败：{e}"))?;
        let body = parse_json(resp).map_err(|e| format!("QQ 发送失败：{e}"))?;
        if let Some(code) = body.get("code").and_then(Value::as_i64).filter(|&c| c != 0) {
            return Err(format!(
                "QQ 发送失败（code {code}）：{}",
                body.get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            ));
        }
        Ok(())
    }
}

/// QQ 网关 dispatch 事件 → InboundMsg（C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE）
fn qq_dispatch(v: &Value, group: bool) -> Option<InboundMsg> {
    let d = v.get("d")?;
    let author = d.get("author")?;
    let peer = if group {
        d.get("group_openid")?.as_str()?
    } else {
        author.get("user_openid")?.as_str()?
    }
    .to_string();
    let sender = if group {
        author
            .get("member_openid")
            .and_then(Value::as_str)
            .unwrap_or(&peer)
    } else {
        peer.as_str()
    }
    .to_string();
    let msg_id = d
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let text = d
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(TEXT_MAX)
        .collect::<String>();
    if text.is_empty() {
        return None;
    }
    Some(InboundMsg {
        peer: peer.clone(),
        group,
        sender,
        text,
        event_id: msg_id.clone(),
        reply: ReplyCtx {
            peer,
            group,
            msg_id,
        },
    })
}

// ---------- 企业微信（应用消息；回调依赖 → 仅发送驻留） ----------

const WECOM_API: &str = "https://qyapi.weixin.qq.com/cgi-bin";

fn wecom_api() -> String {
    seam("NOVA_MSG_WECOM_API", WECOM_API)
}

/// access_token（corpid + 应用 secret 签发，官方约 2h，提前 20 分钟刷新——飞书同口径）
fn wecom_token(creds: &Creds) -> Res<String> {
    static TOKENS: LazyLock<Mutex<HashMap<String, (String, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let cache_key = format!("{}|{}", wecom_api(), creds.corpid);
    if let Some((token, at)) = lock(&TOKENS).get(&cache_key) {
        if at.elapsed() < Duration::from_secs(100 * 60) {
            return Ok(token.clone());
        }
    }
    let resp = client()
        .get(&format!(
            "{}/gettoken?corpid={}&corpsecret={}",
            wecom_api(),
            creds.corpid.trim(),
            creds.app_secret.trim()
        ))
        .call()
        .map_err(|e| format!("企业微信 token 申请失败：{e}"))?;
    let body = parse_json(resp)?;
    let token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            format!(
                "企业微信 token 未签发：{}",
                body.get("errmsg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            )
        })?
        .to_string();
    lock(&TOKENS).insert(cache_key, (token.clone(), Instant::now()));
    Ok(token)
}

/// 应用消息文本载荷：字段只有接收人与回复文本本身（出站零采集红线）
fn wecom_send_body(reply: &ReplyCtx, text: &str, agentid: i64) -> Value {
    json!({ "touser": reply.peer, "msgtype": "text", "agentid": agentid, "text": { "content": text } })
}

impl ChannelTransport for WecomChannel {
    fn kind(&self) -> &'static str {
        "wecom"
    }
    fn detect(&self, creds: &Creds) -> Result<(), String> {
        let miss = creds.missing_for("wecom");
        if !miss.is_empty() {
            return Err(format!("凭据要填完整：缺{miss}"));
        }
        wecom_token(creds).map(|_| ())
    }
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        _on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String> {
        let miss = creds.missing_for("wecom");
        if !miss.is_empty() {
            return Err(format!("凭据不完整：缺{miss}"));
        }
        // 回调依赖型渠道（负责人 1214 §12 裁定降级）：发送方向驻留——上报状态后挂起等停机信号，
        // 绝不错误热循环打爆日志（真断连的退避重连是 run_loop 的事，这里不 Err）
        on_status("仅发送：回复可送达；收消息需公网回调服务器，本应用不引入第三方公网服务");
        while !nap(stop, Duration::from_secs(2)) {}
        Ok(())
    }
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String> {
        let miss = creds.missing_for("wecom");
        if !miss.is_empty() {
            return Err(format!("凭据要填完整：缺{miss}"));
        }
        let agentid: i64 = creds
            .agentid
            .trim()
            .parse()
            .map_err(|_| "AgentId 应为纯数字（企业微信管理后台应用页可见）".to_string())?;
        let token = wecom_token(creds).map_err(|e| format!("企业微信发送失败：{e}"))?;
        let resp = client()
            .post(&format!(
                "{}/message/send?access_token={token}",
                wecom_api()
            ))
            .send_string(&wecom_send_body(reply, text, agentid).to_string())
            .map_err(|e| format!("企业微信发送失败：{e}"))?;
        let body = parse_json(resp).map_err(|e| format!("企业微信发送失败：{e}"))?;
        let code = body.get("errcode").and_then(Value::as_i64).unwrap_or(0);
        if code != 0 {
            return Err(format!(
                "企业微信发送失败（errcode {code}）：{}",
                body.get("errmsg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            ));
        }
        Ok(())
    }
}

// ---------- 公众号（客服消息；回调依赖 → 仅发送驻留） ----------

const MP_API: &str = "https://api.weixin.qq.com/cgi-bin";

fn mp_api() -> String {
    seam("NOVA_MSG_MP_API", MP_API)
}

/// access_token（appid + secret 签发，官方约 2h，提前 20 分钟刷新）
fn mp_token(creds: &Creds) -> Res<String> {
    static TOKENS: LazyLock<Mutex<HashMap<String, (String, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    let cache_key = format!("{}|{}", mp_api(), creds.app_id);
    if let Some((token, at)) = lock(&TOKENS).get(&cache_key) {
        if at.elapsed() < Duration::from_secs(100 * 60) {
            return Ok(token.clone());
        }
    }
    let resp = client()
        .get(&format!(
            "{}/token?grant_type=client_credential&appid={}&secret={}",
            mp_api(),
            creds.app_id.trim(),
            creds.app_secret.trim()
        ))
        .call()
        .map_err(|e| format!("公众号 token 申请失败：{e}"))?;
    let body = parse_json(resp)?;
    let token = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            format!(
                "公众号 token 未签发：{}（errcode {}）",
                body.get("errmsg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误"),
                body.get("errcode").and_then(Value::as_i64).unwrap_or(0)
            )
        })?
        .to_string();
    lock(&TOKENS).insert(cache_key, (token.clone(), Instant::now()));
    Ok(token)
}

/// 客服消息文本载荷：字段只有接收人与回复文本本身（出站零采集红线）
fn mp_send_body(reply: &ReplyCtx, text: &str) -> Value {
    json!({ "touser": reply.peer, "msgtype": "text", "text": { "content": text } })
}

impl ChannelTransport for MpChannel {
    fn kind(&self) -> &'static str {
        "mp"
    }
    fn detect(&self, creds: &Creds) -> Result<(), String> {
        let miss = creds.missing_for("mp");
        if !miss.is_empty() {
            return Err(format!("凭据要填完整：缺{miss}"));
        }
        mp_token(creds).map(|_| ())
    }
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        _on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String> {
        let miss = creds.missing_for("mp");
        if !miss.is_empty() {
            return Err(format!("凭据不完整：缺{miss}"));
        }
        on_status(
            "仅发送：回复可送达；收消息需公众号服务器配置（公网回调），本应用不引入第三方公网服务",
        );
        while !nap(stop, Duration::from_secs(2)) {}
        Ok(())
    }
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String> {
        let miss = creds.missing_for("mp");
        if !miss.is_empty() {
            return Err(format!("凭据要填完整：缺{miss}"));
        }
        let token = mp_token(creds).map_err(|e| format!("公众号发送失败：{e}"))?;
        let resp = client()
            .post(&format!(
                "{}/message/custom/send?access_token={token}",
                mp_api()
            ))
            .send_string(&mp_send_body(reply, text).to_string())
            .map_err(|e| format!("公众号发送失败：{e}"))?;
        let body = parse_json(resp).map_err(|e| format!("公众号发送失败：{e}"))?;
        let code = body.get("errcode").and_then(Value::as_i64).unwrap_or(0);
        if code != 0 {
            return Err(format!(
                "公众号发送失败（errcode {code}）：{}——客服消息只能在用户 48 小时内互动过之后发送",
                body.get("errmsg")
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误")
            ));
        }
        Ok(())
    }
}

// ---------- 个人微信（本机微信桥客户端；WeChatFerry 类桥，Windows） ----------

/// 本机桥最小协议（桥由用户在本机运行，Nova 只做 HTTP 客户端）：
/// - GET  {base}/ping                  → 200 即存活（detect 用）
/// - GET  {base}/messages?after=<id>   → {"messages":[{"id":递增整数,"from":"wxid 或群 id","sender":"昵称","text":"文本","group":布尔}]}
/// - POST {base}/send {"to":"…","text":"…"} → {"ok":true}
/// 桥地址存凭据 bridge_url；可选鉴权 Token 存 app_secret 位，以 `Authorization: Bearer <token>` 携带
const BRIDGE_POLL_SECS: u64 = 2;
const BRIDGE_GUIDE: &str = "请先在本机运行微信客户端与微信桥服务（WeChatFerry 类开源桥，Windows），再把桥地址（如 http://127.0.0.1:10086）填入凭据";

/// 桥 GET 请求（带可选鉴权头）→ JSON
fn bridge_get(base: &str, path: &str, creds: &Creds) -> Res<Value> {
    let mut req = client().get(&format!("{base}{path}"));
    let token = creds.app_secret.trim();
    if !token.is_empty() {
        req = req.set("Authorization", &format!("Bearer {token}"));
    }
    let resp = req
        .call()
        .map_err(|e| format!("微信桥连接失败：{e}。{BRIDGE_GUIDE}"))?;
    parse_json(resp).map_err(|e| format!("微信桥响应异常：{e}。{BRIDGE_GUIDE}"))
}

/// 桥消息行 → InboundMsg（空 from / 非文本行忽略：不进会话）
fn wx_bridge_event(m: &Value) -> Option<InboundMsg> {
    let peer = m
        .get("from")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if peer.is_empty() {
        return None;
    }
    let text = m
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .chars()
        .take(TEXT_MAX)
        .collect::<String>();
    if text.is_empty() {
        return None;
    }
    let group = m
        .get("group")
        .and_then(Value::as_bool)
        .unwrap_or(peer.ends_with("@chatroom"));
    let bridge_msg_id = m.get("id").and_then(Value::as_i64).unwrap_or(0).to_string();
    Some(InboundMsg {
        reply: ReplyCtx {
            peer: peer.clone(),
            group,
            msg_id: bridge_msg_id.clone(),
        },
        peer,
        sender: m
            .get("sender")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        group,
        text,
        event_id: bridge_msg_id,
    })
}

impl ChannelTransport for WxPersonalChannel {
    fn kind(&self) -> &'static str {
        "wxpersonal"
    }
    fn detect(&self, creds: &Creds) -> Result<(), String> {
        let base = creds.bridge_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(format!("凭据要填完整：缺微信桥地址。{BRIDGE_GUIDE}"));
        }
        bridge_get(&base, "/ping", creds).map(|_| ())
    }
    fn session(
        &self,
        creds: &Creds,
        on_status: &dyn Fn(&str),
        on_inbound: &mut dyn FnMut(InboundMsg),
        stop: &AtomicBool,
    ) -> Result<(), String> {
        let base = creds.bridge_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(format!("凭据不完整：缺微信桥地址。{BRIDGE_GUIDE}"));
        }
        // 先做一次存活探测：桥未运行时给利他安装引导，而不是裸连接错误
        bridge_get(&base, "/ping", creds).map_err(|e| format!("未连上微信桥：{e}"))?;
        on_status("已连接微信桥");
        let mut after: i64 = 0;
        loop {
            if nap(stop, Duration::from_secs(BRIDGE_POLL_SECS)) {
                return Ok(());
            }
            let body = bridge_get(&base, &format!("/messages?after={after}"), creds)?;
            for m in body
                .get("messages")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[])
            {
                let id = m.get("id").and_then(Value::as_i64).unwrap_or(0);
                if id > after {
                    after = id;
                }
                if let Some(msg) = wx_bridge_event(m) {
                    on_inbound(msg);
                }
            }
        }
    }
    fn send(&self, creds: &Creds, reply: &ReplyCtx, text: &str) -> Result<(), String> {
        let base = creds.bridge_url.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return Err(format!("凭据要填完整：缺微信桥地址。{BRIDGE_GUIDE}"));
        }
        let mut req = client()
            .post(&format!("{base}/send"))
            .set("Content-Type", "application/json");
        let token = creds.app_secret.trim();
        if !token.is_empty() {
            req = req.set("Authorization", &format!("Bearer {token}"));
        }
        let resp = req
            .send_string(&json!({ "to": reply.peer, "text": text }).to_string())
            .map_err(|e| format!("微信桥发送失败：{e}。{BRIDGE_GUIDE}"))?;
        let body = parse_json(resp).map_err(|e| format!("微信桥响应异常：{e}"))?;
        if body.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(format!("微信桥发送失败：{}", body));
        }
        Ok(())
    }
}

// ---------- 运行时枢纽：连接线程 / 入站入库 / 回复 ----------

struct RunHandle {
    stop: Arc<AtomicBool>,
    /// 线程代次：重启（凭据/配置变更）时旧线程的收尾不得摘掉新线程的登记
    generation: u64,
}

static RUNS: LazyLock<Mutex<HashMap<String, RunHandle>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static RUN_GEN: AtomicU64 = AtomicU64::new(1);
/// 通道连接态（channel_id → 文案）：msg_channels 状态卡读取
static STATUS: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// 入站认领（root#conversation_id）：多窗口同库都收到 msg-inbound 时，先认领者跑 AI 环
static CLAIMED: LazyLock<Mutex<std::collections::HashSet<String>>> =
    LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));

fn set_status(id: &str, text: &str) {
    lock(&STATUS).insert(id.to_string(), text.to_string());
}

/// 通道连接态文案（msg_channels 投影用）：enabled 与凭据状态合成
pub fn status_of(id: &str, enabled: bool, configured: bool) -> String {
    if !enabled {
        return "已停用".into();
    }
    if !configured {
        return "未配置凭据".into();
    }
    lock(&STATUS)
        .get(id)
        .cloned()
        .unwrap_or_else(|| "启动中".into())
}

/// 重启某通道的连接线程（upsert/凭据变更/停用后调用）：立即停旧线程，下一次 sync 补起新线程
pub fn restart_channel(id: &str) {
    if let Some(handle) = lock(&RUNS).remove(id) {
        handle.stop.store(true, Ordering::SeqCst);
    }
    set_status(id, "已停止");
}

/// 与设置对账（bootstrap / upsert / toggle / set_settings 后调用）：
/// 停掉已停用或已删除的连接线程，补起新启用的
pub fn sync_channels(app: &crate::state::App, home: &Path) {
    let s = settings::load_dir(home);
    let want: std::collections::HashSet<&str> = s
        .channels
        .iter()
        .filter(|c| c.enabled)
        .map(|c| c.id.as_str())
        .collect();
    {
        let mut runs = lock(&RUNS);
        for id in runs.keys().cloned().collect::<Vec<_>>() {
            if !want.contains(id.as_str()) {
                if let Some(run) = runs.remove(&id) {
                    run.stop.store(true, Ordering::SeqCst);
                }
            }
        }
    }
    // 锁已释放再起线程（start_channel 也要进同一张表，嵌套会死锁）
    for c in s
        .channels
        .iter()
        .filter(|c| c.enabled && want.contains(c.id.as_str()))
    {
        if lock(&RUNS).contains_key(&c.id) {
            continue;
        }
        start_channel(app.clone(), home.to_path_buf(), c.clone());
    }
}

fn start_channel(app: crate::state::App, home: PathBuf, cfg: ChannelConfig) {
    let stop = Arc::new(AtomicBool::new(false));
    let generation = RUN_GEN.fetch_add(1, Ordering::SeqCst);
    lock(&RUNS).insert(
        cfg.id.clone(),
        RunHandle {
            stop: stop.clone(),
            generation,
        },
    );
    set_status(&cfg.id, "启动中");
    let name = format!("msg-{}", cfg.id);
    let _ = std::thread::Builder::new()
        .name(name)
        .spawn(move || run_loop(app, home, cfg, stop, generation));
}

/// 连接线程主循环：凭据齐备才碰网络（无凭据 = 零网络本地等待）；断线退避重连
fn run_loop(
    app: crate::state::App,
    home: PathBuf,
    cfg: ChannelConfig,
    stop: Arc<AtomicBool>,
    generation: u64,
) {
    let id = cfg.id.clone();
    let mut attempts: u32 = 0;
    loop {
        // 本代已被更新的登记取代（重启/重复对账）：主动让位退出，绝不双线程同时吃一个渠道
        if !lock(&RUNS)
            .get(&id)
            .is_some_and(|h| h.generation == generation)
        {
            break;
        }
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let s = settings::load_dir(&home);
        let Some(cur) = s.channels.iter().find(|c| c.id == id) else {
            break;
        }; // 通道已删除
        if !cur.enabled {
            break; // 已停用（toggle 走 sync_channels 重启语义）
        }
        let Some(creds) = creds_get(&id) else {
            set_status(&id, "未配置凭据，填好后自动连接");
            if nap(&stop, Duration::from_secs(30)) {
                break;
            }
            continue;
        };
        let transport = match transport_of(&cfg.kind) {
            Ok(t) => t,
            Err(e) => {
                set_status(&id, &e);
                break;
            }
        };
        attempts += 1;
        let app2 = app.clone();
        let home2 = home.clone();
        let cfg2 = cfg.clone();
        let creds2 = creds.clone();
        let result = transport.session(
            &creds2,
            &|st| set_status(&id, st),
            &mut |msg| ingest(&app2, &home2, &cfg2, &creds2, msg),
            &stop,
        );
        match result {
            Ok(()) => {
                set_status(&id, "连接已断开，5 秒后重连");
                attempts = 0;
                if nap(&stop, Duration::from_secs(5)) {
                    break;
                }
            }
            Err(e) => {
                let backoff = (5u64 * attempts as u64).min(60);
                set_status(&id, &format!("连接失败：{e}（{backoff} 秒后重试）"));
                if nap(&stop, Duration::from_secs(backoff)) {
                    break;
                }
            }
        }
    }
    set_status(&id, "已停止");
    // 只摘自己那一代的登记：重启后新线程已换新登记，旧线程收尾不得误摘
    let mut runs = lock(&RUNS);
    if runs.get(&id).is_some_and(|h| h.generation == generation) {
        runs.remove(&id);
    }
}

/// 可中断睡眠：true = 期间被要求停止
fn nap(stop: &AtomicBool, d: Duration) -> bool {
    let deadline = Instant::now() + d;
    while Instant::now() < deadline {
        if stop.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200).min(deadline - Instant::now()));
    }
    stop.load(Ordering::SeqCst)
}

/// 入站入库（连接线程回调）：找/建 peer 会话 → 落 msg_peers 映射 → `msg-inbound` 事件交前端对话环。
/// 非文本消息（text 空）只回固定提示语，不进会话。这里绝不写知识库文件——写盘唯一通道仍是 Diff 门
fn ingest(
    app: &crate::state::App,
    home: &Path,
    cfg: &ChannelConfig,
    creds: &Creds,
    msg: InboundMsg,
) {
    let now = now_secs();
    if msg.text.is_empty() {
        // 不支持的消息类型：固定提示，不落会话（收不动就明说）
        if let Ok(t) = transport_of(&cfg.kind) {
            let _ = t.send(creds, &msg.reply, UNSUPPORTED_TEXT);
        }
        return;
    }
    let s = settings::load_dir(home);
    let Some(root) = s.last_vault.clone() else {
        tracing::warn!(
            "messaging: 收到 {} 消息但没有已打开的知识库，消息未处理",
            cfg.id
        );
        return;
    };
    let channel_name = s
        .channels
        .iter()
        .find(|c| c.id == cfg.id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| cfg.name.clone());
    let default_runtime = s.agent_default_runtime.clone();
    let text = msg.text.clone();
    let reply = serde_json::to_string(&msg.reply).unwrap_or_default();
    let kind = cfg.kind.clone();
    let opened = app.db().with(&root, |conn| {
        let (conv_id, is_new) = match peer_conversation(conn, &cfg.id, &msg.peer)? {
            Some(id) => (id, false),
            None => {
                let id = crate::ai::conversation_new(conn, &root, &format!("{channel_name} · {}", short_peer(&msg.sender, &msg.peer)), default_runtime.as_deref())?;
                (id, true)
            }
        };
        conn.execute(
            "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(channel_id, peer) DO UPDATE SET conversation_id = ?3, sender = ?4, reply_json = ?5, last_at = ?6",
            rusqlite::params![cfg.id, msg.peer, conv_id, msg.sender, reply, now],
        )
        .map_err(str_err)?;
        let runtime: Option<String> = conn.query_row("SELECT runtime FROM ai_conversations WHERE id = ?1", [conv_id], |r| r.get(0)).map_err(str_err)?;
        let _ = settings::touch_channel_dir(home, &cfg.id, now);
        let _ = is_new; // 语义留痕：新会话在事件 payload 里由前端按 conversation 首轮识别
        Ok::<_, String>((conv_id, runtime))
    });
    let (conv_id, runtime) = match opened {
        Ok(v) => v,
        Err(e) => {
            tracing::error!("messaging: 入站入库失败（{kind}）：{e}");
            return;
        }
    };
    app.emit_value(
        "msg-inbound",
        json!({
            "root": root,
            "channel_id": cfg.id,
            "channel_name": channel_name,
            "kind": kind,
            "peer": msg.peer,
            "sender": msg.sender,
            "text": text,
            "event_id": msg.event_id,
            "conversation_id": conv_id,
            "runtime": runtime,
        }),
    );
}

fn str_err(e: rusqlite::Error) -> String {
    e.to_string()
}

fn short_peer(sender: &str, peer: &str) -> String {
    if sender.is_empty() {
        peer.to_string()
    } else {
        sender.to_string()
    }
}

/// 认领一条入站消息（前端多窗口去重）：true = 由本次调用负责跑 AI 环。
/// 键 = root#event_id（终审 B1：会话级键会让同会话第二条消息永不认领）；
/// 渠道没给消息 id 时退化为一次性键——宁可多窗口重复也不吞消息
pub fn claim(root: &str, event_id: &str) -> bool {
    let key = if event_id.is_empty() {
        format!("{root}#anon#{}", now_secs())
    } else {
        format!("{root}#{event_id}")
    };
    lock(&CLAIMED).insert(key)
}

/// msg_peers 里 (channel, peer) → 会话 id
fn peer_conversation(conn: &Conn, channel_id: &str, peer: &str) -> Result<Option<i64>, String> {
    conn.query_row(
        "SELECT conversation_id FROM msg_peers WHERE channel_id = ?1 AND peer = ?2",
        [channel_id, peer],
        |r| r.get::<_, i64>(0),
    )
    .map(Some)
    .or_else(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => Ok(None),
        e => Err(str_err(e)),
    })
}

/// 出站回复（msg_reply 命令核）：凭据 + peer 映射 + 渠道实现，载荷只有回复文本本身
pub fn send_reply(
    app: &crate::state::App,
    home: &Path,
    root: &str,
    channel_id: &str,
    conversation_id: i64,
    text: &str,
) -> Res<()> {
    if text.trim().is_empty() {
        return Err("回复内容为空".into());
    }
    let s = settings::load_dir(home);
    let Some(cfg) = s.channels.iter().find(|c| c.id == channel_id) else {
        return Err("该消息通道已被删除".into());
    };
    let creds = creds_get(channel_id).ok_or("该通道还没有配置凭据，请到消息通道里补全后再试")?;
    let (peer, reply_json) =
        app.db().with(root, |conn| {
            conn.query_row(
            "SELECT peer, reply_json FROM msg_peers WHERE channel_id = ?1 AND conversation_id = ?2",
            rusqlite::params![channel_id, conversation_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(|e| format!("找不到这条会话的入站来源（可能库索引被重建过）：{}", str_err(e)))
        })?;
    let ctx: ReplyCtx =
        serde_json::from_str(&reply_json).map_err(|e| format!("回复定位数据损坏：{e}"))?;
    let reply = if ctx.peer.is_empty() {
        ReplyCtx { peer, ..ctx }
    } else {
        ctx
    };
    transport_of(&cfg.kind)?.send(&creds, &reply, text)
}

// ---------- msg_peers 查询（V27 表） ----------

/// 入站会话列表（插件视图）：通道来源 + 最近消息时间 + 会话标题
pub fn inbound_list(conn: &Conn, limit: usize, offset: usize) -> Res<Vec<Value>> {
    let mut stmt = conn
        .prepare(
            "SELECT p.channel_id, p.peer, p.sender, p.last_at, p.conversation_id, COALESCE(c.title, ''), COALESCE(c.updated_at, 0)
             FROM msg_peers p LEFT JOIN ai_conversations c ON c.id = p.conversation_id
             ORDER BY p.last_at DESC LIMIT ?1 OFFSET ?2",
        )
        .map_err(str_err)?;
    let rows = stmt
        .query_map(
            rusqlite::params![limit.clamp(1, 200) as i64, offset as i64],
            |r| {
                Ok(json!({
                    "channel_id": r.get::<_, String>(0)?,
                    "peer": r.get::<_, String>(1)?,
                    "sender": r.get::<_, String>(2)?,
                    "last_at": r.get::<_, i64>(3)?,
                    "conversation_id": r.get::<_, i64>(4)?,
                    "title": r.get::<_, String>(5)?,
                    "updated_at": r.get::<_, i64>(6)?,
                }))
            },
        )
        .map_err(str_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(str_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read as _, Write as _};

    /// 钥匙串与环境缝（NOVA_MSG_*）都是进程级全局：碰它们的测试统一串行
    /// （Windows 凭据管理器并发写读有竞争——实测并行下 set 后立刻 get 偶发读空）
    fn msg_tests_lock() -> std::sync::MutexGuard<'static, ()> {
        static KEYRING_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        match KEYRING_LOCK.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    // ---------- 解析器（纯函数） ----------

    #[test]
    fn feishu_p2p_text_event_parses_to_inbound() {
        let v = json!({
            "headers": { "event_type": "im.message.receive_v1" },
            "payload": { "event": {
                "sender": { "sender_id": { "open_id": "ou_abc" } },
                "message": { "chat_type": "p2p", "chat_id": "oc_1", "message_id": "om_1", "message_type": "text", "content": "{\"text\":\"你好\"}" },
            } }
        });
        let m = feishu_event(&v).expect("应解析出消息");
        assert_eq!(m.peer, "oc_1");
        assert_eq!(m.sender, "ou_abc");
        assert_eq!(m.text, "你好");
        assert!(!m.reply.group);
        assert_eq!(m.reply.msg_id, "om_1");
    }

    #[test]
    fn feishu_group_requires_at_mention_and_strips_it() {
        let base = |content: &str| {
            json!({
                "payload": { "event": {
                    "sender": { "sender_id": { "open_id": "ou_x" } },
                    "message": { "chat_type": "group", "chat_id": "oc_g", "message_id": "om_g", "message_type": "text", "content": content },
                } }
            })
        };
        assert!(
            feishu_event(&base("{\"text\":\"没@机器人\"}")).is_none(),
            "群聊未 @ 忽略"
        );
        let m = feishu_event(&base(
            "{\"text\":\"<at user_id=\\\"ou_bot\\\">@助手</at> 帮我查\"}",
        ))
        .expect("@ 后响应");
        assert_eq!(m.text, "帮我查", "@ 片段剔除");
        assert!(m.reply.group);
    }

    #[test]
    fn feishu_non_text_keeps_empty_text_for_unsupported_reply() {
        let v = json!({
            "payload": { "event": {
                "sender": { "sender_id": { "open_id": "ou_x" } },
                "message": { "chat_type": "p2p", "chat_id": "oc_2", "message_id": "om_2", "message_type": "image", "content": "{\"image_key\":\"k\"}" },
            } }
        });
        let m = feishu_event(&v).expect("非文本也回消息（固定提示语）");
        assert_eq!(m.text, "", "text 空 = ingest 回固定提示、不进会话");
    }

    #[test]
    fn feishu_other_event_types_are_ignored() {
        let v = json!({ "payload": { "event": { "message": { "chat_type": "p2p", "chat_id": "oc_3" } } } });
        assert!(feishu_event(&v).is_none(), "缺 message_type/content 不炸");
    }

    #[test]
    fn qq_c2c_and_group_dispatch_parse() {
        let c2c = json!({ "op": 0, "t": "C2C_MESSAGE_CREATE", "d": {
            "id": "msgid_1", "content": "在吗", "author": { "user_openid": "u_open" } } });
        let m = qq_dispatch(&c2c, false).expect("C2C 解析");
        assert_eq!(m.peer, "u_open");
        assert_eq!(m.sender, "u_open");
        assert!(!m.group);
        assert_eq!(m.reply.msg_id, "msgid_1");

        let grp = json!({ "op": 0, "t": "GROUP_AT_MESSAGE_CREATE", "d": {
            "id": "msgid_2", "group_openid": "g_open", "content": " @机器人 开会了 ",
            "author": { "member_openid": "m_open" } } });
        let m = qq_dispatch(&grp, true).expect("群事件解析");
        assert_eq!(m.peer, "g_open");
        assert_eq!(m.sender, "m_open");
        assert_eq!(m.text, "@机器人 开会了", "前后空白剔除");
        assert!(m.group);
    }

    #[test]
    fn strip_at_tags_handles_self_closing_and_plain() {
        assert_eq!(strip_at_tags("<at user_id=\"ou_1\"></at> hi"), " hi");
        assert_eq!(strip_at_tags("<at user_id=\"ou_1\"/> hi"), " hi");
        assert_eq!(
            strip_at_tags("普通 <b>html</b> 不动"),
            "普通 <b>html</b> 不动"
        );
    }

    // ---------- 注册表 ----------

    #[test]
    fn registry_resolves_all_five_kinds() {
        for kind in CHANNEL_KINDS {
            assert_eq!(transport_of(kind).unwrap().kind(), kind, "五渠道都有真实现");
        }
        assert!(transport_of("hack").is_err());
    }

    // ---------- A2 渠道：凭据口径与载荷字段（纯函数） ----------

    #[test]
    fn creds_missing_fields_by_kind() {
        let base = Creds {
            app_id: "a".into(),
            app_secret: "s".into(),
            ..Default::default()
        };
        assert_eq!(base.missing_for("feishu"), "");
        assert_eq!(base.missing_for("mp"), "");
        // wecom 需要 corpid/secret/agentid 三件
        assert_eq!(base.missing_for("wecom"), "企业 ID（corpid）");
        let no_secret = Creds {
            corpid: "c".into(),
            agentid: "1".into(),
            app_secret: String::new(),
            ..base.clone()
        };
        assert_eq!(no_secret.missing_for("wecom"), "应用 Secret");
        let wecom = Creds {
            app_secret: "s".into(),
            ..no_secret
        };
        assert_eq!(
            wecom.missing_for("wecom"),
            "",
            "wecom 三件齐备后不再落回通用检查"
        );
        // wxpersonal 只看桥地址（Token 可选）
        assert_eq!(base.missing_for("wxpersonal"), "微信桥地址");
        assert_eq!(
            Creds {
                bridge_url: " http://127.0.0.1:1 ".into(),
                ..Default::default()
            }
            .missing_for("wxpersonal"),
            ""
        );
        // serde default 兼容旧存量（只有两项的 JSON 反序列化不炸）
        let old: Creds = serde_json::from_str(r#"{"app_id":"a","app_secret":"s"}"#).unwrap();
        assert_eq!(old, base, "旧两项存量 JSON 反序列化补齐扩展字段默认空");
    }

    #[test]
    fn wecom_and_mp_payloads_carry_only_peer_and_reply_text() {
        let reply = ReplyCtx {
            peer: "member1".into(),
            group: false,
            msg_id: String::new(),
        };
        let w = wecom_send_body(&reply, "回复文本", 1000002);
        assert_eq!(w["touser"], "member1");
        assert_eq!(w["agentid"], 1000002, "agentid 为数字");
        assert_eq!(w["msgtype"], "text");
        assert_eq!(w["text"]["content"], "回复文本");
        assert_eq!(
            w.as_object().unwrap().len(),
            4,
            "载荷不夹带任何笔记内容/查询词（零采集）"
        );
        let m = mp_send_body(&reply, "公号回复");
        assert_eq!(m["touser"], "member1");
        assert_eq!(m["msgtype"], "text");
        assert_eq!(m["text"]["content"], "公号回复");
        assert_eq!(
            m.as_object().unwrap().len(),
            3,
            "载荷不夹带任何笔记内容/查询词（零采集）"
        );
    }

    #[test]
    fn wx_bridge_event_parses_text_and_skips_non_text() {
        let m = wx_bridge_event(
            &json!({ "id": 7, "from": "wxid_a", "sender": "甲", "text": "你好", "group": false }),
        )
        .expect("文本行解析");
        assert_eq!(m.peer, "wxid_a");
        assert_eq!(m.sender, "甲");
        assert_eq!(m.text, "你好");
        assert!(!m.group);
        assert_eq!(m.reply.msg_id, "7");
        // 群 id 后缀兜底判群
        let g = wx_bridge_event(&json!({ "id": 8, "from": "123@chatroom", "text": "在吗" }))
            .expect("群行解析");
        assert!(g.group);
        // 空文本 / 空 from 忽略
        assert!(wx_bridge_event(&json!({ "id": 9, "from": "wxid_b", "text": "" })).is_none());
        assert!(wx_bridge_event(&json!({ "id": 10, "from": "", "text": "x" })).is_none());
    }

    #[test]
    fn wxpersonal_detect_without_bridge_gives_install_guide() {
        let _g = msg_tests_lock();
        // 空地址 = 明确缺项文案
        let e = transport_of("wxpersonal")
            .unwrap()
            .detect(&Creds::default())
            .unwrap_err();
        assert!(e.contains("微信桥地址"));
        // 地址指向无人监听的端口 = 利他安装引导（不裸抛连接错误）
        let gate = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_port = gate.local_addr().unwrap().port();
        drop(gate);
        let creds = Creds {
            bridge_url: format!("http://127.0.0.1:{dead_port}"),
            ..Default::default()
        };
        let e = transport_of("wxpersonal")
            .unwrap()
            .detect(&creds)
            .unwrap_err();
        assert!(
            e.contains("微信桥") && e.contains("WeChatFerry"),
            "实际文案：{e}"
        );
    }

    /// 假服务 E2E（真实 HTTP 往返，零真网）：企业微信/公众号走 env 缝指向本地假服务并断言
    /// 载荷字段；个人微信桥走凭据里的桥地址，收（轮询）发（send 载荷+鉴权头）往返
    #[test]
    fn fake_services_round_trip_wecom_mp_and_bridge() {
        let _g = msg_tests_lock(); // env 缝是进程级全局：本测试独占串行
        let log: Arc<Mutex<Vec<(String, String, String)>>> = Arc::new(Mutex::new(Vec::new())); // (tag, path, body)

        // ---- 企业微信：detect（gettoken）+ send（message/send 载荷断言）----
        let wlog = log.clone();
        let wecom = FakeHttp::start(move |_method, path, body, _auth| {
            wlog.lock()
                .unwrap()
                .push(("WC".into(), path.to_string(), body.to_string()));
            if path.starts_with("/gettoken") {
                assert!(
                    path.contains("corpid=corp1") && path.contains("corpsecret=sec"),
                    "gettoken 带企业凭据：{path}"
                );
                (200, r#"{"access_token":"wtok","expires_in":7200}"#.into())
            } else if path.starts_with("/message/send") {
                let v: Value = serde_json::from_str(body).unwrap();
                assert_eq!(v["touser"], "member1");
                assert_eq!(v["agentid"], 1000002);
                assert_eq!(v["msgtype"], "text");
                assert_eq!(v["text"]["content"], "回复文本", "载荷只有回复文本本身");
                (200, r#"{"errcode":0,"errmsg":"ok"}"#.into())
            } else {
                (404, "{}".into())
            }
        });
        // SAFETY: 单测进程内设置测试缝；msg_tests_lock 保证与其它用例互斥
        unsafe { std::env::set_var("NOVA_MSG_WECOM_API", &wecom.url) };
        let wc = transport_of("wecom").unwrap();
        let wcreds = Creds {
            app_secret: "sec".into(),
            corpid: "corp1".into(),
            agentid: "1000002".into(),
            ..Default::default()
        };
        wc.detect(&wcreds).expect("wecom detect 往返");
        wc.send(
            &wcreds,
            &ReplyCtx {
                peer: "member1".into(),
                ..Default::default()
            },
            "回复文本",
        )
        .expect("wecom send 往返");
        {
            let lg = log.lock().unwrap();
            assert_eq!(
                lg.iter()
                    .filter(|(_, p, _)| p.starts_with("/gettoken"))
                    .count(),
                1,
                "token 缓存：detect+send 只申请一次"
            );
            assert!(
                lg.iter()
                    .any(|(_, p, b)| p.starts_with("/message/send") && b.contains("回复文本")),
                "发送方向真实 HTTP 往返"
            );
        }
        drop(wecom);

        // ---- 公众号：同形态 ----
        let mlog = log.clone();
        let mp = FakeHttp::start(move |_method, path, body, _auth| {
            mlog.lock()
                .unwrap()
                .push(("MP".into(), path.to_string(), body.to_string()));
            if path.starts_with("/token") {
                assert!(
                    path.contains("appid=mp1") && path.contains("secret=ms"),
                    "token 带公众号凭据：{path}"
                );
                (200, r#"{"access_token":"mtok","expires_in":7200}"#.into())
            } else if path.starts_with("/message/custom/send") {
                let v: Value = serde_json::from_str(body).unwrap();
                assert_eq!(v["touser"], "openid9");
                assert_eq!(v["msgtype"], "text");
                assert_eq!(v["text"]["content"], "公号回复");
                (200, r#"{"errcode":0,"errmsg":"ok"}"#.into())
            } else {
                (404, "{}".into())
            }
        });
        // SAFETY: 同上
        unsafe { std::env::set_var("NOVA_MSG_MP_API", &mp.url) };
        let mc = transport_of("mp").unwrap();
        let mcreds = Creds {
            app_id: "mp1".into(),
            app_secret: "ms".into(),
            ..Default::default()
        };
        mc.detect(&mcreds).expect("mp detect 往返");
        mc.send(
            &mcreds,
            &ReplyCtx {
                peer: "openid9".into(),
                ..Default::default()
            },
            "公号回复",
        )
        .expect("mp send 往返");
        drop(mp);

        // ---- 个人微信桥：ping → 轮询收到入站 → 按入站 peer 回发（载荷+鉴权头断言）----
        let queue: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(vec![
            json!({ "id": 7, "from": "wxid_a", "sender": "甲", "text": "你好", "group": false }),
        ]));
        let q2 = queue.clone();
        let blog = log.clone();
        let bridge = FakeHttp::start(move |_method, path, body, auth| {
            blog.lock()
                .unwrap()
                .push(("WX".into(), path.to_string(), body.to_string()));
            if path.starts_with("/ping") {
                assert_eq!(auth, "Bearer bridge-tok", "桥鉴权头携带可选 Token");
                (200, r#"{"ok":true}"#.into())
            } else if path.starts_with("/messages") {
                let after: i64 = path
                    .split("after=")
                    .nth(1)
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let got: Vec<Value> = q2
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|m| m["id"].as_i64().unwrap_or(0) > after)
                    .cloned()
                    .collect();
                (
                    200,
                    serde_json::to_string(&json!({ "messages": got })).unwrap(),
                )
            } else if path.starts_with("/send") {
                let v: Value = serde_json::from_str(body).unwrap();
                assert_eq!(auth, "Bearer bridge-tok", "send 同样带鉴权头");
                assert_eq!(v["to"], "wxid_a", "载荷字段：to");
                assert_eq!(v["text"], "回信", "载荷只有回复文本本身");
                (200, r#"{"ok":true}"#.into())
            } else {
                (404, "{}".into())
            }
        });
        let xc = transport_of("wxpersonal").unwrap();
        let xcreds = Creds {
            bridge_url: bridge.url.clone(),
            app_secret: "bridge-tok".into(),
            ..Default::default()
        };
        xc.detect(&xcreds).expect("桥 detect 往返");
        // 收：会话线程轮询到入站消息；stop 信号让会话尽快干净返回
        let got: Arc<Mutex<Vec<InboundMsg>>> = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (s2, g2, st2, stop2) = (stop.clone(), got.clone(), xcreds.clone(), stop.clone());
        let h = std::thread::spawn(move || {
            xc.session(&st2, &|_| {}, &mut |m| g2.lock().unwrap().push(m), &s2)
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        while got.lock().unwrap().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        let first = got
            .lock()
            .unwrap()
            .first()
            .cloned()
            .expect("桥轮询收到入站消息");
        assert_eq!(
            got.lock().unwrap().len(),
            1,
            "after 游标推进：同一消息不重复进环"
        );
        assert_eq!(first.peer, "wxid_a");
        assert_eq!(first.text, "你好");
        assert_eq!(first.sender, "甲");
        assert_eq!(first.reply.msg_id, "7");
        // 发：按入站定位回一条（桥侧断言载荷与鉴权头）
        xc.send(&xcreds, &first.reply, "回信")
            .expect("桥 send 往返");
        stop.store(true, Ordering::SeqCst);
        drop(stop2);
        h.join()
            .expect("会话线程随 stop 干净退出")
            .expect("stop 路径返回 Ok");
    }

    /// 最小 HTTP/1.1 假服务：每连接一请求（Connection: close）；handler 收
    /// (method, path+query, body, Authorization 头) 回 (状态码, JSON 文本)。Drop 即停
    struct FakeHttp {
        #[allow(dead_code)]
        url: String,
        stop: Arc<AtomicBool>,
    }

    impl FakeHttp {
        fn start(
            handler: impl Fn(&str, &str, &str, &str) -> (u16, String) + Send + Sync + 'static,
        ) -> FakeHttp {
            let listener =
                std::net::TcpListener::bind("127.0.0.1:0").expect("假服务绑定 127.0.0.1");
            let url = format!("http://{}", listener.local_addr().unwrap());
            let stop = Arc::new(AtomicBool::new(false));
            let stop2 = stop.clone();
            std::thread::spawn(move || {
                let _ = listener.set_nonblocking(true);
                while !stop2.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            FakeHttp::serve_once(&mut stream, &handler);
                        }
                        Err(_) => std::thread::sleep(Duration::from_millis(30)),
                    }
                }
            });
            FakeHttp { url, stop }
        }

        fn serve_once(
            stream: &mut std::net::TcpStream,
            handler: &dyn Fn(&str, &str, &str, &str) -> (u16, String),
        ) {
            stream.set_read_timeout(Some(Duration::from_secs(5))).ok();
            let mut data = Vec::new();
            let mut buf = [0u8; 16384];
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => data.extend_from_slice(&buf[..n]),
                    Err(_) => break,
                }
                if let Some(head_end) = find_sub(&data, b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&data[..head_end]).to_string();
                    let clen = head
                        .lines()
                        .find_map(|l| {
                            l.trim()
                                .strip_prefix("Content-Length:")
                                .and_then(|v| v.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if data.len() >= head_end + 4 + clen {
                        break;
                    }
                }
            }
            let head_end = find_sub(&data, b"\r\n\r\n").unwrap_or(data.len());
            let head = String::from_utf8_lossy(&data[..head_end]).to_string();
            let mut lines = head.lines();
            let mut parts = lines.next().unwrap_or("").split_whitespace();
            let method = parts.next().unwrap_or("").to_string();
            let path = parts.next().unwrap_or("").to_string();
            let auth = lines
                .find_map(|l| {
                    l.trim()
                        .strip_prefix("Authorization:")
                        .map(|v| v.trim().to_string())
                })
                .unwrap_or_default();
            let body = String::from_utf8_lossy(&data[(head_end + 4).min(data.len())..]).to_string();
            let (status, resp_body) = handler(&method, &path, &body, &auth);
            let reason = if status == 200 { "OK" } else { "Err" };
            let resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                resp_body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        }
    }

    impl Drop for FakeHttp {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
        hay.windows(needle.len()).position(|w| w == needle)
    }

    // ---------- 凭据与回复上下文 ----------

    #[test]
    fn creds_round_trip_through_keychain() {
        let _g = msg_tests_lock();
        let id = format!("t{}", std::process::id());
        creds_set(
            &id,
            &Creds {
                app_id: "cli_a".into(),
                app_secret: "s3cret".into(),
                ..Default::default()
            },
        )
        .expect("写钥匙串");
        let got = creds_get(&id).expect("读回");
        assert_eq!(
            got,
            Creds {
                app_id: "cli_a".into(),
                app_secret: "s3cret".into(),
                ..Default::default()
            }
        );
        assert!(got.complete());
        // A2 扩展字段随 JSON 进出钥匙串（旧两项存量不受影响）
        creds_set(
            &id,
            &Creds {
                bridge_url: "http://127.0.0.1:1".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(creds_get(&id).unwrap().bridge_url, "http://127.0.0.1:1");
        creds_clear(&id);
        assert!(creds_get(&id).is_none(), "随档清");
    }

    #[test]
    fn reply_ctx_json_round_trip() {
        let ctx = ReplyCtx {
            peer: "oc_9".into(),
            group: true,
            msg_id: "om_9".into(),
        };
        let raw = serde_json::to_string(&ctx).unwrap();
        assert_eq!(serde_json::from_str::<ReplyCtx>(&raw).unwrap(), ctx);
    }

    // ---------- 入站入库（App + 真 V27 库 + 事件桥） ----------

    #[test]
    fn ingest_creates_conversation_and_emits_msg_inbound_once_per_peer() {
        let dir = crate::util::test_dir("msg-ingest");
        let root = dir.join("vault");
        std::fs::create_dir_all(&root).unwrap();
        // 通道段走 save_channels_dir 正路；整对象保存不能注入库历史（B4）：库根走 remember_vault_dir
        settings::save_channels_dir(
            &dir,
            vec![ChannelConfig {
                id: "chf".into(),
                kind: "feishu".into(),
                name: "飞书小助".into(),
                enabled: true,
                ..Default::default()
            }],
        )
        .unwrap();
        settings::remember_vault_dir(&dir, root.to_string_lossy().as_ref()).unwrap();
        let app = crate::state::App::new();
        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        app.set_event_sink(Arc::new(move |event, payload| {
            sink.lock()
                .unwrap()
                .push((event.to_string(), payload.clone()))
        }));

        let cfg = ChannelConfig {
            id: "chf".into(),
            kind: "feishu".into(),
            name: "飞书小助".into(),
            enabled: true,
            ..Default::default()
        };
        let msg = InboundMsg {
            peer: "oc_7".into(),
            group: false,
            sender: "ou_7".into(),
            text: "第一条".into(),
            event_id: "om_7".into(),
            reply: ReplyCtx {
                peer: "oc_7".into(),
                group: false,
                msg_id: "om_7".into(),
            },
        };
        ingest(&app, &dir, &cfg, &Creds::default(), msg.clone());
        ingest(
            &app,
            &dir,
            &cfg,
            &Creds::default(),
            InboundMsg {
                text: "第二条".into(),
                ..msg.clone()
            },
        );

        let got = events.lock().unwrap();
        assert_eq!(got.len(), 2, "两条消息两次事件");
        assert_eq!(got[0].0, "msg-inbound");
        let p0 = got[0].1.clone();
        assert_eq!(p0["channel_id"], "chf");
        assert_eq!(p0["text"], "第一条");
        assert_eq!(p0["root"], root.to_string_lossy().as_ref());
        let conv0 = p0["conversation_id"].as_i64().unwrap();
        let conv1 = got[1].1["conversation_id"].as_i64().unwrap();
        assert_eq!(conv0, conv1, "同一 peer 复用同一会话");

        app.db()
            .with(root.to_string_lossy().as_ref(), |conn| {
                let title: String = conn
                    .query_row(
                        "SELECT title FROM ai_conversations WHERE id = ?1",
                        [conv0],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(title, "飞书小助 · ou_7");
                let runtime: Option<String> = conn
                    .query_row(
                        "SELECT runtime FROM ai_conversations WHERE id = ?1",
                        [conv0],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    runtime, None,
                    "runtime 缺省 NULL = 跟随设置默认（会话级可切）"
                );
                let (n, last): (i64, i64) = conn
                    .query_row(
                        "SELECT COUNT(*), MAX(last_at) FROM msg_peers WHERE channel_id = 'chf'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(n, 1, "同一 peer 一行映射");
                assert!(last > 0);
                Ok::<(), String>(())
            })
            .unwrap();

        // 会话级 runtime 可切（复用 ai_conversations.runtime）且 reply 按会话可定位
        app.db()
            .with(root.to_string_lossy().as_ref(), |conn| {
                crate::ai::conversation_set_runtime(conn, conv0, Some("claude"))?;
                let list = crate::ai::conversation_list(conn, root.to_string_lossy().as_ref())?;
                assert_eq!(
                    list.iter()
                        .find(|c| c.id == conv0)
                        .unwrap()
                        .runtime
                        .as_deref(),
                    Some("claude")
                );
                Ok::<(), String>(())
            })
            .unwrap();
    }

    #[test]
    fn ingest_without_vault_root_is_a_no_op() {
        let dir = crate::util::test_dir("msg-ingest-novault");
        let app = crate::state::App::new();
        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        app.set_event_sink(Arc::new(move |event, payload| {
            sink.lock()
                .unwrap()
                .push((event.to_string(), payload.clone()))
        }));
        let cfg = ChannelConfig {
            id: "x".into(),
            kind: "feishu".into(),
            name: "n".into(),
            enabled: true,
            ..Default::default()
        };
        ingest(
            &app,
            &dir,
            &cfg,
            &Creds::default(),
            InboundMsg {
                peer: "p".into(),
                group: false,
                sender: "s".into(),
                text: "t".into(),
                event_id: String::new(),
                reply: ReplyCtx::default(),
            },
        );
        assert!(events.lock().unwrap().is_empty(), "没有库根 = 零事件零写库");
    }

    #[test]
    fn claim_is_first_window_wins() {
        let key = format!("{}#1", crate::util::test_dir("msg-claim").to_string_lossy());
        assert!(lock(&CLAIMED).insert(key.clone()));
        assert!(!lock(&CLAIMED).insert(key.clone()), "重复认领被拒");
        lock(&CLAIMED).remove(&key);
    }

    // ---------- msg_peers 列表 ----------

    #[test]
    fn inbound_list_joins_conversation_titles() {
        let conn = crate::ai::vector::tests::mem();
        let conv = crate::ai::conversation_new(&conn, "/v", "飞书小助 · 甲", None).unwrap();
        conn.execute(
            "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES ('chf', 'oc_1', ?1, '甲', '{}', 5)",
            [conv],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES ('chq', 'u_1', -1, '', '{}', 9)",
            [],
        )
        .unwrap();
        let rows = inbound_list(&conn, 50, 0).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["channel_id"], "chq", "按最近消息排前");
        assert_eq!(rows[0]["title"], "", "LEFT JOIN 悬空会话不炸");
        assert_eq!(rows[1]["title"], "飞书小助 · 甲");
        assert_eq!(rows[1]["conversation_id"], conv);
    }

    // ---------- send_reply 路由 ----------

    #[test]
    fn send_reply_routes_by_channel_kind_and_reports_missing_pieces() {
        let _g = msg_tests_lock();
        let dir = crate::util::test_dir("msg-reply");
        let root = dir.join("v");
        std::fs::create_dir_all(&root).unwrap();
        // 通道段只由 save_channels_dir 维护；id 带 pid（钥匙串跨测试进程全局，防并行互踩）
        let chf = format!("chf-{}", std::process::id());
        let chw = format!("chw-{}", std::process::id());
        settings::save_channels_dir(
            &dir,
            vec![
                ChannelConfig {
                    id: chf.clone(),
                    kind: "feishu".into(),
                    name: "f".into(),
                    enabled: true,
                    ..Default::default()
                },
                ChannelConfig {
                    id: chw.clone(),
                    kind: "wecom".into(),
                    name: "w".into(),
                    enabled: true,
                    ..Default::default()
                },
            ],
        )
        .unwrap();
        settings::remember_vault_dir(&dir, root.to_string_lossy().as_ref()).unwrap();
        let app = crate::state::App::new();
        app.db().with(root.to_string_lossy().as_ref(), |conn| {
            conn.execute(
                "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES (?1, 'oc_1', 1, '', '{\"peer\":\"oc_1\",\"group\":false,\"msg_id\":\"om\"}', 1)",
                [&chf],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES (?1, 'g_1', 2, '', '{\"peer\":\"g_1\",\"group\":true,\"msg_id\":\"gm\"}', 1)",
                [&chw],
            )
            .unwrap();
            Ok::<(), String>(())
        })
        .unwrap();
        let rt = root.to_string_lossy().to_string();
        // 无凭据 = 明确保留文案（不静默、不网络）
        let e = send_reply(&app, &dir, &rt, &chf, 1, "hi").unwrap_err();
        assert!(e.contains("凭据"), "缺凭据文案：{e}");
        // 凭据在但渠道路由失败（wecom 缺 corpid/agentid = 明确缺项文案，不触网）；chw 的 peer 行挂在会话 2
        creds_set(
            &chw,
            &Creds {
                app_id: "a".into(),
                app_secret: "b".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let e = send_reply(&app, &dir, &rt, &chw, 2, "hi").unwrap_err();
        assert!(e.contains("corpid"), "实际文案：{e}");
        creds_clear(&chw);
        // 空文本拒绝
        assert!(send_reply(&app, &dir, &rt, &chf, 1, "  ").is_err());
        // 未知会话
        assert!(send_reply(&app, &dir, &rt, &chf, 99, "hi").is_err());
    }

    // ---------- 非文本固定回复文案 ----------

    #[test]
    fn unsupported_text_is_altruistic_and_nonempty() {
        assert!(!UNSUPPORTED_TEXT.is_empty());
        assert!(UNSUPPORTED_TEXT.contains("文字"));
    }

    /// 整对象保存不得回抹通道段（T-107，preserve_channels）：渲染端的布局/偏好保存
    /// 带着旧 channels 快照覆盖写，也不能丢掉已登记的通道（桌面专测实证过该竞态）
    #[test]
    fn whole_object_save_keeps_channels_authoritative() {
        let dir = crate::util::test_dir("msg-preserve");
        settings::save_channels_dir(
            &dir,
            vec![ChannelConfig {
                id: "chf".into(),
                kind: "feishu".into(),
                name: "保留我".into(),
                enabled: true,
                ..Default::default()
            }],
        )
        .unwrap();
        let stale = settings::AppSettings {
            channels: vec![],
            ..Default::default()
        };
        settings::set_dir(&dir, stale).unwrap();
        let s = settings::load_dir(&dir);
        assert_eq!(s.channels.len(), 1, "整对象保存不回抹通道段");
        assert_eq!(s.channels[0].name, "保留我");
    }
}
