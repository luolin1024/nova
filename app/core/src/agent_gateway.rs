//! Agent Gateway + CLI 适配器（PRD `docs/prd/2026-12-06-AgentGateway-PRD.md` + T-114 对话级 Agent）：
//! `AgentGateway` trait 与静态注册表（PiGateway 内置透传、Claude/Codex/PiCli/OpenCode/Omp 五个 CLI
//! 适配器）。Pi-sdk 的执行段仍由前端 piRuntime.runChatTurn 驱动（行为零变化红线），本模块只做注册表
//! 形态与校验、系统 agent 扫描；Claude 走 `claude -p`（提示词经 stdin 传入，避开 cmd/argv 长度与换行问题）
//! headless spawn：cwd=仓库路径、argv 数组禁 shell、stderr 尾部留诊断（沿 mcp/transport.rs 先例），
//! stream-json 逐行解析映射到既有 Step（只认 assistant / result 两类事件，其余按 PRD 忽略），
//! 经调用方增量回写 steps_json。取消=杀子进程（运行超时同路径，转 failed）。
//!
//! 安全红线（PRD Non-goals）：--dangerously-skip-permissions 与任何绕过审批的旗标永久排除，
//! 权限白名单只用 --allowedTools 文件工具族；单测锁定 spawn 参数永不含绕过旗标。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::orchestrator::Step;
use crate::util::lock;

/// 运行超时（PRD §1：600 秒，P1 再可配）
pub const RUN_TIMEOUT_SECS: u64 = 600;

/// 超时文案（按实际时限生成；测试用短时限只断言「运行超时」前缀）
pub fn timeout_text(secs: u64) -> String {
    format!("运行超时（超过 {secs} 秒），已终止进程")
}

/// detect 失败文案（PRD §3 原文）
pub const DETECT_ERROR: &str = "未检测到 claude CLI，请安装并确认在 PATH 中";
/// codex detect 失败文案（沿 claude 口径；前端派活卡据此把 codex 选项置灰）
pub const CODEX_DETECT_ERROR: &str = "未检测到 codex CLI，请安装并确认在 PATH 中";

/// 扫描清单（T-114）：id = CLI 名（settings.agents_found / 会话 runtime 列同口径），名称给设置页与徽标
pub const AGENT_IDS: [&str; 5] = ["pi", "codex", "claude", "omp", "opencode"];
pub const AGENT_NAMES: [&str; 5] = ["Pi", "Codex", "Claude Code", "omp", "OpenCode"];

/// agent 展示名（未知 id 原样回显兜底）
pub fn agent_name(id: &str) -> String {
    AGENT_IDS.iter().position(|&i| i == id).map(|i| AGENT_NAMES[i].to_string()).unwrap_or_else(|| id.to_string())
}

/// detect 失败文案（沿 claude 口径生成）
fn detect_error(id: &str) -> String {
    format!("未检测到 {id} CLI，请安装并确认在 PATH 中")
}

/// spawn 白名单 = 读工具族（T-76 红线落地）：CLI 只产文本结果，写盘必经 Diff 确认通道
/// （agent_save_result），不静默写库。FuncTestAgent A4 实证 Write/Edit 在列即直写绕过——收窄
const ALLOWED_TOOLS: [&str; 3] = ["Read", "Glob", "Grep"];
/// 显式禁用清单：deny 优先于用户 settings 的 allow（并集陷阱的兜底，FuncTestAgent 复测实证）
const DENIED_TOOLS: [&str; 5] = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"];

/// 会产出文件变更的工具（Step.detail 记 file_path，交付段据此登记仓库内 artifact）
pub const WRITE_TOOLS: [&str; 4] = ["Write", "Edit", "MultiEdit", "NotebookEdit"];

/// 用户取消时执行器返回的哨兵文案（调用方读到后按「运行已不在 running 态」处理）
pub const CANCELLED: &str = "运行已取消";

// ---------- trait 与注册表（PRD §1） ----------

/// trait 返回、不落库的能力位（PRD §1：streaming / cancel / cwd_support）
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GatewayCaps {
    pub streaming: bool,
    pub cancel: bool,
    pub cwd_support: bool,
}

/// 一次执行的全部入参：调用方（orchestrator）构建上下文与提示词，网关只负责进程与解析
pub struct GatewayCtx {
    pub run_id: String,
    /// cwd = 项目 repo_path（Claude 网关必需；Pi 网关不使用）
    pub cwd: std::path::PathBuf,
    /// 已注入任务描述 / 关联文档 / 经验召回 / 仓库路径提示的完整提示词（经 stdin 传入）
    pub prompt: String,
    /// 超时秒数（生产 = RUN_TIMEOUT_SECS；测试缩短）
    pub timeout_secs: u64,
    /// 外部 CLI 会话恢复锚（T-119）：上一轮落库的 agent_session_id，adapter 据此追加恢复旗标
    /// （claude 实证 = `--resume <id>`）；None = 单轮。派活面（origin=task）恒 None
    pub external_session_id: Option<String>,
}

/// 执行结果：会话产出文本 + token 数 + 变更文件列表（文件变更即 diff，PRD 以 claude 输出为准）
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ExecOutcome {
    pub output: String,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub files: Vec<String>,
    /// 本轮 CLI 会话 id（T-119：从 stream 事件提取，调用方落库作下一轮恢复锚；None = 协议未带回）
    pub external_session_id: Option<String>,
}

/// 网关 trait（PRD §1）。实现必须 Send + Sync（命令在阻塞线程池调用）
pub trait AgentGateway: Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> GatewayCaps;
    /// 可用性探测（claude --version 非零退出 → PRD 文案）
    fn detect(&self) -> Result<(), String>;
    /// 会话登记：不建独立 Session 表（PRD 裁定），会话 id 即 run id
    fn create_session(&self, run_id: &str) -> String {
        run_id.to_string()
    }
    /// 执行：流式步骤经 on_step 回调交调用方增量回写；返回会话产出
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String>;
    /// 取消：杀子进程，返回是否确有进程被停
    fn cancel(&self, session_id: &str) -> bool;
}

/// 第一项：透传前端 piRuntime.runChatTurn 既有管线（PRD §1，行为零变化）。
/// Rust 侧不代跑 Pi 工具环——execute 是防误用的显式拒绝，永不进正常路径
pub struct PiGateway;

impl AgentGateway for PiGateway {
    fn name(&self) -> &'static str {
        "pi"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: false }
    }
    fn detect(&self) -> Result<(), String> {
        Ok(())
    }
    fn execute(&self, _ctx: &GatewayCtx, _on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        Err("pi 运行时由前端 piRuntime 工具环执行，Rust 不代跑".into())
    }
    fn cancel(&self, _session_id: &str) -> bool {
        false
    }
}

/// 第二项：Claude Code CLI 适配器（headless `claude -p`，cwd=仓库路径）
pub struct ClaudeCodeAdapter;

/// 第三项：OpenAI Codex CLI 适配器（headless `codex exec --json`，cwd=仓库路径）
pub struct CodexAdapter;

/// 第四项：系统 pi CLI 适配器（T-114：`pi -p` 非交互；注册名 pi-cli 与内置 PiGateway 区分，
/// 会话 runtime 'pi' 由 dispatch 侧 gatewayIdOf 映射过来）
pub struct PiCliAdapter;

/// 第五项：OpenCode CLI 适配器（T-114：`opencode run` 非交互）
pub struct OpenCodeAdapter;

/// 第六项：omp CLI（T-114：探测在位；对话调用协议待定 → 显式占位报错，不静默不挂死）
pub struct OmpAdapter;

// ---------- 静态注册表 ----------

const REGISTRY: [&dyn AgentGateway; 6] = [&PiGateway, &ClaudeCodeAdapter, &CodexAdapter, &PiCliAdapter, &OpenCodeAdapter, &OmpAdapter];

/// 按运行时分派（claude→Claude、codex→Codex、pi-cli→系统 pi CLI、opencode→OpenCode、omp→占位、
/// pi→内置透传；未知取值 → 文案）
pub fn gateway_of(runtime: &str) -> Result<&'static dyn AgentGateway, String> {
    REGISTRY
        .into_iter()
        .find(|g| g.name() == runtime)
        .ok_or_else(|| format!("未知运行时：{runtime}（仅支持 pi / pi-cli / claude / codex / omp / opencode）"))
}

// ---------- Claude CLI：参数与探测 ----------

/// spawn 参数构造（验收 3：断言永不含绕过审批的旗标）。提示词走 stdin，不进 argv。
/// 只读白名单（T-76 红线）：对话级（origin=chat）与派活面（origin=task）同此——写盘必经
/// Diff 确认通道 agent_save_result，不静默写。
/// FuncTestAgent 复测实证：用户级 ~/.claude/settings.json 的 permissions.allow 与
/// --allowedTools 取并集（Write 照样放行）——必须再显式 --disallowedTools 压制（deny 优先）
pub fn claude_args() -> Vec<String> {
    vec![
        "-p".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--allowedTools".into(),
        ALLOWED_TOOLS.join(","),
        "--disallowedTools".into(),
        DENIED_TOOLS.join(","),
    ]
}

/// 追加会话恢复旗标（T-119）：claude 实证 = `--resume <id>`（2.1.332，`-p` 下续接 stream-json
/// 同一会话）。旗标只追加、绝不放松 deny 清单——红线由 [`claude_args`] 的单测与这里的
/// 纯追加实现共同锁定。codex 的恢复走 [`codex_args`] 的 `exec resume`（id 在 argv 中段，
/// 形状不同）；pi/opencode 未实证，一律不追加（现状单轮）
pub(crate) fn with_resume(mut args: Vec<String>, session_id: Option<&str>) -> Vec<String> {
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--resume".into());
        args.push(sid.to_string());
    }
    args
}

/// 系统 pi CLI（T-114）：`-p` 非交互打印模式；提示词经 stdin 读入（沿 claude 口径）。
/// CLI 只产文本结果不落盘，写盘仍必经 Nova 的 Diff 确认通道；无任何绕过审批的旗标
pub fn pi_args() -> Vec<String> {
    vec!["-p".into()]
}

/// opencode（T-114）：`run` 子命令非交互；--format default 纯文本收尾（json 事件协议未接）。
/// --auto 等自动批准旗标永久排除（红线同 [`claude_args`]）
pub fn opencode_args() -> Vec<String> {
    vec!["run".into(), "--format".into(), "default".into()]
}

/// codex 任务面参数：headless exec + JSONL 事件流（--json）；read-only 沙箱=权限边界
/// （codex 无 --allowedTools 等价物，沙箱档位即白名单），--skip-git-repo-check 允许
/// 非 git 的知识库目录，`-` = 提示词经 stdin 读入。与 [`claude_args`] 同红线：
/// 永不含绕过沙箱/审批的旗标。
/// 带锚（T-119 实证 0.174.0-alpha.17：`exec resume <id>` 续接同一 thread，resume 子命令
/// 不收 --sandbox——档位随会话持久化，首轮 read-only 即全程 read-only）：
pub fn codex_args(session_id: Option<&str>) -> Vec<String> {
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        return vec![
            "exec".into(),
            "resume".into(),
            sid.to_string(),
            "--json".into(),
            "--skip-git-repo-check".into(),
            "-".into(),
        ];
    }
    vec![
        "exec".into(),
        "--json".into(),
        "--sandbox".into(),
        "read-only".into(),
        "--skip-git-repo-check".into(),
        "-".into(),
    ]
}

/// CLI 可执行文件解析：`<bin>`（原生 .exe）→ `<bin>.cmd`（npm shim，std 会经 cmd.exe 引导）。
/// 以 `--version` 退出码为准（PRD §3：非零退出 = detect 失败）
fn resolve_cli(bin: &str, err: &str) -> Result<String, String> {
    let mut candidates = vec![bin.to_string()];
    if cfg!(windows) {
        candidates.push(format!("{bin}.cmd"));
    }
    for c in &candidates {
        let ok = Command::new(c).arg("--version").output().map(|o| o.status.success()).unwrap_or(false);
        if ok {
            return Ok(c.clone());
        }
    }
    Err(err.to_string())
}

/// claude 可执行文件解析入口
pub(crate) fn resolve_program() -> Result<String, String> {
    resolve_cli("claude", DETECT_ERROR)
}

/// codex 可执行文件解析（同 claude 口径；未安装 → 专属文案）
pub(crate) fn resolve_codex_program() -> Result<String, String> {
    resolve_cli("codex", CODEX_DETECT_ERROR)
}

/// 系统 pi 可执行文件解析（T-114；未安装 → 专属文案）
pub(crate) fn resolve_pi_program() -> Result<String, String> {
    resolve_cli("pi", &detect_error("pi"))
}

/// opencode 可执行文件解析（T-114；未安装 → 专属文案）
pub(crate) fn resolve_opencode_program() -> Result<String, String> {
    resolve_cli("opencode", &detect_error("opencode"))
}

/// omp 可执行文件解析（T-114；未安装 → 专属文案）
pub(crate) fn resolve_omp_program() -> Result<String, String> {
    resolve_cli("omp", &detect_error("omp"))
}

impl AgentGateway for ClaudeCodeAdapter {
    fn name(&self) -> &'static str {
        "claude"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        resolve_program().map(|_| ())
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        let program = resolve_program()?;
        let args = with_resume(claude_args(), ctx.external_session_id.as_deref());
        run_process(&program, &args, &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, Parser::Claude, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

impl AgentGateway for CodexAdapter {
    fn name(&self) -> &'static str {
        "codex"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        resolve_codex_program().map(|_| ())
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        let program = resolve_codex_program()?;
        run_process(&program, &codex_args(ctx.external_session_id.as_deref()), &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, Parser::Codex, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

impl AgentGateway for PiCliAdapter {
    fn name(&self) -> &'static str {
        "pi-cli"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        resolve_pi_program().map(|_| ())
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        let program = resolve_pi_program()?;
        run_process(&program, &pi_args(), &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, Parser::Plain, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

impl AgentGateway for OpenCodeAdapter {
    fn name(&self) -> &'static str {
        "opencode"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        resolve_opencode_program().map(|_| ())
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        let program = resolve_opencode_program()?;
        run_process(&program, &opencode_args(), &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, Parser::Plain, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

impl AgentGateway for OmpAdapter {
    fn name(&self) -> &'static str {
        "omp"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: false, cancel: false, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        resolve_omp_program().map(|_| ())
    }
    fn execute(&self, _ctx: &GatewayCtx, _on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        Err("omp 的对话调用协议还在接入中：先改用 Claude Code / OpenCode 等其他 Agent".into())
    }
    fn cancel(&self, _session_id: &str) -> bool {
        false
    }
}

// ---------- 会话登记与取消（杀进程树沿 transport 先例：child.kill + wait） ----------

struct Session {
    child: Mutex<Option<Child>>,
    cancelled: AtomicBool,
    timed_out: AtomicBool,
    done: AtomicBool,
}

static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Session>>>> = OnceLock::new();

fn sessions() -> &'static Mutex<HashMap<String, Arc<Session>>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取消：置标记 + 杀子进程（orchestrator::cancel_run 在 claude running 态调用）。
/// 返回是否确有会话被停
pub fn cancel_session(session_id: &str) -> bool {
    let session = lock(sessions()).get(session_id).cloned();
    let Some(session) = session else { return false };
    session.cancelled.store(true, Ordering::SeqCst);
    let mut child = lock(&session.child);
    if let Some(mut c) = child.take() {
        kill_tree(&mut c);
        true
    } else {
        false
    }
}

fn drop_session(session_id: &str) {
    lock(sessions()).remove(session_id);
}
/// 杀整棵进程树再收割（T-40）：Windows 上 `claude` 常是 cmd shim（npm 的 .cmd），
/// child.kill 只杀 cmd 本体、node 孙进程会活到自然结束——taskkill /T /F 连树一起砍；
/// Unix 单进程 SIGKILL 即够。taskkill 后照旧 kill+wait 兜底收割（已死则报错吞掉，wait 收尸）。
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id();
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：后台杀树不闪控制台窗
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .output();
    }
    let _ = child.kill();
    let _ = child.wait();
}

// ---------- 进程执行（stdout stream-json 逐行 → Step；stderr 尾部 4000 字符留诊断） ----------

/// 单条 stream-json 的解析结果累积（纯函数入口 [`parse_event`]，单测直喂）
#[derive(Default)]
pub struct StreamState {
    /// assistant 文本段拼接（result 事件的 result 文本优先于它）
    pub assistant_text: String,
    /// result 事件的产出文本（is_error=false 时是最终产出）
    pub result_text: Option<String>,
    pub is_error: bool,
    pub error_text: String,
    pub tokens_in: i64,
    pub tokens_out: i64,
    /// 文件变更列表（Write/Edit/MultiEdit/NotebookEdit 的 file_path，去重保序）
    pub files: Vec<String>,
    /// CLI 会话 id（T-119：claude 的 system/init / codex 的 thread.started 事件提取，落库作下一轮恢复锚）
    pub session_id: Option<String>,
}

/// 一条事件 → 至多一个 Step（PRD Non-goals：只认 step/diff/结果三类，system/user 等其余忽略）。
/// diff 类 = 写文件工具的 file_path（claude 输出为准，Nova 侧不跑 git）
pub fn parse_event(v: &Value, st: &mut StreamState) -> Option<Step> {
    match v.get("type").and_then(Value::as_str) {
        // system/init（T-119）：首轮第一事件，带 session_id——提取落库作下一轮 --resume 锚
        Some("system") => {
            if v.get("subtype").and_then(Value::as_str) == Some("init") {
                st.session_id = v.get("session_id").and_then(Value::as_str).map(str::to_string);
            }
            None
        }
        Some("assistant") => {
            let blocks = v.get("message")?.get("content")?.as_array()?;
            let mut step = None;
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("tool_use") => {
                        let name = block.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
                        let input = block.get("input").cloned().unwrap_or(Value::Null);
                        if let Some(fp) = input.get("file_path").and_then(Value::as_str) {
                            if WRITE_TOOLS.contains(&name.as_str()) && !st.files.iter().any(|f| f == fp) {
                                st.files.push(fp.to_string());
                            }
                        }
                        step = Some(Step { ts: crate::util::now_secs(), kind: "tool".into(), label: name.clone(), detail: tool_detail(&name, &input), ok: true });
                    }
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(Value::as_str) {
                            st.assistant_text.push_str(t);
                        }
                    }
                    _ => {}
                }
            }
            step
        }
        Some("result") => {
            st.result_text = v.get("result").and_then(Value::as_str).map(str::to_string);
            st.is_error = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            if st.is_error {
                st.error_text = st.result_text.clone().unwrap_or_else(|| {
                    format!("Claude 运行失败（{}）", v.get("subtype").and_then(Value::as_str).unwrap_or("unknown"))
                });
            }
            if let Some(usage) = v.get("usage") {
                st.tokens_in = usage.get("input_tokens").and_then(Value::as_i64).unwrap_or(0);
                st.tokens_out = usage.get("output_tokens").and_then(Value::as_i64).unwrap_or(0);
            }
            None
        }
        _ => None,
    }
}

/// 工具步骤的 detail：写文件类只记 file_path（交付段据此登记），其余记紧凑 JSON（截 200 字符）
fn tool_detail(name: &str, input: &Value) -> String {
    if WRITE_TOOLS.contains(&name) {
        return input.get("file_path").and_then(Value::as_str).unwrap_or_default().to_string();
    }
    let text = input.to_string();
    text.chars().take(200).collect()
}

/// 取字符串尾部 n 个字符（stderr 诊断摘要用，沿 transport 口径）
fn tail_chars(s: &str, n: usize) -> String {
    let start = s.chars().count().saturating_sub(n);
    s.chars().skip(start).collect()
}

// ---------- Codex CLI：`--json` 事件解析（新 thread/item 流 + 旧 msg 包装，其余忽略） ----------

/// 一条 codex JSONL 事件 → 至多一个 Step。口径与 claude 解析对齐：agent_message = 最终产出
/// （result_text），command_execution / file_change = 工具步骤，turn.failed / error = 失败收口，
/// token 数取 usage，thread.started = 恢复锚提取（T-119）。未知形状一律忽略（单条解析失败不致命）
pub fn parse_codex_event(v: &Value, st: &mut StreamState) -> Option<Step> {
    let step = |label: &str, detail: String| {
        Some(Step { ts: crate::util::now_secs(), kind: "tool".into(), label: label.into(), detail, ok: true })
    };
    let text_of = |x: &Value, key: &str| x.get(key).and_then(Value::as_str).map(str::to_string);
    match v.get("type").and_then(Value::as_str) {
        // thread.started（T-119 实证：首轮/续轮首事件都带 thread_id）——提取落库作下一轮 exec resume 锚
        Some("thread.started") => {
            st.session_id = v.get("thread_id").and_then(Value::as_str).map(str::to_string);
            None
        }
        Some("item.completed") => {
            let item = v.get("item")?;
            let ty = item.get("type").or_else(|| item.get("item_type")).and_then(Value::as_str)?;
            match ty {
                "agent_message" => {
                    st.result_text = text_of(item, "text");
                    None
                }
                "command_execution" => {
                    let cmd = item.get("command").cloned().unwrap_or(Value::Null);
                    let detail = match &cmd {
                        Value::String(s) => s.clone(),
                        Value::Array(a) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "),
                        _ => String::new(),
                    };
                    step("command", detail.chars().take(200).collect())
                }
                "file_change" => {
                    let paths: Vec<String> = item
                        .get("changes")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(|c| text_of(c, "path")).collect())
                        .unwrap_or_default();
                    if paths.is_empty() {
                        return None;
                    }
                    for p in &paths {
                        if !st.files.iter().any(|f| f == p) {
                            st.files.push(p.clone());
                        }
                    }
                    step("file_change", paths.join(", "))
                }
                _ => None,
            }
        }
        Some("turn.completed") | Some("task_complete") => {
            if let Some(usage) = v.get("usage") {
                st.tokens_in = usage.get("input_tokens").and_then(Value::as_i64).unwrap_or(0);
                st.tokens_out = usage.get("output_tokens").and_then(Value::as_i64).unwrap_or(0);
            }
            None
        }
        Some("turn.failed") | Some("error") => {
            st.is_error = true;
            st.error_text = text_of(v, "message")
                .or_else(|| v.get("error").and_then(|e| text_of(e, "message")))
                .unwrap_or_else(|| "codex 运行失败".into());
            None
        }
        // 旧版（codex-rs 0.1x）事件流：{"id":…,"msg":{…}}
        _ => {
            let m = v.get("msg")?;
            match m.get("type").and_then(Value::as_str)? {
                "agent_message" => {
                    st.result_text = text_of(m, "message");
                    None
                }
                "task_complete" => {
                    if st.result_text.is_none() {
                        st.result_text = text_of(m, "last_agent_message");
                    }
                    None
                }
                "token_count" => {
                    if let Some(u) = m.get("info").and_then(|i| i.get("total_token_usage")) {
                        st.tokens_in = u.get("input_tokens").and_then(Value::as_i64).unwrap_or(st.tokens_in);
                        st.tokens_out = u.get("output_tokens").and_then(Value::as_i64).unwrap_or(st.tokens_out);
                    }
                    None
                }
                "error" => {
                    st.is_error = true;
                    st.error_text = text_of(m, "message").unwrap_or_else(|| "codex 运行失败".into());
                    None
                }
                _ => None,
            }
        }
    }
}

/// 单行 stdout 的长度上限（与 MCP 传输同口径 2MB；超限断开按失败处理）
const MAX_LINE: u64 = 2 * 1024 * 1024;

/// stdout 解析口径（T-114）：Claude=stream-json、Codex=JSONL、Plain=纯文本整段收尾（无步骤流，
/// pi -p / opencode run 只在结束时给全文）
#[derive(Clone, Copy, PartialEq)]
pub enum Parser {
    Claude,
    Codex,
    Plain,
}

/// spawn 子进程并流式消费 stdout（argv 数组禁 shell、piped stdio、cwd=仓库）。
/// 提示词经 stdin 传入后立即关闭；取消/超时都走杀子进程，读端以 EOF 收尾
pub fn run_process(
    program: &str,
    args: &[String],
    cwd: &Path,
    session_id: &str,
    prompt: &str,
    timeout_secs: u64,
    parser: Parser,
    on_step: &mut dyn FnMut(Step),
) -> Result<ExecOutcome, String> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 {program}：{e}"))?;
    {
        // 提示词经 stdin 传（避开 cmd/argv 长度与换行问题）；写完即关，claude 读完才开跑
        let mut stdin = child.stdin.take().ok_or("拿不到子进程 stdin")?;
        let _ = stdin.write_all(prompt.as_bytes());
        let _ = stdin.flush();
        drop(stdin);
    }
    let stdout = child.stdout.take().ok_or("拿不到子进程 stdout")?;
    let stderr = child.stderr.take().ok_or("拿不到子进程 stderr")?;

    let session = Arc::new(Session {
        child: Mutex::new(Some(child)),
        cancelled: AtomicBool::new(false),
        timed_out: AtomicBool::new(false),
        done: AtomicBool::new(false),
    });
    lock(sessions()).insert(session_id.to_string(), session.clone());

    // stderr 尾部 4000 字符（失败诊断，不进步骤正文）
    let stderr_tail = Arc::new(Mutex::new(String::new()));
    {
        let tail = stderr_tail.clone();
        std::thread::Builder::new().name("gw-claude-stderr".into()).spawn(move || {
            let mut buf = String::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                buf.push_str(&line);
                buf.push('\n');
                if buf.len() > 4000 {
                    buf.drain(..buf.ceil_char_boundary(buf.len() - 4000).min(buf.len()));
                }
                *lock(&tail) = buf.clone();
            }
        })
        .map_err(|e| format!("stderr 线程启动失败：{e}"))?;
    }

    // 超时看门狗：到点杀进程，读端随 EOF 收尾
    {
        let session = session.clone();
        std::thread::Builder::new().name("gw-claude-watchdog".into()).spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(timeout_secs);
            loop {
                if session.done.load(Ordering::SeqCst) {
                    return;
                }
                if Instant::now() >= deadline {
                    session.timed_out.store(true, Ordering::SeqCst);
                    if let Some(mut c) = lock(&session.child).take() {
                        kill_tree(&mut c);
                    }
                    session.done.store(true, Ordering::SeqCst);
                    return;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        })
        .map_err(|e| format!("看门狗线程启动失败：{e}"))?;
    }

    // stdout 逐行解析（每条事件即时回调，调用方增量回写）
    let mut st = StreamState::default();
    let mut reader = BufReader::new(stdout);
    loop {
        let mut line: Vec<u8> = Vec::new();
        let mut eof = false;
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
                    if line.len() as u64 > MAX_LINE {
                        // 资源耗尽缓解：单行超限即杀进程（14 号 §7 同口径）
                        if let Some(mut c) = lock(&session.child).take() {
                            kill_tree(&mut c);
                        }
                        session.done.store(true, Ordering::SeqCst);
                        drop_session(session_id);
                        return Err(format!("{program} 输出单行超过 {} MB 上限，已终止", MAX_LINE / 1024 / 1024));
                    }
                }
            }
        }
        if eof {
            break;
        }
        let raw = String::from_utf8_lossy(&line);
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if parser == Parser::Plain {
            // 纯文本口径：每行原样进产出（非 JSON 协议，无步骤流）
            st.assistant_text.push_str(&raw);
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else { continue };
        let step = match parser {
            Parser::Claude => parse_event(&v, &mut st),
            _ => parse_codex_event(&v, &mut st),
        };
        if let Some(step) = step {
            on_step(step);
        }
    }
    session.done.store(true, Ordering::SeqCst);
    let status = {
        let mut child = lock(&session.child);
        child.take().map(|mut c| c.wait()).transpose().map_err(|e| format!("等待子进程退出失败：{e}"))?
    };
    drop_session(session_id);

    if session.cancelled.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    if session.timed_out.load(Ordering::SeqCst) {
        return Err(timeout_text(timeout_secs));
    }
    let code_ok = status.map(|s| s.success()).unwrap_or(false);
    if !code_ok {
        let tail = tail_chars(lock(&stderr_tail).trim(), 4000);
        let detail = if tail.is_empty() { "无 stderr".to_string() } else { tail };
        let code = status.and_then(|s| s.code()).map(|c| c.to_string()).unwrap_or_else(|| "未知".into());
        return Err(format!("{program} CLI 异常退出（code {code}）：{detail}"));
    }
    if st.is_error {
        return Err(st.error_text.clone());
    }
    let mut output = st.result_text.clone().unwrap_or(st.assistant_text.clone());
    if parser == Parser::Plain {
        output = output.trim().to_string();
    }
    Ok(ExecOutcome { output, tokens_in: st.tokens_in, tokens_out: st.tokens_out, files: st.files, external_session_id: st.session_id })
}

// ---------- 仓库路径前缀校验（PRD §1：claude 产物必须以 repo_path 为前缀） ----------

/// 产物路径越界文案（PRD 未定义原文，沿 §3 的仓库报错口径）
pub const ARTIFACT_OUTSIDE_TEXT: &str = "产物路径不在仓库目录内";

/// 大小写不敏感 + 分隔符归一的前缀校验：file 必须严格位于 repo 内（不是 repo 本身）
pub fn under_repo(repo: &str, file: &str) -> bool {
    let norm = |s: &str| s.trim().trim_end_matches(['/', '\\']).replace('/', "\\").to_lowercase();
    let (r, f) = (norm(repo), norm(file));
    if r.is_empty() || f.len() <= r.len() || !f.starts_with(&r) {
        return false;
    }
    // `..` 段一票拒绝（T-40）：纯前缀校验不吃目录穿越，repo\..\elsewhere 前缀合法但产物在库外
    if f.split('\\').any(|seg| seg == "..") {
        return false;
    }
    f.as_bytes()[r.len()] == b'\\'
}

// ---------- 系统 agent 扫描（T-114）：并发探测 PATH + `--version`（1.5s 超时），结果落 settings ----------

/// 单个探测超时（负责人裁定口径）
const PROBE_TIMEOUT_MS: u64 = 1500;

/// 扫描结果行（settings.agents_found 的行；ts-rs 经 AppSettings::export_all 带出）
#[derive(ts_rs::TS, Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct AgentFound {
    /// CLI 名（pi / codex / claude / omp / opencode）
    pub id: String,
    /// 展示名（Pi / Codex / Claude Code / omp / OpenCode）
    pub name: String,
    /// `--version` 短版本号（如 2.1.332）
    pub version: String,
    /// 可执行文件路径（.cmd shim 原样）
    pub path: String,
}

/// `--version` 首行 → 短版本号：剥 `<id>/` 前缀（omp/19.6.1）、取首个空白段（claude 的
/// 「2.1.332 (Claude Code)」）、截 24 字符兜底
fn normalize_version(id: &str, line: &str) -> String {
    let line = line.trim().strip_prefix(&format!("{id}/")).unwrap_or(line.trim());
    line.split_whitespace().next().unwrap_or("").chars().take(24).collect()
}

/// 探测单个 CLI：候选名（`<bin>` → `.cmd` shim → `.exe`）逐个 `--version`；成功返回 (路径, 版本)
fn probe_cli(id: &str) -> Option<(String, String)> {
    let mut candidates = vec![id.to_string()];
    if cfg!(windows) {
        candidates.push(format!("{id}.cmd"));
        candidates.push(format!("{id}.exe"));
    }
    candidates.into_iter().find_map(|bin| version_once(&bin).map(|v| (bin, v)))
}

/// 跑一次 `--version`：1.5s 超时杀进程树；成功取首行 stdout
fn version_once(bin: &str) -> Option<String> {
    let mut child = Command::new(bin)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    let ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if started.elapsed() < Duration::from_millis(PROBE_TIMEOUT_MS) => std::thread::sleep(Duration::from_millis(50)),
            _ => break false, // 超时或 wait 失败：杀掉按探测失败处理
        }
    };
    if !ok {
        kill_tree(&mut child);
        return None;
    }
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut out);
    }
    let _ = child.wait();
    let first = out.lines().next().unwrap_or("").trim();
    (!first.is_empty()).then(|| normalize_version(bin, first))
}

/// 并发扫描（T-114）：每 id 一线程探测，结果按 AGENT_IDS 顺序收齐（设置页列表与徽标消费）
pub fn scan_agents() -> Vec<AgentFound> {
    let handles: Vec<_> = AGENT_IDS
        .iter()
        .map(|&id| {
            std::thread::Builder::new()
                .name(format!("agent-scan-{id}"))
                .spawn(move || probe_cli(id).map(|(path, version)| AgentFound { id: id.to_string(), name: agent_name(id), version, path }))
        })
        .collect();
    let mut found: Vec<AgentFound> = handles.into_iter().filter_map(|h| h.ok()).filter_map(|j| j.join().ok()).flatten().collect();
    found.sort_by_key(|a| AGENT_IDS.iter().position(|&id| id == a.id).unwrap_or(99));
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;
    use serde_json::json;

    // ---------- 注册表与分派 ----------

    #[test]
    fn gateway_dispatch_routes_by_runtime() {
        assert_eq!(gateway_of("pi").unwrap().name(), "pi");
        assert_eq!(gateway_of("claude").unwrap().name(), "claude");
        assert_eq!(gateway_of("codex").unwrap().name(), "codex", "T-56：codex 第二个 CLI 适配器入注册表");
        assert_eq!(gateway_of("pi-cli").unwrap().name(), "pi-cli", "T-114：系统 pi CLI 入注册表（内置 pi 的注册名不变）");
        assert_eq!(gateway_of("opencode").unwrap().name(), "opencode", "T-114：opencode 入注册表");
        assert_eq!(gateway_of("omp").unwrap().name(), "omp", "T-114：omp 入注册表（执行协议待定）");
        let err = |rt: &str| match gateway_of(rt) {
            Err(e) => e,
            Ok(_) => panic!("{rt} 应当分派失败"),
        };
        assert_eq!(err("gemini"), "未知运行时：gemini（仅支持 pi / pi-cli / claude / codex / omp / opencode）", "未知取值文案");
        assert_eq!(err(""), "未知运行时：（仅支持 pi / pi-cli / claude / codex / omp / opencode）");
    }

    #[test]
    fn omp_execute_is_an_explicit_placeholder_rejection() {
        // T-114 裁定：omp 探测在位、调用协议待定——显式占位报错，不静默不挂死
        let ctx = GatewayCtx { run_id: "r".into(), cwd: std::env::temp_dir(), prompt: "p".into(), timeout_secs: 1, external_session_id: None };
        assert_eq!(gateway_of("omp").unwrap().execute(&ctx, &mut |_| {}).unwrap_err(), "omp 的对话调用协议还在接入中：先改用 Claude Code / OpenCode 等其他 Agent");
    }

    #[test]
    fn plain_text_args_are_minimal_and_never_bypass() {
        // T-114：pi / opencode 的非交互参数只做模式选择，不带任何绕过/自动批准旗标
        let pi = pi_args().join(" ");
        let oc = opencode_args().join(" ");
        assert_eq!(pi, "-p");
        assert_eq!(oc, "run --format default");
        for joined in [&pi, &oc] {
            for f in ["--dangerously-skip-permissions", "bypassPermissions", "--auto", "--yolo", "--full-auto", "acceptEdits"] {
                assert!(!joined.contains(f), "pi/opencode 参数不得含绕过旗标 {f}：{joined}");
            }
        }
    }

    #[test]
    fn resume_args_append_flag_and_keep_red_lines() {
        // T-119 红线复测：恢复旗标只追加，deny 清单与白名单原样保留
        let args = with_resume(claude_args(), Some("  abc-123  "));
        assert_eq!(&args[args.len() - 2..], ["--resume", "abc-123"], "旗标 = --resume <id>（trim 后）");
        let denied = args[args.iter().position(|a| a == "--disallowedTools").unwrap() + 1].as_str();
        assert_eq!(denied, DENIED_TOOLS.join(","), "deny 清单不因 resume 放松");
        assert!(args.iter().all(|a| !a.contains("dangerously") && !a.contains("bypass")), "永不含绕过旗标");
        // 空锚 = 单轮，不追加
        assert_eq!(with_resume(claude_args(), None).len(), claude_args().len());
        assert_eq!(with_resume(claude_args(), Some("  ")).len(), claude_args().len(), "空白锚视同无锚");
    }

    #[test]
    fn normalize_version_strips_prefix_and_takes_first_token() {
        assert_eq!(normalize_version("omp", "omp/19.6.1"), "19.6.1");
        assert_eq!(normalize_version("claude", "2.1.332 (Claude Code)"), "2.1.332");
        assert_eq!(normalize_version("opencode", "1.18.32"), "1.18.32");
        assert_eq!(normalize_version("pi", "  2.1.0  "), "2.1.0");
        assert_eq!(normalize_version("x", ""), "");
    }

    #[test]
    fn scan_agents_orders_by_known_ids() {
        // 真机探测（本机有 claude/omp/opencode；pi/codex 未装）——只断言顺序与清单内 id，不断言装没装
        let found = scan_agents();
        let ids: Vec<&str> = found.iter().map(|a| a.id.as_str()).collect();
        assert!(ids.iter().all(|id| AGENT_IDS.contains(id)));
        let mut sorted = ids.clone();
        let rank = |id: &str| AGENT_IDS.iter().position(|&i| i == id).unwrap();
        sorted.sort_by_key(|id| rank(id));
        assert_eq!(ids, sorted, "结果按 AGENT_IDS 顺序");
        for a in &found {
            assert!(!a.version.is_empty() && !a.path.is_empty(), "版本与路径齐备：{a:?}");
            assert_eq!(a.name, agent_name(&a.id));
        }
    }

    #[test]
    fn capabilities_match_the_prd_table() {
        let pi = gateway_of("pi").unwrap();
        assert_eq!(pi.capabilities(), GatewayCaps { streaming: true, cancel: true, cwd_support: false });
        let cl = gateway_of("claude").unwrap();
        assert_eq!(cl.capabilities(), GatewayCaps { streaming: true, cancel: true, cwd_support: true });
        // 会话 id 即 run id（不建独立 Session 表）
        assert_eq!(cl.create_session("run-x"), "run-x");
        let cx = gateway_of("codex").unwrap();
        assert_eq!(cx.capabilities(), GatewayCaps { streaming: true, cancel: true, cwd_support: true });
    }

    #[test]
    fn codex_args_are_headless_readonly_and_never_bypass_sandbox() {
        let args = codex_args(None);
        let joined = args.join(" ");
        for required in ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-"] {
            assert!(args.iter().any(|a| a == required), "缺 {required}：{joined}");
        }
        // 红线：沙箱档位锁 read-only，绕过沙箱/审批的旗标一概不出现（提示词经 stdin 的 `-` 读入）
        let forbidden = [
            "--dangerously-bypass-approvals-and-sandbox",
            "--yolo",
            "--full-auto",
            "danger-full-access",
            "workspace-write",
            "--dangerously-skip-permissions",
        ];
        for f in forbidden {
            assert!(!joined.contains(f), "codex spawn 参数不得含绕过旗标 {f}：{joined}");
        }
        assert_eq!(args.last().unwrap(), "-", "提示词经 stdin（-），不进 argv");
    }

    #[test]
    fn codex_resume_args_carry_id_and_stay_readonly_shape() {
        // T-119 实证（codex 0.174.0-alpha.17）：exec resume <id> 续接同一 thread；resume 子命令
        // 不收 --sandbox（档位随会话持久化），带了会被 CLI 拒——argv 必须不带
        let args = codex_args(Some("01a2780d-80be-7550-85e1-244e155b51fa"));
        assert_eq!(&args[..3], ["exec", "resume", "01a2780d-80be-7550-85e1-244e155b51fa"]);
        assert!(args.iter().any(|a| a == "--json") && args.iter().any(|a| a == "--skip-git-repo-check"), "事件流与非 git 目录旗标保留：{}", args.join(" "));
        assert_eq!(args.last().unwrap(), "-", "提示词经 stdin（-）");
        assert!(args.iter().all(|a| a != "--sandbox"), "resume 不收 --sandbox：{}", args.join(" "));
        let joined = args.join(" ");
        for f in ["--dangerously-bypass-approvals-and-sandbox", "danger-full-access", "workspace-write", "--full-auto"] {
            assert!(!joined.contains(f), "resume 参数不得含绕过旗标 {f}：{joined}");
        }
        // 空白锚 = 无锚：回落首轮单轮形状，不带 resume（解析失败/无 id 不阻塞对话）
        assert!(!codex_args(Some("  ")).iter().any(|a| a == "resume"));
        assert!(!codex_args(None).iter().any(|a| a == "resume"), "无锚 = 首轮单轮形状");
    }

    #[test]
    fn pi_execute_is_an_explicit_rejection() {
        // 防误用：Pi 执行段归前端，Rust 侧调用必须显式失败而不是静默成功
        let ctx = GatewayCtx { run_id: "r".into(), cwd: std::env::temp_dir(), prompt: "p".into(), timeout_secs: 1, external_session_id: None };
        assert!(gateway_of("pi").unwrap().execute(&ctx, &mut |_| {}).is_err());
    }

    // ---------- spawn 参数（验收 3：永不含绕过审批的旗标） ----------

    #[test]
    fn claude_args_stream_json_and_whitelist_never_bypass_permissions() {
        let args = claude_args();
        let joined = args.join(" ");
        for required in ["-p", "--output-format", "stream-json", "--verbose", "--allowedTools"] {
            assert!(args.iter().any(|a| a == required), "缺 {required}：{joined}");
        }
        // T-76 红线（FuncTestAgent A4 实证后收窄）：白名单 = 读工具族，写类工具与 Bash 都不进——
        // 对话级与派活面同参，写盘只走 Diff 确认通道 agent_save_result
        assert_eq!(args[args.iter().position(|a| a == "--allowedTools").unwrap() + 1], "Read,Glob,Grep", "白名单 = 读工具族：{joined}");
        // deny 清单压制用户 settings 的 allow 并集（A4 复测实证的并集陷阱兜底）
        let denied = args[args.iter().position(|a| a == "--disallowedTools").unwrap() + 1].as_str();
        assert_eq!(denied, DENIED_TOOLS.join(","), "写类工具与 Bash 必须显式进 deny 清单：{joined}");
        let forbidden = ["--dangerously-skip-permissions", "bypassPermissions", "--allow-dangerously-skip-permissions", "acceptEdits", "dontAsk"];
        for f in forbidden {
            assert!(!joined.contains(f), "spawn 参数不得含绕过/放宽旗标 {f}：{joined}");
        }
    }

    // ---------- stream-json 解析（只认 assistant / result，其余忽略） ----------

    #[test]
    fn stream_events_map_to_steps_files_and_result() {
        let mut st = StreamState::default();
        // system / user / 垃圾行一律忽略（PRD Non-goals）
        assert!(parse_event(&json!({"type":"system","subtype":"init"}), &mut st).is_none());
        assert!(parse_event(&json!({"type":"user","message":{"content":[]}}), &mut st).is_none());
        assert!(parse_event(&json!({"not":"json"}), &mut st).is_none());

        // T-119：system/init 事件提取 session_id（真实事件流首轮实证的形状），不产步骤
        assert_eq!(st.session_id, None, "无 session_id 的 init 不乱锚");
        assert!(parse_event(&json!({"type":"system","subtype":"init","session_id":"128c5f95-d1d8-4911","cwd":"/v"}), &mut st).is_none());
        assert_eq!(st.session_id.as_deref(), Some("128c5f95-d1d8-4911"), "恢复锚取自 init 事件");
        assert!(parse_event(&json!({"type":"system","subtype":"hook_started","session_id":"别的"}), &mut st).is_none());
        assert_eq!(st.session_id.as_deref(), Some("128c5f95-d1d8-4911"), "非 init 的 system 事件不覆盖锚");

        // assistant：文本段进 assistant_text；tool_use 生成 tool 步骤，Write 的 file_path 进 diff
        let step = parse_event(
            &json!({"type":"assistant","message":{"content":[
                {"type":"thinking","thinking":"…"},
                {"type":"text","text":"开始创建文件"},
                {"type":"tool_use","name":"Write","input":{"file_path":"D:\\repo\\hello.md","content":"你好"}}
            ]}}),
            &mut st,
        )
        .unwrap();
        assert_eq!((step.kind.as_str(), step.label.as_str(), step.ok), ("tool", "Write", true));
        assert_eq!(step.detail, "D:\\repo\\hello.md", "写文件类 detail = file_path");
        assert_eq!(st.assistant_text, "开始创建文件");
        assert_eq!(st.files, ["D:\\repo\\hello.md"]);
        // 同文件去重（MultiEdit 与 Write 打同一文件只记一次）
        parse_event(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"D:\\repo\\hello.md"}}]}}), &mut st);
        assert_eq!(st.files.len(), 1, "diff 按文件去重");
        // 非 Write 工具 detail = 紧凑 JSON（截 200）
        let step = parse_event(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"cargo test"}}]}}), &mut st).unwrap();
        assert_eq!(step.detail, r#"{"command":"cargo test"}"#);
        assert_eq!(st.files.len(), 1, "Bash 不进 diff");

        // result：产出文本 + token 数；error 时落 error_text
        parse_event(
            &json!({"type":"result","subtype":"success","is_error":false,"result":"done","usage":{"input_tokens":120,"output_tokens":45}}),
            &mut st,
        );
        assert_eq!((st.result_text.as_deref(), st.tokens_in, st.tokens_out, st.is_error), (Some("done"), 120, 45, false));
        let mut err = StreamState::default();
        parse_event(&json!({"type":"result","subtype":"error_max_turns","is_error":true,"result":"需要权限确认"}), &mut err);
        assert!(err.is_error);
        assert_eq!(err.error_text, "需要权限确认");
    }

    // ---------- codex `--json` 解析（T-56：新 thread/item 流 + 旧 msg 包装，未知忽略） ----------

    #[test]
    fn codex_events_map_to_steps_output_and_usage() {
        let mut st = StreamState::default();
        // thread.started（T-119 实证首轮首事件）：thread_id 提取为恢复锚，不产步骤
        assert!(parse_codex_event(&json!({"type":"thread.started","thread_id":"t1"}), &mut st).is_none());
        assert_eq!(st.session_id.as_deref(), Some("t1"), "恢复锚取自 thread.started");
        // 未知形状一律忽略（turn.started / reasoning 等不产步骤、不碰锚）
        assert!(parse_codex_event(&json!({"type":"turn.started"}), &mut st).is_none());
        assert_eq!(st.session_id.as_deref(), Some("t1"), "其余事件不覆盖锚");
        assert!(parse_codex_event(&json!({"type":"item.completed","item":{"type":"reasoning","text":"想"}}), &mut st).is_none());

        // 命令执行步骤（command 为字符串或 argv 数组都认）
        let step = parse_codex_event(
            &json!({"type":"item.completed","item":{"type":"command_execution","command":"rg todo -n"}}),
            &mut st,
        )
        .unwrap();
        assert_eq!((step.kind.as_str(), step.label.as_str(), step.detail.as_str()), ("tool", "command", "rg todo -n"));
        let step = parse_codex_event(
            &json!({"type":"item.completed","item":{"item_type":"command_execution","command":["ls","-la"]}}),
            &mut st,
        )
        .unwrap();
        assert_eq!(step.detail, "ls -la", "argv 数组拼接");

        // 最终产出：agent_message → result_text
        assert!(parse_codex_event(&json!({"type":"item.completed","item":{"type":"agent_message","text":"整理完成"}}), &mut st).is_none());
        assert_eq!(st.result_text.as_deref(), Some("整理完成"));

        // token 数：turn.completed.usage
        parse_codex_event(&json!({"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":45}}), &mut st);
        assert_eq!((st.tokens_in, st.tokens_out), (120, 45));

        // file_change：变更文件清单去重入 st.files（read-only 沙箱下正常为空，出现即诊断信号）
        let step = parse_codex_event(
            &json!({"type":"item.completed","item":{"type":"file_change","changes":[{"path":"D:\\v\\a.md","kind":"add"},{"path":"D:\\v\\a.md","kind":"update"}]}}),
            &mut st,
        )
        .unwrap();
        assert_eq!(st.files, ["D:\\v\\a.md"], "同文件去重");
        assert_eq!(step.label, "file_change");

        // 失败收口：turn.failed（error.message）/ error（message）都落 error_text
        let mut fail = StreamState::default();
        parse_codex_event(&json!({"type":"turn.failed","error":{"message":"额度不足"}}), &mut fail);
        assert!(fail.is_error);
        assert_eq!(fail.error_text, "额度不足");
        parse_codex_event(&json!({"type":"error","message":"连接中断"}), &mut fail);
        assert_eq!(fail.error_text, "连接中断");
    }

    #[test]
    fn codex_legacy_msg_events_still_parse() {
        let mut st = StreamState::default();
        assert!(parse_codex_event(&json!({"id":1,"msg":{"type":"agent_message","message":"旧版产出"}}), &mut st).is_none());
        assert_eq!(st.result_text.as_deref(), Some("旧版产出"));
        parse_codex_event(&json!({"id":2,"msg":{"type":"token_count","info":{"total_token_usage":{"input_tokens":7,"output_tokens":3}}}}), &mut st);
        assert_eq!((st.tokens_in, st.tokens_out), (7, 3));
        assert!(parse_codex_event(&json!({"id":3,"msg":{"type":"task_complete","last_agent_message":"收尾"}}), &mut st).is_none());
        assert_eq!(st.result_text.as_deref(), Some("旧版产出"), "已有 result_text 不被 task_complete 覆盖");
        let mut empty = StreamState::default();
        parse_codex_event(&json!({"id":4,"msg":{"type":"task_complete","last_agent_message":"收尾"}}), &mut empty);
        assert_eq!(empty.result_text.as_deref(), Some("收尾"), "缺产出时 task_complete 兜底");
        let mut bad = StreamState::default();
        parse_codex_event(&json!({"id":5,"msg":{"type":"error","message":"认证失败"}}), &mut bad);
        assert!(bad.is_error);
        assert_eq!(bad.error_text, "认证失败");
    }

    // ---------- 仓库路径前缀校验（验收 3：拒绝越界 artifact） ----------

    #[test]
    fn under_repo_rejects_outside_paths() {
        let repo = "D:\\work\\repo";
        assert!(under_repo(repo, "D:\\work\\repo\\hello.md"));
        assert!(under_repo(repo, "d:/work/repo/sub/a.rs"), "大小写与分隔符归一");
        assert!(under_repo(repo, "D:\\work\\repo\\子目录\\文件.md"));
        assert!(!under_repo(repo, "D:\\work\\repo-evil\\a.md"), "前缀同名字目录是越界");
        assert!(!under_repo(repo, "D:\\work\\repo"), "repo 本身不是产物");
        assert!(!under_repo(repo, "E:\\elsewhere\\a.md"));
        assert!(!under_repo(repo, "..\\..\\escape.md"));
        assert!(!under_repo("", "D:\\x\\y.md"), "未关联仓库一律拒绝");
        assert!(!under_repo(repo, "D:\\work\\repo\\..\\escape\\a.md"), "`..` 段一票拒绝（T-40）");
        assert!(!under_repo(repo, "D:\\work\\repo\\sub\\..\\..\\x.md"), "多级回退也拒绝");
        assert!(under_repo(repo, "D:\\work\\repo\\a..b\\c.md"), "文件名含 .. 不是穿越段");
    }

    // ---------- 进程执行（node 假 claude 真 spawn；无 node 跳过，沿 transport 测试口径） ----------

    fn fake_script() -> Option<std::path::PathBuf> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-claude.mjs");
        path.is_file().then_some(path)
    }

    fn node_ok() -> bool {
        Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
    }

    fn ready() -> bool {
        fake_script().is_some() && node_ok()
    }

    fn spawn_fake(mode: &str, cwd: &Path, timeout: u64) -> Result<ExecOutcome, String> {
        let script = fake_script().unwrap();
        let args = vec![script.to_string_lossy().into_owned(), mode.to_string()];
        run_process("node", &args, cwd, "run-test", "提示词", timeout, Parser::Claude, &mut |_| {})
    }

    #[test]
    fn fake_claude_happy_path_yields_steps_files_and_output() {
        if !ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("gw-fake-ok");
        let mut steps = Vec::new();
        let args = vec![fake_script().unwrap().to_string_lossy().into_owned(), "ok".into()];
        let out = run_process("node", &args, &cwd, "run-ok", "提示词", 60, Parser::Claude, &mut |s| steps.push(s)).unwrap();
        assert_eq!(out.output, "fake claude 已完成 hello.md 的创建", "产出 = result 事件文本");
        assert_eq!((out.tokens_in, out.tokens_out), (10, 5), "token 数取自 result.usage");
        assert_eq!(out.files.len(), 1, "diff 取自 Write 的 file_path");
        assert!(out.files[0].to_lowercase().ends_with("hello.md"), "{:?}", out.files);
        assert!(under_repo(&cwd.to_string_lossy(), &out.files[0]), "diff 路径落在 cwd 内：{:?}", out.files);
        assert_eq!(steps.len(), 1, "tool 步骤被回调");
        assert_eq!(steps[0].label, "Write");
        let hello = cwd.join("hello.md");
        assert_eq!(std::fs::read_to_string(&hello).unwrap(), "来自 Nova 的 Claude 运行时。\n", "假脚本真写盘");
    }

    #[test]
    fn fake_claude_error_result_fails_the_run() {
        if !ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("gw-fake-fail");
        let err = spawn_fake("fail", &cwd, 60).unwrap_err();
        assert!(err.contains("权限不足"), "is_error 的 result 文案透传：{err}");
    }

    #[test]
    fn timeout_kills_the_child_and_reports() {
        if !ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("gw-fake-sleep");
        let started = Instant::now();
        let err = spawn_fake("sleep", &cwd, 1).unwrap_err();
        assert!(err.contains("运行超时"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(6), "看门狗在时限后立刻杀进程，不等脚本自然结束");
    }

    #[test]
    fn cancel_kills_the_child_and_marks_cancelled() {
        if !ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("gw-fake-cancel");
        let args = vec![fake_script().unwrap().to_string_lossy().into_owned(), "sleep".into()];
        let spawner = {
            let cwd = cwd.clone();
            let args = args.clone();
            std::thread::spawn(move || run_process("node", &args, &cwd, "run-cancel", "p", 120, Parser::Claude, &mut |_| {}))
        };
        // 等子进程登记进会话表再取消
        for _ in 0..50 {
            if lock(sessions()).contains_key("run-cancel") {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(cancel_session("run-cancel"), "会话已登记，取消命中");
        let err = spawner.join().unwrap().unwrap_err();
        assert_eq!(err, CANCELLED);
        assert!(!cancel_session("run-cancel"), "结束后会话已摘除，再取消返回 false");
    }

    #[test]
    fn bad_program_is_a_spawn_error() {
        let cwd = std::env::temp_dir();
        let err = run_process("nova-definitely-not-a-command-xyz", &[], &cwd, "run-bad", "p", 5, Parser::Claude, &mut |_| {}).unwrap_err();
        assert!(err.contains("无法启动"), "{err}");
    }
    /// T-40：cmd shim 的孙进程也得死——child.kill 只杀 cmd 本体（ping 活满全程），
    /// cancel 的 taskkill /T /F 连树一起砍。层级模拟 claude.cmd → node（Windows only）。
    #[cfg(windows)]
    #[test]
    fn cancel_kills_the_shim_tree_on_windows() {
        let shim = Command::new("cmd")
            .args(["/C", "ping -n 60 127.0.0.1 > nul"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let shim_pid = shim.id();
        // 孙进程 pid：CIM 按「父进程 + PING.EXE」查（cmd 可能带 conhost 等其他子进程，按名过滤）
        let ping_pid_of = |pid: u32| -> Option<u32> {
            let ps = format!("(Get-CimInstance Win32_Process -Filter \"ParentProcessId={pid} AND Name='PING.EXE'\").ProcessId");
            let out = Command::new("powershell").args(["-NoProfile", "-Command", &ps]).output().ok()?;
            String::from_utf8_lossy(&out.stdout).split_whitespace().next()?.parse().ok()
        };
        let mut ping_pid = None;
        for _ in 0..50 {
            if let Some(p) = ping_pid_of(shim_pid) {
                ping_pid = Some(p);
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let ping_pid = ping_pid.expect("shim 的孙进程 ping 已起");
        // 手工登记会话（run_process 同形态）再取消
        let session = Arc::new(Session {
            child: Mutex::new(Some(shim)),
            cancelled: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            done: AtomicBool::new(false),
        });
        lock(sessions()).insert("run-shim-tree".into(), session);
        assert!(cancel_session("run-shim-tree"), "会话已登记，取消命中");
        let alive = |pid: u32| {
            Command::new("tasklist")
                .args(["/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).to_uppercase().contains("PING.EXE"))
                .unwrap_or(true)
        };
        // taskkill 发令是异步的：轮询到孙进程死透
        for _ in 0..50 {
            if !alive(ping_pid) {
                assert!(!cancel_session("run-shim-tree"), "结束后会话已摘除，再取消 false");
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        panic!("taskkill /T /F 未杀掉 shim 的孙进程 ping（pid {ping_pid}）");
    }
}
