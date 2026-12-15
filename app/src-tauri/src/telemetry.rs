//! 遥测发送通道（docs/product-architecture/18 §12、docs/埋点规范(已迁私).md §3/§4 冻结事件表）。
//! WebView 只计数与组装事件；发送在 Rust 侧完成：按事件表校验事件名、字段名与取值
//! （表外字段直接丢，取值不合规整条丢弃），独立检查同意状态，端点编译期写死（为空 = 整体 no-op）。
//! 失败丢弃不重试、无本地队列（03 §2：本地积压会成为侧信道）；IPC 不经 CSP，
//! 不为此放开 connect-src（B4 底线不动）。
//!
//! IPC 参数名（installId/ts/event/payload）与前端 telemetry.ts 的
//! invoke 实参逐字对应（Tauri 做 camelCase↔snake_case 转换），两端改名必须同改——
//! 不一致会报缺参数并被前端的 catch 静默吞掉。

use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};

/// 编译期写死的上报端点；发布工程经 `NOVA_TELEMETRY_ENDPOINT` 注入，
/// 缺省为空 = 整体 no-op；非空时必须是 https://（明文端点一律按 no-op 处理）。
const ENDPOINT: &str = match option_env!("NOVA_TELEMETRY_ENDPOINT") {
    Some(v) => v,
    None => "",
};

/// crash 上传端点（MemCrashDiag 上报缺口 C8）：编译期经 `NOVA_CRASH_ENDPOINT` 注入
/// （部署指向 server 的 `/v1/telemetry/crash`），缺省为空 = 上传整体 no-op（本地明细照记）；
/// 非 https 按 no-op 处理，与 ENDPOINT 同一纪律。
const CRASH_ENDPOINT: &str = match option_env!("NOVA_CRASH_ENDPOINT") {
    Some(v) => v,
    None => "",
};

/// 同意状态：JS 在启动（读存量）与每次变更时同步过来。缺省 false——fail-closed，
/// 崩溃后未及同步就重启期间的一切事件都丢弃。
static ENABLED: AtomicBool = AtomicBool::new(false);

/// install_id（UUID）：JS 在 announce 同意状态时一并同步过来，Rust 侧自发的 crash 事件组信封用。
/// 缺省 None——未同步就发生的 crash 不上传（fail-closed）。
static INSTALL_ID: Mutex<Option<String>> = Mutex::new(None);

// ---------- 信封常量（彻底封死文本通道：schema_ver / app_ver / os 不再经 IPC 传入） ----------

const SCHEMA_VER: u8 = 1;

/// 版本号取 Cargo.toml（与前端 package.json 同步发布），编译期定死
const APP_VER: &str = env!("CARGO_PKG_VERSION");

/// 编译期平台家族；18 §12 允许采集「平台」，不细到版本号
#[cfg(target_os = "windows")]
const OS: &str = "windows";
#[cfg(target_os = "macos")]
const OS: &str = "macos";
#[cfg(target_os = "linux")]
const OS: &str = "linux";
#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
const OS: &str = "unknown";

// ---------- 取值规则（03 §3/§4 冻结枚举与区间；堵「字段名合规但值夹带文本」的外带通道） ----------

/// 单字段取值规则。值不合规 = 整条事件丢弃，不是丢字段。
enum Rule {
    /// 枚举，只能取规定值
    Pick(&'static [&'static str]),
    /// 闭区间非负整数（JSON 数字必须为整数值）
    Range(u8, u8),
    /// UUIDv4（版本位 4、变体位 8/9/a/b）
    Uuid,
    /// 信封时间戳 YYYY-MM-DDTHH:MM:00Z（分钟精度，秒恒 00）
    TsMinute,
    /// 版本号 \d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?
    Semver,
    /// ISO 周 YYYY-Www
    Week,
}

const OS_VALUES: &[&str] = &["windows", "macos", "linux", "unknown"];
const OUTCOME_VALUES: &[&str] = &["granted", "denied"];
const ORIGIN_VALUES: &[&str] = &["opened_existing", "created_new", "sample_library"];
const COHORT_VALUES: &[&str] = &["existing_new", "created_new", "sample"];
const AI_MODE_VALUES: &[&str] = &["none", "local", "byok", "hosted"];
// ---- M1b 的 AI 事件（03 §4 V2/V3）：provider 只有 local/byok（hosted 是平台密钥，M4+ 才有）；
// 模型族是从模型名本地归出的粗枚举，模型名原文不出网；查询词 / 正文 / 文件名照旧零采集
const AI_PROVIDER_VALUES: &[&str] = &["local", "byok"];
const AI_FAMILY_VALUES: &[&str] = &["qwen", "deepseek", "llama", "gpt", "claude", "other"];
const AI_KIND_VALUES: &[&str] = &["chat", "write"];
const AI_OK_ERR: &[&str] = &["ok", "err"];
const AI_DECISION_VALUES: &[&str] = &["applied_all", "applied_partial", "rejected"];
/// `ai_config_test` 的 err_code（V2 漏斗：连接失败/超时归 conn、鉴权失败 auth；与 `AiError::code` 一致）
const AI_TEST_RESULTS: &[&str] = &["ok", "conn", "auth", "model", "server", "blocked"];

// ---- crash 事件（MemCrashDiag 上报缺口 C7）：只出归一化枚举，零自由文本（18 §12）----
const CRASH_KIND_VALUES: &[&str] = &["rust_panic", "js_error", "exit"];
const CRASH_CODE_VALUES: &[&str] = &["panic", "error", "rejection", "user_exit", "code_exit"];

/// 事件表（18 §12.1：新增字段/新取值默认拒绝）。事件名 → 允许字段及取值规则。
/// 表内字段缺席合法（无库时 weekly_rollup 不带 origin_cohort、first_index=0 不带耗时桶）；
/// 表外字段直接丢；字段值不合规 = 整条丢弃。
/// `consent_outcome` 是同意记录本身（D-5），不受同意门约束、每安装至多一条（条数由 JS 端 consent_sent 保证）。
const EVENT_FIELDS: &[(&str, &[(&str, Rule)])] = &[
    ("consent_outcome", &[("outcome", Rule::Pick(OUTCOME_VALUES))]),
    (
        "app_started",
        &[
            ("library_size_bucket", Rule::Range(0, 5)),
            ("cold_start_ms_bucket", Rule::Range(0, 5)),
        ],
    ),
    (
        "first_library_setup",
        &[
            ("origin", Rule::Pick(ORIGIN_VALUES)),
            ("library_size_bucket", Rule::Range(0, 5)),
        ],
    ),
    (
        "first_index",
        &[
            ("first_index_done", Rule::Range(0, 1)),
            ("first_index_ms_bucket", Rule::Range(0, 5)),
        ],
    ),
    (
        "weekly_rollup",
        &[
            ("week_iso", Rule::Week),
            ("days_active", Rule::Range(0, 7)),
            ("closed_loop_days", Rule::Range(0, 7)),
            ("wako", Rule::Range(0, 1)),
            ("edits_bucket", Rule::Range(0, 5)),
            ("link_creates_bucket", Rule::Range(0, 5)),
            ("ai_active_days", Rule::Range(0, 7)),
            ("ai_jumps_bucket", Rule::Range(0, 5)),
            ("ai_diff_applied_bucket", Rule::Range(0, 5)),
            ("library_size_bucket", Rule::Range(0, 5)),
            ("origin_cohort", Rule::Pick(COHORT_VALUES)),
            ("ai_mode", Rule::Pick(AI_MODE_VALUES)),
            ("sync_active", Rule::Range(0, 1)),
        ],
    ),
    // ---- M1b（03 §4 V2/V3，字段缺席合法：如无状态时 ai_request 可以不带 provider / 模型族） ----
    (
        "ai_request",
        &[
            ("kind", Rule::Pick(AI_KIND_VALUES)),
            ("outcome", Rule::Pick(AI_OK_ERR)),
            ("provider", Rule::Pick(AI_PROVIDER_VALUES)),
            ("model_family", Rule::Pick(AI_FAMILY_VALUES)),
            ("duration_bucket", Rule::Range(0, 5)),
        ],
    ),
    ("ai_first_answer", &[("provider", Rule::Pick(AI_PROVIDER_VALUES))]),
    (
        "ai_citation_jump",
        &[("jumps_bucket", Rule::Range(0, 5)), ("open_ms_bucket", Rule::Range(0, 5))],
    ),
    (
        "ai_diff_decision",
        &[("decision", Rule::Pick(AI_DECISION_VALUES)), ("blocks_bucket", Rule::Range(0, 5))],
    ),
    ("ai_post_edit", &[("value", Rule::Range(0, 1))]),
    // V2 漏斗前三步（03 §4）：设置页 AI 分组的打开 / 保存 / 测试连接
    ("ai_config_opened", &[]),
    ("ai_config_saved", &[("provider", Rule::Pick(AI_PROVIDER_VALUES))]),
    ("ai_config_test", &[("result", Rule::Pick(AI_TEST_RESULTS))]),
    // ---- 崩溃（MemCrashDiag 上报缺口）：只出归一化枚举，零自由文本（18 §12）----
    ("crash", &[("kind", Rule::Pick(CRASH_KIND_VALUES)), ("code", Rule::Pick(CRASH_CODE_VALUES))]),
];

fn value_ok(rule: &Rule, v: &Value) -> bool {
    match rule {
        Rule::Pick(list) => v.as_str().is_some_and(|s| list.contains(&s)),
        Rule::Range(lo, hi) => v.as_u64().is_some_and(|n| (*lo as u64..=*hi as u64).contains(&n)),
        Rule::Uuid => v.as_str().is_some_and(|s| {
            let b = s.as_bytes();
            b.len() == 36
                && b.iter().enumerate().all(|(i, c)| match i {
                    8 | 13 | 18 | 23 => *c == b'-',
                    14 => *c == b'4',
                    19 => matches!(*c, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
                    _ => c.is_ascii_hexdigit(),
                })
        }),
        Rule::TsMinute => v.as_str().is_some_and(|s| {
            let b = s.as_bytes();
            b.len() == 20
                && b[4] == b'-'
                && b[7] == b'-'
                && b[10] == b'T'
                && b[13] == b':'
                && b[16] == b':'
                && b[19] == b'Z'
                && b[..4].iter().all(|c| c.is_ascii_digit())
                && b[5..7].iter().all(|c| c.is_ascii_digit())
                && b[8..10].iter().all(|c| c.is_ascii_digit())
                && b[11..13].iter().all(|c| c.is_ascii_digit())
                && b[14..16].iter().all(|c| c.is_ascii_digit())
                && &b[17..19] == b"00"
        }),
        Rule::Semver => v.as_str().is_some_and(|s| {
            let (core, rest) = match s.split_once(['-', '+']) {
                Some((c, r)) => (c, Some(r)),
                None => (s, None),
            };
            let core_ok = core.split('.').count() == 3
                && core.split('.').all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()));
            core_ok
                && rest.is_none_or(|r| {
                    !r.is_empty() && r.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'-')
                })
        }),
        Rule::Week => v.as_str().is_some_and(|s| {
            let b = s.as_bytes();
            b.len() == 8
                && b[4] == b'-'
                && b[5] == b'W'
                && b[..4].iter().all(|c| c.is_ascii_digit())
                && b[6..8].iter().all(|c| c.is_ascii_digit())
        }),
    }
}

/// HTTP 客户端：端点为空或非 https（缺省构建为空）时不构造，整体 no-op。
static CLIENT: LazyLock<Option<ureq::Agent>> = LazyLock::new(|| {
    (ENDPOINT.starts_with("https://")).then(|| {
        ureq::AgentBuilder::new()
            .timeout(std::time::Duration::from_secs(10))
            .redirects(0) // 端点不得被重定向改写
            .build()
    })
});

/// JS 同步同意开关与 install_id：boot 读存量、decide / setEnabled 变更时各调一次。
/// install_id 是 Rust 侧自发 crash 事件组信封的来源（缺省不同步就不上传，fail-closed）。
#[tauri::command]
pub fn telemetry_set_enabled(enabled: bool, install_id: Option<String>) {
    ENABLED.store(enabled, Ordering::Relaxed);
    if let Ok(mut slot) = INSTALL_ID.lock() {
        *slot = install_id.filter(|s| value_ok(&Rule::Uuid, &Value::String(s.clone().into())));
    }
}

/// 同意门查询（crash.rs 上传双门之一）；fail-closed
pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// crash 信封 ts：分钟精度（与 JS 侧 toIsoMinute 同口径，过 TsMinute 规则）
fn ts_minute_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:00Z").to_string()
}

/// crash 上传（crash.rs 调，不经 IPC）：同意门 + https 端点门 + 事件表校验，层层 fail-closed；
/// 只发 {kind, code} 归一化枚举（18 §12 零自由文本）。单条也包成 events 数组发
/// （server /v1/telemetry/crash 按 1..=50 批量收）；失败丢弃不重试不排队（03 §2）。
pub fn send_crash(kind: &str, code: &str) {
    if !is_enabled() {
        return;
    }
    let Some(client) = CLIENT.as_ref() else {
        return;
    };
    let Some(install_id) = INSTALL_ID.lock().ok().and_then(|g| g.clone()) else {
        return;
    };
    let mut payload = Map::new();
    payload.insert("kind".into(), json!(kind));
    payload.insert("code".into(), json!(code));
    let Some(body) = build_body(&install_id, &ts_minute_now(), "crash", payload) else {
        return;
    };
    let batch = json!({ "events": [body] });
    std::thread::spawn(move || {
        let _ = client.post(CRASH_ENDPOINT).send_string(&batch.to_string());
    });
}

/// 待确认崩溃队列（国内口径 T-124，2026-12-15）：捕获侧（electron crash.ts）捕获即落
/// `$NOVA_HOME/logs/crash-pending.jsonl`（每行 {ts,kind,code}）；下次启动弹窗确认后
/// resolve(send=true) 逐条 send_crash 上报并清空，resolve(false) 只清空。
/// 崩溃行 kind 需在事件表 crash 组内（同 send_crash 校验，表外行读取时丢弃）。
pub fn crash_pending_read(home: &Path) -> Vec<(String, String)> {
    let file = home.join("logs").join("crash-pending.jsonl");
    let Ok(text) = std::fs::read_to_string(&file) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let (Some(kind), Some(code)) = (
            v.get("kind").and_then(|k| k.as_str()),
            v.get("code").and_then(|c| c.as_str()),
        ) else {
            continue;
        };
        // 行合法性 = crash 事件表的 Pick 规则直查（与 send_crash→build_body 同一规则；
        // 不走 build_body 免 install_id 依赖——boot 早期队列读取时同意门尚未同步）
        if let Some((_, rules)) = EVENT_FIELDS.iter().find(|(n, _)| *n == "crash") {
            let ok = rules.iter().all(|(field, rule)| match *field {
                "kind" => value_ok(rule, &json!(kind)),
                "code" => value_ok(rule, &json!(code)),
                _ => true,
            });
            if ok {
                out.push((kind.to_string(), code.to_string()));
            }
        }
    }
    out
}

/// 确认结果落盘：send=true 逐条 send_crash（同意门/端点门/事件表照旧层层 fail-closed），
/// 之后无论成败都清空队列（失败丢弃不重试不排队，03 §2 同口径）。返回处理条数。
pub fn crash_pending_resolve(home: &Path, send: bool) -> usize {
    let items = crash_pending_read(home);
    if send {
        for (kind, code) in &items {
            send_crash(kind, code);
        }
    }
    if !items.is_empty() {
        let _ = std::fs::remove_file(home.join("logs").join("crash-pending.jsonl"));
    }
    items.len()
}

/// 校验并组装出网 JSON：信封常量（schema_ver/app_ver/os 编译期给定）与字段取值全部合规时
/// 返回 Some（表外字段已丢），任一取值不合规返回 None（整条丢弃，不降级发送）。
fn build_body(install_id: &str, ts: &str, event: &str, payload: Map<String, Value>) -> Option<Value> {
    let (_, rules) = EVENT_FIELDS.iter().find(|(n, _)| *n == event)?;
    if !value_ok(&Rule::Uuid, &Value::String(install_id.into()))
        || !value_ok(&Rule::TsMinute, &Value::String(ts.into()))
        || !value_ok(&Rule::Semver, &Value::String(APP_VER.into()))
        || !value_ok(&Rule::Pick(OS_VALUES), &Value::String(OS.into()))
    // schema_ver/app_ver/os 为编译期常量；仍按规则校验一遍作双重保险
    {
        return None;
    }
    let mut body = Map::new();
    body.insert("schema_ver".into(), json!(SCHEMA_VER));
    body.insert("install_id".into(), json!(install_id));
    body.insert("ts".into(), json!(ts));
    body.insert("app_ver".into(), json!(APP_VER));
    body.insert("os".into(), json!(OS));
    body.insert("event".into(), json!(event));
    for (k, v) in payload {
        match rules.iter().find(|(f, _)| *f == k) {
            Some((_, rule)) => {
                if !value_ok(rule, &v) {
                    return None; // 取值不合规：整条丢弃
                }
                body.insert(k, v);
            }
            None => {} // 表外字段：直接丢
        }
    }
    Some(Value::Object(body))
}

/// 发送一条事件。信封的 schema_ver/app_ver/os 由本侧编译期常量给出，JS 只传
/// install_id / ts / 事件名 / 事件字段（UUID、定长时间戳与表内字段——无自由文本通道）。
/// 全程丢弃式失败：未同意（consent_outcome 除外）、表外事件、表外字段、取值不合规、
/// 端点为空/非 https、网络失败——不重试不排队。
#[tauri::command]
pub fn telemetry_send(install_id: String, ts: String, event: String, payload: Map<String, Value>) {
    if event != "consent_outcome" && !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let Some(client) = CLIENT.as_ref() else {
        return; // 端点为空或非 https：整体 no-op
    };
    let Some(body) = build_body(&install_id, &ts, &event, payload) else {
        return;
    };
    std::thread::spawn(move || {
        let _ = client.post(ENDPOINT).send_string(&body.to_string());
    });
}

mod tests {
    use super::*;

    /// 待确认崩溃队列读写往返（国内口径 T-124）：合法行进队、脏行丢弃、resolve 清空。
    /// 不依赖 install_id 同步（队列行校验只走 crash 事件表 Pick 规则）。
    #[test]
    fn crash_pending_roundtrip_filters_and_clears() {
        let dir = std::env::temp_dir().join(format!("nova-tele-pend-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let file = dir.join("logs").join("crash-pending.jsonl");
        std::fs::write(
            &file,
            concat!(
                r#"{"ts":"2026-12-15T05:00:00Z","kind":"js_error","code":"error"}"#, '\n',
                r#"{"ts":"2026-12-15T05:00:01Z","kind":"bogus_kind","code":"error"}"#, '\n',
                "not-json", '\n',
                r#"{"ts":"2026-12-15T05:00:02Z","kind":"exit","code":"user_exit"}"#, '\n',
            ),
        )
        .unwrap();
        // js_error + exit 均在 crash 事件表内（exit 的人格过滤在 electron 入队侧，读侧照单全收合法行）
        let items = crash_pending_read(&dir);
        assert_eq!(items.len(), 2, "合法行（js_error/exit）进队；bogus kind/非 json 行丢弃");
        assert_eq!(items[0].0, "js_error");
        let n = crash_pending_resolve(&dir, false);
        assert_eq!(n, 2);
        assert!(!file.exists(), "resolve 后队列清空");
        let _ = std::fs::remove_dir_all(&dir);
    }
    use serde_json::json;

    fn envelope() -> (String, String) {
        (
            "3d7b2f20-9c15-4e8a-b6f2-1a2b3c4d5e6f".into(), // 合法 UUIDv4
            "2026-11-25T10:00:00Z".into(),
        )
    }

    fn m(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    /// 18 §12.1：出网字段集合必须精确等于事件表——表内字段全保留，表外字段（含疑似敏感字段）必须被丢。
    #[test]
    fn whitelist_keeps_table_fields_and_drops_out_of_table() {
        let (id, ts) = envelope();
        let payload = m(&[
            ("outcome", json!("granted")),
            ("query", json!("用户的搜索词")), // 表外：必须被丢
            ("path", json!("/Users/x/库")),   // 表外：必须被丢
            ("title", json!("笔记标题")),     // 表外：必须被丢
        ]);
        let body = build_body(&id, &ts, "consent_outcome", payload).unwrap();
        let obj = body.as_object().unwrap();
        assert_eq!(obj.get("outcome"), Some(&json!("granted")));
        assert!(obj.get("query").is_none() && obj.get("path").is_none() && obj.get("title").is_none());
        assert_eq!(obj.len(), 7); // 信封 6（install_id/ts/event 由 JS 传，schema_ver/app_ver/os 为 Rust 常量）+ outcome
    }

    /// 事件表与冻结 schema 逐字一致（03 §3/§4）；表外事件查不到。
    #[test]
    fn event_table_matches_frozen_schema() {
        let fields = |e: &str| {
            EVENT_FIELDS
                .iter()
                .find(|(n, _)| *n == e)
                .unwrap_or_else(|| panic!("缺事件 {e}"))
                .1
                .iter()
                .map(|(f, _)| *f)
                .collect::<Vec<_>>()
        };
        assert_eq!(fields("consent_outcome"), vec!["outcome"]);
        assert_eq!(fields("app_started"), vec!["library_size_bucket", "cold_start_ms_bucket"]);
        assert_eq!(fields("first_library_setup"), vec!["origin", "library_size_bucket"]);
        assert_eq!(fields("first_index"), vec!["first_index_done", "first_index_ms_bucket"]);
        assert_eq!(
            fields("weekly_rollup"),
            vec![
                "week_iso",
                "days_active",
                "closed_loop_days",
                "wako",
                "edits_bucket",
                "link_creates_bucket",
                "ai_active_days",
                "ai_jumps_bucket",
                "ai_diff_applied_bucket",
                "library_size_bucket",
                "origin_cohort",
                "ai_mode",
                "sync_active",
            ]
        );
        assert!(EVENT_FIELDS.iter().all(|(n, _)| *n != "feature_used")); // 白名单外
        // M1b 的 AI 事件（03 §4 V2/V3）
        assert_eq!(
            fields("ai_request"),
            vec!["kind", "outcome", "provider", "model_family", "duration_bucket"]
        );
        assert_eq!(fields("ai_first_answer"), vec!["provider"]);
        assert_eq!(fields("ai_citation_jump"), vec!["jumps_bucket", "open_ms_bucket"]);
        assert_eq!(fields("ai_diff_decision"), vec!["decision", "blocks_bucket"]);
        assert_eq!(fields("ai_post_edit"), vec!["value"]);
        // V2 漏斗前三步
        assert_eq!(fields("ai_config_opened"), Vec::<&str>::new());
        assert_eq!(fields("ai_config_saved"), vec!["provider"]);
        assert_eq!(fields("ai_config_test"), vec!["result"]);
    }

    /// AI 事件的取值边界：枚举只能取冻结值、桶 0–5、字段缺席合法（03 §4 V2/V3）
    #[test]
    fn ai_event_values_are_validated() {
        let (id, ts) = envelope();

        // ai_request：全字段缺席也合法（拿不到状态时 provider / 模型族可以不带）
        assert!(build_body(&id, &ts, "ai_request", Map::new()).is_some());
        let ok = m(&[
            ("kind", json!("chat")),
            ("outcome", json!("ok")),
            ("provider", json!("byok")),
            ("model_family", json!("deepseek")),
            ("duration_bucket", json!(3)),
        ]);
        assert!(build_body(&id, &ts, "ai_request", ok.clone()).is_some());
        for bad in [
            m(&[("kind", json!("search"))]),        // kind 只能 chat/write
            m(&[("outcome", json!("timeout"))]),    // outcome 只能 ok/err
            m(&[("provider", json!("hosted"))]),    // hosted 属于 ai_mode，不属于 provider
            m(&[("model_family", json!("gpt-4o"))]), // 模型族是冻结枚举，不接受模型名原文
            m(&[("duration_bucket", json!(6))]),    // 桶 0–5
        ] {
            let mut payload = ok.clone();
            for (k, v) in bad {
                payload.insert(k, v.clone());
            }
            assert!(build_body(&id, &ts, "ai_request", payload).is_none(), "ai_request 非法取值未被整条丢弃");
        }

        // ai_first_answer / ai_citation_jump / ai_diff_decision / ai_post_edit
        assert!(build_body(&id, &ts, "ai_first_answer", m(&[("provider", json!("local"))])).is_some());
        assert!(build_body(&id, &ts, "ai_first_answer", m(&[("provider", json!("none"))])).is_none());
        assert!(
            build_body(&id, &ts, "ai_citation_jump", m(&[("jumps_bucket", json!(1)), ("open_ms_bucket", json!(0))])).is_some()
        );
        assert!(build_body(&id, &ts, "ai_citation_jump", m(&[("jumps_bucket", json!(7))])).is_none());
        assert!(
            build_body(&id, &ts, "ai_diff_decision", m(&[("decision", json!("applied_partial")), ("blocks_bucket", json!(2))]))
                .is_some()
        );
        assert!(build_body(&id, &ts, "ai_diff_decision", m(&[("decision", json!("applied"))])).is_none());
        assert!(build_body(&id, &ts, "ai_post_edit", m(&[("value", json!(1))])).is_some());
        assert!(build_body(&id, &ts, "ai_post_edit", m(&[("value", json!(2))])).is_none());

        // ai_config_*：opened 无字段（多余字段照丢）、saved 只认 provider 枚举、test 只认 err_code 枚举
        assert!(build_body(&id, &ts, "ai_config_opened", Map::new()).is_some());
        assert!(build_body(&id, &ts, "ai_config_saved", m(&[("provider", json!("local"))])).is_some());
        assert!(build_body(&id, &ts, "ai_config_saved", m(&[("provider", json!("hosted"))])).is_none());
        for good in ["ok", "conn", "auth", "model", "server", "blocked"] {
            assert!(build_body(&id, &ts, "ai_config_test", m(&[("result", json!(good))])).is_some(), "{good}");
        }
        assert!(build_body(&id, &ts, "ai_config_test", m(&[("result", json!("timeout"))])).is_none(), "超时归 conn，不在枚举里");
        assert!(build_body(&id, &ts, "ai_config_test", m(&[("result", json!("HTTP 401"))])).is_none(), "不接受错误原文");
    }

    /// 每个事件的非法取值 = 整条丢弃（合法对照先过一遍）。
    #[test]
    fn invalid_values_drop_whole_event() {
        let (id, ts) = envelope();

        // consent_outcome：outcome 只能 granted/denied
        let ok = m(&[("outcome", json!("denied"))]);
        assert!(build_body(&id, &ts, "consent_outcome", ok).is_some());
        assert!(build_body(&id, &ts, "consent_outcome", m(&[("outcome", json!("yes"))])).is_none());
        assert!(build_body(&id, &ts, "consent_outcome", m(&[("outcome", json!(1))])).is_none());

        // app_started：桶只能 0–5
        let ok = m(&[("library_size_bucket", json!(4)), ("cold_start_ms_bucket", json!(0))]);
        assert!(build_body(&id, &ts, "app_started", ok).is_some());
        assert!(build_body(&id, &ts, "app_started", m(&[("library_size_bucket", json!(6))])).is_none());
        assert!(build_body(&id, &ts, "app_started", m(&[("library_size_bucket", json!(2.5))])).is_none());
        assert!(build_body(&id, &ts, "app_started", m(&[("library_size_bucket", json!("4"))])).is_none());

        // first_library_setup：origin 枚举
        let ok = m(&[("origin", json!("sample_library")), ("library_size_bucket", json!(1))]);
        assert!(build_body(&id, &ts, "first_library_setup", ok).is_some());
        assert!(build_body(&id, &ts, "first_library_setup", m(&[("origin", json!("obsidian"))])).is_none());

        // first_index：done 只能 0/1；done=1 缺耗时桶合法（缺席字段不校验）；耗时桶 0–5
        let ok = m(&[("first_index_done", json!(1)), ("first_index_ms_bucket", json!(4))]);
        assert!(build_body(&id, &ts, "first_index", ok).is_some());
        let ok0 = m(&[("first_index_done", json!(0))]);
        assert!(build_body(&id, &ts, "first_index", ok0).is_some());
        assert!(build_body(&id, &ts, "first_index", m(&[("first_index_done", json!(2))])).is_none());
        assert!(build_body(&id, &ts, "first_index", m(&[("first_index_done", json!(1)), ("first_index_ms_bucket", json!(9))])).is_none());

        // weekly_rollup：周格式、区间、枚举逐项卡
        let ok = m(&[
            ("week_iso", json!("2026-W48")),
            ("days_active", json!(3)),
            ("closed_loop_days", json!(3)),
            ("wako", json!(1)),
            ("edits_bucket", json!(2)),
            ("link_creates_bucket", json!(1)),
            ("ai_active_days", json!(0)),
            ("ai_jumps_bucket", json!(0)),
            ("ai_diff_applied_bucket", json!(0)),
            ("library_size_bucket", json!(4)),
            ("origin_cohort", json!("existing_new")),
            ("ai_mode", json!("none")),
            ("sync_active", json!(0)),
        ]);
        assert!(build_body(&id, &ts, "weekly_rollup", ok.clone()).is_some());
        for bad in [
            m(&[("week_iso", json!("2026W48"))]),          // 缺 -W
            m(&[("week_iso", json!("2026-W483"))]),        // 长度不对
            m(&[("days_active", json!(8))]),               // 0–7 之外
            m(&[("wako", json!(3))]),                      // 只能 0/1
            m(&[("sync_active", json!(5))]),               // 只能 0/1
            m(&[("origin_cohort", json!("migrated"))]),    // 枚举外
            m(&[("ai_mode", json!("gpt"))]),               // 枚举外
            m(&[("edits_bucket", json!(-1))]),             // 负数
        ] {
            let mut payload = ok.clone();
            for (k, v) in bad {
                payload.insert(k, v.clone());
            }
            assert!(
                build_body(&id, &ts, "weekly_rollup", payload).is_none(),
                "weekly_rollup 非法取值未被整条丢弃"
            );
        }

        // 表外字段混入合法事件：字段丢、事件照发
        let mut mixed = ok.clone();
        mixed.insert("query".into(), json!("搜索词"));
        assert!(build_body(&id, &ts, "weekly_rollup", mixed).is_some());
    }

    /// 信封取值校验：install_id 必须 UUIDv4、ts 分钟精度（秒恒 00）；
    /// schema_ver/app_ver/os 由编译期常量给出，出网 JSON 恒为 SCHEMA_VER / CARGO_PKG_VERSION / 平台枚举。
    #[test]
    fn envelope_values_are_validated() {
        let (id, ts) = envelope();
        let payload = m(&[("outcome", json!("granted"))]);
        assert!(build_body(&id, &ts, "consent_outcome", payload.clone()).is_some());
        assert!(build_body(&id, "2026-11-25T10:00:42Z", "consent_outcome", payload.clone()).is_none()); // 秒非 00
        assert!(build_body("not-a-uuid", &ts, "consent_outcome", payload.clone()).is_none());
        let body = build_body(&id, &ts, "consent_outcome", payload).unwrap().as_object().unwrap().clone();
        assert_eq!(body.get("schema_ver"), Some(&json!(SCHEMA_VER)));
        assert_eq!(body.get("app_ver"), Some(&json!(APP_VER)));
        assert_eq!(body.get("os"), Some(&json!(OS)));
        assert!(value_ok(&Rule::Semver, &Value::String(APP_VER.into())));
        assert!(value_ok(&Rule::Pick(OS_VALUES), &Value::String(OS.into())));
    }

    /// 缺省构建端点为空 = 整体 no-op（客户端不构造）；端点必须 https:// 才构造。
    #[test]
    fn endpoint_rules() {
        assert_eq!(CLIENT.as_ref().is_some(), ENDPOINT.starts_with("https://"));
    }

    /// crash 事件（MemCrashDiag 上报缺口 C7）：表 = {kind, code} 归一化枚举；自由文本不出网。
    #[test]
    fn crash_event_is_enum_only() {
        let (id, ts) = envelope();
        let fields = |e: &str| {
            EVENT_FIELDS
                .iter()
                .find(|(n, _)| *n == e)
                .map(|(_, f)| f.iter().map(|(k, _)| *k).collect::<Vec<_>>())
        };
        assert_eq!(fields("crash"), Some(vec!["kind", "code"]));
        let ok = build_body(&id, &ts, "crash", m(&[("kind", json!("js_error")), ("code", json!("rejection"))])).unwrap();
        assert_eq!(ok.get("kind"), Some(&json!("js_error")));
        // 表外取值 = 整条丢弃；表外字段（疑似敏感的 stack）丢弃且不影响合规字段
        assert!(build_body(&id, &ts, "crash", m(&[("kind", json!("自由文本")), ("code", json!("rejection"))])).is_none());
        let body = build_body(&id, &ts, "crash", m(&[("kind", json!("rust_panic")), ("code", json!("panic")), ("stack", json!("敏感栈"))])).unwrap();
        assert!(body.get("stack").is_none());
        assert_eq!(body.get("kind"), Some(&json!("rust_panic")));
    }

    /// crash 信封 ts 由 ts_minute_now 生成，必须过 TsMinute 规则（分钟精度、秒恒 00）。
    #[test]
    fn crash_ts_is_minute_precision() {
        let body = build_body(
            "3d7b2f20-9c15-4e8a-b6f2-1a2b3c4d5e6f",
            &ts_minute_now(),
            "crash",
            m(&[("kind", json!("exit")), ("code", json!("user_exit"))]),
        );
        assert!(body.is_some(), "ts_minute_now 产物必须过 TsMinute 规则");
    }

    /// crash 端点纪律与 ENDPOINT 同一：缺省空 = no-op，非 https 不构造客户端。
    #[test]
    fn crash_endpoint_rules_match_telemetry() {
        assert_eq!(CRASH_ENDPOINT.is_empty(), ENDPOINT.is_empty());
        assert!(CRASH_ENDPOINT.starts_with("https://") || CRASH_ENDPOINT.is_empty());
    }
}
