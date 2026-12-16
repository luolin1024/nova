//! Pi Runtime 的安全中继（ADR-053）：WebView 里的 pi-ai 经官方注入点（`StreamOptions.fetch`）
//! 把请求交给这里，Rust 按 profile 决定目标地址并从钥匙串取 Key 拼鉴权头，SSE 原样回传。
//!
//! 安全边界（红线）：
//! - 命令入参只有 `{profile, path, body}`——前端永不提供 host/URL/密钥头，URL 只由 profile 决定，
//!   WebView 即使被注入也只能打到用户自己配置的那个模型服务上，无法借中继外传；
//! - Key 只在 Rust：TS 侧 pi-ai 拿到的是占位符（见 piRuntime.ts），真实 Authorization 在这里拼。
//!
//! profile：`chat`（对话 provider）、`tavily` / `brave`（W1 Research 搜索源，见
//! `docs/prd/2026-12-04-AI-Research-MVP-PRD.md` 的 research.provider）；Research 的网页抓取
//! 走 `ai/research.rs` 自带 SSRF 防护的抓取通道，不经本中继。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use serde::Serialize;
use serde_json::Value;

use crate::ai::provider::{self, AiError};
use crate::state;

/// 取消登记表：TS 侧的 AbortController 触发 `ai_relay_cancel(key)`，读循环在块边界停下
static CANCELS: LazyLock<Mutex<HashMap<u64, Arc<AtomicBool>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn register_cancel(key: u64) -> Arc<AtomicBool> {
    let mut cancels = CANCELS.lock().unwrap();
    let flag = Arc::new(AtomicBool::new(false));
    cancels.insert(key, flag.clone());
    flag
}

fn drop_cancel(key: u64) {
    CANCELS.lock().unwrap().remove(&key);
}

fn cancel_relay(key: u64) -> bool {
    match CANCELS.lock().unwrap().get(&key).cloned() {
        Some(flag) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// 流式回传给 WebView 的事件（`piRuntime.ts` 的 `RelayEvent`）
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RelayEvent {
    /// 响应头到了。非 2xx 时 `error` 带这里已分类好的用户可读文案
    /// （报错文案以 Rust 的 [`provider::classify`] 为准，TS 不复制文案表）
    Status { status: u16, content_type: String, error: Option<String> },
    /// 响应体的一块原始文本。读取边界可能切在多字节字符中间：
    /// 只交出完整的 UTF-8 前缀，不完整的尾字节留到下一块，拼起来等于原始字节流
    Chunk { data: String },
    /// 响应体结束
    End,
}

/// 中继目标路径的校验：只接受挂在 provider 基址后面的相对路径。
/// 拒绝 scheme、主机、`..`、查询串与片段——地址拼接只允许 `base_url + path` 一种形状
fn relay_path(path: &str) -> Result<String, String> {
    let p = path.trim();
    let bad = |why: &str| format!("中继路径不合法（{why}）");
    if !p.starts_with('/') {
        return Err(bad("要以 / 开头"));
    }
    if p.starts_with("//") {
        return Err(bad("协议相对路径"));
    }
    if p.len() > 200 {
        return Err(bad("过长"));
    }
    if p.contains("..") || p.contains('\\') || p.contains('?') || p.contains('#') {
        return Err(bad("含非法字符"));
    }
    if !p.chars().all(|c| c.is_ascii_graphic()) {
        return Err(bad("含非可见 ASCII 字符"));
    }
    Ok(p.to_string())
}

/// 中继请求体的校验：必须是 JSON 对象（中继不是任意文本管道）
fn relay_body(body: &str) -> Result<(), String> {
    match serde_json::from_str::<Value>(body) {
        Ok(v) if v.is_object() => Ok(()),
        _ => Err("中继请求体必须是 JSON 对象".into()),
    }
}

/// 中继 profile → 目标与所在连接名（凭据/模型分离 T-109）：`chat` = 活跃对话条目；`chat:<id>` =
/// 指定对话条目（会话内快速切换器覆盖时由前端带上条目 id，URL 与 Key 仍全由 Rust 决定，前端永不提供）。
/// 端点/协议/Key 按条目所在连接取；未配置好的报错与 [`crate::ai::ready`] 同口径。
/// 连接名供失败归因（[`model_failure`]，T-128 Q12）
fn profile_target(config_dir: &std::path::Path, profile: &str) -> Result<(provider::Provider, String), String> {
    let settings = crate::settings::load_dir(config_dir);
    let not_ready = || "还没有配置好模型服务：请在 AI 面板里填写对话模型（本机的模型服务不用填 Key）；向量模型可选，留空时用内置本地模型".to_string();
    let (conn, entry) = match profile.strip_prefix("chat:") {
        Some(id) => settings
            .ai_models
            .iter()
            .find(|m| m.kind == "chat" && m.id == id)
            .and_then(|m| settings.connection(&m.connection_id).map(|c| (c, m)))
            .ok_or_else(|| format!("没有找到模型条目「{id}」"))?,
        None if profile == "chat" => settings.active_chat().ok_or_else(not_ready)?,
        None => return Err(format!("未知的中继 profile「{profile}」")),
    };
    let key = crate::ai::key_for_profile(&conn.id);
    let config = crate::ai::Config {
        base_url: conn.base_url.clone(),
        chat_model: entry.model.clone(),
        embed_model: String::new(),
        api_protocol: conn.protocol(),
        research: crate::ai::research::ResearchSettings::default(),
    };
    if !config.usable(key.as_deref()) {
        return Err(not_ready());
    }
    Ok((config.provider(key)?, conn.name.clone()))
}

/// 模型调用失败的统一归因（T-128 Q12）：「模型调用失败：<连接名>：」+ 已分类详情（含服务端原文）
fn model_failure(conn: &str, detail: &str) -> String {
    format!("模型调用失败：{conn}：{detail}")
}

/// 错误响应体只回传这么多（给 pi 的错误归类与界面摘要足够，不必转发整页 HTML）
const ERROR_BODY_CAP: usize = 8 * 1024;

/// 中继一次 POST。非 2xx 也走 Ok（状态码与已分类文案在 Status 事件里，交给 WebView 侧
/// 的 OpenAI SDK 归类，pi 据此保留自己的重试语义）；只有连不上与取消走 Err
fn relay_post(target: &provider::Provider, path: &str, body: &str, send: &dyn Fn(RelayEvent), cancelled: &dyn Fn() -> bool) -> Result<(), AiError> {
    if cancelled() {
        return Err(AiError::Cancelled);
    }
    let sent = target
        .auth(provider::agent().post(&format!("{}/{}", target.base_url, path.trim_start_matches('/'))))
        .set("Content-Type", "application/json")
        .send_string(body);
    let resp = match sent {
        Ok(resp) => resp,
        Err(ureq::Error::Status(status, resp)) => {
            // 非 2xx：状态码 + 已分类文案 + 截断后的响应体一起交回，仍按 Ok 收尾
            let mut text = String::new();
            let _ = resp.into_reader().take((ERROR_BODY_CAP + 1) as u64).read_to_string(&mut text);
            let error = provider::classify(status, &text, "").message();
            send(RelayEvent::Status { status, content_type: "application/json".into(), error: Some(error) });
            send(RelayEvent::Chunk { data: text.chars().take(ERROR_BODY_CAP).collect() });
            send(RelayEvent::End);
            return Ok(());
        }
        Err(ureq::Error::Transport(t)) => return Err(AiError::Unreachable(t.to_string())),
    };
    let status = resp.status();
    let content_type = resp.header("content-type").unwrap_or("application/json").to_string();
    send(RelayEvent::Status { status, content_type, error: None });
    let mut reader = BufReader::new(resp.into_reader());
    // 与 provider::read_stream 同一套 UTF-8 载荷边界处理：汉字被读取边界切开也不丢字
    let mut pending: Vec<u8> = Vec::new();
    let mut line: Vec<u8> = Vec::new();
    loop {
        if cancelled() {
            return Err(AiError::Cancelled);
        }
        line.clear();
        let n = reader.read_until(b'\n', &mut line).map_err(|e| AiError::Unreachable(format!("输出中途断开：{e}")))?;
        if n == 0 {
            break;
        }
        pending.extend_from_slice(&line);
        let valid = match std::str::from_utf8(&pending) {
            Ok(_) => pending.len(),
            Err(e) => e.valid_up_to(),
        };
        if valid > 0 {
            let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
            pending.drain(..valid);
            send(RelayEvent::Chunk { data: text });
        }
    }
    if !pending.is_empty() {
        send(RelayEvent::Chunk { data: String::from_utf8_lossy(&pending).into_owned() });
    }
    send(RelayEvent::End);
    Ok(())
}

#[tauri::command]
pub async fn ai_relay(
    handle: tauri::AppHandle,
    profile: String,
    path: String,
    body: String,
    stream_key: u64,
    on_event: tauri::ipc::Channel<RelayEvent>,
) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| {
        let dir = crate::settings::config_dir(&handle)?;
        relay_dir(&dir, &profile, &path, &body, stream_key, |event| {
            let _ = on_event.send(event);
        })
    })
    .await
}

/// dir 形态的中继（nova-core sidecar）：与 [`ai_relay`] 同管线，事件走回调（sidecar 转 stdout 通知行）
pub fn relay_dir(
    dir: &std::path::Path,
    profile: &str,
    path: &str,
    body: &str,
    stream_key: u64,
    send: impl Fn(RelayEvent),
) -> Result<(), String> {
    let path = relay_path(path)?;
    relay_body(body)?;
    let (target, conn) = profile_target(dir, profile)?;
    let flag = register_cancel(stream_key);
    let cancelled = || flag.load(Ordering::Relaxed);
    // 失败归因（T-128 Q12）：对话与研究拆解/报告共用这条中继，模型服务的失败统一报
    // 「模型调用失败：<连接名>：详情」——前端不再自行猜归因；取消不是失败，保持「已停止」
    let attributed = |event: RelayEvent| match event {
        RelayEvent::Status { status, content_type, error: Some(e) } => {
            send(RelayEvent::Status { status, content_type, error: Some(model_failure(&conn, &e)) })
        }
        other => send(other),
    };
    let result = relay_post(&target, &path, body, &attributed, &cancelled);
    drop_cancel(stream_key);
    result.map_err(|e| match &e {
        AiError::Cancelled => e.message(),
        other => model_failure(&conn, &other.message()),
    })
}

/// dir 形态的中继取消（nova-core sidecar）：与 [`ai_relay_cancel`] 同语义
pub fn relay_cancel_dir(stream_key: u64) -> bool {
    cancel_relay(stream_key)
}

/// 取消一次中继流（TS 的 AbortController 触发）。已结束的 key 返回 false
#[tauri::command]
pub async fn ai_relay_cancel(stream_key: u64) -> Result<bool, String> {
    Ok(cancel_relay(stream_key))
}

// ---------- Research 通道（W1）：搜索 provider 与网页抓取。同一条红线：
// 地址与鉴权全部由 Rust 决定，前端只交查询词与 URL；Key 只在 Rust ----------

#[derive(Debug)]
/// 搜索目标：host 由 provider 配置决定（官方地址或 ai.json 里的自建端点），鉴权头名由
/// provider 决定（tavily = Bearer，brave = X-Subscription-Token），Key 从钥匙串取出后只留在这里
pub struct SearchTarget {
    pub base_url: String,
    pub key: String,
    pub header: &'static str,
}

impl SearchTarget {
    fn auth(&self, req: ureq::Request) -> ureq::Request {
        // 免 key 引擎（DDG / SearXNG）：key 为空就不加鉴权头
        if self.key.is_empty() || self.header.is_empty() {
            return req;
        }
        if self.header == "Authorization" {
            req.set("Authorization", &format!("Bearer {}", self.key))
        } else {
            req.set(self.header, &self.key)
        }
    }
}

/// 带 Key 的目标地址必须 https（本机地址除外）——与 [`provider::Provider::new`] 的 S17① 同一条规则
fn keyed_url_guard(base_url: &str) -> Result<(), String> {
    if base_url.starts_with("https://") || provider::is_loopback(base_url) {
        Ok(())
    } else if base_url.starts_with("http://") {
        Err("搜索服务地址是明文 http：为避免密钥明文传输，请改用 https://（本机假端点除外）".into())
    } else {
        Err("搜索服务地址要以 http:// 或 https:// 开头".into())
    }
}

/// profile → 搜索目标。Key 没配时按 PRD 报错文案表给出可行动的指引（含直达设置的路径）
/// 无 Key 时的 PRD 文案（纯函数：测试直验文案，不触碰真实钥匙串——钥匙串已随 NOVA_HOME 命名空间隔离，见 ai::key_service）
fn research_key_required_err(display: &str) -> String {
    format!("研究功能需要搜索密钥：请在 设置 → 智能体 → 研究搜索 中填入 {display} API Key（免费层可用）。")
}

pub fn search_target(config_dir: &std::path::Path, provider: &str) -> Result<SearchTarget, String> {
    let settings = &crate::ai::Config::load(config_dir).research;
    let (display, header, base, account) = match provider {
        "tavily" => ("Tavily", "Authorization", settings.base_url_of("tavily"), crate::ai::research::TAVILY_KEY_ACCOUNT),
        "brave" => ("Brave", "X-Subscription-Token", settings.base_url_of("brave"), crate::ai::research::BRAVE_KEY_ACCOUNT),
        other => return Err(format!("未知的搜索 provider「{other}」")),
    };
    let key = crate::ai::research_key_get(account)
        .filter(|k| !k.trim().is_empty())
        .ok_or_else(|| research_key_required_err(display))?;
    keyed_url_guard(base)?;
    Ok(SearchTarget { base_url: base.to_string(), key, header })
}

/// 一次搜索请求的形状（[`crate::ai::research::search_request_of`] 按 provider 组装）
#[derive(Debug)]
pub enum SearchRequest {
    Get { path: String },
    Post { path: String, body: String },
}

/// 搜索响应体上限（给解析摘要足够；防超长响应）
const SEARCH_BODY_CAP: usize = 512 * 1024;

/// 发一次搜索。非 2xx 也走 Ok（状态码与响应体交回调用方按 PRD 文案表归类）；
/// 只有传输失败走 Err
pub fn search_request(target: &SearchTarget, request: &SearchRequest) -> Result<(u16, String), String> {
    let (req, body) = match request {
        SearchRequest::Get { path } => (provider::agent().get(&format!("{}{path}", target.base_url)), None),
        SearchRequest::Post { path, body } => (
            provider::agent().post(&format!("{}{path}", target.base_url)).set("Content-Type", "application/json"),
            Some(body.as_str()),
        ),
    };
    let sent = target.auth(req);
    let sent = match body {
        Some(body) => sent.send_string(body),
        None => sent.call(),
    };
    match sent {
        Ok(resp) => {
            let status = resp.status();
            let mut text = String::new();
            let _ = resp.into_reader().take((SEARCH_BODY_CAP + 1) as u64).read_to_string(&mut text);
            Ok((status, text))
        }
        Err(ureq::Error::Status(status, resp)) => {
            let mut text = String::new();
            let _ = resp.into_reader().take((SEARCH_BODY_CAP + 1) as u64).read_to_string(&mut text);
            Ok((status, text))
        }
        Err(ureq::Error::Transport(t)) => Err(format!("搜索服务连接失败：{t}。请检查网络后重试")),
    }
}

// ---------- webfetch 通道（红线 1：SSRF 防护） ----------

/// 网页响应体上限（红线：≤2MB）
const FETCH_BODY_CAP: usize = 2 * 1024 * 1024;

#[derive(Debug)]
/// 抓取的一篇网页：提取后的正文（content-type 闸门在读取前，不必回传）
pub struct FetchedDoc {
    pub text: String,
}

/// 私网 / 非公网地址拒绝表（红线 1）。IPv4-mapped IPv6 先解包再判；
/// 解析出的每一个地址都必须过这张表，有一个不合格就整单拒绝
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            // 64:ff9b::/96 是 NAT64 翻译段：内嵌的 IPv4 按同一张表判
            if v6.segments()[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
                let s = v6.segments();
                let v4 = std::net::Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8);
                return is_public_v4(v4);
            }
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_multicast()
                || v6.segments()[0] == 0x2001 && v6.segments()[1] == 0x0db8) // 2001:db8::/32 文档段
        }
    }
}

fn is_public_v4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    !(v4.is_loopback() // 127/8
        || v4.is_private() // 10/8、172.16/12、192.168/16（RFC1918）
        || v4.is_link_local() // 169.254/16
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast() // 224/4
        || o[0] == 0 // 0.0.0.0/8
        || o[0] == 100 && o[1] & 0xC0 == 64 // 100.64/10 运营商级 NAT
        || o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2) // 192.0.0/24、192.0.2/24（TEST-NET-1）
        || o[0] == 198 && o[1] == 51 && o[2] == 100 // 198.51.100/24（TEST-NET-2）
        || o[0] == 203 && o[1] == 0 && o[2] == 113 // 203.0.113/24（TEST-NET-3）
        || o[0] == 198 && (o[1] == 18 || o[1] == 19) // 198.18/15 基准测试段
        || o[0] >= 240) // 240/4 保留 + 广播
}

/// 抓取公网网页并提取正文（红线 1 的完整闸门）：
/// 仅 https → 解析后每个 IP 过拒绝表 → 不跟随重定向 → 响应 ≤2MB →
/// Content-Type 限 text/html | text/plain | application/pdf（md 当 text/plain 收）→ 提取正文。
/// `cancelled` 在发出前与读完后各查一次
pub fn fetch_public_text(url: &str, cancelled: &dyn Fn() -> bool) -> Result<FetchedDoc, String> {
    fetch_doc(
        url,
        &|ip| {
            if is_public_ip(*ip) {
                Ok(())
            } else {
                Err(format!("地址 {ip} 不是公网地址，已拒绝抓取"))
            }
        },
        cancelled,
    )
}

/// [`fetch_public_text`] 的可注入版本：IP 闸门作参数（单测用回环假服务）
pub fn fetch_doc(url: &str, ip_guard: &dyn Fn(&IpAddr) -> Result<(), String>, cancelled: &dyn Fn() -> bool) -> Result<FetchedDoc, String> {
    if !url.trim().starts_with("https://") {
        return Err("只抓取 https:// 的网页".into());
    }
    fetch_open(url, ip_guard, cancelled)
}

/// 发请求与读响应（传输层；`fetch_doc` 在外层先锁 https）。
/// DNS 重绑定闭合（T-34）：只解析一次，闸过的地址表作为 ureq 的自定义解析器结果——
/// 连接目标就是校验过的那组地址，不存在第二次解析的重绑定窗口
fn fetch_open(url: &str, ip_guard: &dyn Fn(&IpAddr) -> Result<(), String>, cancelled: &dyn Fn() -> bool) -> Result<FetchedDoc, String> {
    if cancelled() {
        return Err("已取消".into());
    }
    // 主机解析：URL 里的主机（含端口/用户信息/IPv6 括号）剥出来，解析后逐地址过闸
    let authority = url.split("://").nth(1).unwrap_or("").split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("网页地址缺主机名".into());
    }
    // fetch_doc 已锁 https：缺省端口是 443（端口要参与固定解析，不能默认 80）
    let port = authority.rsplit_once(':').and_then(|(_, p)| p.parse::<u16>().ok()).unwrap_or(443);
    let mut pinned = Vec::new();
    for addr in (host, port).to_socket_addrs().map_err(|e| format!("网页地址解析失败：{e}"))? {
        ip_guard(&addr.ip())?;
        pinned.push(addr);
    }
    let expected = format!("{host}:{port}");
    let pinned = Arc::new(pinned);
    let agent = provider::agent_builder()
        .resolver(move |netloc: &str| {
            if netloc != expected {
                // 连接目标与校验过的解析结果不一致：意外的解析请求一律拒绝
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, format!("解析目标 {netloc} 与校验结果不一致，已拒绝")));
            }
            Ok(pinned.as_ref().clone())
        })
        .build();
    // redirects(0)：3xx 不跟随（provider::agent 同一条规则），响应原样报错
    let resp = match agent.get(url).call() {
        Ok(resp) => resp,
        Err(ureq::Error::Status(code, _)) => return Err(format!("网页返回 HTTP {code}，已跳过")),
        Err(ureq::Error::Transport(t)) => return Err(format!("网页连接失败：{t}")),
    };
    if resp.status() >= 300 {
        return Err(format!("网页返回 HTTP {}，已跳过", resp.status()));
    }
    let content_type = resp.header("content-type").unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if !matches!(content_type.as_str(), "text/html" | "text/plain" | "application/pdf" | "text/markdown" | "text/x-markdown") {
        return Err(format!("不支持的网页类型（{content_type}），已跳过"));
    }
    let mut bytes = Vec::new();
    resp.into_reader()
        .take((FETCH_BODY_CAP + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("网页读取失败：{e}"))?;
    if bytes.len() > FETCH_BODY_CAP {
        return Err("网页超过 2MB，已跳过".into());
    }
    if cancelled() {
        return Err("已取消".into());
    }
    let text = match content_type.as_str() {
        "application/pdf" => pdf_text(&bytes).ok_or_else(|| "PDF 无法提取正文，已跳过".to_string())?,
        "text/html" => html_text(&String::from_utf8_lossy(&bytes)),
        _ => String::from_utf8_lossy(&bytes).into_owned(),
    };
    Ok(FetchedDoc { text })
}

/// HTML → 正文：去 script/style/注释，标签换空白，常见实体解码，空白折叠
pub fn html_text(html: &str) -> String {
    let without = |tag: &str, text: &str| -> String {
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(open) = rest.to_ascii_lowercase().find(&format!("<{tag}")) {
            let after = &rest[open..];
            let Some(close) = after.to_ascii_lowercase().find(&format!("</{tag}>")) else { break };
            out.push_str(&rest[..open]);
            rest = &after[close + tag.len() + 3..];
        }
        out.push_str(rest);
        out
    };
    let no_comment = html.replace('\u{0}', "");
    let stripped = without("script", &without("style", &no_comment));
    let mut out = String::with_capacity(stripped.len());
    let mut bytes = stripped.char_indices().peekable();
    let mut skip_space = true;
    while let Some((_, c)) = bytes.next() {
        if c == '<' {
            // 吞到 > 为止（引号里的 > 不当标签结束：粗粒度即可，正文用途）
            let mut quoted = false;
            for (_, inner) in bytes.by_ref() {
                if inner == '"' {
                    quoted = !quoted;
                } else if inner == '>' && !quoted {
                    break;
                }
            }
            // 块级标签换空白：相邻文字不被粘成一个词
            if !out.ends_with(' ') && !out.is_empty() {
                out.push(' ');
            }
            skip_space = true;
            continue;
        }
        if c.is_whitespace() {
            if !skip_space {
                out.push(' ');
                skip_space = true;
            }
            continue;
        }
        skip_space = false;
        out.push(c);
    }
    decode_entities(&out).trim().to_string()
}

/// 常见实体与数字实体的最小编码解码
fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let after = &rest[at..];
        let Some(semi) = after.find(';').filter(|&s| s <= 10) else {
            out.push('&');
            rest = &after[1..];
            continue;
        };
        let name = &after[1..semi];
        let decoded = match name {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            hex if hex.starts_with("#x") || hex.starts_with("#X") => u32::from_str_radix(&hex[2..], 16).ok().and_then(char::from_u32),
            dec if dec.starts_with('#') => dec[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(c) => out.push(c),
            None => out.push_str(&after[..=semi]),
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// PDF → 正文（研究抓取的统一文本出口）。深度优先：pdf-extract 解析字体编码与
/// ToUnicode CMap，覆盖 CID/Type0 中文字体（T-35）；结构残缺的裸流 PDF（旧最小样本）
/// 深度路径解析失败时回落最简字面串提取，老行为不变。
/// ponytail: 深度失败且字面串非空的极角落（混排字体残篇）不再叠启发式，遇到再加。
pub fn pdf_text(bytes: &[u8]) -> Option<String> {
    pdf_text_deep(bytes).or_else(|| pdf_text_simple(bytes))
}

/// 深度提取（pdf-extract）：字体/CMap 级解析。网络来的字节不可信，畸形文件可能在
/// crate 内部 panic——按「单来源失败跳过」语义吞掉，不放大成抓取失败。
fn pdf_text_deep(bytes: &[u8]) -> Option<String> {
    std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(bytes).ok())
        .ok()
        .flatten()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// 最简提取：逐个 stream 块尝试 zlib 解压，收集内容流里 `(字面串)`（CID 十六进制
/// 正文提不出——中文 PDF 由深度路径承接）。
fn pdf_text_simple(bytes: &[u8]) -> Option<String> {
    let mut out = String::new();
    let mut pos = 0usize;
    while let Some(at) = find_sub(bytes, b"stream", pos) {
        let mut data_start = at + b"stream".len();
        if bytes.get(data_start) == Some(&b'\r') {
            data_start += 1;
        }
        if bytes.get(data_start) == Some(&b'\n') {
            data_start += 1;
        }
        let Some(end) = find_sub(bytes, b"endstream", data_start) else { break };
        let slice = &bytes[data_start..end];
        let decoded = zlib_inflate(slice).unwrap_or_else(|| slice.to_vec());
        collect_pdf_strings(&String::from_utf8_lossy(&decoded), &mut out);
        pos = end + b"endstream".len();
    }
    let text = out.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn find_sub(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from >= haystack.len() {
        return None;
    }
    haystack[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

fn zlib_inflate(data: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = flate2::read::ZlibDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).ok()?;
    Some(out)
}

/// 内容流里的 `(字面串)` 收集（PDF 文本操作符的操作数；跳过单个字符的噪声）
fn collect_pdf_strings(content: &str, out: &mut String) {
    let mut in_string = false;
    let mut escaped = false;
    let mut current = String::new();
    for ch in content.chars() {
        if in_string {
            if escaped {
                current.push(match ch {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    other => other,
                });
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == ')' {
                in_string = false;
                if current.chars().count() > 1 {
                    out.push_str(&current);
                    out.push('\n');
                }
                current.clear();
            } else {
                current.push(ch);
            }
        } else if ch == '(' {
            in_string = true;
            current.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;

    /// 进程内假服务（与 provider.rs 测试同一模式）：回固定响应，记录每个请求
    struct Mock {
        port: u16,
        requests: Arc<Mutex<Vec<(String, String, String)>>>, // (请求行, headers, body)
    }

    fn mock(status: u16, body: &'static str) -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = serve(stream, &log, status, body);
            }
        });
        Mock { port, requests }
    }

    /// 慢速假服务：每个 SSE 块之间停一拍，给取消测试留窗口
    fn mock_slow(body: &'static str) -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = serve_slow(stream, &log, body);
            }
        });
        Mock { port, requests }
    }

    fn read_request(stream: &std::net::TcpStream, log: Option<&Arc<Mutex<Vec<(String, String, String)>>>>) -> std::io::Result<String> {
        let mut reader = BufReader::new(stream.try_clone()?);
        let mut first = String::new();
        reader.read_line(&mut first)?;
        let mut headers = String::new();
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line)?;
            if line == "\r\n" || line.is_empty() {
                break;
            }
            if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = v.trim().parse().unwrap_or(0);
            }
            headers.push_str(&line);
        }
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body)?;
        if let Some(log) = log {
            log.lock().unwrap().push((first.trim().to_string(), headers.clone(), String::from_utf8_lossy(&body).into_owned()));
        }
        Ok(first.trim().to_string())
    }

    fn serve(stream: std::net::TcpStream, log: &Arc<Mutex<Vec<(String, String, String)>>>, status: u16, body: &'static str) -> std::io::Result<()> {
        let _ = read_request(&stream, Some(log))?;
        let ctype = if status == 200 { "text/event-stream" } else { "application/json" };
        write!(&stream, "HTTP/1.1 {status} X\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
    }

    fn serve_slow(stream: std::net::TcpStream, log: &Arc<Mutex<Vec<(String, String, String)>>>, body: &'static str) -> std::io::Result<()> {
        let _ = read_request(&stream, Some(log))?;
        let mut stream = stream;
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")?;
        for part in body.split_inclusive('\n') {
            stream.write_all(part.as_bytes())?;
            stream.flush()?;
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
        Ok(())
    }

    fn target(port: u16) -> provider::Provider {
        provider::Provider::new(&format!("http://127.0.0.1:{port}"), Some("sk-relay-test".into())).unwrap()
    }

    const SSE: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"好\"}}]}\n\ndata: [DONE]\n\n";

    #[test]
    fn the_url_is_decided_by_the_profile_target_alone() {
        let m = mock(200, SSE);
        let t = target(m.port);
        let body = r#"{"model":"qwen","messages":[],"stream":true}"#;
        let chunks = std::cell::RefCell::new(Vec::new());
        relay_post(&t, "/chat/completions", body, &|e| {
            if let RelayEvent::Chunk { data } = e {
                chunks.borrow_mut().push(data);
            }
        }, &|| false)
        .unwrap();
        let chunks = chunks.into_inner();
        // 锁守卫限定在这个块里：下面的「零额外请求」要再取同一把锁（重入即死锁）
        {
            let sent = m.requests.lock().unwrap();
            let (line, headers, sent_body) = &sent[0];
            assert_eq!(line, "POST /chat/completions HTTP/1.1", "路径按 base 原样挂接（ADR-055）：{line}");
            assert_eq!(sent_body, body, "body 原样透传给模型服务");
            // 回环地址有 Key 照发鉴权头（T-128 Q12 根因修复，与 provider::auth 同一条规则）：
            // 本机网关 cc-router 等也要求 Bearer
            assert!(headers.to_ascii_lowercase().contains("authorization: bearer sk-relay-test"), "本机地址带 Key 照发 Bearer：{headers}");
            assert_eq!(chunks.join(""), SSE, "SSE 原样回传，不在中继里解析");
        }

        // 路径与 body 的校验：scheme、主机、`..`、查询串、非 JSON 一律拒绝（命令层在发请求前拦）
        for bad in ["http://evil.example.com/x", "//evil", "/../etc", "/x?y=1", "chat/completions", "/x y"] {
            assert!(relay_path(bad).is_err(), "{bad} 必须被拒");
        }
        assert_eq!(relay_path("/chat/completions").unwrap(), "/chat/completions");
        assert!(relay_body("not json").is_err());
        assert!(relay_body("[]").is_err());
        assert!(relay_body(r#"{"model":"qwen"}"#).is_ok());
        assert_eq!(m.requests.lock().unwrap().len(), 1, "校验不通过时零额外请求");
    }

    #[test]
    fn a_bad_key_comes_back_as_a_classified_status_event() {
        let m = mock(401, r#"{"error":{"message":"Incorrect API key provided"}}"#);
        let t = target(m.port);
        let events = std::cell::RefCell::new(Vec::new());
        relay_post(&t, "/chat/completions", "{}", &|e| events.borrow_mut().push(e), &|| false).unwrap();
        let events = events.into_inner();
        assert_eq!(events.len(), 3, "Status + Chunk + End");
        assert_eq!(
            events[0],
            RelayEvent::Status { status: 401, content_type: "application/json".into(), error: Some("Key 无效或没有权限（服务端返回：Incorrect API key provided）：请检查设置里的 API Key；若近期在服务商控制台轮换过 Key，请同步更新".into()) },
            "文案在 Rust 分类（含服务端原话），TS 不复制"
        );
        match &events[1] {
            RelayEvent::Chunk { data } => assert!(data.contains("Incorrect API key"), "响应体转交：{data}"),
            other => panic!("第二个事件是 Chunk：{other:?}"),
        }
        assert_eq!(events[2], RelayEvent::End);
    }

    /// 失败归因（T-128 Q12）：relay_dir 把模型服务的失败统一归因到连接——Status 错误文案带
    /// 「模型调用失败：<连接名>：」+ 服务端原文。真实钥匙串不进测试（钥匙串已随 NOVA_HOME
    /// 命名空间隔离，见 ai::key_service）：连接无 Key 也能走通（loopback 免 Key 可用），401 的分类归因照常

    #[test]
    fn relay_failures_are_attributed_to_the_connection() {
        let m = mock(401, r#"{"error":{"message":"missing or invalid cc-router token"}}"#);
        let dir = std::env::temp_dir().join(format!("nova-relay-attr-{}-{}", std::process::id(), m.port));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("settings.json"),
            format!(
                r#"{{"ai_connections":[{{"id":"c1","name":"本地网关","base_url":"http://127.0.0.1:{}","api_protocol":"openai"}}],"ai_models":[{{"id":"m1","connection_id":"c1","kind":"chat","model":"qwen","thinking":"off","ctx_limit":0}}],"active_chat_model_id":"m1"}}"#,
                m.port
            ),
        )
        .unwrap();
        let events = std::cell::RefCell::new(Vec::new());
        relay_dir(&dir, "chat", "/chat/completions", "{}", 424242, |e| events.borrow_mut().push(e)).unwrap();
        let events = events.into_inner();
        match &events[0] {
            RelayEvent::Status { status: 401, error: Some(e), .. } => {
                assert!(e.starts_with("模型调用失败：本地网关："), "归因带连接名：{e}");
                assert!(e.contains("missing or invalid cc-router token"), "服务端原文照带：{e}");
            }
            other => panic!("第一个事件是带归因的 Status：{other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sse_chunks_survive_multibyte_read_boundaries() {
        // 逐字节写入：读取边界切在汉字中间也不能丢字或乱码
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload = Arc::new("data: {\"delta\":\"你好世界，流式中文。\"}\n\n".repeat(4));
        let writer_payload = payload.clone();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let _ = read_request(&stream, None);
            let mut stream = stream;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").unwrap();
            for byte in writer_payload.as_bytes() {
                stream.write_all(&[*byte]).unwrap();
                stream.flush().unwrap();
            }
        });
        let t = target(port);
        let chunks = std::cell::RefCell::new(Vec::new());
        relay_post(&t, "/chat/completions", "{}", &|e| {
            if let RelayEvent::Chunk { data } = e {
                chunks.borrow_mut().push(data);
            }
        }, &|| false)
        .unwrap();
        let chunks = chunks.into_inner();
        assert_eq!(chunks.join(""), *payload, "分块拼回来等于原始字节流");
    }

    #[test]
    fn cancellation_stops_the_relay_mid_stream() {
        let m = mock_slow(SSE);
        let t = target(m.port);
        let flag = Arc::new(AtomicBool::new(false));
        let stop = flag.clone();
        let saw_chunk = std::cell::Cell::new(false);
        let r = relay_post(&t, "/chat/completions", "{}", &|e| {
            if matches!(e, RelayEvent::Chunk { .. }) {
                saw_chunk.set(true);
                stop.store(true, Ordering::Relaxed);
            }
        }, &|| flag.load(Ordering::Relaxed));
        assert!(saw_chunk.get(), "取消前已收到的块照常交出");
        assert_eq!(r.unwrap_err(), AiError::Cancelled, "取消走 Cancelled，不是网络错误");
    }

    #[test]
    fn cancel_registry_flags_and_clears_entries() {
        let flag = register_cancel(7);
        assert!(cancel_relay(7), "在册的 key 能取消");
        assert!(flag.load(Ordering::Relaxed));
        drop_cancel(7);
        assert!(!cancel_relay(7), "已清理的 key 取消返回 false");
    }

    /// profile 是唯一开关：未知 profile（含预留给 Research 批的 tavily/brave）直接拒绝，
    /// 不碰配置文件、不碰钥匙串——前端无法借未知 profile 打开新的出口
    #[test]
    fn unknown_relay_profiles_are_rejected_without_side_effects() {
        // 目录故意不存在：未知 profile 在读配置之前就该被拒（零文件访问）
        let dir = std::path::Path::new("nonexistent-dir-relay-profile-test");
        for profile in ["tavily", "brave", "openai", "", "Chat"] {
            let err = profile_target(dir, profile).err().expect("未知 profile 必须被拒");
            assert!(err.contains("未知的中继 profile"), "{profile} → {err}");
        }
    }
}


/// Research 通道的测试（W1）：profile 目标、SSRF 拒绝表、抓取闸门与提取器。
/// 假服务只落回环地址——生产闸门拒绝回环，所以传输行为走 `fetch_open` 的注入缝隙测
#[cfg(test)]
mod research_tests {
    use super::*;
    use crate::ai::research::{search_request_of, BRAVE_KEY_ACCOUNT, TAVILY_KEY_ACCOUNT};
    use std::io::Write as _;
    use std::net::TcpListener;

    /// 允许一切地址的 IP 闸门（仅测试用：生产闸门是 [`is_public_ip`]）
    fn allow_all(ip: &IpAddr) -> Result<(), String> {
        let _ = ip;
        Ok(())
    }

    /// 无人监听的回环端口
    fn dead_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    /// 假 HTTP 服务：记录「请求行||头」，按脚本回响应字节（PDF 是二进制）
    struct FakeSite {
        port: u16,
        log: Arc<Mutex<Vec<String>>>,
    }

    fn fake_site(respond: impl Fn(&str, &str) -> Vec<u8> + Send + 'static) -> FakeSite {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let writer = log.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                let _ = reader.read_line(&mut first);
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    let _ = reader.read_line(&mut line);
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    headers.push_str(&line);
                }
                // 请求体要读净再回：Windows 上带着未读数据关 socket 会发 RST，客户端读不到响应
                let mut length = 0usize;
                for h in headers.to_ascii_lowercase().lines() {
                    if let Some(v) = h.strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                if length > 0 {
                    let mut body = vec![0u8; length];
                    let _ = reader.read_exact(&mut body);
                }
                writer.lock().unwrap().push(format!("{first}||{headers}"));
                let mut stream = stream;
                let _ = stream.write_all(&respond(first.trim(), &headers));
                let _ = stream.flush();
            }
        });
        FakeSite { port, log }
    }

    impl FakeSite {
        fn url(&self, path: &str) -> String {
            format!("http://127.0.0.1:{}{path}", self.port)
        }
    }

    fn page(content_type: &str, body: &str) -> Vec<u8> {
        let mut out = format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
        out.extend_from_slice(body.as_bytes());
        out
    }

    // ---------- 搜索 profile ----------

    #[test]
    fn the_search_url_is_decided_by_the_provider_profile_alone() {
        let site = fake_site(|first, headers| {
            let lower = headers.to_ascii_lowercase();
            if first.starts_with("POST /search") {
                assert!(lower.contains("authorization: bearer sk-tv-test"), "tavily 用 Bearer：{headers}");
                page("application/json", r#"{"results":[{"title":"T","url":"https://a.com/1","content":"c"}]}"#)
            } else if first.starts_with("GET /res/v1/web/search") {
                assert!(lower.contains("x-subscription-token: sk-bv-test"), "brave 用订阅令牌：{headers}");
                page("application/json", r#"{"web":{"results":[{"title":"B","url":"https://b.com/1","description":"d"}]}}"#)
            } else {
                page("application/json", "{}")
            }
        });

        // tavily：Bearer 头 + POST /search
        let tavily = SearchTarget { base_url: site.url(""), key: "sk-tv-test".into(), header: "Authorization" };
        let request = search_request_of("tavily", "双链", 5);
        let (status, body) = search_request(&tavily, &request).unwrap();
        assert_eq!(status, 200);
        assert!(body.contains("https://a.com/1"));

        // brave：GET + 查询串在路径上，token 在自定义头
        let brave = SearchTarget { base_url: site.url(""), key: "sk-bv-test".into(), header: "X-Subscription-Token" };
        let request = search_request_of("brave", "双链", 5);
        let (status, body) = search_request(&brave, &request).unwrap();
        assert_eq!(status, 200);
        assert!(body.contains("https://b.com/1"));
        let log = site.log.lock().unwrap();
        assert!(log.iter().any(|l| l.starts_with("POST /search HTTP/1.1")));
        assert!(
            log.iter().any(|l| l.starts_with("GET /res/v1/web/search?q=%E5%8F%8C%E9%93%BE&count=5 HTTP/1.1")),
            "{log:?}"
        );
    }

    #[test]
    fn a_missing_key_reports_the_prd_wording_and_unknown_profiles_are_rejected() {
        // 文案走纯函数直验（不依赖机器钥匙串状态——真环境可能存有用户 Key 或狗粮残留）
        assert_eq!(
            research_key_required_err("Tavily"),
            "研究功能需要搜索密钥：请在 设置 → 智能体 → 研究搜索 中填入 Tavily API Key（免费层可用）。"
        );
        assert!(research_key_required_err("Brave").contains("Brave API Key"));
        assert!(search_target(std::path::Path::new("nonexistent-dir-research-target"), "serper")
            .unwrap_err()
            .contains("未知的搜索 provider"));

        // 明文 http + 密钥（非本机）拒绝：密钥不上明文线路
        let err = keyed_url_guard("http://api.example.com").err().expect("明文 http 必须被拒");
        assert!(err.contains("https"), "{err}");
        assert!(keyed_url_guard("https://api.tavily.com").is_ok());
        assert!(keyed_url_guard("http://127.0.0.1:8000").is_ok(), "本机假端点放行");
        assert!(keyed_url_guard("ftp://x").is_err());

        // 钥匙串账户名沿 key_entry 模式（Key 只在 Rust）
        assert_eq!(TAVILY_KEY_ACCOUNT, "research-tavily-key");
        assert_eq!(BRAVE_KEY_ACCOUNT, "research-brave-key");
    }

    #[test]
    fn a_401_from_the_search_service_is_returned_as_status_for_the_caller_to_classify() {
        let site = fake_site(|_, _| {
            let mut out = b"HTTP/1.1 401 Denied\r\nContent-Type: application/json\r\n\r\n".to_vec();
            out.extend_from_slice(br#"{"error":{"message":"Invalid API key"}}"#);
            out
        });
        let target = SearchTarget { base_url: site.url(""), key: "bad".into(), header: "Authorization" };
        let (status, body) = search_request(&target, &search_request_of("tavily", "q", 1)).unwrap();
        assert_eq!(status, 401);
        assert!(body.contains("Invalid API key"), "响应体交回调用方归类（PRD 文案表在 research.rs）：{body}");
    }

    // ---------- SSRF 拒绝表 ----------

    #[test]
    fn private_and_non_public_ips_are_denied() {
        let denied = [
            "127.0.0.1", "127.8.8.8", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.10.10", "0.0.0.0", "0.1.2.3",
            "100.64.0.1", "100.127.255.255", "192.0.2.1", "198.51.100.7", "203.0.113.9", "198.18.0.1", "198.19.255.255", "224.0.0.1",
            "240.0.0.1", "255.255.255.255", "192.0.0.5",
        ];
        for ip in denied {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} 必须被拒");
        }
        let allowed = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "9.9.9.9", "172.15.255.255", "100.63.255.255"];
        for ip in allowed {
            assert!(is_public_ip(ip.parse().unwrap()), "{ip} 是公网地址");
        }
        // IPv6：回环 / 未指定 / 链路本地 / ULA / 组播 / 文档段 / NAT64 内嵌私网全拒；公网 v6 放行
        let denied6 = ["::1", "::", "fe80::1", "fc00::1", "fd12:3456:789a::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "::ffff:192.168.0.1", "64:ff9b::7f00:1"];
        for ip in denied6 {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} 必须被拒");
        }
        let allowed6 = ["2606:4700::1111", "::ffff:8.8.8.8", "2001:4860:4860::8888"];
        for ip in allowed6 {
            assert!(is_public_ip(ip.parse().unwrap()), "{ip} 是公网地址");
        }
    }

    #[test]
    fn fetch_only_talks_https_and_refuses_private_resolutions() {
        // 非 https 在发请求之前就拒（零网络访问）
        let err = fetch_doc("http://example.com/x", &allow_all, &|| false).err().expect("http 必须被拒");
        assert!(err.contains("https"), "{err}");
        assert!(fetch_doc("notaurl", &allow_all, &|| false).is_err());
        assert!(fetch_public_text("http://example.com/", &|| false).is_err());

        // 私网解析结果整单拒绝（每个解析地址都要过闸）
        let refused = |ip: &IpAddr| -> Result<(), String> { Err(format!("地址 {ip} 不是公网地址，已拒绝抓取")) };
        assert!(fetch_doc("https://internal.example/x", &refused, &|| false).is_err(), "闸门拒绝时不发请求");
    }

    /// T-34 生产闸门：localhost 解析出回环 → 在建连之前整单拒绝，零请求发出
    #[test]
    fn the_production_guard_rejects_a_private_resolution_before_connecting() {
        let site = fake_site(|_, _| page("text/plain", "never"));
        let gate = |ip: &IpAddr| if is_public_ip(*ip) { Ok(()) } else { Err(format!("地址 {ip} 不是公网地址，已拒绝抓取")) };
        let err = fetch_open(&format!("http://localhost:{}/x", site.port), &gate, &|| false)
            .err()
            .expect("回环解析必须被生产闸门拒绝");
        assert!(err.contains("不是公网地址"), "{err}");
        assert!(site.log.lock().unwrap().is_empty(), "拒绝发生在建连前，零请求");
    }

    /// T-34 固定解析：连接目标就是闸过的解析结果（ureq 的解析全部走我们的 pin），
    /// 解析一次、校验一次、按校验结果连——不再有第二次独立解析
    #[test]
    fn the_connection_targets_the_validated_resolution_only() {
        let site = fake_site(|_, _| page("text/plain", "pinned-ok"));
        let doc = fetch_open(&format!("http://localhost:{}/x", site.port), &allow_all, &|| false).expect("固定解析路径可用");
        assert_eq!(doc.text, "pinned-ok");
        assert_eq!(site.log.lock().unwrap().len(), 1, "一次解析一次连接");
    }

    #[test]
    fn fetch_transport_guards_redirects_size_and_content_type() {
        // 302 不跟随：一次请求即停，绝不向 Location 发第二个
        let site = fake_site(|_, _| b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec());
        let err = fetch_open(&site.url("/x"), &allow_all, &|| false).err().expect("重定向必须被拒");
        assert!(err.contains("302"), "{err}");
        assert_eq!(site.log.lock().unwrap().len(), 1, "只发了一个请求");

        // Content-Type 白名单外的直接跳过
        let site = fake_site(|_, _| page("application/octet-stream", "binary"));
        let err = fetch_open(&site.url("/x"), &allow_all, &|| false).err().unwrap();
        assert!(err.contains("不支持的网页类型"), "{err}");

        // 连接失败
        let dead = format!("http://127.0.0.1:{}/x", dead_port());
        let err = fetch_open(&dead, &allow_all, &|| false).err().unwrap();
        assert!(err.contains("连接失败") || err.contains("拒绝"), "{err}");

        // 取消：发出前即停
        assert_eq!(fetch_open("http://127.0.0.1:1/x", &allow_all, &|| true).unwrap_err(), "已取消");
    }

    #[test]
    fn fetch_extracts_html_plain_bodies() {
        // HTML：script/style 去净、实体解码、标签换空白
        let html = "<html><head><style>body{color:red}</style><script>alert('x')</script></head><body><h1>标题</h1><p>第一段&amp;第二段 &lt;标签&gt;</p><p>中文<strong>加粗</strong>正文</p></body></html>";
        let site = fake_site(move |_, _| page("text/html; charset=utf-8", html));
        let doc = fetch_open(&site.url("/a"), &allow_all, &|| false).unwrap();
        assert!(doc.text.contains("标题 第一段&第二段 <标签> 中文 加粗 正文"), "{}", doc.text);
        assert!(!doc.text.contains("alert") && !doc.text.contains("color"), "script/style 不进正文：{}", doc.text);

        // text/plain（markdown 按 plain 收）原样
        let site = fake_site(|_, _| page("text/plain", "# 笔记\n\n- 甲\n- 乙\n"));
        let doc = fetch_open(&site.url("/b"), &allow_all, &|| false).unwrap();
        assert_eq!(doc.text, "# 笔记\n\n- 甲\n- 乙\n");
    }

    #[test]
    fn pdf_bodies_are_extracted_from_compressed_content_streams() {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        std::io::Write::write_all(&mut enc, b"BT (Knowledge) Tj (base) TJ ET").unwrap();
        let compressed = enc.finish().unwrap();
        let site = fake_site(move |_, _| {
            let mut pdf = b"%PDF-1.4 fake\n<< /Filter /FlateDecode >>\nstream\n".to_vec();
            pdf.extend_from_slice(&compressed);
            pdf.extend_from_slice(b"\nendstream\n%%EOF\n");
            let mut out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", pdf.len()).into_bytes();
            out.extend_from_slice(&pdf);
            out
        });
        let doc = fetch_open(&site.url("/c"), &allow_all, &|| false).unwrap();
        assert!(doc.text.contains("Knowledge"), "{}", doc.text);
    }

    // ---------- HTML / PDF 提取 ----------

    #[test]
    fn html_text_is_a_safe_plain_extraction() {
        let out = html_text("<p>甲 &amp; 乙&#x4e59; &#39;q&#39; &lt;br&gt; &unknown; a<b>b</p>");
        assert!(out.contains("甲 & 乙乙 'q' <br> &unknown;"), "{out}");
        assert_eq!(html_text("<script>evil()</script><p>ok</p>"), "ok", "script 连内容一起去掉");
        assert_eq!(html_text("  多   个空白  折叠  "), "多 个空白 折叠");
        assert_eq!(html_text("plain"), "plain");
    }

    #[test]
    fn pdf_text_collects_literals_from_compressed_streams() {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        std::io::Write::write_all(&mut enc, b"BT (First) Tj 0 g (Second line) TJ ET").unwrap();
        let compressed = enc.finish().unwrap();
        let mut bytes = b"%PDF-1.4\nstream\n".to_vec();
        bytes.extend_from_slice(&compressed);
        bytes.extend_from_slice(b"\nendstream\ntrailer\n");
        let text = pdf_text(&bytes).unwrap();
        assert!(text.contains("First") && text.contains("Second line"), "{text}");
        // 没有可提取正文 → None（调用方按单来源失败跳过）
        assert!(pdf_text(b"%PDF-1.4 no streams").is_none());
    }

    /// 合成一份合法 CID/Type0 PDF（Identity-H + ToUnicode CMap，CID=码位的恒等映射，
    /// 正文全是十六进制串）：中文 PDF 的最小忠实样本，无需内嵌字体文件（提取只看 CMap）。
    fn cid_type0_pdf(content: &str, to_unicode: &str) -> Vec<u8> {
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>".to_string(),
            "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>".to_string(),
            format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()),
            "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 8 0 R /DW 1000 >>".to_string(),
            format!("<< /Length {} >>\nstream\n{to_unicode}\nendstream", to_unicode.len()),
            "<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >>".to_string(),
        ];
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (i, obj) in objects.iter().enumerate() {
            offsets.push(out.len() as u32);
            out.extend_from_slice(format!("{} 0 obj\n{obj}\nendobj\n", i + 1).as_bytes());
        }
        let xref_at = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes());
        for off in &offsets {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n", objects.len() + 1).as_bytes(),
        );
        out
    }

    /// T-35：CID/Type0 中文（十六进制 Tj + ToUnicode）——旧最简路径提不出（按旧口径
    /// 整单跳过的就是这一类），深度路径经 CMap 还原中文。
    #[test]
    fn pdf_text_recovers_chinese_from_cid_type0_fonts() {
        let to_unicode = "\
/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /Identity def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
4 beginbfchar
<4E2D> <4E2D>
<6587> <6587>
<6D4B> <6D4B>
<8BD5> <8BD5>
endbfchar
endcmap
end
end";
        let content = "BT /F1 24 Tf 72 720 Td <4E2D6587> Tj 0 -24 Td <6D4B8BD5> Tj ET";
        let bytes = cid_type0_pdf(content, to_unicode);
        assert!(pdf_text_simple(&bytes).is_none(), "旧口径对 CID 十六进制正文返回 None（跳过类实证）");
        let text = pdf_text(&bytes).expect("深度路径必须还原中文");
        let flat: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(flat.contains("中文"), "{flat}");
        assert!(flat.contains("测试"), "{flat}");
    }

    /// T-35 真实样本回归：Chromium 打印产出的中文 PDF（Type0/CIDFontType2 内嵌子集
    /// 字体 + ToUnicode CMap），锁定真实世界提取质量。fixture 由 chrome-headless-shell
    /// --print-to-pdf 生成（SimSun 排版单页）。
    #[test]
    fn pdf_text_extracts_real_chromium_chinese_pdf() {
        let bytes = include_bytes!("fixtures/zh-sample.pdf");
        let text = pdf_text(bytes).expect("中文 PDF 必须提取出正文");
        let flat: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(flat.contains("知识管理本地优先"), "{flat}");
        assert!(flat.contains("深度提取验证样本"), "{flat}");
        assert!(flat.contains("Novaknowledgeextractionsample2026"), "{flat}")
    }
}
