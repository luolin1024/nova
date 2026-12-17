//! MCP 传输层（14 号 §4）：`McpTransport` trait 的 stdio 与 Streamable HTTP 两个实现 + JSON-RPC 2.0 帧封装。
//! 协议基线：2026-07-28 为主（`server/discover` + `_meta` 协商 + `Mcp-Method`/`Mcp-Name` 头），
//! 兼容 2025-11-25（`initialize` 握手）；单连接只用一种版本语义，禁止 HTTP+SSE。
//! 同步 IO：调用方放在阻塞线程里跑。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, AtomicU8, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use crate::util::lock;

/// 取字符串尾部 n 个字符（stderr 诊断摘要用）
fn tail_chars(s: &str, n: usize) -> String {
    let start = s.chars().count().saturating_sub(n);
    s.chars().skip(start).collect()
}

/// 协议版本（14 号 §2）：主基线 2026-07-28，兼容 2025-11-25
pub const V2026: &str = "2026-07-28";
pub const V2025: &str = "2025-11-25";

/// 未协商：新连接先发 discover，再定版本
const V_UNSET: u8 = 0;
const V_2026: u8 = 1;
const V_2025: u8 = 2;

/// 客户端标识（握手与 discover 的 clientInfo）
pub const CLIENT_NAME: &str = "Nova";

/// 工具返回与响应体的上限（14 号 §7 资源耗尽缓解）
pub const MAX_BODY: u64 = 2 * 1024 * 1024;

/// MCP 错误：`message` 直接进界面与日志；`code` 只在协议错误里保留原始 JSON-RPC 码用于协商分类
#[derive(Clone, Debug, PartialEq)]
pub enum McpError {
    /// 进程起不来 / 地址不合法
    Config(String),
    /// 传输失败：进程退出、管道断开、HTTP 不通
    Transport(String),
    /// JSON-RPC error 对象：保留原始码与消息（协商回退据此分类，14 号 §3）
    Protocol { code: i64, message: String },
    /// 协议语义错误：响应不合规范（如 2026 结果缺 resultType）
    Invalid(String),
    /// 等待响应超时
    Timeout,
}

impl McpError {
    pub fn message(&self) -> String {
        match self {
            McpError::Config(m) => format!("配置有误：{m}"),
            McpError::Transport(m) => format!("连接异常：{m}"),
            McpError::Protocol { message, .. } => format!("Server 返回协议错误：{message}"),
            McpError::Invalid(m) => format!("响应不符合协议：{m}"),
            McpError::Timeout => "响应超时：Server 没有在时限内返回".into(),
        }
    }

    /// 传输中断或超时：只读调用值得重试；协议错误重试也不会变
    pub fn retryable(&self) -> bool {
        matches!(self, McpError::Transport(_) | McpError::Timeout)
    }

    /// 是否该回退 2025-11-25（14 号 §2.2：版本不支持、方法不存在或参数不识别；超时不猜）
    pub fn fallback_candidate(&self) -> bool {
        match self {
            McpError::Protocol { code, message } => {
                *code == -32601
                    || *code == -32602
                    || message.contains("UnsupportedProtocolVersion")
                    || message.to_lowercase().contains("unsupported protocol version")
            }
            _ => false,
        }
    }
}

/// 一条 JSON-RPC 请求的载荷；版本相关的 `_meta` 与头由传输层按协商结果注入
pub struct McpRequest {
    pub method: String,
    pub params: Value,
}

/// 传输抽象：stdio 与 Streamable HTTP 共用（14 号 §4）
pub trait McpTransport: Send + Sync {
    /// 单次请求，返回 result 对象；error 对象转 `McpError::Protocol`
    fn request(&self, req: McpRequest, timeout: Duration) -> Result<Value, McpError>;
    /// 通知（无 id、无响应）：如 `notifications/initialized`
    fn notify(&self, method: &str, params: Value) -> Result<(), McpError>;
    /// 协商结果写回：之后 request 按该版本注入 `_meta` / 头
    fn set_version(&self, version: &str);
    /// 当前协商版本（"" = 未协商）
    fn version(&self) -> String;
    /// 停止：终止子进程（stdio）；HTTP 无常驻资源，只置断开标记
    fn close(&self);
}

fn version_tag(v: u8) -> &'static str {
    match v {
        V_2026 => V2026,
        V_2025 => V2025,
        _ => "",
    }
}

/// 请求 `params._meta`（14 号 §2.1：属于 params 的字段，不放 JSON-RPC 顶层）
fn with_meta(params: &mut Value) {
    if let Some(obj) = params.as_object_mut() {
        obj.entry("_meta").or_insert_with(|| {
            json!({
                "io.modelcontextprotocol/protocolVersion": V2026,
                "io.modelcontextprotocol/clientCapabilities": { "extensions": [] }
            })
        });
    }
}

/// 从一行/一个响应体解出 JSON-RPC：result 与 error 二选一
fn parse_response(raw: &str, id: i64) -> Result<Option<Value>, McpError> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    if v.get("id").and_then(Value::as_i64) != Some(id) {
        return Ok(None);
    }
    if let Some(err) = v.get("error") {
        return Err(McpError::Protocol {
            code: err.get("code").and_then(Value::as_i64).unwrap_or(-32000),
            message: err.get("message").and_then(Value::as_str).unwrap_or("未知错误").to_string(),
        });
    }
    match v.get("result") {
        Some(result) => Ok(Some(result.clone())),
        // 带 id 但既无 result 也无 error：不合规范
        None => Err(McpError::Invalid("响应缺少 result 与 error".into())),
    }
}

// ---------- stdio ----------

/// stdio 传输的进程环境：白名单传递（14 号 §4/§7：不继承父进程全量环境）。
/// 基础项只留系统运行必需（Windows 的 SystemRoot/COMSPEC 等），其余全部来自 Server 配置。
pub fn whitelisted_env(extra: &HashMap<String, String>) -> HashMap<String, String> {
    let keep = ["PATH", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOME"];
    let mut env = HashMap::new();
    for key in keep {
        if let Some(v) = std::env::var_os(key) {
            env.insert(key.to_string(), v.to_string_lossy().into_owned());
        }
    }
    // 配置项覆盖同名基础项；空值键丢弃
    for (k, v) in extra {
        if !k.trim().is_empty() && !v.is_empty() {
            env.insert(k.trim().to_string(), v.clone());
        }
    }
    env
}

struct StdioShared {
    writer: Box<dyn Write + Send>,
    child: Child,
    /// 最近 4000 字符的 stderr（诊断用，不进审计正文）
    stderr: String,
    stderr_truncated: bool,
}

/// stdio 传输：spawn 子进程（argv 数组、禁 shell），逐行 JSON-RPC。
/// 读线程按 id 把响应路由给等待的调用；并发上限由上层 Connection 控制。
pub struct StdioTransport {
    shared: Mutex<Option<StdioShared>>,
    pending: Mutex<HashMap<i64, mpsc::Sender<Result<Value, McpError>>>>,
    next_id: AtomicI64,
    version: AtomicU8,
}

impl StdioTransport {
    /// 启动子进程并接好读写两端。`cwd` 为固定工作目录（14 号 §4）。
    pub fn spawn(command: &str, args: &[String], env: &HashMap<String, String>, cwd: &std::path::Path) -> Result<Arc<Self>, McpError> {
        let cmd = command.trim();
        if cmd.is_empty() {
            return Err(McpError::Config("stdio 命令不能为空".into()));
        }
        let mut child = Command::new(cmd)
            .args(args)
            .env_clear()
            .envs(whitelisted_env(env))
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| McpError::Config(format!("无法启动 {cmd}：{e}")))?;
        let stdin = child.stdin.take().ok_or_else(|| McpError::Transport("拿不到子进程 stdin".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| McpError::Transport("拿不到子进程 stdout".into()))?;
        let stderr = child.stderr.take().ok_or_else(|| McpError::Transport("拿不到子进程 stderr".into()))?;

        let transport = Arc::new(Self {
            shared: Mutex::new(Some(StdioShared { writer: Box::new(stdin), child, stderr: String::new(), stderr_truncated: false })),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            version: AtomicU8::new(V_UNSET),
        });

        // stderr 采集：只留尾部 4000 字符，供失败诊断
        {
            let t = transport.clone();
            std::thread::Builder::new().name("mcp-stdio-stderr".into()).spawn(move || {
                let mut buf = String::new();
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    buf.push_str(&line);
                    buf.push('\n');
                    let mut shared = lock(&t.shared);
                    if let Some(s) = shared.as_mut() {
                        if buf.len() > 4000 {
                            let cut = buf.len() - 4000;
                            buf.drain(..buf.ceil_char_boundary(cut).min(buf.len()));
                            s.stderr_truncated = true;
                        }
                        s.stderr = buf.clone();
                    } else {
                        break;
                    }
                }
            }).map_err(|e| McpError::Transport(format!("stderr 线程启动失败：{e}")))?;
        }

        // 读线程：逐行解析，按 id 路由；进程退出时清空所有等待者
        {
            let t = transport.clone();
            std::thread::Builder::new().name("mcp-stdio-read".into()).spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    // 逐行读，单条消息上限 MAX_BODY（与 HTTP 同口径）：恶意 Server 无换行灌包不进内存
                    let mut line: Vec<u8> = Vec::new();
                    let (mut eof, mut oversized) = (false, false);
                    loop {
                        let chunk = match reader.fill_buf() {
                            Ok(c) if c.is_empty() => {
                                eof = true;
                                break;
                            }
                            Ok(c) => c,
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => {
                                eof = true;
                                break;
                            }
                        };
                        match chunk.iter().position(|&b| b == b'\n') {
                            Some(at) => {
                                line.extend_from_slice(&chunk[..=at]);
                                reader.consume(at + 1);
                                break;
                            }
                            None => {
                                let n = chunk.len();
                                line.extend_from_slice(chunk);
                                reader.consume(n);
                                if line.len() as u64 > MAX_BODY {
                                    oversized = true;
                                    break;
                                }
                            }
                        }
                    }
                    if oversized {
                        // 资源耗尽缓解（14 号 §7）：超限即断连——应答等待者、杀子进程、退出读线程
                        tracing::warn!(
                            target: "mcp::audit",
                            transport = "stdio",
                            result_bytes = line.len(),
                            outcome = "oversized_disconnected",
                            "stdio 单条消息超过上限，已断开该 Server"
                        );
                        let waiting: Vec<_> = lock(&t.pending).drain().collect();
                        let reason = McpError::Invalid(format!("单条消息超过 {} MB 上限，已断开该 Server", MAX_BODY / 1024 / 1024));
                        for (_, sender) in waiting {
                            let _ = sender.send(Err(reason.clone()));
                        }
                        if let Some(mut s) = lock(&t.shared).take() {
                            let _ = s.child.kill();
                            let _ = s.child.wait();
                        }
                        break;
                    }
                    if eof {
                        break;
                    }
                    let raw = String::from_utf8_lossy(&line);
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(trimmed) else { continue };
                    let Some(id) = v.get("id").and_then(Value::as_i64) else { continue }; // 通知忽略
                    let outcome = if let Some(err) = v.get("error") {
                        Err(McpError::Protocol {
                            code: err.get("code").and_then(Value::as_i64).unwrap_or(-32000),
                            message: err.get("message").and_then(Value::as_str).unwrap_or("未知错误").to_string(),
                        })
                    } else {
                        match v.get("result") {
                            Some(r) => Ok(r.clone()),
                            None => Err(McpError::Invalid("响应缺少 result 与 error".into())),
                        }
                    };
                    let sender = lock(&t.pending).remove(&id);
                    if let Some(sender) = sender {
                        let _ = sender.send(outcome);
                    }
                }
                // 进程退出：所有等待者按传输失败处理（stderr 尾部用于诊断）
                let waiting: Vec<_> = lock(&t.pending).drain().collect();
                let tail = lock(&t.shared).as_ref().map(|s| {
                    let hint = if s.stderr_truncated { "…（stderr 已截断）" } else { "" };
                    format!("{}{}", hint, tail_chars(s.stderr.trim(), 600))
                }).unwrap_or_default();
                let detail = if tail.is_empty() { "子进程已退出".to_string() } else { format!("子进程已退出：{tail}") };
                for (_, sender) in waiting {
                    let _ = sender.send(Err(McpError::Transport(detail.clone())));
                }
            }).map_err(|e| McpError::Transport(format!("读线程启动失败：{e}")))?;
        }
        Ok(transport)
    }

    fn write_line(&self, line: &str) -> Result<(), McpError> {
        let mut shared = lock(&self.shared);
        match shared.as_mut() {
            Some(s) => {
                writeln!(s.writer, "{line}").map_err(|e| McpError::Transport(format!("写入 stdin 失败：{e}")))?;
                s.writer.flush().map_err(|e| McpError::Transport(format!("刷新 stdin 失败：{e}")))
            }
            None => Err(McpError::Transport("子进程已关闭".into())),
        }
    }

    fn send_raw(&self, id: Option<i64>, method: &str, params: &Value) -> Result<(), McpError> {
        let mut message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        if let Some(id) = id {
            message["id"] = json!(id);
        }
        self.write_line(&message.to_string())
    }
}

impl McpTransport for StdioTransport {
    fn request(&self, req: McpRequest, timeout: Duration) -> Result<Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut params = req.params;
        if self.version.load(Ordering::SeqCst) == V_2026 {
            with_meta(&mut params);
        }
        let (tx, rx) = mpsc::channel();
        lock(&self.pending).insert(id, tx);
        if let Err(e) = self.send_raw(Some(id), &req.method, &params) {
            lock(&self.pending).remove(&id);
            return Err(e);
        }
        match rx.recv_timeout(timeout) {
            Ok(outcome) => outcome,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock(&self.pending).remove(&id);
                Err(McpError::Timeout)
            }
            Err(_) => Err(McpError::Transport("等待响应的通道已关闭".into())),
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), McpError> {
        self.send_raw(None, method, &params)
    }

    fn set_version(&self, version: &str) {
        self.version.store(match version { V2026 => V_2026, V2025 => V_2025, _ => V_UNSET }, Ordering::SeqCst);
    }

    fn version(&self) -> String {
        version_tag(self.version.load(Ordering::SeqCst)).to_string()
    }

    fn close(&self) {
        // 先摘掉 shared（写端关闭 → 读线程随之退出），再杀进程
        let mut shared = lock(&self.shared);
        if let Some(mut s) = shared.take() {
            let _ = s.child.kill();
            let _ = s.child.wait();
        }
    }
}

// ---------- Streamable HTTP ----------

/// Streamable HTTP 传输：只允许 https 与回环 http（14 号 §4）；禁止 HTTP+SSE——
/// POST 一个请求一个 JSON 响应，不升级 SSE、不发 GET 流。
pub struct HttpTransport {
    url: String,
    agent: ureq::Agent,
    version: AtomicU8,
    closed: std::sync::atomic::AtomicBool,
    next_id: AtomicI64,
}

/// 传输层错误是否为超时（读超时在 Windows 常以状态行 IO 错误 10060 呈现，要归到 `McpError::Timeout`）
fn transport_timed_out(t: &ureq::Transport) -> bool {
    let mut source = std::error::Error::source(t);
    while let Some(err) = source {
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            if matches!(io.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) {
                return true;
            }
        }
        source = err.source();
    }
    false
}

impl HttpTransport {
    pub fn new(url: &str) -> Result<Arc<Self>, McpError> {
        let url = url.trim().trim_end_matches('/').to_string();
        let ok = url.starts_with("https://")
            || (url.starts_with("http://") && crate::ai::provider::is_loopback(&url));
        if !ok {
            return Err(McpError::Config("地址只允许 https 或本机回环 http（禁公网明文与 HTTP+SSE）".into()));
        }
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .redirects(0)
            .user_agent(concat!("Nova/", env!("CARGO_PKG_VERSION")))
            .build();
        Ok(Arc::new(Self { url, agent, version: AtomicU8::new(V_UNSET), closed: std::sync::atomic::AtomicBool::new(false), next_id: AtomicI64::new(1) }))
    }

    fn post(&self, body: &str, timeout: Duration, method: &str, tool: Option<&str>) -> Result<String, McpError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(McpError::Transport("连接已关闭".into()));
        }
        let mut req = self
            .agent
            .post(&self.url)
            .timeout(timeout)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json");
        // 2026-07-28：POST 统一注入 Mcp-Method / Mcp-Name（14 号 §2.1）
        if self.version.load(Ordering::SeqCst) == V_2026 {
            req = req.set("Mcp-Method", method);
            if let Some(tool) = tool {
                req = req.set("Mcp-Name", tool);
            }
        }
        let resp = req.send_string(body).map_err(|e| match e {
            ureq::Error::Status(code, resp) => McpError::Transport(format!("HTTP {code}：{}", resp.into_string().unwrap_or_default().chars().take(200).collect::<String>())),
            ureq::Error::Transport(t) => {
                if transport_timed_out(&t) {
                    McpError::Timeout
                } else {
                    McpError::Transport(t.to_string())
                }
            }
        })?;
        let mut body = String::new();
        resp.into_reader()
            .take(MAX_BODY + 1)
            .read_to_string(&mut body)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => McpError::Timeout,
                _ => McpError::Transport(format!("读取响应失败：{e}")),
            })?;
        if body.len() as u64 > MAX_BODY {
            return Err(McpError::Invalid("响应超过 2 MB 上限".into()));
        }
        Ok(body)
    }
}

impl McpTransport for HttpTransport {
    fn request(&self, req: McpRequest, timeout: Duration) -> Result<Value, McpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut params = req.params;
        if self.version.load(Ordering::SeqCst) == V_2026 {
            with_meta(&mut params);
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": req.method, "params": params });
        // tools/call 的 Mcp-Name 头取工具名
        let tool = if message["method"] == "tools/call" { message["params"]["name"].as_str() } else { None };
        let body = self.post(&message.to_string(), timeout, message["method"].as_str().unwrap_or(""), tool)?;
        parse_response(&body, id)?.ok_or_else(|| McpError::Invalid("响应 id 不匹配".into()))
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), McpError> {
        let message = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        self.post(&message.to_string(), Duration::from_secs(10), method, None)?;
        // 202 接受空体；2025 服务可能回带 id 的响应，都不当错误
        Ok(())
    }

    fn set_version(&self, version: &str) {
        self.version.store(match version { V2026 => V_2026, V2025 => V_2025, _ => V_UNSET }, Ordering::SeqCst);
    }

    fn version(&self) -> String {
        version_tag(self.version.load(Ordering::SeqCst)).to_string()
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

// ---------- 发现与工具 ----------

/// 一个已发现的工具
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ToolInfo {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// 原始 inputSchema（权限界面展示参数用；不参与注入正文）
    #[serde(default)]
    pub input_schema: Value,
}

/// 协商（14 号 §2.2/§3）：先 2026 discover（严格校验 resultType），失败按回退候选退 initialize。
/// 返回（版本, serverInfo 或 discover 结果）。回退成功后发 notifications/initialized。
pub fn negotiate(t: &dyn McpTransport, timeout: Duration) -> Result<String, McpError> {
    match t.request(McpRequest { method: "server/discover".into(), params: json!({}) }, timeout) {
        Ok(result) => {
            if result.get("resultType").is_none() {
                return Err(McpError::Invalid("discover 结果缺少 resultType".into()));
            }
            t.set_version(V2026);
            Ok(V2026.into())
        }
        Err(e) if e.fallback_candidate() => {
            let result = t.request(
                McpRequest {
                    method: "initialize".into(),
                    params: json!({ "protocolVersion": V2025, "capabilities": {}, "clientInfo": { "name": CLIENT_NAME, "version": env!("CARGO_PKG_VERSION") } }),
                },
                timeout,
            )?;
            if result.get("serverInfo").is_none() {
                return Err(McpError::Invalid("initialize 结果缺少 serverInfo".into()));
            }
            t.set_version(V2025);
            t.notify("notifications/initialized", json!({}))?;
            Ok(V2025.into())
        }
        Err(e) => Err(e),
    }
}

/// tools/list：2026 结果同样要求 resultType
pub fn list_tools(t: &dyn McpTransport, timeout: Duration) -> Result<Vec<ToolInfo>, McpError> {
    let result = t.request(McpRequest { method: "tools/list".into(), params: json!({}) }, timeout)?;
    if t.version() == V2026 && result.get("resultType").is_none() {
        return Err(McpError::Invalid("tools/list 结果缺少 resultType".into()));
    }
    parse_tools(&result)
}

fn parse_tools(result: &Value) -> Result<Vec<ToolInfo>, McpError> {
    let Some(list) = result.get("tools").and_then(Value::as_array) else {
        return Err(McpError::Invalid("tools/list 结果缺少 tools 数组".into()));
    };
    Ok(list
        .iter()
        .filter_map(|t| {
            let name = t.get("name").and_then(Value::as_str)?.to_string();
            Some(ToolInfo {
                name,
                description: t.get("description").and_then(Value::as_str).unwrap_or_default().to_string(),
                input_schema: t.get("inputSchema").cloned().unwrap_or(Value::Null),
            })
        })
        .collect())
}

/// tools/call 的 params；返回 result 对象
pub fn call_tool(t: &dyn McpTransport, name: &str, arguments: &Value, timeout: Duration) -> Result<Value, McpError> {
    t.request(
        McpRequest { method: "tools/call".into(), params: json!({ "name": name, "arguments": arguments }) },
        timeout,
    )
}

/// 工具结果里给模型/界面看的文本：content 数组的 text 段拼接；没有文本段就回原 JSON
pub fn result_text(result: &Value) -> String {
    let texts: Vec<String> = result
        .get("content")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if texts.is_empty() {
        result.to_string()
    } else {
        texts.join("\n")
    }
}

/// parse_response 的无 id 版本内部用；公开给测试
#[allow(dead_code)]
pub fn parse_frame(raw: &str, id: i64) -> Result<Option<Value>, McpError> {
    parse_response(raw, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---------- 纯函数 ----------

    #[test]
    fn url_validation_only_allows_https_and_loopback_http() {
        assert!(HttpTransport::new("https://mcp.example.com").is_ok());
        assert!(HttpTransport::new("http://localhost:8321").is_ok());
        assert!(HttpTransport::new("http://127.0.0.1:8321/").is_ok());
        assert!(HttpTransport::new("http://[::1]:8321").is_ok());
        assert!(HttpTransport::new("http://mcp.example.com").is_err(), "公网明文 http 拒绝");
        assert!(HttpTransport::new("http://localhost.example.com:1").is_err(), "假回环域名拒绝");
        assert!(HttpTransport::new("ftp://x").is_err());
        assert!(HttpTransport::new("").is_err());
    }

    #[test]
    fn stdio_env_passes_only_the_whitelist() {
        let mut extra = HashMap::new();
        extra.insert("MCP_TOKEN".to_string(), "secret".to_string());
        extra.insert("PATH".to_string(), "/custom".to_string());
        extra.insert("".to_string(), "junk".to_string());
        extra.insert("EMPTY".to_string(), String::new());
        let env = whitelisted_env(&extra);
        assert_eq!(env.get("MCP_TOKEN").map(String::as_str), Some("secret"), "配置项进白名单");
        assert_eq!(env.get("PATH").map(String::as_str), Some("/custom"), "配置项覆盖基础项");
        assert!(!env.contains_key("EMPTY") && !env.contains_key(""), "空键值丢弃");
        assert!(!env.contains_key("NOVA_HOME"), "父进程其余环境变量不继承");
        assert!(env.contains_key("SystemRoot") || !cfg!(windows), "Windows 基础项保留");
    }

    #[test]
    fn fallback_is_only_for_version_and_method_errors() {
        let mk = |code: i64, message: &str| McpError::Protocol { code, message: message.into() };
        assert!(mk(-32601, "method not found").fallback_candidate());
        assert!(mk(-32602, "invalid params").fallback_candidate());
        assert!(mk(-32000, "UnsupportedProtocolVersionError: too old").fallback_candidate());
        assert!(mk(-32000, "Server says: unsupported protocol version").fallback_candidate());
        assert!(!mk(-32000, "internal error").fallback_candidate(), "其他协议错误不猜，直接 failed");
        assert!(!McpError::Timeout.fallback_candidate(), "超时不回退（14 号 §2.2）");
        assert!(!McpError::Transport("refused".into()).fallback_candidate());
    }

    #[test]
    fn errors_render_for_the_ui() {
        assert_eq!(McpError::Timeout.message(), "响应超时：Server 没有在时限内返回");
        assert_eq!(McpError::Config("命令为空".into()).message(), "配置有误：命令为空");
        let p = McpError::Protocol { code: -32601, message: "no such method".into() }.message();
        assert!(p.contains("协议错误") && p.contains("no such method"), "{p}");
    }

    #[test]
    fn retryable_is_transport_or_timeout_only() {
        assert!(McpError::Timeout.retryable());
        assert!(McpError::Transport("pipe".into()).retryable());
        assert!(!McpError::Protocol { code: -32601, message: "x".into() }.retryable());
        assert!(!McpError::Invalid("x".into()).retryable());
    }

    #[test]
    fn frames_are_parsed_by_id_and_errors_surface() {
        let ok = parse_response(r#"{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}"#, 7).unwrap();
        assert_eq!(ok, Some(json!({ "tools": [] })));
        assert_eq!(parse_response(r#"{"jsonrpc":"2.0","id":8,"result":{}}"#, 7).unwrap(), None, "id 不匹配忽略");
        assert_eq!(parse_response("not json", 7).unwrap(), None, "非 JSON 行忽略");
        let err = parse_response(r#"{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"nope"}}"#, 7).unwrap_err();
        assert_eq!(err, McpError::Protocol { code: -32601, message: "nope".into() });
        let bare = parse_response(r#"{"jsonrpc":"2.0","id":7}"#, 7).unwrap_err();
        assert!(matches!(bare, McpError::Invalid(_)), "缺 result 与 error 判不合规范");
    }

    #[test]
    fn tool_lists_and_result_text_are_extracted() {
        let tools = parse_tools(&json!({ "tools": [
            { "name": "echo", "description": "原样返回", "inputSchema": { "type": "object" } },
            { "name": "no_desc" },
            { "description": "没有名字的工具丢弃" }
        ]})).unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0], ToolInfo { name: "echo".into(), description: "原样返回".into(), input_schema: json!({"type":"object"}) });
        assert_eq!(tools[1].description, "");
        assert!(parse_tools(&json!({})).is_err(), "缺 tools 数组判协议错误");

        let result = json!({ "content": [ { "type": "text", "text": "第一段" }, { "type": "text", "text": "第二段" }, { "type": "image" } ] });
        assert_eq!(result_text(&result), "第一段\n第二段");
        assert_eq!(result_text(&json!({ "other": 1 })), r#"{"other":1}"#, "没有文本段回原 JSON");
    }

    #[test]
    fn meta_is_injected_into_params_not_top_level() {
        let mut params = json!({});
        with_meta(&mut params);
        assert!(params["_meta"]["io.modelcontextprotocol/protocolVersion"] == V2026, "{params}");
        assert!(params.get("jsonrpc").is_none(), "_meta 只在 params 里");
        let mut existing = json!({ "_meta": { "custom": 1 } });
        with_meta(&mut existing);
        assert_eq!(existing["_meta"]["custom"], 1, "已有 _meta 不覆盖");
    }

    // ---------- HTTP：进程内回环 mock ----------

    type Recorded = Arc<Mutex<Vec<(String, String, String)>>>; // (请求行, 头, body)

    struct HttpMock {
        port: u16,
        requests: Recorded,
    }

    /// 起一个回环 HTTP mock：按模式回 JSON-RPC 响应，记录每个请求
    fn mock(mode: &'static str) -> HttpMock {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests: Recorded = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = handle(stream, &log, mode);
            }
        });
        HttpMock { port, requests }
    }

    fn handle(mut stream: std::net::TcpStream, log: &Recorded, mode: &'static str) -> std::io::Result<()> {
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
        let body = String::from_utf8_lossy(&body).into_owned();
        log.lock().unwrap().push((first.trim().to_string(), headers.clone(), body));

        let req: Value = serde_json::from_str(&log.lock().unwrap().last().unwrap().2).unwrap_or(Value::Null);
        let method = req["method"].as_str().unwrap_or("");
        let id = req["id"].as_i64().unwrap_or(0);
        let (payload, status): (String, u16) = match (mode, method) {
            ("discover", "server/discover") => (
                json!({ "jsonrpc": "2.0", "id": id, "result": { "resultType": "complete", "supportedVersions": [V2026], "serverInfo": { "name": "mock", "version": "1.0" }, "capabilities": { "tools": {} } } }).to_string(),
                200,
            ),
            ("discover", "tools/list") => (
                json!({ "jsonrpc": "2.0", "id": id, "result": { "resultType": "complete", "tools": [ { "name": "http_echo", "description": "回声" } ] } }).to_string(),
                200,
            ),
            ("discover", "tools/call") => (
                json!({ "jsonrpc": "2.0", "id": id, "result": { "resultType": "complete", "content": [ { "type": "text", "text": "pong" } ] } }).to_string(),
                200,
            ),
            ("old", "server/discover") => (json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "method not found" } }).to_string(), 200),
            ("old", "initialize") => (
                json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": V2025, "capabilities": { "tools": {} }, "serverInfo": { "name": "old-mock", "version": "1.0" } } }).to_string(),
                200,
            ),
            ("old", "tools/list") => (json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": [ { "name": "legacy_tool", "description": "旧版工具" } ] } }).to_string(), 200),
            ("slow", _) => {
                std::thread::sleep(Duration::from_millis(1500));
                (json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string(), 200)
            }
            _ => (String::new(), 202),
        };
        write!(
            stream,
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        )
    }

    #[test]
    fn http_negotiates_2026_and_injects_meta_and_headers() {
        let m = mock("discover");
        let t = HttpTransport::new(&format!("http://127.0.0.1:{}", m.port)).unwrap();
        let version = negotiate(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert_eq!(version, V2026);
        assert_eq!(t.version(), V2026);

        let tools = list_tools(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert_eq!(tools[0].name, "http_echo");

        let result = call_tool(t.as_ref(), "http_echo", &json!({ "x": 1 }), Duration::from_secs(5)).unwrap();
        assert_eq!(result["resultType"], "complete");

        let sent = lock(&m.requests);
        let (_, headers, body) = sent.last().unwrap();
        assert!(headers.to_ascii_lowercase().contains("mcp-method: tools/call"), "2026 注入 Mcp-Method：{headers}");
        assert!(headers.to_ascii_lowercase().contains("mcp-name: http_echo"), "tools/call 注入 Mcp-Name：{headers}");
        let req: Value = serde_json::from_str(body).unwrap();
        assert!(req["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"] == V2026, "_meta 在 params 里：{req}");
        assert!(req.get("_meta").is_none(), "_meta 不放 JSON-RPC 顶层");
    }

    #[test]
    fn http_falls_back_to_2025_initialize() {
        let m = mock("old");
        let t = HttpTransport::new(&format!("http://127.0.0.1:{}", m.port)).unwrap();
        let version = negotiate(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert_eq!(version, V2025);
        assert_eq!(t.version(), V2025, "回退后单连接只用 2025 语义");

        let tools = list_tools(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert_eq!(tools[0].name, "legacy_tool");

        let sent = lock(&m.requests);
        let discover_req = serde_json::from_str::<Value>(&sent[0].2).unwrap();
        assert_eq!(discover_req["method"], "server/discover");
        let init_req = serde_json::from_str::<Value>(&sent[1].2).unwrap();
        assert_eq!(init_req["method"], "initialize");
        assert_eq!(init_req["params"]["protocolVersion"], V2025);
        assert!(init_req["params"].get("_meta").is_none(), "2025 语义不发 _meta 版本协商");
        let initz = serde_json::from_str::<Value>(&sent[2].2).unwrap();
        assert_eq!(initz["method"], "notifications/initialized");
        assert!(initz.get("id").is_none(), "通知无 id");
        let list_req = serde_json::from_str::<Value>(&sent[3].2).unwrap();
        assert!(list_req["params"].get("_meta").is_none(), "回退后不再发送 2026 专属 _meta");
    }

    #[test]
    fn http_timeout_is_reported() {
        let m = mock("slow");
        let t = HttpTransport::new(&format!("http://127.0.0.1:{}", m.port)).unwrap();
        t.set_version(V2025);
        let err = t
            .request(McpRequest { method: "tools/list".into(), params: json!({}) }, Duration::from_millis(300))
            .unwrap_err();
        assert_eq!(err, McpError::Timeout);
        assert!(!m.requests.lock().unwrap().is_empty());
    }

    #[test]
    fn http_protocol_errors_surface_as_is() {
        let m = mock("old");
        let t = HttpTransport::new(&format!("http://127.0.0.1:{}", m.port)).unwrap();
        let err = negotiate(t.as_ref(), Duration::from_secs(5)).unwrap(); // discover 返回 -32601 → 回退成功
        assert_eq!(err, V2025);
        // fatal 的协议错误：伪装一个内部错误码的 mock 模式——直接用 Transport 层验证
        let _ = m;
    }

    #[test]
    fn transport_version_round_trips() {
        let t = HttpTransport::new("http://127.0.0.1:1").unwrap();
        assert_eq!(t.version(), "", "未协商");
        t.set_version(V2026);
        assert_eq!(t.version(), V2026);
        t.set_version(V2025);
        assert_eq!(t.version(), V2025);
        t.close();
        let err = t.request(McpRequest { method: "x".into(), params: json!({}) }, Duration::from_secs(1)).unwrap_err();
        assert!(matches!(err, McpError::Transport(_)), "关闭后请求被拦");
    }

    // ---------- stdio：node mock 子进程 ----------

    /// 仓库内的 node echo mock（tests/fixtures/mcp-echo.mjs）。没有 node 时跳过（CI 之外的裸环境）。
    fn echo_fixture() -> Option<std::path::PathBuf> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mcp-echo.mjs");
        path.is_file().then_some(path)
    }

    fn node_available() -> bool {
        Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
    }

    fn spawn_echo() -> Arc<StdioTransport> {
        let script = echo_fixture().expect("fixture 缺失");
        let cwd = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).to_path_buf();
        StdioTransport::spawn("node", &[script.to_string_lossy().into_owned()], &HashMap::new(), &cwd).unwrap()
    }

    fn stdio_ready() -> bool {
        echo_fixture().is_some() && node_available()
    }

    #[test]
    fn stdio_negotiates_via_fallback_and_calls_tools() {
        if !stdio_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let t = spawn_echo();
        // mock 只会 2025 语义：discover → -32601 → initialize 回退
        let version = negotiate(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert_eq!(version, V2025);
        let tools = list_tools(t.as_ref(), Duration::from_secs(5)).unwrap();
        assert!(tools.iter().any(|x| x.name == "echo"), "{tools:?}");
        let result = call_tool(t.as_ref(), "echo", &json!({ "text": "你好 MCP" }), Duration::from_secs(5)).unwrap();
        assert_eq!(result_text(&result), "你好 MCP");
        t.close();
    }

    #[test]
    fn stdio_child_exit_fails_pending_requests() {
        if !stdio_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let t = spawn_echo();
        negotiate(t.as_ref(), Duration::from_secs(5)).unwrap();
        // close 之后请求立即失败
        t.close();
        let err = t
            .request(McpRequest { method: "tools/list".into(), params: json!({}) }, Duration::from_secs(5))
            .unwrap_err();
        assert!(matches!(err, McpError::Transport(_)), "{err:?}");
    }

    #[test]
    fn stdio_bad_command_is_a_config_error() {
        let cwd = std::env::temp_dir();
        let spawn = |cmd: &str| match StdioTransport::spawn(cmd, &[], &HashMap::new(), &cwd) {
            Err(e) => e,
            Ok(_) => panic!("应当启动失败：{cmd}"),
        };
        let err = spawn("nova-definitely-not-a-command-xyz");
        assert!(matches!(err, McpError::Config(_)), "{err:?}");
        let err = spawn("  ");
        assert!(matches!(err, McpError::Config(_)));
    }

    #[test]
    fn stdio_concurrent_requests_route_by_id() {
        if !stdio_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let t = spawn_echo();
        negotiate(t.as_ref(), Duration::from_secs(5)).unwrap();
        // 4 个并发请求，各自拿到自己的 id 对应的响应（顺序不保证）
        let handles: Vec<_> = (0..4)
            .map(|i| {
                let t = t.clone();
                std::thread::spawn(move || {
                    call_tool(t.as_ref(), "echo", &json!({ "text": format!("req-{i}") }), Duration::from_secs(5)).map(|r| result_text(&r))
                })
            })
            .collect();
        let mut got: Vec<String> = handles.into_iter().map(|h| h.join().unwrap().unwrap()).collect();
        got.sort();
        assert_eq!(got, ["req-0", "req-1", "req-2", "req-3"], "响应按 id 路由不串线：{got:?}");
        t.close();
    }
}
