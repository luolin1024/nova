//! nova-core —— Electron 壳的 Rust core sidecar（阶段 0 切片一 / REBUILD-PLAN §2）。
//!
//! stdin 读 newline-delimited JSON-RPC（`{"id","method","params"}`），分发到现有 lib 命令实现；
//! stdout 回响应行（`{"id","ok","result"|"err"}`）与事件通知行（`{"event","payload"}`）。
//! 复用形态与 nova-mcp 相同：state::App 不附加 Tauri 句柄（headless，与单元测试同形态），
//! 事件经 state::EventSink 桥回 stdout。协议与命令面清单见 dispatch.rs 头注；
//! 日志落 `$NOVA_HOME/logs/`（stdout 只承载协议，一条不占）。

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use app_lib::state::App;
use app_lib::{logging, settings};

#[path = "nova-core/dispatch.rs"]
mod dispatch;

/// stdout 唯一出口：响应与事件共用（并发线程交错按行写，JSON 行互不撕裂）
static OUT: OnceLock<Mutex<std::io::Stdout>> = OnceLock::new();

/// 写一行 JSON 到 stdout 并立即 flush（流式事件不缓冲）
fn write_line(value: &serde_json::Value) {
    let Some(out) = OUT.get() else { return };
    if let Ok(line) = serde_json::to_string(value) {
        if let Ok(mut w) = out.lock() {
            let _ = writeln!(w, "{line}");
            let _ = w.flush();
        }
    }
}

/// 事件通知行：App 的 EventSink（vault-index-done / doc.saved / automation-event 等）
/// 与流式回调（ai-stream / ai-relay）都汇到这里
pub fn notify(event: &str, payload: serde_json::Value) {
    write_line(&serde_json::json!({ "event": event, "payload": payload }));
}

/// 配置目录：环境变量 `NOVA_HOME`，缺省沿 Tauri config_dir 逻辑（settings::config_dir 的
/// 无 NOVA_HOME 分支）——Windows `%APPDATA%\<identifier>`，其余平台 `~/.config/<identifier>`
fn home() -> PathBuf {
    if let Some(home) = std::env::var_os("NOVA_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    let base = match std::env::var_os("APPDATA") {
        Some(appdata) => PathBuf::from(appdata),
        None => match std::env::var_os("HOME") {
            Some(home) => PathBuf::from(home).join(".config"),
            None => std::env::current_dir().unwrap_or_default(),
        },
    };
    base.join("com.jasperluo.app")
}

fn main() {
    let home = home();
    let _ = std::fs::create_dir_all(&home);
    logging::init(&home);
    let _ = OUT.set(Mutex::new(std::io::stdout()));
    // AI 能力的 headless 形态登记（AiRt::current 在无壳句柄时回落到这里）
    app_lib::ai::set_headless_home(home.clone());

    // AppState（B4 同形态）：授权名单从设置的历史名单装载；事件桥接到 stdout。
    // NOVA_CORE_ALLOW_ROOT：壳侧（Electron main）首次打开新库时随 spawn 传入（路径列表，`;` 分隔）
    // ——Tauri 壳的「对话框一次性凭据」在 sidecar 的等价物；open 成功后照常落 settings 历史
    let app = App::new();
    for v in &settings::load_dir(&home).recent_vaults {
        app.grant(v);
    }
    if let Some(allowed) = std::env::var_os("NOVA_CORE_ALLOW_ROOT").filter(|v| !v.is_empty()) {
        for root in allowed.to_string_lossy().split(';').filter(|r| !r.trim().is_empty()) {
            app.grant(root.trim());
        }
    }
    app.set_event_sink(Arc::new(|event, payload| notify(event, payload.clone())));
    // MCP Hub 事件桥（mcp-confirm / mcp-state → stdout 通知行）：写类确认弹窗事件
    // 经壳 EventHub 投给 renderer，应答走 mcp_confirm 方法（与 Tauri 壳同一事件名）
    app_lib::mcp::set_event_sink(Arc::new(|event, payload| notify(event, payload)));
    // Agent 任务事件桥（agent-task → stdout 通知行）：T-76 派活的步骤流与终态
    app_lib::agent_task::set_event_sink(Arc::new(|event, payload| notify(event, payload)));

    let stdin = std::io::stdin();
    let mut line = String::new();
    // 在途请求计数：stdin EOF（客户端收尾）后等在途响应全部落 stdout 再退出，不丢一行回包。
    // 每请求一线程：lib 实现是阻塞式（SQLite / ureq），不占读取循环；App 是 Arc 克隆
    let outstanding = Arc::new((Mutex::new(0usize), Condvar::new()));
    loop {
        line.clear();
        match stdin.lock().read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let text = line.trim().to_string();
        if text.is_empty() {
            continue;
        }
        let (count, _) = &*outstanding;
        *count.lock().unwrap() += 1;
        let app = app.clone();
        let home = home.clone();
        let outstanding = outstanding.clone();
        std::thread::spawn(move || {
            if let Some(response) = dispatch::handle_line(&app, &home, &text) {
                write_line(&response);
            }
            let (count, signal) = &*outstanding;
            *count.lock().unwrap() -= 1;
            signal.notify_one();
        });
    }
    let (count, signal) = &*outstanding;
    let mut pending = count.lock().unwrap();
    while *pending > 0 {
        pending = signal.wait(pending).unwrap();
    }
}
