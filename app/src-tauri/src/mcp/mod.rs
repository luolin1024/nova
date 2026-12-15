//! MCP 客户端核心（N3a，14 号 §2/§4/§6）：连接管理状态机、P5 权限网关、配置持久化与命令。
//! 权限默认拒绝；写类工具需单独授权且每次调用本地确认（IPC 弹窗，超时视为拒绝）；
//! 审计日志只记 server/tool/耗时/结果大小/结果码，不含参数正文。
//! AI 接入：工具摘要经 `tools_brief` 暴露，调用经 `ai_tool_execute` 桥入 Pi 工具环；授权与写类确认仍在本层完成。

pub mod transport;

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use serde_json::Value;
use tauri::Manager;

use crate::mcp::transport::{McpTransport, ToolInfo};
use crate::util::{lock, Res};

/// 工具调用的轮数上限（AI 工具环）
pub const MAX_TOOL_ROUNDS: usize = 5;
/// 注入对话的工具结果上限（字符）：超限截断并标记
const RESULT_CAP: usize = 20_000;
/// 只读工具失败重试次数（14 号 §4：重试 2 次）；写类不自动重试
const RETRIES: usize = 2;
const RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(200), Duration::from_millis(600)];
/// 每 Server 并发上限（14 号 §4/§7：并发 4）
const MAX_CONCURRENT: usize = 4;

// ---------- 配置与持久化 ----------

/// 每个外部 Server 的配置（settings.json 的 `mcp.servers`，按 name 唯一）
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct McpServerConfig {
    pub name: String,
    /// `stdio` | `http`
    pub transport: String,
    /// stdio：可执行文件；argv 数组启动，禁 shell（14 号 §7）
    pub command: String,
    pub args: Vec<String>,
    /// http：Streamable HTTP 地址（仅 https 与回环 http）
    pub url: String,
    /// stdio 子进程的环境变量（白名单传递）；落盘 DPAPI 加密（T-20），内存态恒为明文
    pub env: HashMap<String, String>,
    pub enabled: bool,
    /// 每工具授权（P5 默认拒绝）：tool → `read` / `write` / `deny`；缺失 = 未授权。
    /// write 是单独授权，且每次调用还要本地确认
    pub allowed_tools: HashMap<String, String>,
    /// 审批时的工具指纹（T-19/MCP-06）：description+inputSchema 的 blake3；连接后发现不一致
    /// → 原授权作废回待审批，UI 提示重新授权
    pub tool_hashes: HashMap<String, String>,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            name: String::new(),
            transport: "stdio".into(),
            command: String::new(),
            args: Vec::new(),
            url: String::new(),
            env: HashMap::new(),
            enabled: false,
            allowed_tools: HashMap::new(),
            tool_hashes: HashMap::new(),
        }
    }
}

impl McpServerConfig {
    pub fn sanitize(mut self) -> Self {
        self.name = self.name.trim().to_string();
        if self.transport != "http" {
            self.transport = "stdio".into();
        }
        for grant in self.allowed_tools.values_mut() {
            if grant != "read" && grant != "write" {
                *grant = "deny".into(); // 只有 read/write/deny 三态，未知值按未授权
            }
        }
        self
    }

    pub fn validate(&self) -> Res<()> {
        if self.name.trim().is_empty() {
            return Err("名称不能为空".into());
        }
        if self.name.contains('/') || self.name.contains('\\') {
            return Err("名称不能包含路径分隔符".into());
        }
        match self.transport.as_str() {
            "stdio" if self.command.trim().is_empty() => Err("stdio 命令不能为空".into()),
            "http" if self.url.trim().is_empty() => Err("http 地址不能为空".into()),
            _ => Ok(()),
        }
    }

    /// 工具的授权（P5）：缺失按默认拒绝
    fn grant(&self, tool: &str) -> Option<&str> {
        self.allowed_tools.get(tool).map(String::as_str)
    }
}

/// settings.json 的 mcp 段
#[derive(TS, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct McpSettings {
    pub servers: Vec<McpServerConfig>,
}

impl McpSettings {
    pub fn sanitize(mut self) -> Self {
        self.servers = self.servers.into_iter().map(McpServerConfig::sanitize).collect();
        self
    }

    pub fn upsert(&mut self, server: McpServerConfig) {
        self.servers.retain(|s| s.name != server.name);
        self.servers.push(server);
    }

    pub fn remove(&mut self, name: &str) {
        self.servers.retain(|s| s.name != name);
    }
}

pub fn load_settings_dir(home: &std::path::Path) -> Res<McpSettings> {
    crate::settings::load_mcp_dir(home)
}

pub fn save_settings_dir(home: &std::path::Path, settings: &McpSettings) -> Res<()> {
    crate::settings::save_mcp_dir(home, settings)
}

/// settings.json 的 mcp 段：只读这一段（settings::set 的整对象保存不碰它，见 settings.rs）
pub fn load_settings(handle: &tauri::AppHandle) -> Res<McpSettings> {
    crate::settings::load_mcp(handle)
}

fn save_settings(handle: &tauri::AppHandle, settings: &McpSettings) -> Res<()> {
    crate::settings::save_mcp(handle, settings)
}

/// 更新一个 Server 的一份授权并落盘（永久拒绝等授权变化走这里）
fn persist_grant(home: &std::path::Path, server: &str, tool: &str, grant: &str) -> Res<()> {
    let mut settings = load_settings_dir(home)?;
    let cfg = settings.servers.iter_mut().find(|s| s.name == server).ok_or(format!("Server「{server}」不存在"))?;
    cfg.allowed_tools.insert(tool.to_string(), grant.to_string());
    save_settings_dir(home, &settings)
}

/// 工具指纹（T-19/MCP-06）：description+inputSchema 的 blake3。serde_json 对象键序规范化，
/// 同一 schema 序列化稳定，哈希可跨会话比对
fn tool_hash(t: &ToolInfo) -> String {
    let canonical = serde_json::to_string(&serde_json::json!({
        "description": t.description,
        "inputSchema": t.input_schema,
    }))
    .unwrap_or_default();
    blake3::hash(canonical.as_bytes()).to_hex().to_string()
}

/// 发现工具后的哈希固定（T-19/MCP-06）：首见记哈希；指纹与审批时不一致 → 原授权作废
/// （摘出 allowed_tools 回默认拒绝）。返回变更工具名（live.changed，UI 提示重新授权）
fn absorb_tools(conn: &Connection, tools: &[ToolInfo]) -> Vec<String> {
    let mut cfg = lock(&conn.cfg);
    let mut changed = Vec::new();
    for t in tools {
        let hash = tool_hash(t);
        match cfg.tool_hashes.get(&t.name) {
            Some(old) if *old == hash => {}
            _ => {
                if cfg.tool_hashes.contains_key(&t.name) {
                    changed.push(t.name.clone()); // 非首见且指纹变了：待审批
                    cfg.allowed_tools.remove(&t.name);
                }
                cfg.tool_hashes.insert(t.name.clone(), hash);
            }
        }
    }
    changed
}

/// 哈希固定与授权作废落盘（home 缺省 = 不落盘，仅内存生效；单测与无 home 路径）
fn persist_absorb(home: &std::path::Path, conn: &Connection) {
    let cfg = lock(&conn.cfg);
    let Ok(mut settings) = load_settings_dir(home) else { return };
    let Some(server) = settings.servers.iter_mut().find(|s| s.name == conn.name) else { return };
    if server.tool_hashes == cfg.tool_hashes && server.allowed_tools == cfg.allowed_tools {
        return;
    }
    server.tool_hashes.clone_from(&cfg.tool_hashes);
    server.allowed_tools.clone_from(&cfg.allowed_tools);
    if let Err(e) = save_settings_dir(home, &settings) {
        tracing::warn!("mcp 工具指纹落盘失败：{e}");
    }
}


// ---------- 状态机 ----------

/// 每 Server 状态机（14 号 §4）：stopped → starting → discovering → ready → degraded / failed
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Stopped,
    Starting,
    Discovering,
    Ready,
    Degraded,
    Failed,
}

impl State {
    pub fn as_str(&self) -> &'static str {
        match self {
            State::Stopped => "stopped",
            State::Starting => "starting",
            State::Discovering => "discovering",
            State::Ready => "ready",
            State::Degraded => "degraded",
            State::Failed => "failed",
        }
    }
}

/// 超时（14 号 §4 表）：连接 10s、普通调用 60s、写类 ≥120s；确认等待 120s 超时视为拒绝
#[derive(Clone, Copy, Debug)]
pub struct Timeouts {
    pub connect: Duration,
    pub call: Duration,
    pub write: Duration,
    pub confirm: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self {
            connect: Duration::from_secs(10),
            call: Duration::from_secs(60),
            write: Duration::from_secs(120),
            confirm: Duration::from_secs(120),
        }
    }
}

struct Live {
    state: State,
    detail: String,
    version: String,
    transport: Option<Arc<dyn McpTransport>>,
    tools: Vec<ToolInfo>,
    /// 指纹与审批不一致的工具（T-19）：UI 提示重新授权；显式授权（含拒绝）后摘除
    changed: Vec<String>,
    failures: u32,
}

/// 一条连接：配置 + 运行态 + 并发槽
struct Connection {
    name: String,
    cfg: Mutex<McpServerConfig>,
    live: Mutex<Live>,
    timeouts: Timeouts,
    free: Mutex<usize>,
    slot: Condvar,
}

impl Connection {
    fn new(cfg: McpServerConfig, timeouts: Timeouts) -> Self {
        Self {
            name: cfg.name.clone(),
            cfg: Mutex::new(cfg),
            live: Mutex::new(Live { state: State::Stopped, detail: String::new(), version: String::new(), transport: None, tools: Vec::new(), changed: Vec::new(), failures: 0 }),
            timeouts,
            free: Mutex::new(MAX_CONCURRENT),
            slot: Condvar::new(),
        }
    }

    /// 占一个并发槽；Drop 释放
    fn acquire(&self) -> SlotGuard<'_> {
        let mut free = lock(&self.free);
        while *free == 0 {
            free = self.slot.wait(free).unwrap_or_else(|e| e.into_inner());
        }
        *free -= 1;
        SlotGuard { conn: self }
    }
}

struct SlotGuard<'a> {
    conn: &'a Connection,
}

impl Drop for SlotGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.conn.free) += 1;
        self.conn.slot.notify_one();
    }
}

/// 写确认的等待者：应答通道 + 目标（永久拒绝要改授权）
struct PendingConfirm {
    tx: mpsc::Sender<bool>,
    server: String,
    tool: String,
}

static SINK: std::sync::OnceLock<Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>> = std::sync::OnceLock::new();

/// 壳不在线时的事件出口（nova-core sidecar 在 main 里登记一次）：Hub 的事件（mcp-confirm /
/// mcp-state）经它桥到 stdout。壳进程不登记 = 只有 Tauri emit 一路，行为不变。
pub fn set_event_sink(f: Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>) {
    let _ = SINK.set(f);
}

/// Hub：全局唯一，Tauri manage；单元测试直接 new
pub struct Hub {
    conns: Mutex<HashMap<String, Arc<Connection>>>,
    confirms: Mutex<HashMap<i64, PendingConfirm>>,
    next_confirm: AtomicI64,
}

#[derive(Clone, Serialize)]
struct StateEvent {
    name: String,
    state: &'static str,
    #[serde(default)]
    detail: String,
}

/// 写确认弹窗的事件负载（`mcp-confirm`）
#[derive(Clone, Serialize)]
pub struct ConfirmEvent {
    pub request_id: i64,
    pub server: String,
    pub tool: String,
    /// 完整参数 JSON（弹窗展示用；不进审计日志）
    pub arguments: Value,
}

fn emit(handle: Option<&tauri::AppHandle>, event: &str, payload: &impl Serialize) {
    if let Ok(value) = serde_json::to_value(payload) {
        if let Some(f) = SINK.get() {
            f(event, value);
        }
    }
    if let Some(h) = handle {
        if let Err(e) = tauri::Emitter::emit(h, event, payload) {
            tracing::warn!("emit {event}: {e}");
        }
    }
}

/// 审计（14 号 §4/§11）：server/tool/耗时/结果码/结果大小；不含参数正文
fn audit(server: &str, tool: &str, started: Instant, outcome: &str, result_bytes: usize) {
    tracing::info!(
        target: "mcp::audit",
        server = server,
        tool = tool,
        duration_ms = started.elapsed().as_millis() as u64,
        result_bytes = result_bytes,
        outcome = outcome,
        "mcp call"
    );
}

/// 界面的一条 Server 视图：配置 + 状态机 + 工具与授权
#[derive(Serialize)]
pub struct ServerView {
    #[serde(flatten)]
    pub server: McpServerConfig,
    pub state: &'static str,
    pub detail: String,
    pub version: String,
    pub tools: Vec<ToolView>,
}

#[derive(Serialize)]
pub struct ToolView {
    pub name: String,
    pub description: String,
    /// `read` / `write` / `deny` / ""（未授权，默认拒绝）
    pub grant: String,
    /// 指纹与审批时不一致（T-19/MCP-06）：授权已作废，UI 提示重新授权
    pub schema_changed: bool,
}

/// AI 面板徽标：就绪 Server 数与工具数
#[derive(Serialize)]
pub struct McpSummary {
    pub servers: usize,
    pub tools: usize,
}

impl Hub {
    pub fn new() -> Self {
        Self { conns: Mutex::new(HashMap::new()), confirms: Mutex::new(HashMap::new()), next_confirm: AtomicI64::new(1) }
    }

    fn conn(&self, name: &str) -> Option<Arc<Connection>> {
        lock(&self.conns).get(name).cloned()
    }

    fn set_state(&self, handle: Option<&tauri::AppHandle>, name: &str, state: State, detail: &str) {
        if let Some(conn) = self.conn(name) {
            let mut live = lock(&conn.live);
            live.state = state;
            live.detail = detail.to_string();
            if state == State::Ready {
                live.failures = 0;
            }
        }
        emit(handle, "mcp-state", &StateEvent { name: name.into(), state: state.as_str(), detail: detail.into() });
    }

    /// 建连（默认超时）：spawn → negotiate → tools/list，任何一步失败进 failed。
    /// `home` = 配置目录（工具指纹与授权作废落盘；None = 仅内存生效，单测路径）
    pub fn connect(&self, handle: Option<&tauri::AppHandle>, home: Option<&std::path::Path>, cfg: McpServerConfig) -> Res<()> {
        self.connect_with(handle, home, cfg, Timeouts::default())
    }

    pub fn connect_with(&self, handle: Option<&tauri::AppHandle>, home: Option<&std::path::Path>, cfg: McpServerConfig, timeouts: Timeouts) -> Res<()> {
        if let Err(e) = cfg.validate() {
            return Err(e);
        }
        let name = cfg.name.clone();
        let conn = Arc::new(Connection::new(cfg.clone(), timeouts));
        lock(&self.conns).insert(name.clone(), conn.clone());
        self.set_state(handle, &name, State::Starting, "");

        let built = if cfg.transport == "http" {
            transport::HttpTransport::new(&cfg.url).map(|t| t as Arc<dyn McpTransport>)
        } else {
            // 固定工作目录（14 号 §4）：应用内 = 配置目录；无句柄（单元测试）= 临时目录
            let cwd = match handle {
                Some(h) => crate::settings::config_dir(h).map_err(transport::McpError::Config),
                None => Ok(std::env::temp_dir()),
            };
            match cwd {
                Ok(cwd) => transport::StdioTransport::spawn(&cfg.command, &cfg.args, &cfg.env, &cwd).map(|t| t as Arc<dyn McpTransport>),
                Err(e) => Err(e),
            }
        };
        let transport = match built {
            Ok(t) => t,
            Err(e) => {
                self.set_state(handle, &name, State::Failed, &e.message());
                return Err(e.message());
            }
        };
        self.set_state(handle, &name, State::Discovering, "");

        let version = match transport::negotiate(transport.as_ref(), timeouts.connect) {
            Ok(v) => v,
            Err(e) => {
                transport.close();
                self.set_state(handle, &name, State::Failed, &e.message());
                return Err(e.message());
            }
        };
        let tools = match transport::list_tools(transport.as_ref(), timeouts.connect) {
            Ok(tools) => tools,
            Err(e) => {
                transport.close();
                self.set_state(handle, &name, State::Failed, &e.message());
                return Err(e.message());
            }
        };
        {
            let mut live = lock(&conn.live);
            let changed = absorb_tools(&conn, &tools);
            live.transport = Some(transport);
            live.version = version;
            live.tools = tools;
            live.changed = changed;
            live.failures = 0;
            live.state = State::Ready;
        }
        self.set_state(handle, &name, State::Ready, "");
        if let Some(home) = home {
            persist_absorb(home, &conn);
        }
        Ok(())
    }

    /// 停止并终止子进程（14 号 §4：停止必须终止子进程）
    pub fn stop(&self, handle: Option<&tauri::AppHandle>, name: &str) {
        if let Some(conn) = self.conn(name) {
            if let Some(t) = lock(&conn.live).transport.take() {
                t.close();
            }
            let mut live = lock(&conn.live);
            live.state = State::Stopped;
            live.detail.clear();
            live.version.clear();
            live.tools.clear();
            live.failures = 0;
        }
        emit(handle, "mcp-state", &StateEvent { name: name.into(), state: "stopped", detail: String::new() });
    }

    /// 删除：停止 + 摘除连接
    pub fn remove(&self, handle: Option<&tauri::AppHandle>, name: &str) {
        self.stop(handle, name);
        lock(&self.conns).remove(name);
    }

    /// 界面快照：持久化配置 + 运行态合并（没连接过的配置显示 stopped）。
    /// 授权以运行中的连接为准（含「永远拒绝」这类即时修改），未连接的用持久化配置
    pub fn snapshot(&self, servers: &[McpServerConfig]) -> Vec<ServerView> {
        servers
            .iter()
            .map(|cfg| match self.conn(&cfg.name) {
                Some(conn) => {
                    let live_cfg = lock(&conn.cfg);
                    let live = lock(&conn.live);
                    ServerView {
                        server: cfg.clone(),
                        state: live.state.as_str(),
                        detail: live.detail.clone(),
                        version: live.version.clone(),
                        tools: live
                            .tools
                            .iter()
                            .map(|t| ToolView {
                                name: t.name.clone(),
                                description: t.description.clone(),
                                grant: live_cfg.grant(&t.name).unwrap_or("").to_string(),
                                schema_changed: live.changed.contains(&t.name),
                            })
                            .collect(),
                    }
                }
                None => ServerView { server: cfg.clone(), state: State::Stopped.as_str(), detail: String::new(), version: String::new(), tools: Vec::new() },
            })
            .collect()
    }

    /// AI 面板徽标：就绪的 Server 数与工具总数
    pub fn ready_summary(&self) -> McpSummary {
        let conns = lock(&self.conns);
        let mut servers = 0;
        let mut tools = 0;
        for conn in conns.values() {
            let live = lock(&conn.live);
            if matches!(live.state, State::Ready | State::Degraded) {
                servers += 1;
                tools += live.tools.len();
            }
        }
        McpSummary { servers, tools }
    }

    /// 运行中的连接换授权（设置里改开关后同步，不重连）。显式授权（含拒绝）即完成重新审批：
    /// 该工具摘出变更名单（T-19）。锁序 cfg→live 与 snapshot/tools_brief 一致（不嵌套）
    pub fn update_grants(&self, server: &str, allowed_tools: HashMap<String, String>) {
        if let Some(conn) = self.conn(server) {
            lock(&conn.cfg).allowed_tools = allowed_tools.clone();
            lock(&conn.live).changed.retain(|t| !allowed_tools.contains_key(t));
        }
    }

    // ---------- 权限与调用 ----------

    /// 写类调用的本地确认（14 号 §5.4/§8.2）：IPC 弹窗，超时视为拒绝
    fn confirm_write(&self, handle: Option<&tauri::AppHandle>, conn: &Connection, tool: &str, arguments: &Value) -> bool {
        let request_id = self.next_confirm.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel::<bool>();
        lock(&self.confirms).insert(
            request_id,
            PendingConfirm { tx, server: conn.name.clone(), tool: tool.to_string() },
        );
        emit(handle, "mcp-confirm", &ConfirmEvent { request_id, server: conn.name.clone(), tool: tool.into(), arguments: arguments.clone() });
        let approved = rx.recv_timeout(conn.timeouts.confirm).unwrap_or(false);
        lock(&self.confirms).remove(&request_id);
        approved
    }

    /// 确认弹窗的应答（`mcp_confirm` 命令）。`deny_forever` 时把该工具授权改成 deny 并落盘
    /// （home = 配置目录；sidecar 传 NOVA_HOME，壳进程传 config_dir——None 不落盘，仅内存生效）。
    pub fn resolve_confirm(&self, home: Option<&std::path::Path>, request_id: i64, approved: bool, deny_forever: bool) -> bool {
        let pending = lock(&self.confirms).remove(&request_id);
        let Some(pending) = pending else { return false };
        if !approved && deny_forever {
            if let Some(conn) = self.conn(&pending.server) {
                lock(&conn.cfg).allowed_tools.insert(pending.tool.clone(), "deny".into());
                lock(&conn.live).changed.retain(|t| *t != pending.tool);
            }
            if let Some(home) = home {
                // 病类 D：用户「永不询问」决定必须可见失败——落盘失败下次启动会回弹重弹窗（docs/error-handling.md）
                if let Err(e) = persist_grant(home, &pending.server, &pending.tool, "deny") {
                    tracing::error!("mcp「永不询问」落盘失败（{}/{}）：{e}", pending.server, pending.tool);
                }
            }
        }
        let _ = pending.tx.send(approved);
        true
    }

    /// 测试用：在等的确认请求（request_id, server, tool, arguments）
    #[cfg(test)]
    fn confirm_requests(&self) -> Vec<(i64, String, String, Value)> {
        lock(&self.confirms)
            .iter()
            .map(|(id, p)| (*id, p.server.clone(), p.tool.clone(), Value::Null))
            .collect()
    }

    /// AI 工具环的执行入口：P5 网关 →（写类先本地确认）→ 传输调用（只读失败重试 2 次）→ 健康回写。
    /// 返回给模型看的文本（超限截断并标记）
    pub fn execute(&self, handle: Option<&tauri::AppHandle>, server: &str, tool: &str, arguments: &Value) -> Res<String> {
        let started = Instant::now();
        let conn = self.conn(server).ok_or_else(|| format!("MCP Server「{server}」未连接"))?;
        {
            let live = lock(&conn.live);
            if !matches!(live.state, State::Ready | State::Degraded) || live.transport.is_none() {
                return Err(format!("MCP Server「{server}」未就绪（{}）", live.state.as_str()));
            }
        }
        let grant = lock(&conn.cfg).grant(tool).map(str::to_string);
        let grant = match grant.as_deref() {
            Some(g @ ("read" | "write")) => g.to_string(),
            _ => {
                audit(server, tool, started, "denied", 0);
                return Err(format!("工具「{tool}」未授权：请在设置的 MCP 管理里允许后再用（默认拒绝）"));
            }
        };
        let write = grant == "write";
        if write && !self.confirm_write(handle, &conn, tool, arguments) {
            audit(server, tool, started, "denied", 0);
            return Err("已取消：用户未批准这次写类工具调用".into());
        }

        let _slot = conn.acquire();
        let timeout = if write { conn.timeouts.write } else { conn.timeouts.call };
        let transport = lock(&conn.live).transport.clone().ok_or("连接已关闭")?;
        let attempts = if write { 1 } else { 1 + RETRIES };
        let mut last_err = String::new();
        for attempt in 0..attempts {
            if attempt > 0 {
                // 指数退避 + 抖动（14 号 §4）；写类不进来
                let base = RETRY_DELAYS[(attempt - 1).min(RETRY_DELAYS.len() - 1)].as_millis() as u64;
                std::thread::sleep(Duration::from_millis(base + (Instant::now().elapsed().subsec_nanos() as u64 % base.max(1))));
            }
            match transport::call_tool(transport.as_ref(), tool, arguments, timeout) {
                Ok(result) => {
                    let text = transport::result_text(&result);
                    let capped = if text.chars().count() > RESULT_CAP {
                        format!("{}\n…（结果超过 {RESULT_CAP} 字符，已截断）", text.chars().take(RESULT_CAP).collect::<String>())
                    } else {
                        text
                    };
                    audit(server, tool, started, "ok", capped.len());
                    self.mark_alive(handle, &conn);
                    return Ok(capped);
                }
                Err(e) => {
                    last_err = e.message();
                    if !e.retryable() || write {
                        break;
                    }
                }
            }
        }
        audit(server, tool, started, "error", 0);
        self.mark_failure(handle, &conn, &last_err);
        Err(format!("工具「{tool}」调用失败：{last_err}"))
    }

    /// 成功回写健康：连败清零，degraded 恢复 ready
    fn mark_alive(&self, handle: Option<&tauri::AppHandle>, conn: &Connection) {
        let mut live = lock(&conn.live);
        live.failures = 0;
        if live.state == State::Degraded {
            live.state = State::Ready;
            let name = conn.name.clone();
            drop(live);
            emit(handle, "mcp-state", &StateEvent { name, state: "ready", detail: String::new() });
        }
    }

    /// 连续失败进 degraded（14 号 §4 健康检查）；UI 提示，不自动无限重启
    fn mark_failure(&self, handle: Option<&tauri::AppHandle>, conn: &Connection, detail: &str) {
        let mut live = lock(&conn.live);
        live.failures += 1;
        if live.failures >= 2 && live.state == State::Ready {
            live.state = State::Degraded;
            let detail = detail.to_string();
            let name = conn.name.clone();
            drop(live);
            emit(handle, "mcp-state", &StateEvent { name, state: "degraded", detail });
        }
    }

    // ---------- AI 接入（14 号 §4 文本协议） ----------

    /// 注入 system 的工具摘要：enabled 且就绪的连接里，被授权（read/write）的工具
    pub fn tools_brief(&self) -> Vec<ToolBrief> {
        let conns = lock(&self.conns);
        let mut out = Vec::new();
        for conn in conns.values() {
            let cfg = lock(&conn.cfg);
            let live = lock(&conn.live);
            if !cfg.enabled || !matches!(live.state, State::Ready | State::Degraded) {
                continue;
            }
            for t in &live.tools {
                if matches!(cfg.grant(&t.name), Some("read" | "write")) {
                    out.push(ToolBrief { server: conn.name.clone(), name: t.name.clone(), description: t.description.clone(), parameters: t.input_schema.clone() });
                }
            }
        }
        out.sort_by(|a, b| (&a.server, &a.name).cmp(&(&b.server, &b.name)));
        out
    }
}

// ---------- AI 接入（ADR-053：工具清单交 Pi 走原生 function calling，执行仍回 Rust） ----------

/// 给 Pi 的工具摘要（原 ```mcp-tool 文本协议随 Rust 工具环一起移除）：
/// `parameters` 是完整的 JSON Schema inputSchema，pi 直接转成请求里的 `tools`
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ToolBrief {
    pub server: String,
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

// ---------- 外部 MCP 配置扫描 / 导入（T-129：~/.claude.json + ~/.codex/config.toml → nova 托管） ----------

/// 源配置里的一条外部 Server（解析中间态）：env 只在导入路径落 nova settings（既有 DPAPI
/// 加密面），不进扫描候选（凭据留本地，不回显明文）
struct ExternalServer {
    source: &'static str,
    name: String,
    transport: String,
    command: String,
    args: Vec<String>,
    url: String,
    env: HashMap<String, String>,
}

/// 商店候选行：env 不进候选（凭据留源文件，导入时 Rust 端直读）。IPC 契约经 tests/ts_contract.rs
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
pub struct McpCandidate {
    /// 来源配置（claude / codex）
    pub source: String,
    pub name: String,
    /// stdio / http
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub url: String,
}

/// mcp_scan_external 的返回：解析失败 / 不可导入条目整条汇总（另一源照常列）
#[derive(Default, Serialize, TS)]
pub struct McpScan {
    pub candidates: Vec<McpCandidate>,
    pub errors: Vec<String>,
}

fn json_str(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().trim().to_string()
}

fn json_strs(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default()
}

fn json_env(v: &Value, key: &str) -> HashMap<String, String> {
    v.get(key)
        .and_then(Value::as_object)
        .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect())
        .unwrap_or_default()
}

/// ~/.claude.json 的 mcpServers 段（文件很大，只取该键）。http/sse/ws 型统一转 http 传输；
/// 带自定义 headers 的暂不支持（nova 配置无 headers 面），整条汇总跳过
fn scan_claude(path: &std::path::Path) -> (Vec<ExternalServer>, Vec<String>) {
    let mut out = Vec::new();
    let mut errors = Vec::new();
    let Ok(bytes) = std::fs::read(path) else {
        return (out, errors); // 文件不存在：整源跳过（存在才列）
    };
    let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
        errors.push("claude：~/.claude.json 不是合法 JSON，跳过".into());
        return (out, errors);
    };
    let Some(map) = v.get("mcpServers").and_then(Value::as_object) else {
        return (out, errors);
    };
    for (name, spec) in map {
        let kind = spec.get("type").and_then(Value::as_str).unwrap_or("stdio");
        if matches!(kind, "http" | "sse" | "ws") {
            let url = json_str(spec, "url");
            if url.is_empty() {
                errors.push(format!("claude/{name}：{kind} 型缺 url，跳过"));
            } else if spec.get("headers").and_then(Value::as_object).is_some_and(|h| !h.is_empty()) {
                errors.push(format!("claude/{name}：带自定义 headers 的 {kind} 暂不支持导入，跳过"));
            } else {
                out.push(ExternalServer {
                    source: "claude",
                    name: name.clone(),
                    transport: "http".into(),
                    command: String::new(),
                    args: Vec::new(),
                    url,
                    env: HashMap::new(),
                });
            }
        } else {
            let command = json_str(spec, "command");
            if command.is_empty() {
                errors.push(format!("claude/{name}：stdio 型缺 command，跳过"));
                continue;
            }
            out.push(ExternalServer {
                source: "claude",
                name: name.clone(),
                transport: "stdio".into(),
                command,
                args: json_strs(spec, "args"),
                url: String::new(),
                env: json_env(spec, "env"),
            });
        }
    }
    (out, errors)
}

/// ~/.codex/config.toml 的 mcp_servers 段：command/args/env（[mcp_servers.<name>.env] 表）或 url
fn scan_codex(path: &std::path::Path) -> (Vec<ExternalServer>, Vec<String>) {
    let mut out = Vec::new();
    let mut errors = Vec::new();
    let Ok(text) = std::fs::read_to_string(path) else {
        return (out, errors);
    };
    let Ok(v) = toml::from_str::<toml::Value>(&text) else {
        errors.push("codex：~/.codex/config.toml 不是合法 TOML，跳过".into());
        return (out, errors);
    };
    let Some(map) = v.get("mcp_servers").and_then(|t| t.as_table()) else {
        return (out, errors);
    };
    for (name, spec) in map {
        let url = spec.get("url").and_then(|v| v.as_str()).unwrap_or_default().trim().to_string();
        let command = spec.get("command").and_then(|v| v.as_str()).unwrap_or_default().trim().to_string();
        if !url.is_empty() {
            out.push(ExternalServer {
                source: "codex",
                name: name.clone(),
                transport: "http".into(),
                command: String::new(),
                args: Vec::new(),
                url,
                env: HashMap::new(),
            });
        } else if !command.is_empty() {
            let args = spec
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).map(String::from).collect())
                .unwrap_or_default();
            let env = spec
                .get("env")
                .and_then(|v| v.as_table())
                .map(|t| t.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect())
                .unwrap_or_default();
            out.push(ExternalServer { source: "codex", name: name.clone(), transport: "stdio".into(), command, args, url: String::new(), env });
        } else {
            errors.push(format!("codex/{name}：缺 command / url，跳过"));
        }
    }
    (out, errors)
}

/// 外部 MCP 配置扫描（Owner 裁定①）：读 ~/.claude.json + ~/.codex/config.toml → 候选列表
pub fn scan_external_dir(user: &std::path::Path) -> McpScan {
    let mut out = McpScan::default();
    type Parse = fn(&std::path::Path) -> (Vec<ExternalServer>, Vec<String>);
    let sources: [(std::path::PathBuf, Parse); 2] = [
        (user.join(".claude.json"), scan_claude),
        (user.join(".codex").join("config.toml"), scan_codex),
    ];
    for (path, parse) in sources {
        let (mut found, mut errs) = parse(&path);
        out.errors.append(&mut errs);
        out.candidates.extend(found.drain(..).map(|s| McpCandidate {
            source: s.source.into(),
            name: s.name,
            transport: s.transport,
            command: s.command,
            args: s.args,
            url: s.url,
        }));
    }
    out
}

/// 导入一条外部 Server（T-129 ②）：重读源配置取 env（凭据不经过前端，落盘走既有加密面）。
/// 同名已存在 = 更新连接参数与 env，保留本地授权（allowed_tools/tool_hashes）与启停；
/// 首次导入停用（连接会拉起外部进程，由用户逐个开启）。返回落盘后的配置。
pub fn import_into_settings(user: &std::path::Path, settings: &mut McpSettings, source: &str, name: &str) -> Res<McpServerConfig> {
    type Parse = fn(&std::path::Path) -> (Vec<ExternalServer>, Vec<String>);
    let (path, parse): (std::path::PathBuf, Parse) = match source {
        "claude" => (user.join(".claude.json"), scan_claude),
        "codex" => (user.join(".codex").join("config.toml"), scan_codex),
        other => return Err(format!("未知外部配置源：{other}（仅支持 claude / codex）")),
    };
    let (found, _) = parse(&path);
    let s = found.into_iter().find(|s| s.name == name).ok_or_else(|| format!("外部配置里找不到「{name}」（{source}）"))?;
    let mut cfg = McpServerConfig {
        name: s.name,
        transport: s.transport,
        command: s.command,
        args: s.args,
        url: s.url,
        env: s.env,
        ..McpServerConfig::default()
    }
    .sanitize();
    cfg.validate()?;
    if let Some(existing) = settings.servers.iter_mut().find(|s| s.name == cfg.name) {
        cfg.enabled = existing.enabled;
        cfg.allowed_tools = std::mem::take(&mut existing.allowed_tools);
        cfg.tool_hashes = std::mem::take(&mut existing.tool_hashes);
        *existing = cfg.clone();
    } else {
        settings.upsert(cfg.clone());
    }
    Ok(cfg)
}

// ---------- Tauri 命令 ----------

fn hub_of(handle: &tauri::AppHandle) -> Res<tauri::State<'_, Arc<Hub>>> {
    handle.try_state::<Arc<Hub>>().ok_or_else(|| "MCP 未就绪".to_string())
}

/// sidecar 形态的全局 Hub 登记（autostart_dir 调一次）：自动化引擎的 mcp_tool 节点经它走
/// 既有 P5 网关面（授权过滤与写类确认都在 Hub::execute 内，不旁路）
static DIR_HUB: std::sync::OnceLock<Arc<Hub>> = std::sync::OnceLock::new();

/// 自动化引擎取 Hub（headless 形态）：未装配 = 显式错误面
pub fn shared_hub() -> Res<Arc<Hub>> {
    DIR_HUB.get().cloned().ok_or_else(|| "MCP 网关未就绪（尚未完成启动装配）".into())
}

/// 保存配置后的运行态收敛：先断旧连接，enabled 再重连（配置变更生效）
fn reconcile(handle: &tauri::AppHandle, hub: &Hub, cfg: &McpServerConfig) {
    let home = crate::settings::config_dir(handle).ok();
    hub.remove(Some(handle), &cfg.name);
    if cfg.enabled {
        if let Err(e) = hub.connect(Some(handle), home.as_deref(), cfg.clone()) {
            tracing::warn!("mcp connect {}: {e}", cfg.name);
        }
    }
}

#[tauri::command]
pub async fn mcp_list_servers(handle: tauri::AppHandle) -> Result<Vec<ServerView>, String> {
    state::blocking(handle.clone(), move |_| {
        let settings = load_settings(&handle)?;
        Ok(hub_of(&handle)?.snapshot(&settings.servers))
    })
    .await
}

#[tauri::command]
pub async fn mcp_save_server(handle: tauri::AppHandle, server: McpServerConfig) -> Result<Vec<ServerView>, String> {
    state::blocking(handle.clone(), move |_| {
        let server = server.sanitize();
        server.validate()?;
        let mut settings = load_settings(&handle)?;
        settings.upsert(server.clone());
        save_settings(&handle, &settings)?;
        let hub = hub_of(&handle)?;
        reconcile(&handle, &hub, &server);
        Ok(hub.snapshot(&settings.servers))
    })
    .await
}

#[tauri::command]
pub async fn mcp_remove_server(handle: tauri::AppHandle, name: String) -> Result<Vec<ServerView>, String> {
    state::blocking(handle.clone(), move |_| {
        let mut settings = load_settings(&handle)?;
        settings.remove(&name);
        save_settings(&handle, &settings)?;
        let hub = hub_of(&handle)?;
        hub.remove(Some(&handle), &name);
        Ok(hub.snapshot(&settings.servers))
    })
    .await
}

#[tauri::command]
pub async fn mcp_set_enabled(handle: tauri::AppHandle, name: String, enabled: bool) -> Result<Vec<ServerView>, String> {
    state::blocking(handle.clone(), move |_| {
        let mut settings = load_settings(&handle)?;
        let cfg = settings.servers.iter_mut().find(|s| s.name == name).ok_or(format!("Server「{name}」不存在"))?;
        cfg.enabled = enabled;
        let cfg = cfg.clone();
        save_settings(&handle, &settings)?;
        let hub = hub_of(&handle)?;
        reconcile(&handle, &hub, &cfg);
        Ok(hub.snapshot(&settings.servers))
    })
    .await
}

/// 失败/降级后的一键重连
#[tauri::command]
pub async fn mcp_connect(handle: tauri::AppHandle, name: String) -> Result<Vec<ServerView>, String> {
    state::blocking(handle.clone(), move |_| {
        let settings = load_settings(&handle)?;
        let cfg = settings.servers.iter().find(|s| s.name == name).ok_or(format!("Server「{name}」不存在"))?.clone();
        if !cfg.enabled {
            return Err(format!("Server「{name}」已停用：先启用再连接"));
        }
        let hub = hub_of(&handle)?;
        reconcile(&handle, &hub, &cfg);
        Ok(hub.snapshot(&settings.servers))
    })
    .await
}

#[tauri::command]
pub async fn mcp_set_tool_grant(handle: tauri::AppHandle, server: String, tool: String, grant: String) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| {
        if !matches!(grant.as_str(), "read" | "write" | "deny") {
            return Err("授权只能是 read / write / deny".into());
        }
        let mut settings = load_settings(&handle)?;
        let cfg = settings.servers.iter_mut().find(|s| s.name == server).ok_or(format!("Server「{server}」不存在"))?;
        cfg.allowed_tools.insert(tool.clone(), grant.clone());
        let allowed = cfg.allowed_tools.clone();
        save_settings(&handle, &settings)?;
        hub_of(&handle)?.update_grants(&server, allowed);
        Ok(())
    })
    .await
}

/// 写确认弹窗的应答
#[tauri::command]
pub async fn mcp_confirm(handle: tauri::AppHandle, request_id: i64, approved: bool, deny_forever: bool) -> Result<bool, String> {
    state::blocking(handle.clone(), move |_| {
        let home = crate::settings::config_dir(&handle).ok();
        Ok(hub_of(&handle)?.resolve_confirm(home.as_deref(), request_id, approved, deny_forever))
    })
    .await
}

/// AI 面板徽标
#[tauri::command]
pub async fn mcp_status(handle: tauri::AppHandle) -> Result<McpSummary, String> {
    state::blocking(handle.clone(), move |_| Ok(hub_of(&handle)?.ready_summary())).await
}

/// 应用启动：enabled 的 Server 逐个后台连接（不阻塞装配）
pub fn autostart(handle: &tauri::AppHandle) {
    let Some(hub) = handle.try_state::<Arc<Hub>>().map(|h| h.inner().clone()) else { return };
    let Ok(settings) = load_settings(handle) else { return };
    let home = crate::settings::config_dir(handle).ok();
    autostart_servers(&settings, |cfg| {
        let hub = Arc::clone(&hub);
        let handle = handle.clone();
        let home = home.clone();
        std::thread::Builder::new().name(format!("mcp-start-{}", cfg.name)).spawn(move || {
            if let Err(e) = hub.connect(Some(&handle), home.as_deref(), cfg) {
                tracing::warn!("mcp autostart: {e}");
            }
        })
    });
}

/// dir 形态的启动连接（nova-core sidecar __bootstrap）：同 autostart，无壳句柄（事件走 SINK）
pub fn autostart_dir(home: &std::path::Path, hub: Arc<Hub>) {
    let _ = DIR_HUB.set(Arc::clone(&hub));
    let Ok(settings) = load_settings_dir(home) else { return };
    let home = home.to_path_buf();
    autostart_servers(&settings, |cfg| {
        let hub = Arc::clone(&hub);
        let home = home.clone();
        std::thread::Builder::new()
            .name(format!("mcp-start-{}", cfg.name))
            .spawn(move || {
                if let Err(e) = hub.connect(None, Some(home.as_path()), cfg) {
                    tracing::warn!("mcp autostart: {e}");
                }
            })
    });
}

fn autostart_servers(
    settings: &McpSettings,
    spawn: impl Fn(McpServerConfig) -> std::io::Result<std::thread::JoinHandle<()>>,
) {
    for cfg in settings.servers.iter().filter(|s| s.enabled).cloned() {
        if let Err(e) = spawn(cfg) {
            tracing::warn!("mcp autostart thread: {e}");
        }
    }
}

use crate::state;

#[cfg(test)]
mod tests;
