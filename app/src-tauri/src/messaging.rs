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
//! 通道注册表（T-107 A2；T-163 渠道收敛）：`CHANNEL_KINDS` 三类——feishu/qq 官方长连接收发；
//! wecom 回调依赖型，降级为「仅推送」驻留（不引第三方公网服务）；mp/wxpersonal 已删除
//! （PRD 2026-12-16 §9：维护/合规成本＞价值），存量配置在 settings sanitize 里停用标注、不静默删。
//! 假服务测试缝：环境变量 `NOVA_MSG_FEISHU_API` / `NOVA_MSG_FEISHU_WS` / `NOVA_MSG_QQ_API` /
//! `NOVA_MSG_QQ_TOKEN` / `NOVA_MSG_QQ_WS` / `NOVA_MSG_WECOM_API`
//! 覆盖默认官方端点（E2E 指到本地假服务，零真网）。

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

/// 渠道类型枚举（sanitize 白名单；T-163 收敛后三类）
pub const CHANNEL_KINDS: [&str; 3] = ["feishu", "qq", "wecom"];

/// 收敛删除的渠道（T-163）：不再支持，存量配置停用标注保留（PRD §7：不静默删用户数据）
pub const LEGACY_KINDS: [&str; 2] = ["mp", "wxpersonal"];

/// 渠道展示名（设置页与状态卡用；未知/已删除渠道原样回显）
pub fn kind_label(kind: &str) -> String {
    match kind {
        "feishu" => "飞书机器人",
        "qq" => "QQ 机器人",
        "wecom" => "企业微信",
        other => return other.to_string(),
    }
    .to_string()
}

// ---------- 凭据：系统钥匙串（msg-key:<id>） ----------

const KEY_PREFIX: &str = "msg-key:";

/// 渠道凭据（serde default 增量，旧存量兼容）：app_id/app_secret 为飞书/QQ 通用两项，
/// wecom 用 corpid/agentid。旧存量的 bridge_url 字段（wxpersonal 已删）由 serde 忽略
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

/// 企业微信（应用消息，qyapi.weixin.qq.com）：回调依赖型，T-163 裁定降级为「仅推送」驻留
struct WecomChannel;

static REGISTRY: [&dyn ChannelTransport; 3] = [&FeishuChannel, &QqChannel, &WecomChannel];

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

// ---------- 企业微信（应用消息；回调依赖 → 仅推送驻留） ----------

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
        // 回调依赖型渠道（T-163 降级为纯推送）：推送方向驻留——上报状态后挂起等停机信号，
        // 绝不错误热循环打爆日志（真断连的退避重连是 run_loop 的事，这里不 Err）
        on_status("仅推送：可推送通知；收消息需公网回调服务器，本应用不引入第三方公网服务");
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

// ---------- md 归档（T-163）：每轮回答产出后按 peer 转录进库根 消息/<渠道>-<peer显示名>.md ----------

/// 归档目录（库根下，一 peer 一档）
const ARCHIVE_DIR: &str = "消息";

/// msg_reply 收尾触发（每轮回答产出后）：把水位以来的 user/assistant 消息 append 进 peer 档。
/// 确定性转录（无 AI 参与格式化），不属 AI 写盘、不走 Diff 门（PRD §4 红线边界）；
/// 文件写失败 → 返回 Err（前端 toast）且水位不动，下轮按 `id > 水位` 自动补写差额
pub fn archive_turn(
    app: &crate::state::App,
    home: &Path,
    root: &str,
    channel_id: &str,
    conversation_id: i64,
) -> Res<()> {
    let s = settings::load_dir(home);
    if !s.messaging_archive_enabled {
        return Ok(()); // 库级开关默认关闭：零 md 写入
    }
    let Some(cfg) = s.channels.iter().find(|c| c.id == channel_id) else {
        return Ok(()); // 通道已删除：无档可归（会话本体仍在 ai_conversations）
    };
    let kind = cfg.kind.clone();
    let (peer, sender, watermark) = app.db().with(root, |conn| {
        conn.query_row(
            "SELECT peer, sender, last_archived_msg_id FROM msg_peers WHERE channel_id = ?1 AND conversation_id = ?2",
            rusqlite::params![channel_id, conversation_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
        )
        .map_err(|e| format!("找不到这条会话的渠道来源：{}", str_err(e)))
    })?;
    let msgs: Vec<(i64, String, String, i64)> = app.db().with(root, |conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id, role, content, created_at FROM ai_messages
                 WHERE conversation_id = ?1 AND id > ?2 AND role IN ('user','assistant') ORDER BY id",
            )
            .map_err(str_err)?;
        let rows = stmt
            .query_map(rusqlite::params![conversation_id, watermark], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(str_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(str_err)
    })?;
    let Some(&(last_id, ..)) = msgs.last() else {
        return Ok(()); // 水位已齐（重复触发/空轮）：无差额可补
    };
    let section = render_section(&msgs, &sender, &peer);
    let root_dir = Path::new(root);
    let display = sanitize_name(if sender.trim().is_empty() { &peer } else { &sender });
    let base = format!("{}-{display}", kind_label(&kind));
    // 一 peer 一档：同名文件已属其他 peer（显示名撞名）时追加 -2/-3；frontmatter peer 归属核对
    let mut rel = format!("{ARCHIVE_DIR}/{base}.md");
    let mut n = 1;
    loop {
        let candidate = if n == 1 {
            format!("{ARCHIVE_DIR}/{base}.md")
        } else {
            format!("{ARCHIVE_DIR}/{base}-{n}.md")
        };
        let full = root_dir.join(&candidate);
        if !full.exists() || frontmatter_peer(&full).as_deref() == Some(peer.as_str()) {
            rel = candidate;
            break;
        }
        n += 1;
    }
    let full = crate::util::safe_join(root_dir, &rel)?;
    let mut content = match std::fs::read_to_string(&full) {
        Ok(existing) => existing, // append-only：旧档原样保留，frontmatter 不重写
        Err(_) => archive_header(&kind, &peer, &sender, msgs[0].3),
    };
    content.push_str(&section);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel])?;
    app.db().with(root, |conn| {
        conn.execute(
            "UPDATE msg_peers SET last_archived_msg_id = ?1 WHERE channel_id = ?2 AND conversation_id = ?3",
            rusqlite::params![last_id, channel_id, conversation_id],
        )
        .map_err(str_err)?;
        Ok::<_, String>(())
    })?;
    Ok(())
}

/// 新档头：frontmatter 五字段（source/channel/peer/sender/created）+ 标题
fn archive_header(kind: &str, peer: &str, sender: &str, created_at: i64) -> String {
    format!(
        "---\nsource: messaging\nchannel: {kind}\npeer: {peer}\nsender: {}\ncreated: {}\n---\n\n# {} · {}\n",
        sender.trim(),
        time_text(created_at),
        kind_label(kind),
        sanitize_name(if sender.trim().is_empty() { peer } else { sender }),
    )
}

/// 一轮一节（PRD §4 行格式）：`### <时间> · <sender>` + 引用原文（user 行）+ 回复段（assistant 行）
fn render_section(msgs: &[(i64, String, String, i64)], sender: &str, peer: &str) -> String {
    let who = sanitize_name(if sender.trim().is_empty() { peer } else { sender });
    let mut s = format!("\n### {} · {who}\n", time_text(msgs[0].3));
    let mut reply = String::new();
    for (_, role, content, _) in msgs {
        if role == "assistant" {
            if !reply.is_empty() {
                reply.push_str("\n\n");
            }
            reply.push_str(content.trim());
        } else {
            for line in content.lines() {
                s.push_str("> ");
                s.push_str(line);
                s.push('\n');
            }
        }
    }
    if !reply.is_empty() {
        s.push('\n');
        s.push_str(&reply);
        s.push('\n');
    }
    s
}

/// 秒 → `YYYY-MM-DD HH:MM:SS`（本机时区；automation 产物同口径）
fn time_text(secs: i64) -> String {
    chrono::DateTime::from_timestamp(secs.max(0), 0)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M:%S").to_string())
        .unwrap_or_default()
}

/// peer 显示名 → 文件名安全段：Windows 非法字符/控制符换 `-`，去尾点空格，截 60 字
fn sanitize_name(raw: &str) -> String {
    let s: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => '-',
            c => c,
        })
        .collect();
    let s: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s: String = s.trim_matches(|c| c == '.' || c == ' ').chars().take(60).collect();
    if s.is_empty() { "unknown".into() } else { s }
}

/// 读已有档 frontmatter 的 `peer:` 行（撞名归属核对；缺/坏 = None）
fn frontmatter_peer(path: &Path) -> Option<String> {
    let head = std::fs::read_to_string(path).ok()?;
    head.lines()
        .take(10)
        .find_map(|l| l.strip_prefix("peer:").map(|v| v.trim().to_string()))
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
    fn registry_resolves_all_three_kinds() {
        assert_eq!(CHANNEL_KINDS.len(), 3, "T-163 收敛后 CHANNEL_KINDS=3");
        for kind in CHANNEL_KINDS {
            assert_eq!(transport_of(kind).unwrap().kind(), kind, "三渠道都有真实现");
        }
        assert!(transport_of("hack").is_err());
        // 收敛删除的渠道不再有实现（mp/wxpersonal 降为遗留标注位）
        assert!(transport_of("mp").is_err());
        assert!(transport_of("wxpersonal").is_err());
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
        // serde default 兼容旧存量（只有两项的 JSON 反序列化不炸）
        let old: Creds = serde_json::from_str(r#"{"app_id":"a","app_secret":"s"}"#).unwrap();
        assert_eq!(old, base, "旧两项存量 JSON 反序列化补齐扩展字段默认空");
        // 旧存量的 bridge_url 字段（wxpersonal 已删）反序列化忽略不炸
        let legacy: Creds =
            serde_json::from_str(r#"{"app_id":"a","app_secret":"s","bridge_url":"http://x"}"#)
                .unwrap();
        assert_eq!(legacy, base, "遗留字段被忽略");
    }

    #[test]
    fn wecom_payload_carries_only_peer_and_reply_text() {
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
    }

    /// 假服务 E2E（真实 HTTP 往返，零真网）：企业微信走 env 缝指向本地假服务，
    /// detect（gettoken）+ send（message/send 载荷断言）真实 HTTP 往返
    #[test]
    fn fake_services_round_trip_wecom() {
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
                corpid: "corp1".into(),
                agentid: "42".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let got2 = creds_get(&id).unwrap();
        assert_eq!(got2.corpid, "corp1");
        assert_eq!(got2.agentid, "42");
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

    // ---------- md 归档（T-163：AC2 双消息+水位 / AC3 删库重建 / AC4 关闭零写入） ----------

    /// 归档测试夹具：库根 + 渠道档案 + 归档开关 + App（事件桥捕获）
    fn archive_fixture(tag: &str) -> (PathBuf, crate::state::App) {
        let dir = crate::util::test_dir(tag);
        let root = dir.join("vault");
        std::fs::create_dir_all(&root).unwrap();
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
        let mut s = settings::load_dir(&dir);
        s.messaging_archive_enabled = true;
        settings::set_dir(&dir, s).unwrap();
        (root, crate::state::App::new())
    }

    /// 造一轮：peer 映射行 + user/assistant 消息行（直接落 SQL，模拟 ingest+回答落库后的状态）
    fn seed_round(
        app: &crate::state::App,
        root: &Path,
        conv_id: i64,
        title: &str,
        peer: &str,
        sender: &str,
        rounds: &[(&str, &str)],
    ) {
        app.db()
            .with(root.to_string_lossy().as_ref(), |conn| {
                conn.execute(
                    "INSERT OR IGNORE INTO ai_conversations (id, vault_root, title, created_at, updated_at) VALUES (?1, ?2, ?3, 1, 1)",
                    rusqlite::params![conv_id, root.to_string_lossy(), title],
                )
                .map_err(str_err)?;
                conn.execute(
                    "INSERT OR IGNORE INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES ('chf', ?1, ?2, ?3, '{}', 2)",
                    rusqlite::params![peer, conv_id, sender],
                )
                .map_err(str_err)?;
                let base: i64 = conn
                    .query_row("SELECT COALESCE(MAX(id), 0) FROM ai_messages", [], |r| r.get(0))
                    .map_err(str_err)?;
                for (i, (role, content)) in rounds.iter().enumerate() {
                    conn.execute(
                        "INSERT INTO ai_messages (id, conversation_id, role, content, created_at) VALUES (?1, ?2, ?3, ?4, 1700000000)",
                        rusqlite::params![base + i as i64 + 1, conv_id, role, content],
                    )
                    .map_err(str_err)?;
                }
                Ok::<(), String>(())
            })
            .unwrap();
    }

    fn read_archive(root: &Path, name: &str) -> String {
        std::fs::read_to_string(root.join("消息").join(name)).unwrap()
    }

    #[test]
    fn archive_turn_writes_frontmatter_and_both_messages() {
        let (root, app) = archive_fixture("msg-archive-basic");
        seed_round(
            &app,
            &root,
            1,
            "飞书小助 · 甲",
            "oc_7",
            "甲",
            &[("user", "我笔记里 XX 怎么写的"), ("assistant", "在《XX》里，要旨是增量。")],
        );
        let home = root.parent().unwrap().to_path_buf();
        archive_turn(&app, &home, root.to_string_lossy().as_ref(), "chf", 1).unwrap();
        let md = read_archive(&root, "飞书机器人-甲.md");
        // frontmatter 五字段齐（PRD §5）
        for key in ["source:", "channel: feishu", "peer: oc_7", "sender: 甲", "created:"] {
            assert!(md.contains(key), "frontmatter 缺 {key}：{md}");
        }
        // 正文含该轮双消息：原文引用 + 回复段
        assert!(md.contains("### "), "轮次标题：{md}");
        assert!(md.contains("> 我笔记里 XX 怎么写的"), "引用原文：{md}");
        assert!(md.contains("在《XX》里，要旨是增量。"), "回复段：{md}");
        assert!(md.contains("# 飞书机器人 · 甲"), "文档标题：{md}");
        // 水位前移到本轮最后一条
        let wm: i64 = app
            .db()
            .with(root.to_string_lossy().as_ref(), |conn| {
                conn.query_row("SELECT last_archived_msg_id FROM msg_peers WHERE channel_id='chf'", [], |r| r.get(0))
                    .map_err(str_err)
            })
            .unwrap();
        assert_eq!(wm, 2);
    }

    #[test]
    fn archive_turn_two_rounds_append_no_duplicate_lines() {
        let (root, app) = archive_fixture("msg-archive-two-rounds");
        seed_round(&app, &root, 1, "t", "oc_7", "甲", &[("user", "问一"), ("assistant", "答一")]);
        let home = root.parent().unwrap().to_path_buf();
        let rt = root.to_string_lossy().to_string();
        archive_turn(&app, &home, &rt, "chf", 1).unwrap();
        seed_round(&app, &root, 1, "t", "oc_7", "甲", &[("user", "问二"), ("assistant", "答二")]);
        archive_turn(&app, &home, &rt, "chf", 1).unwrap();
        let md = read_archive(&root, "飞书机器人-甲.md");
        assert_eq!(md.matches("### ").count(), 2, "两轮两段：{md}");
        assert_eq!(md.matches("> 问一").count(), 1, "无重复行");
        assert_eq!(md.matches("> 问二").count(), 1);
        assert_eq!(md.matches("---").count(), 2, "frontmatter 只有一份：{md}");
        assert!(md.contains("答一") && md.contains("答二"));
        let wm: i64 = app
            .db()
            .with(&rt, |conn| {
                conn.query_row("SELECT last_archived_msg_id FROM msg_peers WHERE channel_id='chf'", [], |r| r.get(0))
                    .map_err(str_err)
            })
            .unwrap();
        assert_eq!(wm, 4, "水位递增到第二条 assistant 行");
        // 水位已齐：重复触发零改动（幂等）
        let before = md.clone();
        archive_turn(&app, &home, &rt, "chf", 1).unwrap();
        assert_eq!(read_archive(&root, "飞书机器人-甲.md"), before, "无差额不重写");
    }

    #[test]
    fn delete_nova_rebuild_appends_into_same_file() {
        let (root, app) = archive_fixture("msg-archive-rebuild");
        let home = root.parent().unwrap().to_path_buf();
        let rt = root.to_string_lossy().to_string();
        // 第一轮归档：连接随 App 释放（Windows 文件锁）后再删 .nova
        let before = {
            seed_round(&app, &root, 1, "t", "oc_9", "乙", &[("user", "历史问"), ("assistant", "历史答")]);
            archive_turn(&app, &home, &rt, "chf", 1).unwrap();
            read_archive(&root, "飞书机器人-乙.md")
        };
        drop(app);
        // 删 .nova → 重建（新 App = 新连接，迁移重跑，id 序列归零）
        std::fs::remove_dir_all(root.join(".nova")).unwrap();
        let app2 = crate::state::App::new();
        seed_round(&app2, &root, 1, "t", "oc_9", "乙", &[("user", "新问"), ("assistant", "新答")]);
        archive_turn(&app2, &home, &rt, "chf", 1).unwrap();
        let md = read_archive(&root, "飞书机器人-乙.md");
        assert!(md.starts_with(&before), "旧档原样保留在前（append-only）：{md}");
        assert!(md.contains("> 新问") && md.contains("新答"), "新轮进同一档：{md}");
        assert_eq!(md.matches("---").count(), 2, "frontmatter 不重写");
    }

    #[test]
    fn archive_disabled_writes_nothing() {
        let dir = crate::util::test_dir("msg-archive-off");
        let root = dir.join("vault");
        std::fs::create_dir_all(&root).unwrap();
        settings::save_channels_dir(
            &dir,
            vec![ChannelConfig {
                id: "chf".into(),
                kind: "feishu".into(),
                name: "n".into(),
                enabled: true,
                ..Default::default()
            }],
        )
        .unwrap();
        settings::remember_vault_dir(&dir, root.to_string_lossy().as_ref()).unwrap();
        let app = crate::state::App::new();
        seed_round(&app, &root, 1, "t", "oc_1", "甲", &[("user", "q"), ("assistant", "a")]);
        // 开关缺省 false：零 md 写入（PRD AC4）
        archive_turn(&app, &dir, root.to_string_lossy().as_ref(), "chf", 1).unwrap();
        assert!(!root.join("消息").exists(), "关归档零写入");
    }

    #[test]
    fn same_display_name_collision_gets_dash_two() {
        let (root, app) = archive_fixture("msg-archive-collision");
        let home = root.parent().unwrap().to_path_buf();
        let rt = root.to_string_lossy().to_string();
        seed_round(&app, &root, 1, "t", "oc_a", "甲", &[("user", "甲问"), ("assistant", "甲答")]);
        archive_turn(&app, &home, &rt, "chf", 1).unwrap();
        // 另一 peer 同显示名：撞名追加 -2，旧档不动
        app.db()
            .with(&rt, |conn| {
                conn.execute(
                    "INSERT INTO ai_conversations (id, vault_root, title, created_at, updated_at) VALUES (2, ?1, 't', 1, 1)",
                    rusqlite::params![rt],
                )
                .map_err(str_err)?;
                conn.execute(
                    "INSERT INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES ('chf', 'oc_b', 2, '甲', '{}', 2)",
                    [],
                )
                .map_err(str_err)?;
                conn.execute(
                    "INSERT INTO ai_messages (id, conversation_id, role, content, created_at) VALUES (11, 2, 'user', '乙问', 1700000000)",
                    [],
                )
                .map_err(str_err)?;
                conn.execute(
                    "INSERT INTO ai_messages (id, conversation_id, role, content, created_at) VALUES (12, 2, 'assistant', '乙答', 1700000000)",
                    [],
                )
                .map_err(str_err)?;
                Ok::<(), String>(())
            })
            .unwrap();
        archive_turn(&app, &home, &rt, "chf", 2).unwrap();
        let md2 = read_archive(&root, "飞书机器人-甲-2.md");
        assert!(md2.contains("peer: oc_b") && md2.contains("乙问"), "撞名档归新 peer：{md2}");
        assert!(read_archive(&root, "飞书机器人-甲.md").contains("甲问"), "旧档不被污染");
    }

    #[test]
    fn archive_write_failure_keeps_watermark() {
        let (root, app) = archive_fixture("msg-archive-fail");
        let home = root.parent().unwrap().to_path_buf();
        let rt = root.to_string_lossy().to_string();
        seed_round(&app, &root, 1, "t", "oc_3", "丙", &[("user", "q"), ("assistant", "a")]);
        // 归档目录被同名文件占位：write_atomic 的 create_dir_all 必炸 → Err + 水位不动（下轮补写）
        std::fs::write(root.join("消息"), b"occupied").unwrap();
        assert!(archive_turn(&app, &home, &rt, "chf", 1).is_err(), "写盘失败必须报错");
        let wm: i64 = app
            .db()
            .with(&rt, |conn| {
                conn.query_row("SELECT last_archived_msg_id FROM msg_peers WHERE channel_id='chf'", [], |r| r.get(0))
                    .map_err(str_err)
            })
            .unwrap();
        assert_eq!(wm, 0, "水位不动，下轮按 id > 水位 补写");
    }

    #[test]
    fn render_section_and_sanitize_shapes() {
        let msgs = vec![
            (1i64, "user".to_string(), "第一行\n第二行".to_string(), 1700000000),
            (2, "assistant".to_string(), "答复".to_string(), 1700000001),
        ];
        let s = render_section(&msgs, "甲", "oc_x");
        assert!(s.contains("> 第一行") && s.contains("> 第二行"), "多行逐行引用：{s}");
        assert!(s.contains("答复"));
        assert_eq!(sanitize_name("a/b:c*d?e\"f<g>h|i"), "a-b-c-d-e-f-g-h-i");
        assert_eq!(sanitize_name("  甲  "), "甲");
        assert_eq!(sanitize_name(""), "unknown");
        assert_eq!(sanitize_name("尾点.").trim_end_matches('.'), sanitize_name("尾点"));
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
