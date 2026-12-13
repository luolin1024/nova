//! Agent 任务面（T-76 原生多 Agent 编排 MVP）：任务级 agent_spawn / agent_status / agent_kill。
//!
//! 与 orchestrator 的 Run 八态机解耦：任务只登记内存（不落库），每任务独立 `claude -p`
//! 无状态会话（MVP 不做续聊）；执行复用 [`crate::agent_gateway`] 的 spawn/stream-json 解析/
//! 杀进程树取消/超时看门狗。流式步骤与终态经事件 sink 推前端（nova-core 转 stdout 通知行
//! `agent-task`，壳广播给 renderer）；完成产物的落盘走确认门（前端 DiffView）后调
//! [`save_result`]——沿 research/learning 的「确认后唯一化路径 + 原子写 + 索引」语义。
//!
//! 权限红线：spawn 参数由网关收口（永不含绕过审批的旗标，agent_gateway 单测锁定）；
//! CLI 只产文本结果不落盘，写盘必经本模块 save_result（Diff 确认后的专用命令）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};

pub use crate::agent_gateway::RUN_TIMEOUT_SECS;
use crate::agent_gateway::{cancel_session, gateway_of, AgentGateway, ExecOutcome, GatewayCaps, GatewayCtx, CANCELLED};
use crate::orchestrator::Step;
use crate::util::{lock, now_secs, rel_path, safe_join, Res};

/// 跨线程持有的网关对象（trait 只约束 Sync；执行线程要 Send）
type GatewayArc = Arc<dyn AgentGateway + Send + Sync>;

/// 终态后保留的任务数上限（registry 防漏：超限裁最旧终态任务；运行中任务永不裁）
const KEEP_DONE: usize = 20;

/// 运行状态卡的单任务步骤上限（防长任务把视图撑爆；只留最近 200 条）
const KEEP_STEPS: usize = 200;

/// 任务快照（前端运行状态卡与 Diff 确认的全部数据源）
#[derive(Clone, Debug, Serialize)]
pub struct TaskView {
    pub id: String,
    pub task: String,
    /// running | done | failed | killed
    pub state: String,
    /// 产出 Markdown（done 态）；运行中为空
    pub output: String,
    pub steps: Vec<Step>,
    /// 变更文件绝对路径（Write/Edit 类工具的 file_path；仅诊断展示，落盘走确认门）
    pub files: Vec<String>,
    pub error: String,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub created_at: i64,
    pub ended_at: Option<i64>,
}

static TASKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<TaskView>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

static SINK: OnceLock<Arc<dyn Fn(&str, Value) + Send + Sync>> = OnceLock::new();

/// 壳不在线时的事件出口（nova-core sidecar 在 main 里登记一次）：任务事件经它桥到 stdout
/// 通知行。壳进程不登记 = 无通知（与 mcp::set_event_sink 同语义）。
pub fn set_event_sink(f: Arc<dyn Fn(&str, Value) + Send + Sync>) {
    let _ = SINK.set(f);
}

fn emit(payload: Value) {
    if let Some(f) = SINK.get() {
        f("agent-task", payload);
    }
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// 生产网关句柄：只读白名单 spawn（CLI 只产文本结果不落盘）；Arc 所有权跨线程，
/// 测试注入替身走同一条 run 路径
struct ClaudeGateway;

impl AgentGateway for ClaudeGateway {
    fn name(&self) -> &'static str {
        "claude"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        gateway_of("claude")?.detect()
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        // 只读白名单：写盘必经 Nova 的 Diff 确认通道（agent_task 红线）
        let program = crate::agent_gateway::resolve_program()?;
        crate::agent_gateway::run_process(&program, &crate::agent_gateway::claude_args_readonly(), &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

/// codex 网关句柄：`codex exec --sandbox read-only` 只读沙箱（写盘必经 Diff 确认通道，红线同上）
struct CodexGateway;

impl AgentGateway for CodexGateway {
    fn name(&self) -> &'static str {
        "codex"
    }
    fn capabilities(&self) -> GatewayCaps {
        GatewayCaps { streaming: true, cancel: true, cwd_support: true }
    }
    fn detect(&self) -> Result<(), String> {
        crate::agent_gateway::resolve_codex_program().map(|_| ())
    }
    fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
        let program = crate::agent_gateway::resolve_codex_program()?;
        crate::agent_gateway::run_process(&program, &crate::agent_gateway::codex_args(), &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, on_step)
    }
    fn cancel(&self, session_id: &str) -> bool {
        cancel_session(session_id)
    }
}

/// 发起任务（生产入口）：授权名单由调用方（dispatch authorize）把守，这里验目录与
/// 对应 CLI 可用性（PRD §3 文案），登记 running 后立即返回，执行在后台线程。
/// runtime：claude（缺省）/ codex（T-56）；pi 由前端工具环执行，不走任务面。
pub fn spawn(_app: &crate::state::App, root: &str, task: &str, runtime: &str, timeout_secs: u64) -> Result<TaskView, String> {
    let task = task.trim();
    if task.is_empty() {
        return Err("任务文本为空".into());
    }
    let cwd = PathBuf::from(root);
    if !cwd.is_dir() {
        return Err(format!("仓库路径不可用：{root}（目录不存在或未授权）"));
    }
    let gateway: GatewayArc = match runtime {
        "claude" => {
            gateway_of("claude")?.detect()?;
            Arc::new(ClaudeGateway)
        }
        "codex" => {
            let g = CodexGateway;
            g.detect()?;
            Arc::new(g)
        }
        other => return Err(format!("未知运行时：{other}（仅支持 claude / codex）")),
    };
    spawn_hidden(gateway, cwd, task.to_string(), timeout_secs)
}

/// spawn 的芯（测试注入 gateway 直达这里）：登记任务 + 起执行线程，立刻返回快照
pub fn spawn_hidden(gateway: GatewayArc, cwd: PathBuf, task: String, timeout_secs: u64) -> Result<TaskView, String> {
    prune_done();
    let seq = SEQ.fetch_add(1, Ordering::SeqCst);
    let id = format!("agt-{}-{seq}", now_secs());
    let view = Arc::new(Mutex::new(TaskView {
        id: id.clone(),
        task: task.clone(),
        state: "running".into(),
        output: String::new(),
        steps: Vec::new(),
        files: Vec::new(),
        error: String::new(),
        tokens_in: 0,
        tokens_out: 0,
        created_at: now_secs(),
        ended_at: None,
    }));
    lock(&TASKS).insert(id.clone(), view.clone());
    let run_id = id.clone();
    std::thread::Builder::new()
        .name("agent-task".into())
        .spawn(move || run_task(gateway, &run_id, cwd, task, timeout_secs))
        .map_err(|e| format!("执行线程启动失败：{e}"))?;
    Ok(lock(&view).clone())
}

/// 终态任务裁剪：只保留最近 KEEP_DONE 条终态（运行中不动）
fn prune_done() {
    let mut all = lock(&TASKS);
    let done: Vec<String> = all
        .iter()
        .filter(|(_, v)| lock(v).ended_at.is_some())
        .map(|(id, _)| id.clone())
        .collect();
    let done_len = done.len();
    if done_len > KEEP_DONE {
        let mut by_end: Vec<(i64, String)> = done
            .into_iter()
            .filter_map(|id| all.get(&id).and_then(|v| lock(v).ended_at).map(|e| (e, id)))
            .collect();
        by_end.sort();
        for (_, id) in by_end.into_iter().take(done_len - KEEP_DONE) {
            all.remove(&id);
        }
    }
}

/// 执行线程：网关 spawn + stream-json 逐步回调；终态统一收口（取消=杀进程 → killed）
fn run_task(gateway: GatewayArc, id: &str, cwd: PathBuf, task: String, timeout_secs: u64) {
    let ctx = GatewayCtx { run_id: id.to_string(), cwd, prompt: task, timeout_secs };
    let mut step_id = 0u64;
    let outcome = gateway.execute(&ctx, &mut |step| {
        let payload = json!({ "task_id": id, "type": "step", "step_id": step_id, "step": step });
        if let Some(v) = task_of(id) {
            let mut v = lock(&v);
            v.steps.push(step.clone());
            if v.steps.len() > KEEP_STEPS {
                v.steps.remove(0);
            }
        }
        emit(payload);
        step_id += 1;
    });
    finish(id, outcome);
}

/// 终态收口：只有 running 态可转移（kill 的乐观转移与线程收敛竞争时幂等）
fn finish(id: &str, outcome: Result<ExecOutcome, String>) {
    let Some(v) = task_of(id) else { return };
    let mut payload;
    {
        let mut v = lock(&v);
        if v.state != "running" {
            return;
        }
        match outcome {
            Ok(out) => {
                v.state = "done".into();
                v.output = out.output;
                v.files = out.files;
                v.tokens_in = out.tokens_in;
                v.tokens_out = out.tokens_out;
            }
            Err(e) if e == CANCELLED => v.state = "killed".into(),
            Err(e) => {
                v.state = "failed".into();
                v.error = e;
            }
        }
        v.ended_at = Some(now_secs());
        payload = json!({ "task_id": id, "type": v.state, "state": v.state });
        if v.state == "done" {
            payload["output"] = json!(v.output);
        }
        if v.state == "failed" {
            payload["error"] = json!(v.error);
        }
    }
    emit(payload);
}

fn task_of(id: &str) -> Option<Arc<Mutex<TaskView>>> {
    lock(&TASKS).get(id).cloned()
}

/// 状态查询（前端重挂载恢复 / 事件迟到兜底）
pub fn status(id: &str) -> Option<TaskView> {
    task_of(id).map(|v| lock(&v).clone())
}

/// 取消：杀子进程（会话 id 即任务 id）。终态由执行线程经 CANCELLED 哨兵统一收口；
/// 返回是否确有运行中的子进程被停
pub fn kill(id: &str) -> bool {
    let running = task_of(id).is_some_and(|v| lock(&v).state == "running");
    running && cancel_session(id)
}

/// 产物落盘（AI 写盘通道的终点：前端 DiffView 确认后的专用命令）——沿 research/learning
/// 的确认后落盘语义：唯一化路径 → 自写标记 → 原子写 → 索引。返回库内相对路径。
pub fn save_result(app: &crate::state::App, root: &str, folder: &str, title: &str, content: &str) -> Res<String> {
    let content = content.trim();
    if content.is_empty() {
        return Err("产物内容为空，未落盘".into());
    }
    let title = crate::ai::research::title_from_question(title);
    let folder = if folder.trim().is_empty() { "pages" } else { folder.trim() };
    let rel = format!("{folder}/Agent 产物：{title}.md");
    let full = crate::vault::unique_path(safe_join(Path::new(root), &rel)?);
    let rel = rel_path(Path::new(root), &full);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    Ok(rel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;
    use std::time::Duration;
    use crate::agent_gateway::RUN_TIMEOUT_SECS;

    /// 测试网关：真 spawn `node fake-claude.mjs <mode>`（沿 agent_gateway 测试口径；
    /// node 或夹具不可用时测试自行跳过）
    struct FakeGateway(&'static str);

    fn fake_ready() -> bool {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-claude.mjs");
        script.is_file()
            && std::process::Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
    }

    impl AgentGateway for FakeGateway {
        fn name(&self) -> &'static str {
            "fake"
        }
        fn capabilities(&self) -> GatewayCaps {
            GatewayCaps { streaming: true, cancel: true, cwd_support: true }
        }
        fn detect(&self) -> Result<(), String> {
            Ok(())
        }
        fn execute(&self, ctx: &GatewayCtx, on_step: &mut dyn FnMut(Step)) -> Result<ExecOutcome, String> {
            let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-claude.mjs");
            let args = vec![script.to_string_lossy().into_owned(), self.0.to_string()];
            crate::agent_gateway::run_process("node", &args, &ctx.cwd, &ctx.run_id, &ctx.prompt, ctx.timeout_secs, on_step)
        }
        fn cancel(&self, session_id: &str) -> bool {
            cancel_session(session_id)
        }
    }

    /// 轮询到终态（假脚本亚秒级完成；上限 10s 兜底）
    fn wait_done(id: &str) -> TaskView {
        for _ in 0..100 {
            if let Some(v) = status(id) {
                if v.state != "running" {
                    return v;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("任务 10 秒内未到终态：{id}");
    }

    // ---------- 生命周期：spawn → status → done ----------

    #[test]
    fn spawn_status_and_completion_flow() {
        if !fake_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("agt-ok");
        let view = spawn_hidden(Arc::new(FakeGateway("ok")), cwd, "建一个 hello.md".into(), 60).unwrap();
        assert_eq!(view.state, "running", "spawn 立即返回 running");
        assert!(view.id.starts_with("agt-"), "{}", view.id);
        let done = wait_done(&view.id);
        assert_eq!(done.state, "done");
        assert_eq!(done.output, "fake claude 已完成 hello.md 的创建");
        assert_eq!(done.files.len(), 1);
        assert_eq!(done.tokens_in, 10);
        assert!(done.ended_at.is_some());
        assert!(status(&view.id).is_some(), "终态后仍可查询（KEEP_DONE 内）");
    }

    #[test]
    fn kill_stops_a_running_task() {
        if !fake_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("agt-kill");
        let view = spawn_hidden(Arc::new(FakeGateway("sleep")), cwd, "长跑任务".into(), 120).unwrap();
        // 等子进程登记进会话表再杀（run_process 注册时机）
        for _ in 0..50 {
            if kill(&view.id) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let killed = wait_done(&view.id);
        assert_eq!(killed.state, "killed", "取消路径终态 = killed");
        assert!(!kill(&view.id), "终态任务再杀返回 false");
    }

    #[test]
    fn failure_carries_the_gateway_error() {
        if !fake_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        let cwd = test_dir("agt-fail");
        let view = spawn_hidden(Arc::new(FakeGateway("fail")), cwd, "会失败的任务".into(), 60).unwrap();
        let failed = wait_done(&view.id);
        assert_eq!(failed.state, "failed");
        assert!(failed.error.contains("权限不足"), "{}", failed.error);
    }

    // ---------- 事件 sink：步骤与终态都推 ----------

    #[test]
    fn events_flow_through_the_sink() {
        if !fake_ready() {
            eprintln!("跳过：node 或 fixture 不可用");
            return;
        }
        static GOT: LazyLock<Mutex<Vec<(String, Value)>>> = LazyLock::new(|| Mutex::new(Vec::new()));
        set_event_sink(Arc::new(|event, payload| lock(&GOT).push((event.to_string(), payload))));
        let cwd = test_dir("agt-events");
        let view = spawn_hidden(Arc::new(FakeGateway("ok")), cwd, "事件流任务".into(), 60).unwrap();
        let done = wait_done(&view.id);
        let events = lock(&GOT);
        let mine: Vec<&Value> = events.iter().filter(|(e, p)| e == "agent-task" && p["task_id"] == view.id.as_str()).map(|(_, p)| p).collect();
        assert!(mine.iter().any(|p| p["type"] == "step" && p["step"]["label"] == "Write"), "工具步骤有事件：{mine:?}");
        let finish = mine.iter().find(|p| p["type"] == "done").expect("终态有 done 事件");
        assert_eq!(finish["output"], json!(done.output), "done 事件带产出全文");
    }

    // ---------- 入参校验与产物落盘 ----------

    #[test]
    fn spawn_rejects_empty_task_and_missing_dir() {
        let app = crate::state::App::new();
        assert_eq!(spawn(&app, " wherever ", "", "claude", 600).unwrap_err(), "任务文本为空");
        assert_eq!(spawn(&app, " wherever ", "  ", "claude", 600).unwrap_err(), "任务文本为空", "纯空白任务同样拒绝");
        let absent = std::env::temp_dir().join(format!("agt-missing-{}", std::process::id()));
        let err = spawn(&app, &absent.to_string_lossy(), "t", "claude", RUN_TIMEOUT_SECS).unwrap_err();
        assert!(err.contains("仓库路径不可用"), "{err}");
    }

    #[test]
    fn save_result_writes_via_the_confirmed_channel() {
        let app = crate::state::App::new();
        let root = test_dir("agt-save");
        let rel = save_result(&app, &root.to_string_lossy(), "", "测试 产物！Title", "  # 产出\n正文  ").unwrap();
        assert!(rel.starts_with("pages/Agent 产物："), "{rel}");
        assert!(rel.ends_with(".md"), "{rel}");
        let full = root.join(&rel);
        assert_eq!(std::fs::read_to_string(&full).unwrap(), "# 产出\n正文", "trim 后原子写");
        // 重名唯一化：再存一次不覆盖
        let rel2 = save_result(&app, &root.to_string_lossy(), "pages", "测试 产物！Title", "第二份").unwrap();
        assert_ne!(rel, rel2, "唯一化路径不覆盖既有文件：{rel2}");
        assert_eq!(save_result(&app, &root.to_string_lossy(), "pages", "空产物", "   ").unwrap_err(), "产物内容为空，未落盘");
    }
}
