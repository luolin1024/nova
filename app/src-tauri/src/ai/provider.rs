//! 模型服务客户端：OpenAI 兼容端点（Ollama / LM Studio / 各家云）与 Anthropic Messages 协议。
//! OpenAI：`GET {base}/models`、`POST {base}/embeddings`、`POST {base}/chat/completions`（SSE 流式）。
//! Anthropic：`POST {base}/v1/messages`（SSE 流式；鉴权同样 Bearer），无向量与模型列表接口。
//! 同步 HTTP，调用方放在阻塞线程里跑；错误分成用户能据以行动的几类。

use std::io::{BufRead, BufReader, Read};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 对话消息
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Message {
    pub role: String,
    pub content: String,
}

/// 模型服务的接口协议（ai.json `api_protocol`）：openai = OpenAI 兼容端点（默认，存量零迁移），
/// anthropic = Anthropic Messages 协议（`/v1/messages`，Claude 同款网关）。未知值回落 openai
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ApiProtocol {
    Anthropic,
    /// 默认与未知值回落（serde(other) 必须在末位）：存量配置零迁移
    #[default]
    #[serde(other)]
    Openai,
}

/// 用户能据以行动的几类错误；`message()` 直接可以放进界面
#[derive(Clone, Debug, PartialEq)]
pub enum AiError {
    /// 连不上模型服务
    Unreachable(String),
    /// Key 无效或没有权限
    InvalidKey(String),
    /// 模型不存在
    ModelNotFound(String),
    /// 离线模式拦下了对非本机地址的请求
    Blocked(String),
    /// 服务端返回了别的错误状态；503 / 502 重试两次后仍失败
    Server(u16, String),
    /// 当前协议没有这个接口（如 Anthropic 协议无向量接口）；详情即给用户的话
    Unsupported(String),
    /// 用户取消了
    Cancelled,
}

impl AiError {
    pub fn message(&self) -> String {
        match self {
            AiError::Unreachable(detail) => format!("连不上模型服务（{detail}）。请确认服务已经启动，地址和端口没写错"),
            AiError::InvalidKey(reason) => {
                let hint = if reason.trim().is_empty() { String::new() } else { format!("（服务端返回：{reason}）") };
                format!("Key 无效或没有权限{hint}：请检查设置里的 API Key；若近期在服务商控制台轮换过 Key，请同步更新")
            }
            AiError::ModelNotFound(model) => format!("模型不存在：{model}。请确认模型名，或先在模型服务里下载它"),
            AiError::Blocked(host) => format!("离线模式已开启，已阻止对 {host} 的请求。只允许使用本机的模型服务"),
            // 502 / 503 一律经过重试才走到这里
            AiError::Server(code @ (502 | 503), _) => format!("模型服务暂不可用（HTTP {code}，已重试 2 次）。可以换个模型，或稍后再试"),
            AiError::Server(code, detail) => format!("模型服务返回错误（HTTP {code}）：{detail}"),
            AiError::Unsupported(detail) => detail.clone(),
            AiError::Cancelled => "已停止".into(),
        }
    }

    /// 遥测的错误码（V2 漏斗 `ai_config_test`）：冻结枚举，不含 URL、Key 与错误详情原文
    pub fn code(&self) -> &'static str {
        match self {
            AiError::Unreachable(_) => "conn",
            AiError::InvalidKey(_) => "auth",
            AiError::ModelNotFound(_) => "model",
            AiError::Blocked(_) => "blocked",
            AiError::Server(..) | AiError::Unsupported(_) => "server",
            AiError::Cancelled => "cancelled",
        }
    }
}

/// 地址规范化（ADR-055）：**按用户输入原样使用**（去尾斜杠），不再自动补 `/v1`——
/// OpenAI 兼容生态惯例是 base_url + `/chat/completions` 原样拼接，服务商路径各异
/// （智谱网关在根路径、OpenAI/Ollama 要 /v1），自动补齐反而制造 404。
/// 兼容性：save 历来落盘规范化后的值，存量配置已含 /v1 或有效路径，不受影响。
pub fn normalize_base_url(input: &str) -> Result<String, String> {
    let url = input.trim().trim_end_matches('/');
    let (scheme, rest) = url.split_once("://").ok_or("地址要以 http:// 或 https:// 开头")?;
    if !matches!(scheme, "http" | "https") {
        return Err("地址要以 http:// 或 https:// 开头".into());
    }
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    if host.is_empty() {
        return Err("地址里缺少主机名".into());
    }
    Ok(if path.is_empty() { format!("{scheme}://{host}") } else { format!("{scheme}://{host}/{path}") })
}

/// 地址的主机名（`[::1]:8080` 取 `::1`）
pub fn host_of(url: &str) -> &str {
    let authority = url.split("://").nth(1).unwrap_or("").split('/').next().unwrap_or("");
    if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.rsplit_once(':').map_or(authority, |(host, _)| host)
    }
}

/// 地址的主机是不是本机（localhost、127.0.0.0/8、[::1]）。只看地址本身，不做域名解析
pub fn is_loopback(url: &str) -> bool {
    let host = host_of(url);
    host == "localhost" || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// 从错误响应里取出给人看的那一句
fn error_detail(body: &str) -> String {
    let message = serde_json::from_str::<Value>(body).ok().and_then(|v| match &v["error"] {
        Value::String(s) => Some(s.clone()),
        Value::Object(_) => v["error"]["message"].as_str().map(str::to_string),
        _ => v["message"].as_str().map(str::to_string),
    });
    let detail = message.unwrap_or_else(|| body.trim().to_string());
    detail.chars().take(200).collect()
}

/// 按 HTTP 状态与响应体判断是哪一类错误
pub fn classify(status: u16, body: &str, model: &str) -> AiError {
    if status == 401 || status == 403 {
        return AiError::InvalidKey(error_detail(body));
    }
    let detail = error_detail(body);
    let lower = detail.to_lowercase();
    let about_model = lower.contains("model") || lower.contains("模型");
    if about_model && (lower.contains("not found") || lower.contains("does not exist") || lower.contains("不存在")) {
        return AiError::ModelNotFound(model.into());
    }
    AiError::Server(status, detail)
}

/// 服务端返回的每个事件：有正文就交出来；别的事件是 None；流里夹带错误就报错
pub fn chat_delta(data: &str, model: &str) -> Result<Option<String>, AiError> {
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return Ok(None);
    };
    if v.get("error").is_some() {
        let status = v["error"]["code"].as_u64().unwrap_or(200) as u16;
        return Err(classify(status, data, model));
    }
    Ok(v["choices"][0]["delta"]["content"].as_str().map(str::to_string))
}

/// Anthropic Messages 协议的流事件：只收 `content_block_delta` 里的 `text_delta` 正文增量
/// （thinking 块不入正文），流里夹带的错误事件照 [`chat_delta`] 同一套分类
pub fn anthropic_delta(data: &str, model: &str) -> Result<Option<String>, AiError> {
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return Ok(None);
    };
    if v.get("error").is_some() {
        let status = v["error"]["code"].as_u64().unwrap_or(200) as u16;
        return Err(classify(status, data, model));
    }
    if v["type"] == "content_block_delta" && v["delta"]["type"] == "text_delta" {
        return Ok(v["delta"]["text"].as_str().map(str::to_string));
    }
    Ok(None)
}

/// Anthropic 流的结束事件（`message_stop`）
fn anthropic_ended(data: &str) -> bool {
    serde_json::from_str::<Value>(data).is_ok_and(|v| v["type"] == "message_stop")
}

fn data_of(event: &str) -> Option<String> {
    let lines: Vec<&str> = event.lines().filter_map(|l| l.strip_prefix("data:")).map(|d| d.strip_prefix(' ').unwrap_or(d)).collect();
    if lines.is_empty() { None } else { Some(lines.join("\n")) }
}

/// SSE 流的增量解析：读到多少喂多少，返回已经完整的 data 载荷
#[derive(Default)]
pub struct Sse {
    buffer: String,
}

impl Sse {
    pub fn feed(&mut self, chunk: &str) -> Vec<String> {
        self.buffer.push_str(&chunk.replace('\r', ""));
        let mut out = Vec::new();
        while let Some(at) = self.buffer.find("\n\n") {
            let event = self.buffer[..at].to_string();
            self.buffer.drain(..at + 2);
            if let Some(data) = data_of(&event) {
                out.push(data);
            }
        }
        out
    }

    /// 流结束时把剩下不完整的一段也交出来
    pub fn finish(&mut self) -> Vec<String> {
        let rest = std::mem::take(&mut self.buffer);
        match data_of(rest.trim_end_matches('\n')) {
            Some(data) if !data.is_empty() => vec![data],
            _ => Vec::new(),
        }
    }
}

/// 502 / 503 / 连不上时，失败后最多再试两次，间隔逐次加长
const RETRIES: usize = 2;
const RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(300), Duration::from_millis(900)];
/// 向量请求每批的文本数
const EMBED_BATCH: usize = 16;

/// 值得重试的失败；Key 无效、模型不存在重试也没有用
fn retryable(err: &AiError) -> bool {
    matches!(err, AiError::Server(502, _) | AiError::Server(503, _) | AiError::Unreachable(_))
}

/// 带 DNS 解析钩子的建客户端入口（relay 的 webfetch 固定解析结果用，T-34）
pub fn agent_builder() -> ureq::AgentBuilder {
    // 不设整体超时：流式回答可能很长；只限制建连和两次读之间的等待。
    // redirects(0)（S17）：307 / 308 会把请求体原样重发到新地址，本机服务一个重定向
    // 就能把笔记内容带去外网——干脆不许跟。
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(10)).timeout_read(Duration::from_secs(120)).redirects(0)
}

pub fn agent() -> ureq::Agent {
    agent_builder().build()
}

fn bad_json(e: serde_json::Error) -> AiError {
    AiError::Server(200, format!("模型服务返回的内容无法解析：{e}"))
}

#[derive(Clone)]
pub struct Provider {
    pub base_url: String,
    pub api_key: Option<String>,
    /// 只允许本机地址：对非本机的请求一律拦下，不发出去
    pub offline: bool,
    /// 接口协议（ai.json `api_protocol`）；`new` 默认 OpenAI 兼容，[`crate::ai::Config::provider`] 按配置覆盖
    pub protocol: ApiProtocol,
}

impl Provider {
    pub fn new(base_url: &str, api_key: Option<String>, offline: bool) -> Result<Provider, String> {
        let base_url = normalize_base_url(base_url)?;
        // S17①：非本机地址带 Key 必须走 https——明文 http 会把密钥原样送上线路；
        // 本机地址的 Key 不出网段，明文无所谓（回环地址本来也不该带鉴权头，见 auth）
        if api_key.as_deref().is_some_and(|k| !k.trim().is_empty()) && !is_loopback(&base_url) && base_url.starts_with("http://") {
            return Err("非本机地址配置了 API Key：为避免密钥明文传输，请改用 https:// 地址".into());
        }
        Ok(Provider { base_url, api_key, offline, protocol: ApiProtocol::Openai })
    }

    /// 离线模式下，非本机地址在发请求之前就拦下
    pub fn guard(&self) -> Result<(), AiError> {
        if self.offline && !is_loopback(&self.base_url) {
            return Err(AiError::Blocked(host_of(&self.base_url).to_string()));
        }
        Ok(())
    }

    pub fn auth(&self, req: ureq::Request) -> ureq::Request {
        // S17③：回环地址（本机 Ollama 等）不需要鉴权头——带上只是多一个信息面，去掉
        if is_loopback(&self.base_url) {
            return req;
        }
        match &self.api_key {
            Some(key) if !key.is_empty() => req.set("Authorization", &format!("Bearer {key}")),
            _ => req,
        }
    }

    /// 发出的结果：非 2xx 与传输失败都转成 `AiError`
    fn checked(&self, result: Result<ureq::Response, ureq::Error>, model: &str) -> Result<ureq::Response, AiError> {
        match result {
            Ok(resp) => Ok(resp),
            Err(ureq::Error::Status(status, resp)) => Err(classify(status, &resp.into_string().unwrap_or_default(), model)),
            Err(ureq::Error::Transport(t)) => Err(AiError::Unreachable(t.to_string())),
        }
    }

    fn pause(tries: usize) {
        std::thread::sleep(RETRY_DELAYS[tries.min(RETRIES - 1)]);
    }

    /// 失败后最多再试两次
    fn with_retry<T>(&self, mut attempt: impl FnMut() -> Result<T, AiError>) -> Result<T, AiError> {
        let mut tries = 0;
        loop {
            match attempt() {
                Ok(value) => return Ok(value),
                Err(e) if retryable(&e) && tries < RETRIES => {
                    Self::pause(tries);
                    tries += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    pub fn list_models(&self) -> Result<Vec<String>, AiError> {
        self.guard()?;
        self.with_retry(|| {
            let resp = self.checked(self.auth(agent().get(&format!("{}/models", self.base_url))).call(), "")?;
            let v: Value = serde_json::from_reader(resp.into_reader()).map_err(bad_json)?;
            Ok(v["data"].as_array().map(|list| list.iter().filter_map(|m| m["id"].as_str().map(str::to_string)).collect()).unwrap_or_default())
        })
    }

    /// 一批文本的向量，顺序与输入一致。Anthropic 协议没有向量接口：配置了远端向量模型时给出可行动的报错
    pub fn embed(&self, model: &str, texts: &[String]) -> Result<Vec<Vec<f32>>, AiError> {
        if self.protocol == ApiProtocol::Anthropic {
            return Err(AiError::Unsupported("该协议无向量接口，请留空向量模型用内置本地模型".into()));
        }
        self.guard()?;
        let mut out = Vec::with_capacity(texts.len());
        for batch in texts.chunks(EMBED_BATCH) {
            let vectors = self.with_retry(|| {
                let sent = self
                    .auth(agent().post(&format!("{}/embeddings", self.base_url)))
                    .set("Content-Type", "application/json")
                    .send_string(&json!({ "model": model, "input": batch }).to_string());
                let v: Value = serde_json::from_reader(self.checked(sent, model)?.into_reader()).map_err(bad_json)?;
                let mut items: Vec<(usize, Vec<f32>)> = v["data"]
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .filter_map(|d| {
                                let embedding = d["embedding"].as_array()?.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect();
                                Some((d["index"].as_u64().unwrap_or(0) as usize, embedding))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                items.sort_by_key(|(index, _)| *index);
                Ok(items.into_iter().map(|(_, vector)| vector).collect::<Vec<_>>())
            })?;
            if vectors.len() != batch.len() {
                return Err(AiError::Server(200, format!("向量服务返回了 {} 个向量，这一批有 {} 段文本", vectors.len(), batch.len())));
            }
            out.extend(vectors);
        }
        Ok(out)
    }

    /// 流式对话：每来一个增量调一次 `on_delta`，返回完整回答。
    /// 一个字都还没收到时遇到 503 / 断线会重试（最多 2 次）；已经开始输出就不重试，直接报错。
    pub fn chat_stream(
        &self,
        model: &str,
        messages: &[Message],
        on_delta: &dyn Fn(&str),
        cancelled: &dyn Fn() -> bool,
    ) -> Result<String, AiError> {
        self.guard()?;
        let body = json!({ "model": model, "messages": messages, "stream": true });
        self.stream_sse("/chat/completions", body, model, ApiProtocol::Openai, on_delta, cancelled)
    }

    /// Anthropic Messages 协议的流式对话（`POST {base}/v1/messages`，鉴权同样 Bearer）：
    /// OpenAI messages → Anthropic 映射，system 提为顶层字段；`max_tokens` 必填，默认 4096。
    /// 响应是 Anthropic SSE（thinking 块 + text 块），只收 text 增量，`message_stop` 结束
    pub fn chat_stream_anthropic(
        &self,
        model: &str,
        messages: &[Message],
        on_delta: &dyn Fn(&str),
        cancelled: &dyn Fn() -> bool,
    ) -> Result<String, AiError> {
        self.guard()?;
        let system: Vec<&str> = messages.iter().filter(|m| m.role == "system").map(|m| m.content.as_str()).collect();
        let mut body = json!({
            "model": model,
            "max_tokens": ANTHROPIC_MAX_TOKENS,
            // Anthropic 协议缺省返回整块 JSON；要 SSE 增量必须显式 stream
            "stream": true,
            "messages": messages.iter().filter(|m| m.role != "system").collect::<Vec<&Message>>(),
        });
        if !system.is_empty() {
            body["system"] = system.join("\n\n").into();
        }
        self.stream_sse("/v1/messages", body, model, ApiProtocol::Anthropic, on_delta, cancelled)
    }

    /// 两种协议共用的流式管线：POST JSON → 非 2xx 分类（未出字前按 [`retryable`] 重试）→ SSE 增量
    fn stream_sse(
        &self,
        path: &str,
        body: Value,
        model: &str,
        protocol: ApiProtocol,
        on_delta: &dyn Fn(&str),
        cancelled: &dyn Fn() -> bool,
    ) -> Result<String, AiError> {
        let mut tries = 0;
        loop {
            if cancelled() {
                return Err(AiError::Cancelled);
            }
            let mut sent = self
                .auth(agent().post(&format!("{}{path}", self.base_url)))
                .set("Content-Type", "application/json");
            if protocol == ApiProtocol::Anthropic {
                // Anthropic 协议的版本头（网关与官方端点都认；多余的头无害）
                sent = sent.set("anthropic-version", "2023-06-01");
            }
            let sent = sent.send_string(&body.to_string());
            let resp = match self.checked(sent, model) {
                Ok(resp) => resp,
                Err(e) if retryable(&e) && tries < RETRIES => {
                    Self::pause(tries);
                    tries += 1;
                    continue;
                }
                Err(e) => return Err(e),
            };
            let mut answer = String::new();
            read_stream(resp.into_reader(), model, protocol, cancelled, &mut |delta| {
                answer.push_str(delta);
                on_delta(delta);
            })?;
            return Ok(answer);
        }
    }
}

/// Anthropic 协议请求的 `max_tokens` 默认值（Anthropic 协议必填；OpenAI 协议没有这个字段）
pub const ANTHROPIC_MAX_TOKENS: u32 = 4096;

/// 读 SSE 流；`[DONE]`（OpenAI）/ `message_stop`（Anthropic）、错误事件或取消都会结束
fn read_stream(reader: impl Read, model: &str, protocol: ApiProtocol, cancelled: &dyn Fn() -> bool, on_delta: &mut dyn FnMut(&str)) -> Result<(), AiError> {
    fn handle(data: String, model: &str, protocol: ApiProtocol, cancelled: &dyn Fn() -> bool, on_delta: &mut dyn FnMut(&str)) -> Result<bool, AiError> {
        if data.trim() == "[DONE]" {
            return Ok(true);
        }
        let ended = match protocol {
            ApiProtocol::Openai => {
                // 只带角色、用量或结束原因的事件没有正文，跳过
                if let Some(delta) = chat_delta(&data, model)? {
                    on_delta(&delta);
                }
                false
            }
            ApiProtocol::Anthropic => {
                let ended = anthropic_ended(&data);
                if let Some(delta) = anthropic_delta(&data, model)? {
                    on_delta(&delta);
                }
                ended
            }
        };
        if cancelled() {
            return Err(AiError::Cancelled);
        }
        Ok(ended)
    }
    fn feed(pending: &mut Vec<u8>, sse: &mut Sse, model: &str, protocol: ApiProtocol, cancelled: &dyn Fn() -> bool, on_delta: &mut dyn FnMut(&str)) -> Result<(), AiError> {
        // 读到的字节里可能切在某个汉字中间：只消化完整的 UTF-8 前缀，剩下的留给下一次
        let valid = match std::str::from_utf8(pending) {
            Ok(_) => pending.len(),
            Err(e) => e.valid_up_to(),
        };
        let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
        pending.drain(..valid);
        for data in sse.feed(&text) {
            if handle(data, model, protocol, cancelled, on_delta)? {
                return Ok(());
            }
        }
        Ok(())
    }

    let mut sse = Sse::default();
    let mut reader = BufReader::new(reader);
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
        feed(&mut pending, &mut sse, model, protocol, cancelled, on_delta)?;
    }
    feed(&mut pending, &mut sse, model, protocol, cancelled, on_delta)?;
    for data in sse.finish() {
        if handle(data, model, protocol, cancelled, on_delta)? {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::cell::{Cell, RefCell};
    use std::sync::{Arc, Mutex};

    // ---------- 纯函数 ----------

    #[test]
    fn base_url_is_used_verbatim_after_trailing_slash_trim() {
        // ADR-055：原样使用，不自动补 /v1（智谱网关根路径 /chat/completions，自动补齐必 404）
        assert_eq!(normalize_base_url("https://open.bigmodel.cn").unwrap(), "https://open.bigmodel.cn");
        assert_eq!(normalize_base_url("  https://api.deepseek.com/ ").unwrap(), "https://api.deepseek.com");
        assert_eq!(normalize_base_url("http://localhost:11434/v1/").unwrap(), "http://localhost:11434/v1");
        assert_eq!(normalize_base_url("https://my-proxy.example.com/openai/v1").unwrap(), "https://my-proxy.example.com/openai/v1");
        assert!(normalize_base_url("localhost:11434").is_err(), "没写协议的地址不猜");
        assert!(normalize_base_url("ftp://x").is_err());
        assert!(normalize_base_url("").is_err());
    }

    #[test]
    fn loopback_hosts_are_recognized_by_name() {
        for url in ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://127.8.8.8/v1", "http://[::1]:8080/v1"] {
            assert!(is_loopback(url), "{url}");
        }
        for url in ["https://api.openai.com/v1", "http://localhost.example.com/v1", "http://127.0.0.1.nip.io:8080/v1"] {
            assert!(!is_loopback(url), "{url}");
        }
    }

    #[test]
    fn errors_are_classified_into_actionable_kinds() {
        let key = classify(401, r#"{"error":{"message":"Incorrect API key"}}"#, "m");
        assert!(matches!(key, AiError::InvalidKey(ref r) if r == "Incorrect API key"));
        assert!(matches!(classify(403, "forbidden", "m"), AiError::InvalidKey(_)));
        // 智谱网关形状：code/message 在顶层，原话进文案
        let zhipu = classify(401, r#"{"code":"401","message":"令牌已过期或验证不正确"}"#, "m");
        assert!(matches!(zhipu, AiError::InvalidKey(ref r) if r == "令牌已过期或验证不正确"));
        assert!(zhipu.message().contains("令牌已过期或验证不正确"));
        assert!(zhipu.message().contains("轮换过 Key"));
        let model = classify(404, r#"{"error":{"message":"model 'qwen' not found","code":"model_not_found"}}"#, "qwen");
        assert_eq!(model, AiError::ModelNotFound("qwen".into()));
        assert_eq!(classify(400, r#"{"error":"model \"bge-x\" not found, try pulling it first"}"#, "bge-x"), AiError::ModelNotFound("bge-x".into()));
        assert_eq!(classify(404, r#"{"error":{"message":"Invalid URL (POST /v1/embedings)"}}"#, "m"), AiError::Server(404, "Invalid URL (POST /v1/embedings)".into()));
        assert_eq!(classify(429, "rate limited", "m"), AiError::Server(429, "rate limited".into()));
    }

    #[test]
    fn error_messages_tell_the_user_what_to_do() {
        assert_eq!(
            AiError::InvalidKey(String::new()).message(),
            "Key 无效或没有权限：请检查设置里的 API Key；若近期在服务商控制台轮换过 Key，请同步更新"
        );
        assert_eq!(AiError::ModelNotFound("qwen".into()).message(), "模型不存在：qwen。请确认模型名，或先在模型服务里下载它");
        assert!(AiError::Unreachable("refused".into()).message().starts_with("连不上模型服务"));
        assert!(AiError::Blocked("api.x.com".into()).message().contains("离线模式"));
        assert!(AiError::Server(503, "overloaded".into()).message().contains("503"));
        assert_eq!(AiError::Cancelled.message(), "已停止");
    }

    /// 遥测错误码（V2 `ai_config_test`）：冻结枚举，与 telemetry.rs 的 AI_TEST_RESULTS 逐字一致
    #[test]
    fn error_codes_are_the_frozen_enum() {
        assert_eq!(AiError::Unreachable("x".into()).code(), "conn");
        assert_eq!(AiError::InvalidKey(String::new()).code(), "auth");
        assert_eq!(AiError::ModelNotFound("m".into()).code(), "model");
        assert_eq!(AiError::Blocked("h".into()).code(), "blocked");
        assert_eq!(AiError::Server(500, "x".into()).code(), "server");
        assert_eq!(AiError::Unsupported("x".into()).code(), "server", "Unsupported 归入 server：遥测枚举保持冻结");
        assert_eq!(AiError::Cancelled.code(), "cancelled");
    }

    #[test]
    fn chat_delta_extracts_text_and_ignores_other_events() {
        assert_eq!(chat_delta(r#"{"choices":[{"delta":{"content":"你好"}}]}"#, "m").unwrap(), Some("你好".into()));
        assert_eq!(chat_delta(r#"{"choices":[{"delta":{"role":"assistant"}}]}"#, "m").unwrap(), None, "只有角色、没有内容的事件");
        assert_eq!(chat_delta(r#"{"choices":[],"usage":{"total_tokens":9}}"#, "m").unwrap(), None);
        assert_eq!(chat_delta("not json", "m").unwrap(), None, "解析不了的事件跳过，不打断输出");
        assert!(matches!(chat_delta(r#"{"error":{"message":"model 'x' not found","code":404}}"#, "m"), Err(AiError::ModelNotFound(_))), "流里带来的错误要报出来");
    }

    #[test]
    fn anthropic_delta_takes_text_only_and_classifies_error_events() {
        assert_eq!(anthropic_delta(r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}"#, "m").unwrap(), Some("你好".into()));
        // thinking 块不入正文；message_start / message_delta 等其余事件都是 None
        assert_eq!(anthropic_delta(r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"思考"}}"#, "m").unwrap(), None);
        assert_eq!(anthropic_delta(r#"{"type":"message_start","message":{"id":"msg_1"}}"#, "m").unwrap(), None);
        assert_eq!(anthropic_delta("not json", "m").unwrap(), None);
        // 智谱网关实测的错误形状：{"type":"error","error":{"code":"1211","message":"模型不存在…"}}
        assert!(matches!(anthropic_delta(r#"{"type":"error","error":{"code":"1211","message":"模型不存在"}}"#, "glm"), Err(AiError::ModelNotFound(_))));
    }

    /// Anthropic Messages 协议（ai.json api_protocol = "anthropic"）：
    /// 请求 = POST {base}/v1/messages，system 提为顶层字段、max_tokens 必填；
    /// 响应 SSE 只收 text_delta（thinking 不入正文），message_stop 结束
    #[test]
    fn provider_talks_anthropic_protocol() {
        let m = mock("anthropic");
        let mut p = Provider::new(&format!("http://127.0.0.1:{}", m.port), Some("sk-anth".into()), false).unwrap();
        p.protocol = ApiProtocol::Anthropic;

        let deltas = RefCell::new(Vec::new());
        let answer = p
            .chat_stream_anthropic(
                "glm-5.3-flash",
                &[Message { role: "system".into(), content: "你是测试助手".into() }, Message { role: "user".into(), content: "打个招呼".into() }],
                &|d| deltas.borrow_mut().push(d.to_string()),
                &|| false,
            )
            .unwrap();
        assert_eq!(answer, "你好，世界", "thinking 块不进正文");
        assert_eq!(*deltas.borrow(), ["你好", "，世界"], "text_delta 逐个回调");

        // 锁守卫限定在这个块里：后面的「零额外请求」要再取同一把锁（重入即死锁）
        let (line, headers, body) = {
            let sent = m.requests.lock().unwrap();
            sent.iter().find(|(line, _, _)| line.contains("/v1/messages")).expect("请求打在 /v1/messages").clone()
        };
        assert!(line.ends_with("POST /v1/messages HTTP/1.1"), "{line}");
        let req: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(req["stream"], true, "不带 stream 网关回整块 JSON，必须显式要 SSE：{req}");
        assert_eq!(req["max_tokens"], 4096, "Anthropic 协议必填的 max_tokens 用默认值：{req}");
        assert_eq!(req["system"], "你是测试助手", "system 提为顶层字段");
        assert_eq!(req["messages"].as_array().unwrap().len(), 1, "system 不留在 messages 里");
        assert_eq!(req["messages"][0]["role"], "user");
        assert_eq!(req["messages"][0]["content"], "打个招呼");
        assert_eq!(req["model"], "glm-5.3-flash");
        let lower = headers.to_ascii_lowercase();
        assert!(lower.contains("anthropic-version"), "Anthropic 协议带版本头：{headers}");
        assert!(!lower.contains("authorization"), "回环地址仍不带鉴权头（S17③）：{headers}");

        // Anthropic 协议没有向量接口：配置了远端向量模型时给出可行动的报错，不发请求
        let err = p.embed("bge", &["x".to_string()]).unwrap_err();
        assert_eq!(err.message(), "该协议无向量接口，请留空向量模型用内置本地模型");
        assert!(m.requests.lock().unwrap().iter().all(|(l, _, _)| l.contains("/v1/messages")), "embed 被拦下，零额外请求");
    }

    #[test]
    fn sse_parser_handles_events_split_across_reads() {
        let mut sse = Sse::default();
        let event = "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n: keep-alive\n\ndata: {\"a\":1}\ndata: {\"b\":2}\n\ndata: [DONE]\n\n";
        // 一个字符一个字符地喂：载荷被读取边界切开也要能拼回来
        let mut got = Vec::new();
        for ch in event.chars() {
            got.extend(sse.feed(&ch.to_string()));
        }
        assert_eq!(
            got,
            [
                "{\"choices\":[{\"delta\":{\"content\":\"你\"}}]}".to_string(),
                "{\"a\":1}\n{\"b\":2}".to_string(),
                "[DONE]".to_string(),
            ],
            "注释行忽略；一个事件里的多行 data 用换行拼起来；[DONE] 原样交给调用方"
        );
        assert!(sse.finish().is_empty());
        let mut sse = Sse::default();
        sse.feed("data: {\"tail\":true}");
        assert_eq!(sse.finish(), ["{\"tail\":true}".to_string()], "流结束时没有换行结尾的最后一段也要交出来");
    }

    // ---------- 真实 HTTP：进程内的 OpenAI 兼容假服务 ----------

    /// Anthropic Messages 协议的 SSE 形状（真网关实测）：thinking 块在前、text 块在后、message_stop 收尾
    const ANTHROPIC_SSE: &str = concat!(
        r#"data: {"type":"message_start","message":{"id":"msg_1","model":"glm","usage":{"input_tokens":9,"output_tokens":1}}}"#, "\n\n",
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#, "\n\n",
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"思考中"}}"#, "\n\n",
        r#"data: {"type":"content_block_stop","index":0}"#, "\n\n",
        r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}"#, "\n\n",
        r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}"#, "\n\n",
        r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"，世界"}}"#, "\n\n",
        r#"data: {"type":"content_block_stop","index":1}"#, "\n\n",
        r#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}"#, "\n\n",
        r#"data: {"type":"message_stop"}"#, "\n\n",
    );

    type Recorded = Arc<Mutex<Vec<(String, String, String)>>>; // (method + path, headers, body)

    struct Mock {
        port: u16,
        requests: Recorded,
    }

    /// 起一个只认几条固定路由的假服务：记录每个请求，按路由回固定响应
    fn mock(mode: &'static str) -> Mock {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests: Recorded = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = handle(stream, &log, mode);
            }
        });
        Mock { port, requests }
    }

    fn handle(mut stream: TcpStream, log: &Recorded, mode: &'static str) -> std::io::Result<()> {
        let mut reader = BufReader::new(stream.try_clone()?);
        let mut first = String::new();
        reader.read_line(&mut first)?;
        let mut headers = String::new();
        let mut length = 0;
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
        log.lock().unwrap().push((first.trim().to_string(), headers.clone(), String::from_utf8(body.clone()).unwrap()));

        let (status, ctype, payload): (u16, &str, String) = match (mode, first.trim()) {
            ("ok", line) if line.ends_with("GET /models HTTP/1.1") || line.ends_with("GET /v1/models HTTP/1.1") => (200, "application/json", r#"{"object":"list","data":[{"id":"qwen2.5:7b"},{"id":"bge-m3"}]}"#.into()),
            ("ok", line) if line.ends_with("POST /embeddings HTTP/1.1") || line.ends_with("POST /v1/embeddings HTTP/1.1") => {
                let req: Value = serde_json::from_slice(body.as_slice()).unwrap();
                let data: Vec<Value> = req["input"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .enumerate()
                    .map(|(i, t)| json!({"embedding": [(t.as_str().unwrap().chars().count() % 7) as f32, 1.0], "index": i}))
                    .collect();
                (200, "application/json", json!({"data": data, "model": req["model"]}).to_string())
            }
            ("ok", line) if line.ends_with("POST /chat/completions HTTP/1.1") || line.ends_with("POST /v1/chat/completions HTTP/1.1") => (
                200,
                "text/event-stream",
                [
                    r#"{"choices":[{"delta":{"role":"assistant"}}]}"#,
                    r#"{"choices":[{"delta":{"content":"你好"}}]}"#,
                    r#"{"choices":[{"delta":{"content":"，世界"}}]}"#,
                    r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
                ]
                .iter()
                .map(|d| format!("data: {d}\n\n"))
                .chain([("data: [DONE]\n\n".to_string())])
                .collect::<Vec<_>>()
                .join(""),
            ),
            ("anthropic", line) if line.ends_with("POST /v1/messages HTTP/1.1") => (200, "text/event-stream", ANTHROPIC_SSE.into()),
            ("key", _) => (401, "application/json", r#"{"error":{"message":"Incorrect API key provided"}}"#.into()),
            ("model", _) => (404, "application/json", r#"{"error":{"message":"The model `nope` does not exist","code":"model_not_found"}}"#.into()),
            ("busy", _) => (503, "text/plain", "overloaded".into()),
            // 307 重定向到另一个「主机名非本机」的地址（nip.io 解析回 127.0.0.1）：跟随与否看客户端
            ("redirect", _) => (307, "text/plain", String::new()),
            _ => (500, "text/plain", "unexpected request".into()),
        };
        let location = if mode == "redirect" { "Location: http://127.0.0.1.nip.io/v1/models\r\n" } else { "" };
        write!(stream, "HTTP/1.1 {status} X\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n{location}Connection: close\r\n\r\n{payload}", payload.len())
    }

    fn provider(mode: &'static str) -> (Provider, Mock) {
        let m = mock(mode);
        let p = Provider::new(&format!("http://127.0.0.1:{}", m.port), Some("sk-test".into()), false).unwrap();
        (p, m)
    }

    #[test]
    fn provider_talks_to_an_openai_compatible_server() {
        let (p, m) = provider("ok");
        assert_eq!(p.base_url, format!("http://127.0.0.1:{}", m.port), "ADR-055：地址原样使用");
        assert_eq!(p.list_models().unwrap(), ["qwen2.5:7b", "bge-m3"]);

        let vectors = p.embed("bge-m3", &["甲".to_string(), "乙乙".to_string()]).unwrap();
        assert_eq!(vectors, [vec![1.0, 1.0], vec![2.0, 1.0]], "向量与输入顺序一致");

        let deltas = RefCell::new(Vec::new());
        let answer = p
            .chat_stream(
                "qwen2.5:7b",
                &[Message { role: "user".into(), content: "打个招呼".into() }],
                &|d| deltas.borrow_mut().push(d.to_string()),
                &|| false,
            )
            .unwrap();
        assert_eq!(*deltas.borrow(), ["你好", "，世界"], "每个增量回调一次，角色事件与结束事件不产生文本");
        assert_eq!(answer, "你好，世界");

        let sent = m.requests.lock().unwrap();
        let (_, headers, _) = sent.iter().find(|(line, _, _)| line.contains("/embeddings")).unwrap();
        assert!(
            !headers.to_ascii_lowercase().contains("authorization"),
            "回环地址不带 Authorization（S17③）：本机服务不需要鉴权头"
        );
        let (_, _, body) = sent.iter().find(|(line, _, _)| line.contains("/chat/completions")).unwrap();
        let req: Value = serde_json::from_str(body).unwrap();
        assert_eq!(req["model"], "qwen2.5:7b");
        assert_eq!(req["stream"], true);
        assert_eq!(req["messages"][0]["content"], "打个招呼");
    }

    /// S17①：非本机地址配了 Key 必须走 https；无 Key 的明文地址与任何本机地址都不拦
    #[test]
    fn a_key_over_plain_http_is_only_allowed_on_loopback() {
        let e = Provider::new("http://api.example.com/v1", Some("sk".into()), false).err().unwrap();
        assert!(e.contains("https"), "{e}");
        assert!(Provider::new("https://api.example.com/v1", Some("sk".into()), false).is_ok());
        assert!(Provider::new("http://api.example.com/v1", None, false).is_ok(), "没有 Key 就没有可泄的密钥，不拦");
        assert!(Provider::new("http://127.0.0.1:1234/v1", Some("sk".into()), false).is_ok(), "本机地址的 Key 不出网段");
        assert!(Provider::new("http://api.example.com/v1", Some("   ".into()), false).is_ok(), "空白 Key 等于没有");
    }

    /// S17④：307 重定向不允许跟随——响应原样交回调用方（解析失败的报错），绝不向 Location 发第二个请求
    #[test]
    fn redirects_are_not_followed() {
        let m = mock("redirect");
        let p = Provider::new(&format!("http://127.0.0.1:{}", m.port), Some("sk-test".into()), false).unwrap();
        let err = p.list_models().unwrap_err();
        assert!(
            !matches!(err, AiError::Unreachable(_)),
            "跟着重定向连去了 Location 的目标（ nip.io → 127.0.0.1:80 无人监听会报 Unreachable）：{err:?}"
        );
        assert_eq!(m.requests.lock().unwrap().len(), 1, "307 一次请求就停，不发第二个");
    }

    #[test]
    fn http_errors_become_their_kinds() {
        let (p, _) = provider("key");
        assert!(matches!(p.embed("m", &["x".to_string()]).unwrap_err(), AiError::InvalidKey(_)), "Key 无效：立即报错，不重试");

        let (p, m) = provider("model");
        assert_eq!(p.chat_stream("nope", &[Message { role: "user".into(), content: "hi".into() }], &|_| {}, &|| false).unwrap_err(), AiError::ModelNotFound("nope".into()));
        assert_eq!(m.requests.lock().unwrap().len(), 1);
    }

    #[test]
    fn service_unavailable_is_retried_twice_and_then_reported() {
        let (p, m) = provider("busy");
        let err = p.embed("m", &["x".to_string()]).unwrap_err();
        assert!(matches!(err, AiError::Server(503, _)), "{err:?}");
        assert!(err.message().contains("重试 2 次"), "{}", err.message());
        assert_eq!(m.requests.lock().unwrap().len(), 3, "一次失败后再试两次");

        let (p, m) = provider("busy");
        let deltas = Cell::new(0);
        assert!(p.chat_stream("m", &[Message { role: "user".into(), content: "hi".into() }], &|_| deltas.set(deltas.get() + 1), &|| false).is_err());
        assert_eq!((m.requests.lock().unwrap().len(), deltas.get()), (3, 0));
    }

    #[test]
    fn unreachable_service_and_offline_mode() {
        // 一个没人监听的本机端口
        let port = { let l = TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
        let p = Provider::new(&format!("http://127.0.0.1:{port}"), None, false).unwrap();
        assert!(matches!(p.list_models().unwrap_err(), AiError::Unreachable(_)));

        // 离线模式：主机名不是本机地址，请求在发出之前就被拦下
        let m = mock("ok");
        let p = Provider::new(&format!("http://127.0.0.1.nip.io:{}/v1", m.port), None, true).unwrap();
        assert!(matches!(p.list_models().unwrap_err(), AiError::Blocked(_)));
        assert!(matches!(p.embed("m", &["x".to_string()]).unwrap_err(), AiError::Blocked(_)));
        assert!(m.requests.lock().unwrap().is_empty(), "一个请求都没发出去");
        // 本机地址在离线模式下照常可用
        let p = Provider::new(&format!("http://localhost:{}/v1", m.port), None, true).unwrap();
        assert_eq!(p.list_models().unwrap(), ["qwen2.5:7b", "bge-m3"]);
    }

    #[test]
    fn cancellation_stops_the_stream_and_keeps_what_arrived() {
        let (p, _) = provider("ok");
        let deltas = RefCell::new(Vec::new());
        let err = p
            .chat_stream(
                "qwen2.5:7b",
                &[Message { role: "user".into(), content: "hi".into() }],
                &|d| deltas.borrow_mut().push(d.to_string()),
                &|| !deltas.borrow().is_empty(),
            )
            .unwrap_err();
        assert_eq!(err, AiError::Cancelled);
        assert_eq!(*deltas.borrow(), ["你好"], "收到第一段就停，后面的不再回调");
    }
}
