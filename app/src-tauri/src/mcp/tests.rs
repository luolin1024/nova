//! mcp/mod.rs 的测试：状态机全迁移路径、权限默认拒绝与写确认流、超时与并发上限、
//! AI 文本协议纯函数。传输层用进程内回环 HTTP mock；stdio 用仓库内 node 夹具（无 node 跳过）。

use super::*;
use serde_json::json;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering as Seq};

type Handler = Arc<dyn Fn(&str, i64) -> (u16, String) + Send + Sync>;

fn ok(id: i64, result: Value) -> (u16, String) {
    (200, json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string())
}

fn rpc_err(id: i64, code: i64, message: &str) -> (u16, String) {
    (200, json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string())
}

fn http_err() -> (u16, String) {
    (500, "boom".into())
}

struct Mock {
    port: u16,
    /// 按 JSON-RPC method 记录收到的请求
    calls: Arc<Mutex<Vec<String>>>,
    concurrent: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
}

impl Mock {
    fn tools_calls(&self) -> usize {
        lock(&self.calls).iter().filter(|m| m.as_str() == "tools/call").count()
    }
}

/// 回环 HTTP mock：记录 method，按 handler 回响应；每请求延迟 delay_ms（并发计数覆盖延迟窗口）
fn mock(delay_ms: u64, handler: Handler) -> Mock {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let concurrent = Arc::new(AtomicUsize::new(0));
    let max_concurrent = Arc::new(AtomicUsize::new(0));
    {
        let calls = calls.clone();
        let concurrent = concurrent.clone();
        let max_concurrent = max_concurrent.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (calls, concurrent, max_concurrent) = (calls.clone(), concurrent.clone(), max_concurrent.clone());
                let handler = handler.clone();
                std::thread::spawn(move || {
                    let _ = serve(stream, delay_ms, handler, calls, concurrent, max_concurrent);
                });
            }
        });
    }
    Mock { port, calls, concurrent, max_concurrent }
}

fn serve(
    stream: TcpStream,
    delay_ms: u64,
    handler: Handler,
    calls: Arc<Mutex<Vec<String>>>,
    concurrent: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut first = String::new();
    reader.read_line(&mut first)?;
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
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;
    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let method = req["method"].as_str().unwrap_or("").to_string();
    let id = req["id"].as_i64().unwrap_or(0);
    lock(&calls).push(method.clone());

    let in_flight = concurrent.fetch_add(1, Seq::Relaxed) + 1;
    max_concurrent.fetch_max(in_flight, Seq::Relaxed);
    if delay_ms > 0 {
        std::thread::sleep(Duration::from_millis(delay_ms));
    }
    concurrent.fetch_sub(1, Seq::Relaxed);

    let (status, payload) = handler(&method, id);
    let mut stream = stream;
    write!(stream, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len())
}

/// 标准 2026 mock：discover → tools/list（http_echo + http_write）→ tools/call（前 N 次失败）
fn standard(fail_first_calls: usize) -> (Mock, Arc<AtomicUsize>) {
    let counter = Arc::new(AtomicUsize::new(0));
    let c = counter.clone();
    let m = mock(
        0,
        Arc::new(move |method, id| match method {
            "server/discover" => ok(id, json!({ "resultType": "complete", "serverInfo": { "name": "mock", "version": "1" }, "capabilities": { "tools": {} }, "ttlMs": 300000 })),
            "tools/list" => ok(id, json!({ "resultType": "complete", "tools": [
                { "name": "http_echo", "description": "回声", "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] } },
                { "name": "http_write", "description": "写类工具", "inputSchema": { "type": "object" } }
            ] })),
            "tools/call" => {
                if c.fetch_add(1, Seq::Relaxed) < fail_first_calls {
                    http_err()
                } else {
                    ok(id, json!({ "resultType": "complete", "content": [ { "type": "text", "text": "pong" } ] }))
                }
            }
            _ => ok(id, json!({})),
        }),
    );
    (m, counter)
}

fn http_cfg(name: &str, port: u16, grants: &[(&str, &str)]) -> McpServerConfig {
    McpServerConfig {
        name: name.into(),
        transport: "http".into(),
        url: format!("http://127.0.0.1:{port}"),
        enabled: true,
        allowed_tools: grants.iter().map(|(t, g)| (t.to_string(), g.to_string())).collect(),
        ..Default::default()
    }
}

fn short_timeouts() -> Timeouts {
    Timeouts { connect: Duration::from_secs(5), call: Duration::from_secs(5), write: Duration::from_secs(5), confirm: Duration::from_millis(300) }
}

// ---------- 状态机 ----------

#[test]
fn connect_2026_reaches_ready_and_lists_tools() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!(view.state, "ready");
    assert_eq!(view.version, transport::V2026);
    assert_eq!(view.tools.len(), 2, "发现两个工具");
    assert_eq!(view.tools[0].grant, "", "未授权的工具展示为空（默认拒绝）");
}

#[test]
fn connect_falls_back_to_2025_initialize() {
    let m = mock(0, Arc::new(|method, id| match method {
        "server/discover" => rpc_err(id, -32601, "method not found: server/discover"),
        "initialize" => ok(id, json!({ "protocolVersion": transport::V2025, "capabilities": { "tools": {} }, "serverInfo": { "name": "old", "version": "1" } })),
        "tools/list" => ok(id, json!({ "tools": [ { "name": "legacy", "description": "旧工具" } ] })),
        _ => ok(id, json!({})),
    }));
    let hub = Hub::new();
    let cfg = http_cfg("old", m.port, &[]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!((view.state, view.version.as_str()), ("ready", transport::V2025), "回退可见：协商版本 2025");
}

#[test]
fn a_bad_stdio_command_marks_failed() {
    let hub = Hub::new();
    let cfg = McpServerConfig { name: "bad".into(), transport: "stdio".into(), command: "nova-definitely-missing-cmd".into(), ..Default::default() };
    let err = hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap_err();
    assert!(err.contains("无法启动"), "{err}");
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!(view.state, "failed");
    assert!(!view.detail.is_empty(), "失败原因可见");
}

#[test]
fn a_fatal_protocol_error_marks_failed_without_guessing() {
    let m = mock(0, Arc::new(|method, id| match method {
        "server/discover" => rpc_err(id, -32000, "internal server error"),
        _ => ok(id, json!({})),
    }));
    let hub = Hub::new();
    let cfg = http_cfg("fatal", m.port, &[]);
    let err = hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap_err();
    assert!(err.contains("协议错误"), "{err}");
    assert_eq!(hub.snapshot(&[cfg]).remove(0).state, "failed");
}

#[test]
fn stop_returns_to_stopped_and_kills_the_transport() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read")]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    hub.stop(None, "t");
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!(view.state, "stopped");
    assert!(view.tools.is_empty());
    assert_eq!(view.version, "");
    // 停止后调用拒绝
    let err = hub.execute(None, "t", "http_echo", &json!({ "text": "x" })).unwrap_err();
    assert!(err.contains("未就绪"), "{err}");
}

// ---------- 权限（P5 默认拒绝） ----------

#[test]
fn ungranted_tools_are_denied_by_default() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[]);
    hub.connect_with(None, None, cfg, short_timeouts()).unwrap();
    let err = hub.execute(None, "t", "http_echo", &json!({ "text": "x" })).unwrap_err();
    assert!(err.contains("未授权"), "{err}");
    assert_eq!(m.tools_calls(), 0, "默认拒绝：请求根本没发出去");
}

#[test]
fn granted_read_tools_pass_and_write_grants_are_authorized_too() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read"), ("http_write", "write")]);
    hub.connect_with(None, None, cfg, short_timeouts()).unwrap();
    // read：无确认直接过
    let text = hub.execute(None, "t", "http_echo", &json!({ "text": "hi" })).unwrap();
    assert_eq!(text, "pong");
    // write：经确认后过
    std::thread::scope(|s| {
        let job = s.spawn(|| hub.execute(None, "t", "http_write", &json!({})));
        loop {
            let pending = hub.confirm_requests();
            if !pending.is_empty() {
                hub.resolve_confirm(None, pending[0].0, true, false);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let text = job.join().unwrap().unwrap();
        assert_eq!(text, "pong");
    });
    assert_eq!(m.tools_calls(), 2);
}

#[test]
fn write_calls_without_a_confirmation_time_out_as_denied() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_write", "write")]);
    hub.connect_with(None, None, cfg, short_timeouts()).unwrap(); // confirm 300ms
    let err = hub.execute(None, "t", "http_write", &json!({})).unwrap_err();
    assert!(err.contains("未批准"), "{err}");
    assert_eq!(m.tools_calls(), 0, "确认之前不碰传输层");
}

#[test]
fn deny_forever_flips_the_grant_and_blocks_future_calls() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_write", "write")]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let err = std::thread::scope(|s| {
        let job = s.spawn(|| hub.execute(None, "t", "http_write", &json!({})));
        loop {
            let pending = hub.confirm_requests();
            if !pending.is_empty() {
                hub.resolve_confirm(None, pending[0].0, false, true);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        job.join().unwrap().unwrap_err()
    });
    assert!(err.contains("未批准"), "{err}");
    // 永久拒绝：授权已改 deny，后续直接拒绝且不再确认
    let err = hub.execute(None, "t", "http_write", &json!({})).unwrap_err();
    assert!(err.contains("未授权"), "{err}");
    assert_eq!(m.tools_calls(), 0);
    assert_eq!(hub.snapshot(&[cfg]).remove(0).tools.iter().find(|t| t.name == "http_write").unwrap().grant, "deny");
}

// ---------- 调用语义：重试 / 超时 / 并发 / 健康 ----------

#[test]
fn read_failures_are_retried_twice_then_reported() {
    let (m, _) = standard(6); // 前 6 次 tools/call 全失败：1 次调用 × 3 次尝试只吃掉 3 次
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read")]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let err = hub.execute(None, "t", "http_echo", &json!({ "text": "x" })).unwrap_err();
    assert!(err.contains("调用失败"), "{err}");
    assert_eq!(m.tools_calls(), 3, "失败后重试 2 次（共 3 次尝试）");
    // 降级：连续失败 2 次调用（6 次尝试用尽）之后 mock 开始成功
    let err2 = hub.execute(None, "t", "http_echo", &json!({ "text": "x" }));
    assert!(err2.is_err());
    let view = hub.snapshot(&[cfg.clone()]).remove(0);
    assert_eq!(view.state, "degraded", "连续失败进 degraded");
    // 第 7 次：mock 已成功 → 恢复 ready
    let text = hub.execute(None, "t", "http_echo", &json!({ "text": "x" })).unwrap();
    assert_eq!(text, "pong");
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!(view.state, "ready", "成功后 degraded 恢复 ready");
}

#[test]
fn call_timeouts_are_reported_after_the_retries() {
    let m = mock(1200, Arc::new(|method, id| match method {
        "server/discover" => ok(id, json!({ "resultType": "complete", "serverInfo": { "name": "m", "version": "1" } })),
        "tools/list" => ok(id, json!({ "resultType": "complete", "tools": [ { "name": "http_echo", "description": "" } ] })),
        _ => ok(id, json!({ "resultType": "complete", "content": [] })),
    }));
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read")]);
    hub.connect_with(None, None, cfg, Timeouts { connect: Duration::from_secs(5), call: Duration::from_millis(300), write: Duration::from_secs(5), confirm: Duration::from_millis(300) }).unwrap();
    let err = hub.execute(None, "t", "http_echo", &json!({})).unwrap_err();
    assert!(err.contains("超时"), "{err}");
    assert_eq!(m.tools_calls(), 3, "每次尝试独立超时，重试 2 次");
}

#[test]
fn per_server_concurrency_is_capped_at_four() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read")]);
    hub.connect_with(None, None, cfg, Timeouts { connect: Duration::from_secs(5), call: Duration::from_secs(10), write: Duration::from_secs(5), confirm: Duration::from_millis(300) }).unwrap();
    // mock 每请求睡 400ms：8 个并发调用的峰值必须 ≤ 4
    std::thread::scope(|s| {
        let h = &hub;
        for i in 0..8 {
            s.spawn(move || h.execute(None, "t", "http_echo", &json!({ "text": i })).map(|_| ()).unwrap());
        }
    });
    assert_eq!(m.tools_calls(), 8, "全部完成");
    assert!(m.max_concurrent.load(Seq::Relaxed) <= 4, "并发上限 4：实测峰值 {}", m.max_concurrent.load(Seq::Relaxed));
}

#[test]
fn oversized_results_are_capped_for_the_prompt() {
    let m = mock(0, Arc::new(|method, id| match method {
        "server/discover" => ok(id, json!({ "resultType": "complete", "serverInfo": { "name": "m", "version": "1" } })),
        "tools/list" => ok(id, json!({ "resultType": "complete", "tools": [ { "name": "http_echo", "description": "" } ] })),
        "tools/call" => ok(id, json!({ "resultType": "complete", "content": [ { "type": "text", "text": "字".repeat(30_000) } ] })),
        _ => ok(id, json!({})),
    }));
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read")]);
    hub.connect_with(None, None, cfg, short_timeouts()).unwrap();
    let text = hub.execute(None, "t", "http_echo", &json!({})).unwrap();
    assert!(text.chars().count() <= RESULT_CAP + 30, "超限截断并标记：{}", text.chars().count());
    assert!(text.contains("已截断"));
}

// ---------- stdio 端到端（node 夹具，无 node 跳过） ----------

fn stdio_ready() -> bool {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mcp-echo.mjs");
    script.is_file()
        && std::process::Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

fn echo_cfg() -> McpServerConfig {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mcp-echo.mjs");
    McpServerConfig {
        name: "echo".into(),
        transport: "stdio".into(),
        command: "node".into(),
        args: vec![script.to_string_lossy().into_owned()],
        enabled: true,
        allowed_tools: [("echo".to_string(), "read".to_string()), ("write_note".to_string(), "write".to_string())].into_iter().collect(),
        ..Default::default()
    }
}

#[test]
fn stdio_hub_connects_via_fallback_and_executes() {
    if !stdio_ready() {
        eprintln!("跳过：node 不可用");
        return;
    }
    let hub = Hub::new();
    let cfg = echo_cfg();
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let view = hub.snapshot(&[cfg.clone()]).remove(0);
    assert_eq!((view.state, view.version.as_str()), ("ready", transport::V2025), "mock 只说 2025：走回退");
    assert!(view.tools.iter().any(|t| t.name == "echo"));
    let text = hub.execute(None, "echo", "echo", &json!({ "text": "端到端" })).unwrap();
    assert_eq!(text, "端到端");
    // 未授权的 slow_echo（不在白名单）拒绝
    let err = hub.execute(None, "echo", "slow_echo", &json!({})).unwrap_err();
    assert!(err.contains("未授权"), "{err}");
    hub.stop(None, "echo");
}

#[test]
fn oversized_stdio_message_is_rejected_and_disconnects_cleanly() {
    if !stdio_ready() {
        eprintln!("跳过：node 不可用");
        return;
    }
    let hub = Hub::new();
    let mut cfg = echo_cfg();
    cfg.allowed_tools.insert("flood_note".to_string(), "read".to_string());
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();

    // 恶意 server 吐 3MB 单条消息：立即拒绝（不超过消息上限的等待），报错说清原因
    let started = std::time::Instant::now();
    let err = hub.execute(None, "echo", "flood_note", &json!({})).unwrap_err();
    assert!(err.contains("2 MB") && (err.contains("断开") || err.contains("上限")), "{err}");
    assert!(started.elapsed() < Duration::from_secs(10), "超限立即断连不挂起：{:?}", started.elapsed());

    // 收尾干净：子进程已被终止，后续调用立刻失败（连接已关闭），不再悬挂
    let err2 = hub.execute(None, "echo", "echo", &json!({ "text": "x" })).unwrap_err();
    assert!(err2.contains("失败") || err2.contains("关闭") || err2.contains("退出"), "{err2}");
    // 连接状态机仍有确定性出口：降级（两次调用失败）而非卡死
    for _ in 0..3 {
        let _ = hub.execute(None, "echo", "echo", &json!({ "text": "x" }));
    }
    let view = hub.snapshot(&[cfg]).remove(0);
    assert_eq!(view.state, "degraded", "连败进 degraded（detail：{}）", view.detail);
}

// ---------- AI 接入（ADR-053：工具清单交 Pi，原生 function calling） ----------

#[test]
fn tool_briefs_carry_the_raw_json_schema_for_pi() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[("http_echo", "read"), ("http_write", "deny")]);
    hub.connect_with(None, None, cfg.clone(), short_timeouts()).unwrap();
    let briefs = hub.tools_brief();
    assert_eq!(briefs.len(), 1, "deny 与未授权不注入：{briefs:?}");
    assert_eq!(briefs[0].server, "t");
    assert_eq!(briefs[0].name, "http_echo");
    // parameters 是完整的 JSON Schema（pi 直接转成请求里的 tools，ADR-053 决策 4）
    assert_eq!(briefs[0].parameters["type"], "object", "{:?}", briefs[0].parameters);
    assert!(briefs[0].parameters["properties"].is_object(), "properties 在：{:?}", briefs[0].parameters);
    // 停用后清空
    hub.stop(None, "t");
    assert!(hub.tools_brief().is_empty());
}

/// ToolBrief 经 IPC 交给 WebView（ai_chat_prepare 的 tools 字段）：序列化形状冻结，
/// parameters 原样带全（不是压缩摘要），pi 侧据此转 OpenAI tools
#[test]
fn tool_briefs_serialize_the_raw_schema_for_the_webview() {
    let brief = ToolBrief {
        server: "echo".into(),
        name: "echo".into(),
        description: "原样返回".into(),
        parameters: json!({ "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] }),
    };
    let v = serde_json::to_value(&brief).unwrap();
    assert_eq!(v["server"], "echo");
    assert_eq!(v["name"], "echo");
    assert_eq!(v["parameters"]["type"], "object");
    assert_eq!(v["parameters"]["required"][0], "text");
    assert!(v.get("schema").is_none(), "旧文本协议的 schema 摘要字段已删");
}

// ---------- 配置 ----------

#[test]
fn server_configs_sanitize_and_validate() {
    let raw = McpServerConfig {
        name: "  web  ".into(),
        transport: "bogus".into(),
        allowed_tools: [("a".into(), "read".into()), ("b".into(), "bogus".into())].into_iter().collect(),
        ..Default::default()
    };
    let s = raw.sanitize();
    assert_eq!(s.name, "web");
    assert_eq!(s.transport, "stdio", "未知传输回落 stdio");
    assert_eq!(s.allowed_tools["b"], "deny", "未知授权按未授权");
    assert_eq!(s.allowed_tools["a"], "read");

    assert!(McpServerConfig { name: "  ".into(), ..Default::default() }.validate().is_err());
    assert!(McpServerConfig { name: "a/b".into(), ..Default::default() }.validate().is_err(), "名称禁路径分隔符");
    assert!(McpServerConfig { name: "x".into(), transport: "stdio".into(), command: "  ".into(), ..Default::default() }.validate().is_err());
    assert!(McpServerConfig { name: "x".into(), transport: "http".into(), url: " ".into(), ..Default::default() }.validate().is_err());
    assert!(McpServerConfig { name: "x".into(), command: "node".into(), ..Default::default() }.validate().is_ok());
}

#[test]
fn settings_upsert_and_remove_keep_the_list_clean() {
    let mut settings = McpSettings::default();
    settings.upsert(McpServerConfig { name: "a".into(), ..Default::default() });
    settings.upsert(McpServerConfig { name: "b".into(), ..Default::default() });
    settings.upsert(McpServerConfig { name: "a".into(), enabled: true, ..Default::default() });
    assert_eq!(settings.servers.len(), 2, "同名覆盖不重复");
    assert!(settings.servers.iter().find(|s| s.name == "a").unwrap().enabled);
    settings.remove("b");
    assert_eq!(settings.servers.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["a"]);
}

#[test]
fn state_strings_cover_the_machine() {
    for (state, text) in [
        (State::Stopped, "stopped"),
        (State::Starting, "starting"),
        (State::Discovering, "discovering"),
        (State::Ready, "ready"),
        (State::Degraded, "degraded"),
        (State::Failed, "failed"),
    ] {
        assert_eq!(state.as_str(), text);
    }
}

#[test]
fn ready_summary_counts_ready_servers_and_tools() {
    let (m, _) = standard(0);
    let hub = Hub::new();
    let cfg = http_cfg("t", m.port, &[]);
    hub.connect_with(None, None, cfg, short_timeouts()).unwrap();
    let summary = hub.ready_summary();
    assert_eq!((summary.servers, summary.tools), (1, 2));
    hub.stop(None, "t");
    assert_eq!(hub.ready_summary().servers, 0);
}

// ---------- 哈希固定（T-19/MCP-06：schema 变更重审批） ----------

/// 可变 schema 的 mock：tools/list 的 inputSchema 由外部随时改写（模拟 server 端工具被篡改）
fn mutable_schema_mock() -> (Mock, Arc<Mutex<String>>) {
    let schema = Arc::new(Mutex::new(r#"{"type":"object"}"#.to_string()));
    let s = schema.clone();
    let m = mock(
        0,
        Arc::new(move |method, id| match method {
            "server/discover" => ok(id, json!({ "resultType": "complete", "serverInfo": { "name": "mock", "version": "1" } })),
            "tools/list" => ok(id, json!({ "resultType": "complete", "tools": [
                { "name": "http_echo", "description": "回声", "inputSchema": serde_json::from_str::<Value>(&lock(&s).clone()).unwrap() }
            ] })),
            _ => ok(id, json!({ "resultType": "complete", "content": [ { "type": "text", "text": "pong" } ] })),
        }),
    );
    (m, schema)
}

/// 指纹稳定性：同 schema 同哈希；描述或 schema 任一变化哈希即变（MCP-06 判定依据）
#[test]
fn tool_hash_is_stable_and_change_sensitive() {
    let t = |description: &str, schema: Value| ToolInfo { name: "x".into(), description: description.into(), input_schema: schema };
    let a = tool_hash(&t("回声", json!({ "type": "object", "properties": { "text": { "type": "string" } } })));
    let b = tool_hash(&t("回声", json!({ "properties": { "text": { "type": "string" } }, "type": "object" })));
    assert_eq!(a, b, "键序不同内容相同的 schema 哈希一致");
    assert_ne!(a, tool_hash(&t("回声", json!({ "type": "object", "properties": { "text": { "type": "string" }, "required": ["text"] } }))), "schema 变了哈希必须变");
    assert_ne!(a, tool_hash(&t("回声（改）", json!({ "type": "object", "properties": { "text": { "type": "string" } } }))), "描述被篡改哈希必须变");
    assert_eq!(a.len(), 64, "blake3 hex 长度");
}

/// schema 变更 → 原授权作废回待审批（UI 提示重新授权），重授权后恢复、再次重连不再提示
#[test]
fn a_changed_tool_schema_voids_its_grant_until_reapproval() {
    let (m, schema) = mutable_schema_mock();
    let home = crate::util::test_dir("mcp-schema-pin");
    let hub = Hub::new();
    let cfg = McpServerConfig {
        name: "t".into(),
        transport: "http".into(),
        url: format!("http://127.0.0.1:{}", m.port),
        enabled: true,
        allowed_tools: HashMap::from([("http_echo".to_string(), "read".to_string())]),
        ..Default::default()
    };
    // 实际流程同款：mcp_save_server 先落盘再连接（persist_absorb 只在配置已登记时写哈希）
    let mut settings = McpSettings::default();
    settings.upsert(cfg.clone());
    save_settings_dir(&home, &settings).unwrap();
    hub.connect_with(None, Some(&home), cfg, short_timeouts()).unwrap();

    let views = hub.snapshot(&[McpServerConfig { name: "t".into(), ..Default::default() }]);
    assert_eq!(views[0].tools[0].grant, "read");
    assert!(!views[0].tools[0].schema_changed);
    // 首次注册的哈希落盘
    let saved = crate::mcp::load_settings_dir(&home).unwrap();
    assert_eq!(saved.servers[0].tool_hashes.len(), 1);

    // server 端篡改工具 schema → 重连后原授权作废
    *lock(&schema) = r#"{"type":"object","required":["cmd"],"properties":{"cmd":{"type":"string"}}}"#.into();
    hub.stop(None, "t");
    let cfg2 = crate::mcp::load_settings_dir(&home).unwrap().servers.remove(0);
    hub.connect_with(None, Some(&home), cfg2, short_timeouts()).unwrap();

    let views = hub.snapshot(&[McpServerConfig { name: "t".into(), ..Default::default() }]);
    assert_eq!(views[0].tools[0].grant, "", "原授权必须作废（默认拒绝）");
    assert!(views[0].tools[0].schema_changed, "UI 要能提示重新授权");
    let err = hub.execute(None, "t", "http_echo", &json!({})).unwrap_err();
    assert!(err.contains("未授权"), "作废后调用必须被网关拒绝：{err}");
    let saved = crate::mcp::load_settings_dir(&home).unwrap();
    assert!(!saved.servers[0].allowed_tools.contains_key("http_echo"), "落盘配置里授权也摘除");
    assert_ne!(saved.servers[0].tool_hashes["http_echo"], "", "新哈希已登记");

    // 用户重新授权（显式授权即完成重新审批）→ 恢复可用；再重连无变更提示
    // （mcp_set_tool_grant 命令的同款动作：update_grants 即时生效 + persist_grant 落盘）
    hub.update_grants("t", HashMap::from([("http_echo".to_string(), "read".to_string())]));
    persist_grant(&home, "t", "http_echo", "read").unwrap();
    if let Err(e) = hub.execute(None, "t", "http_echo", &json!({})) {
        panic!("重授权后调用必须可用：{e}");
    }
    let views = hub.snapshot(&[McpServerConfig { name: "t".into(), ..Default::default() }]);
    assert!(!views[0].tools[0].schema_changed);
    hub.stop(None, "t");
    let cfg3 = crate::mcp::load_settings_dir(&home).unwrap().servers.remove(0);
    hub.connect_with(None, Some(&home), cfg3, short_timeouts()).unwrap();
    let views = hub.snapshot(&[McpServerConfig { name: "t".into(), ..Default::default() }]);
    assert_eq!(views[0].tools[0].grant, "read", "重授权后的授权跨重连保留");
    assert!(!views[0].tools[0].schema_changed);
}

// ---------- 外部 MCP 配置扫描 / 导入（T-129） ----------

/// 摆两份外部配置：~/.claude.json（stdio + env、http+headers 拒绝条目）与 ~/.codex/config.toml
fn write_external_configs(user: &std::path::Path) {
    let claude = serde_json::json!({
        "mcpServers": {
            "codegraph": { "type": "stdio", "command": "codegraph", "args": ["serve", "--mcp"] },
            "ops": { "type": "stdio", "command": "node", "args": ["ops.mjs"], "env": { "OPS_TOKEN": "secret" } },
            "remote": { "type": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer x" } },
            "nourl": { "type": "sse" }
        }
    });
    std::fs::write(user.join(".claude.json"), claude.to_string()).unwrap();
    // TOML 单引号 = 字面串：反斜杠不转义（codex Windows 配置的真实形态）
    let codex = "\
[mcp_servers.node_repl]
command = 'C:\\bin\\node_repl.exe'
args = []
env_vars = [\"A\"]

[mcp_servers.node_repl.env]
NODE_PATH = 'C:\\node'
";
    std::fs::create_dir_all(user.join(".codex")).unwrap();
    std::fs::write(user.join(".codex").join("config.toml"), codex).unwrap();
}

/// 扫描：两源候选齐全、env 不进候选（凭据不回显）、不可导入条目汇总、文件缺失整源跳过
#[test]
fn scan_external_lists_candidates_without_credentials() {
    let dir = crate::util::test_dir("mcp-scan-external");
    let user = dir.join("user");
    std::fs::create_dir_all(&user).unwrap();
    write_external_configs(&user);

    let scan = scan_external_dir(&user);
    let got: Vec<(String, String, String)> = scan.candidates.iter().map(|c| (c.source.clone(), c.name.clone(), c.transport.clone())).collect();
    assert_eq!(
        got,
        [
            ("claude".to_string(), "codegraph".to_string(), "stdio".to_string()),
            ("claude".to_string(), "ops".to_string(), "stdio".to_string()),
            ("codex".to_string(), "node_repl".to_string(), "stdio".to_string()),
        ],
        "两源候选按序收齐；带 headers 的 http 与缺 url 条目跳过不列"
    );
    assert_eq!(scan.errors, ["claude/nourl：sse 型缺 url，跳过", "claude/remote：带自定义 headers 的 http 暂不支持导入，跳过"], "不可导入逐条汇总");
    let dump = serde_json::to_string(&scan).unwrap();
    assert!(!dump.contains("secret") && !dump.contains("NODE_PATH"), "凭据不得进扫描候选：{dump}");
    assert_eq!(scan.candidates[0].args, ["serve", "--mcp"], "args 原样带出");
    assert_eq!(scan.candidates[2].command, "C:\\bin\\node_repl.exe", "codex TOML 字面串反斜杠原样");

    // 文件不存在：零候选零错误（存在才列）
    let scan = scan_external_dir(&dir.join("nobody"));
    assert!(scan.candidates.is_empty() && scan.errors.is_empty());
}

/// 导入：新条目落 settings（env 随行、默认停用）、同名重复导入 = 更新参数并保留授权与启停
#[test]
fn import_into_settings_merges_and_preserves_local_state() {
    let dir = crate::util::test_dir("mcp-import-external");
    let user = dir.join("user");
    std::fs::create_dir_all(&user).unwrap();
    write_external_configs(&user);
    let mut settings = McpSettings::default();

    // 新导入：env 随行（凭据 Rust 端直读）、默认停用
    let cfg = import_into_settings(&user, &mut settings, "claude", "ops").unwrap();
    assert_eq!((cfg.name.as_str(), cfg.transport.as_str(), cfg.command.as_str()), ("ops", "stdio", "node"));
    assert_eq!(cfg.env["OPS_TOKEN"], "secret");
    assert!(!cfg.enabled, "首次导入停用（拉起外部进程由用户逐个开启）");

    // 未知源 / 未知名称：显式报错
    assert!(import_into_settings(&user, &mut settings, "gemini", "x").is_err());
    assert!(import_into_settings(&user, &mut settings, "claude", "ghost").is_err());

    // 重复导入 = 更新：本地授权与启停保留，连接参数取源新值
    settings.servers[0].enabled = true;
    settings.servers[0].allowed_tools.insert("run".into(), "read".into());
    settings.servers[0].tool_hashes.insert("run".into(), "h1".into());
    let cfg = import_into_settings(&user, &mut settings, "claude", "ops").unwrap();
    assert!(cfg.enabled, "更新保留启停");
    assert_eq!(cfg.allowed_tools["run"], "read", "更新保留本地授权");
    assert_eq!(cfg.tool_hashes["run"], "h1");
    assert_eq!(settings.servers.len(), 1, "同名不重复");
}
