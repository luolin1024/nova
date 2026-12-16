//! Automation MVP（PRD `docs/prd/2026-12-07-Automation-MVP-PRD.md`）：V16 四表之上的事件发射与
//! 工作流运行时。events 表持久化四个既有提交点（research 落盘 / run 状态写点 / 文档保存 / 任务增改）
//! 的最小事件；workflows 存线性 + 前向分支的定义（9 种节点，保存时校验，天然无环）；
//! workflow_runs 沿 orchestrator 八态形态裁出七态链，全量落库 + 重启清扫；workflow_node_logs
//! 每次尝试一行。事件触发的工作流在发射点登记 run（部分唯一索引做同一事件不重复触发），
//! 在后台线程执行；手动运行在命令线程同步执行。T-28 第二批：定时触发（间隔或五段 cron，
//! 调度线程每 15s 心跳，错过多个周期只补发一次防风暴）与文件触发（复用 watch.rs 防抖批次，
//! 路径已过监听器同款压制：is_self_write / 删除中子树 / `.nova` / 临时文件；同批次去重，
//! 一工作流一批次至多一条运行）。
//!
//! 节点复用既有管线：ai_analysis / knowledge_search 走 `crate::ai` 的 complete_once / retrieve_hits
//! （openai/anthropic 双协议自适配零新代码）；agent_execute 调 Orchestrator create_run→approve→
//! execute_claude 既有链；create_task / update_task 走 projects.rs 项目卡勾选行（md 唯一事实源）；save_knowledge 沿

//! research save_report 落盘语义。human_approval 挂起等待，复用确认闸门语义（批准走 next，
//! 驳回走 next_false，无驳回分支则取消运行）。
//! T-58 前半：loop_each 循环节点（items 逐项跑 steps 子步骤，`$item` 引用当前项）与 parallel
//! 并行分支（branches 全部跑完才继续的 fork-join；分支顺序执行保证确定性）；Webhook 外部事件源
//! （token 常量时间比对，HTTP 面在桌面壳 automationWebhook.ts，触发落点 webhook_trigger）；
//! 事件重放 replay_event（同载荷登记新事件再触发）；运行收尾事件 automation-run-finished（壳发系统通知）。
//!
//! 拆分同 projects.rs / orchestrator.rs：核心函数只吃 `&Connection`（单测直用内存库），
//! 需要 App / AppHandle 的执行与 AI 节点显式收参；Tauri 命令统一 authorize_root + state::blocking。

use std::collections::HashMap;
use std::time::Instant;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};


use crate::projects::{self, new_id};
use crate::state::{self, App};
use crate::util::{now_secs, rel_path, safe_join, Res};

// ---------- 事件（§2 最小四点，别撒网） ----------

pub const EVT_RESEARCH_COMPLETED: &str = "research.completed";
pub const EVT_RUN_STATE_CHANGED: &str = "run.state_changed";
pub const EVT_DOC_SAVED: &str = "doc.saved";
pub const EVT_TASK_CREATED: &str = "task.created";
pub const EVT_TASK_UPDATED: &str = "task.updated";
pub const EVT_SCHEDULE_DUE: &str = "schedule.due";
pub const EVT_FILE_CHANGED: &str = "file.changed";
pub const EVT_WEBHOOK_TRIGGERED: &str = "webhook.triggered";

/// 事件入库（调用方在业务写事务内调用，保证与业务同事务）。返回事件 id 供触发登记。
/// 发射失败不阻塞原命令由调用方兜底（这里的错误原样上抛，调用方吞掉记日志）
pub fn record_event(
    conn: &Connection,
    root: &str,
    type_: &str,
    source: &str,
    payload: serde_json::Value,
    correlation_id: &str,
) -> Res<String> {
    let id = new_id("ev");
    conn.execute(
        "INSERT INTO events (id, vault_root, type, source, timestamp, payload_json, correlation_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, root, type_, source, now_secs(), payload.to_string(), correlation_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(id)
}

/// 实时推送（落库之后调用）：仅通知前端刷新，恢复一律从表读。失败只记日志。
/// 出口统一走 [`App::emit_value`]：桌面壳 = Tauri emit，nova-core sidecar = 事件桥
fn notify(app: &App, root: &str, event_type: &str) {
    app.emit_value("automation-event", serde_json::json!({ "root": root, "type": event_type }));
}

/// 后台执行并发帽（RvRust #9）：批量事件（一次大批量文件改动 / 连环存盘 = 一串 run）不再
/// 一 run 一线程地无上限并发 AI 调用——同时至多 [`RUN_CONCURRENCY`] 个后台 run 在跑，其余排队。
/// 闸挡在 created→running 之前：排队行保持 created（登记与推送不受影响），执行段才开始占 AI 并发。
/// 手动运行走命令线程同步执行，不经此闸（用户单点单跑）。
const RUN_CONCURRENCY: usize = 4;

/// 并发闸：Mutex 计数 + Condvar 排队；permit Drop 自动归还（执行线程 panic 不漏额度）
struct RunGate {
    max: usize,
    live: std::sync::Mutex<usize>,
    idle: std::sync::Condvar,
}

impl RunGate {
    fn new(max: usize) -> Self {
        Self { max, live: std::sync::Mutex::new(0), idle: std::sync::Condvar::new() }
    }
    fn acquire(&self) -> GatePermit<'_> {
        let mut live = crate::util::lock(&self.live);
        while *live >= self.max {
            live = self.idle.wait(live).unwrap_or_else(|e| e.into_inner());
        }
        *live += 1;
        GatePermit { gate: self }
    }
}

/// acquire 返回的额度凭证：Drop = 归还并唤醒一个排队线程
struct GatePermit<'a> {
    gate: &'a RunGate,
}

impl Drop for GatePermit<'_> {
    fn drop(&mut self) {
        *crate::util::lock(&self.gate.live) -= 1;
        self.gate.idle.notify_one();
    }
}

static RUN_GATE: std::sync::LazyLock<RunGate> = std::sync::LazyLock::new(|| RunGate::new(RUN_CONCURRENCY));

/// 事件触发的后台执行：created → running 后进运行时。线程内失败落 run.error，不外抛
fn spawn_execute(app: &App, rt: crate::ai::AiRt, root: &str, run_id: &str) {
    let app = app.clone();
    let root = root.to_string();
    let run_id = run_id.to_string();
    std::thread::spawn(move || {
        // 并发帽先于 created→running：排队期 run 保持 created，执行段才占 AI 并发
        let _permit = RUN_GATE.acquire();
        // created→running 失败不能让 run 永卡 created（僵尸状态机，docs/error-handling.md）：error 留痕 + 尽力落 cancelled 终态（状态机无 created→failed）
        if let Err(e) = app.db().with(&root, |c| set_run_state(c, &root, &run_id, "running")) {
            tracing::error!("automation run {run_id} created→running 失败：{e}");
            if let Err(e2) = app.db().with(&root, |c| set_run_state(c, &root, &run_id, "cancelled")) {
                tracing::error!("automation run {run_id} 兜底落 cancelled 也失败：{e2}");
            }
            return;
        }
        let _ = execute_run(&app, Some(&rt), &root, &run_id);
    });
}
/// 登记成功的运行转后台执行（AI 运行时可用时）+ 实时推送（事件 / 定时 / 文件三类触发共用收尾）
fn launch_runs(app: &App, root: &str, event_type: &str, runs: &[String]) {
    if let Some(rt) = crate::ai::current(app) {
        for run_id in runs {
            spawn_execute(app, rt.clone(), root, run_id);
        }
    }
    notify(app, root, event_type);
}

/// 运行收尾事件（T-58 通知推送的发射点）：completed / failed 两个值得打扰用户的终态。
/// 用户自己点的取消与启动清扫不打扰；通知是尽力而为，失败只静默（emit 内部已吞）
fn notify_run_finished(app: &App, root: &str, workflow_id: &str, state: &str, error: &str) {
    let name = app
        .db()
        .with_read(root, |c| {
            Ok::<_, String>(get_workflow_row(c, workflow_id)?.map(|w| w.name).unwrap_or_default())
        })
        .unwrap_or_default();
    app.emit_value(
        "automation-run-finished",
        serde_json::json!({ "root": root, "workflow": name, "state": state, "error": error }),
    );
}

/// 发射点收尾（业务事务提交后调用）：按 type + correlation 找到刚写入的事件，登记事件触发的
/// 工作流（同事件去重）→ 后台线程执行 + 实时推送。重复发射同一事件时登记被唯一索引挡下，静默跳过
pub fn dispatch_and_launch(app: &App, root: &str, event_type: &str, correlation_id: &str) {
    let started = app.db().with(root, |c| {
        let event_id: String = c
            .query_row(
                "SELECT id FROM events WHERE vault_root = ?1 AND type = ?2 AND correlation_id = ?3 ORDER BY rowid DESC LIMIT 1",
                params![root, event_type, correlation_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "事件不存在".to_string())?;
        dispatch_starts(c, root, event_type, &event_id)
    });
    match started {
        Ok(runs) => launch_runs(app, root, event_type, &runs),
        Err(e) => tracing::warn!("event {event_type}: {e}"),
    }
}

/// 独立发射（notes.rs 这类没有天然事务边界的提交点）：事件入库（独立短事务）+ 收尾。
/// 任何失败吞掉记日志，不阻塞原命令（PRD §2 非红线）
pub fn emit_event(app: &App, root: &str, type_: &str, source: &str, payload: serde_json::Value, correlation_id: &str) {
    let recorded = app.db().with(root, |c| record_event(c, root, type_, source, payload, correlation_id));
    if let Err(e) = recorded {
        tracing::warn!("event {type_}: {e}");
        return;
    }
    dispatch_and_launch(app, root, type_, correlation_id);
}

/// 事件触发的运行登记：enabled 且 trigger 命中的工作流各登记一条 created 运行；
/// 同一 (workflow_id, event_id) 二次登记被部分唯一索引挡下（PRD §4：静默跳过，不产生 run）
pub fn dispatch_starts(conn: &Connection, root: &str, event_type: &str, event_id: &str) -> Res<Vec<String>> {
    dispatch_kind_starts(conn, root, "event", event_type, event_id, None)
}

/// 按 trigger 类型分派登记（manual 不走此路；schedule / file 与 event 共用唯一索引去重）：
/// event 按 event_type 相等命中，file 按路径模式命中任一变更文件
fn dispatch_kind_starts(
    conn: &Connection,
    root: &str,
    kind: &str,
    event_type: &str,
    event_id: &str,
    paths: Option<&[String]>,
) -> Res<Vec<String>> {
    let mut started = Vec::new();
    let rows: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, definition_json FROM workflows WHERE vault_root = ?1 AND enabled = 1 ORDER BY rowid")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    for (workflow_id, def_json) in rows {
        let Ok(def) = serde_json::from_str::<WorkflowDef>(&def_json) else { continue };
        if def.trigger.kind != kind {
            continue;
        }
        match kind {
            "event" if def.trigger.event_type != event_type => continue,
            "file" if !paths.into_iter().flatten().any(|p| glob_match(&def.trigger.pattern, p)) => continue,
            _ => {}
        }
        let id = new_id("wrun");
        let now = now_secs();
        let inserted = conn.execute(
            "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'created', ?6, ?6)",
            params![id, root, workflow_id, kind, event_id, now],
        );
        match inserted {
            Ok(_) => started.push(id),
            Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(started)
}

/// 定时触发心跳（调度线程每 15s 调一次）：到期工作流登记 schedule.due 事件与运行。
/// 锚点 = 上次 schedule 运行的 created_at（没有则用工作流创建时间）；next_after(锚点) <= now
/// 即到期。错过多个周期只登记一条运行（防风暴）；同一心跳内锚点前移，不会重复登记。
pub fn schedule_tick(conn: &Connection, root: &str, now: i64) -> Res<Vec<String>> {
    let rows: Vec<(String, String, i64, Option<i64>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT w.id, w.definition_json, w.created_at,
                        (SELECT MAX(r.created_at) FROM workflow_runs r WHERE r.workflow_id = w.id AND r.trigger_kind = 'schedule')
                 FROM workflows w WHERE w.vault_root = ?1 AND w.enabled = 1 ORDER BY w.rowid",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([root], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    let mut started = Vec::new();
    for (workflow_id, def_json, created_at, last_run) in rows {
        let Ok(def) = serde_json::from_str::<WorkflowDef>(&def_json) else { continue };
        if def.trigger.kind != "schedule" {
            continue;
        }
        let Ok(expr) = parse_schedule(&def.trigger.schedule) else { continue };
        // 补跑待决（T-130①）：启动扫描发现过期时登记，用户在提示卡选 [补跑一次/跳过] 前心跳不自动补
        if crate::util::lock(&CATCHUP_PENDING).contains(&(root.to_string(), workflow_id.clone())) {
            continue;
        }
        let last = last_run.unwrap_or(created_at);
        if expr.next_after(last) > now {
            continue;
        }
        let ev = record_event(conn, root, EVT_SCHEDULE_DUE, "scheduler", serde_json::json!({ "workflow_id": workflow_id }), &workflow_id)?;
        started.extend(dispatch_kind_starts(conn, root, "schedule", EVT_SCHEDULE_DUE, &ev, None)?);
    }
    Ok(started)
}

/// 调度线程入口：到期工作流登记运行并转后台执行。失败只记日志，不中断心跳。
pub fn scheduler_fire(app: &App, root: &str, now: i64) {
    match app.db().with(root, |c| schedule_tick(c, root, now)) {
        Ok(runs) if !runs.is_empty() => launch_runs(app, root, EVT_SCHEDULE_DUE, &runs),
        Ok(_) => {}
        Err(e) => tracing::warn!("schedule tick: {e}"),
    }
}

// ---------- T-130①：补跑（调度=应用运行期；启动发现错过 → 提示卡 [补跑一次/跳过]，不风暴） ----------

/// 提示卡事件（Rust → 前端）：payload = { root, workflow_id, name }；补跑/跳过后前端摘卡
pub const CATCHUP_EVENT: &str = "automation-catchup";

/// 错过待决表 (root, workflow_id)：启动扫描发现「应用关闭期间到期」的任务登记于此，调度心跳
/// 跳过（等用户决定），补跑 / 跳过后摘除。内存态：重启仍未决 = 重扫重提示（一次一张不风暴）。
static CATCHUP_PENDING: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<(String, String)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// 启动错过扫描（watch 建立时一次，库根粒度）：锚点已过期的启用定时任务改由提示卡决定，
/// 心跳不再自动补跑。错过多个周期仍只提示一次（与 schedule_tick 的防风暴同口径）。
pub fn catchup_scan(app: &App, root: &str) {
    let due = match app.db().with_read(root, |c| catchup_due(c, root, now_secs())) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("catchup scan: {e}");
            return;
        }
    };
    {
        let mut pending = crate::util::lock(&CATCHUP_PENDING);
        for (wf, _) in &due {
            pending.insert((root.to_string(), wf.clone()));
        }
    }
    for (wf, name) in due {
        app.emit_value(CATCHUP_EVENT, serde_json::json!({ "root": root, "workflow_id": wf, "name": name }));
    }
}

/// 锚点已过期（next_after(锚点) <= now）的启用定时任务 (id, name)：锚点 = 上次 schedule 运行
/// created_at（没有则工作流创建时间，与 schedule_tick 同口径）
fn catchup_due(conn: &Connection, root: &str, now: i64) -> Res<Vec<(String, String)>> {
    let mut stmt = conn
        .prepare(
            "SELECT w.id, w.name, w.definition_json, w.created_at,
                    (SELECT MAX(r.created_at) FROM workflow_runs r WHERE r.workflow_id = w.id AND r.trigger_kind = 'schedule')
             FROM workflows w WHERE w.vault_root = ?1 AND w.enabled = 1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([root], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, Option<i64>>(4)?))
        })
        .map_err(|e| e.to_string())?;
    let mut due = Vec::new();
    for row in rows {
        let (id, name, def_json, created_at, last_run) = row.map_err(|e| e.to_string())?;
        let Ok(def) = serde_json::from_str::<WorkflowDef>(&def_json) else { continue };
        if def.trigger.kind != "schedule" {
            continue;
        }
        let Ok(expr) = parse_schedule(&def.trigger.schedule) else { continue };
        if expr.next_after(last_run.unwrap_or(created_at)) <= now {
            due.push((id, name));
        }
    }
    Ok(due)
}

/// 补跑待决项（视图挂载恢复）：命名结构而非元组——元组经 serde 序列化成 JSON 数组，
/// 前端契约是 `{ workflow_id, name }` 对象（AC10b 实证：元组→卡片任务名渲染为空）。
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CatchupItem {
    pub workflow_id: String,
    pub name: String,
}

/// 补跑待决清单（视图挂载恢复用）：待决表的该库根条目 join 任务名（已删任务跳过）。
/// 提示卡是组件态：视图重挂载据此恢复，待决不因切页丢失
pub fn catchup_pending(conn: &Connection, root: &str) -> Res<Vec<CatchupItem>> {
    let pending = crate::util::lock(&CATCHUP_PENDING).clone();
    let mut out = Vec::new();
    for (r, wf) in &pending {
        if r != root {
            continue;
        }
        if let Ok(Some(row)) = get_workflow_row(conn, wf) {
            out.push(CatchupItem { workflow_id: wf.clone(), name: row.name });
        }
    }
    Ok(out)
}

/// 补跑一次（提示卡 [补跑一次]）：摘待决 → 为目标任务补一条 schedule 运行并转后台执行。
/// 按目标 id 精确登记（schedule.due 事件的通用分派会命中全部到期定时工作流，这里不撒网）
pub fn catchup_run(app: &App, root: &str, workflow_id: &str) -> Res<Vec<String>> {
    crate::util::lock(&CATCHUP_PENDING).remove(&(root.to_string(), workflow_id.to_string()));
    let runs = app.db().with(root, |c| -> Res<Vec<String>> {
        let ev = record_event(c, root, EVT_SCHEDULE_DUE, "catchup", serde_json::json!({ "workflow_id": workflow_id, "missed": true }), workflow_id)?;
        let row = get_workflow_row(c, workflow_id)?.ok_or_else(|| format!("工作流不存在：{workflow_id}"))?;
        if !row.enabled {
            return Err(DISABLED_TEXT.into());
        }
        if serde_json::from_str::<WorkflowDef>(&row.definition_json).map(|d| d.trigger.kind != "schedule").unwrap_or(true) {
            return Err("该任务不是定时任务，没有可补跑的到期".into());
        }
        let id = new_id("wrun");
        let now = now_secs();
        c.execute(
            "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'schedule', ?4, 'created', ?5, ?5)",
            params![id, root, workflow_id, ev, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(vec![id])
    })?;
    launch_runs(app, root, EVT_SCHEDULE_DUE, &runs);
    Ok(runs)
}

/// 跳过（提示卡 [跳过]）：摘待决 + 落一条 cancelled 的 schedule 运行行——锚点随之前移
/// （schedule_tick 锚点 = MAX(schedule 运行 created_at)），下次到期照常触发；运行历史留「已取消」痕迹。
pub fn catchup_skip(conn: &Connection, root: &str, workflow_id: &str) -> Res<()> {
    crate::util::lock(&CATCHUP_PENDING).remove(&(root.to_string(), workflow_id.to_string()));
    let now = now_secs();
    let id = new_id("wrun");
    conn.execute(
        "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'schedule', '', 'cancelled', ?4, ?4)",
        params![id, root, workflow_id, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 文件触发收尾（watch.rs 防抖批次回填）：路径已经过监听器同款压制（is_self_write /
/// 删除中子树 / `.nova` / 临时文件——只复用该监听器这唯一入口，不另挂 watcher）。
/// 同批次先去重再按模式匹配；一批次一事件，同一工作流一批次至多一条运行（唯一索引兜底）。
/// 无工作流命中时不落事件不写盘（触发历史只记真实触发，普通存盘零额外写）。
pub fn on_fs_batch(app: &App, root: &str, rel_paths: &[String]) {
    let mut dedup: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let paths: Vec<String> = rel_paths.iter().filter(|p| dedup.insert(p.as_str())).cloned().collect();
    if paths.is_empty() {
        return;
    }
    let rows: Vec<String> = match app.db().with_read(root, |c| {
        let mut stmt = c
            .prepare("SELECT definition_json FROM workflows WHERE vault_root = ?1 AND enabled = 1")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([root], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
    }) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!("file trigger: {e}");
            return;
        }
    };
    let hit = rows.iter().any(|def_json| {
        serde_json::from_str::<WorkflowDef>(def_json)
            .map(|d| d.trigger.kind == "file" && paths.iter().any(|p| glob_match(&d.trigger.pattern, p)))
            .unwrap_or(false)
    });
    if !hit {
        return;
    }
    let correlation = paths.first().cloned().unwrap_or_default();
    let launched = app.db().with(root, |c| {
        let ev = record_event(c, root, EVT_FILE_CHANGED, "watcher", serde_json::json!({ "paths": paths }), &correlation)?;
        dispatch_kind_starts(c, root, "file", EVT_FILE_CHANGED, &ev, Some(&paths))
    });
    match launched {
        Ok(runs) => launch_runs(app, root, EVT_FILE_CHANGED, &runs),
        Err(e) => tracing::warn!("file trigger: {e}"),
    }
}

// ---------- T-58：Webhook 外部事件源与事件重放 ----------

/// 常量时间 token 比较（loopback+token 口径）：按字节异或累积，只泄露长度不泄露内容
fn token_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Webhook 触发（桌面壳 loopback HTTP 面的落点）：token 常量时间比对命中 enabled 工作流，
/// 一次 POST = 一条 webhook.triggered 事件（载荷 = 请求体 JSON），各命中工作流登记一条运行
/// （idx_runs_dedup 按 (workflow, event) 去重）转后台执行。None = token 不命中 / 命中的工作流
/// 均已停用（enabled 过滤在扫描层）——一律 401，不向外部调用方泄露启停状态；Some = 命中并已登记。
pub fn webhook_trigger(app: &App, root: &str, provided: &str, body: serde_json::Value) -> Res<Option<Vec<String>>> {
    let matched: Vec<String> = app.db().with_read(root, |c| {
        let mut stmt = c
            .prepare("SELECT id, definition_json FROM workflows WHERE vault_root = ?1 AND enabled = 1 ORDER BY rowid")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut hit = Vec::new();
        for row in rows {
            let (id, def_json): (String, String) = row.map_err(|e| e.to_string())?;
            let Ok(def) = serde_json::from_str::<WorkflowDef>(&def_json) else { continue };
            if def.trigger.kind == "webhook" && token_eq(def.trigger.token.trim(), provided.trim()) {
                hit.push(id);
            }
        }
        Ok::<_, String>(hit)
    })?;
    if matched.is_empty() {
        return Ok(None);
    }
    let runs = app.db().with(root, |c| {
        let event_id = record_event(c, root, EVT_WEBHOOK_TRIGGERED, "webhook", body, "")?;
        let mut started = Vec::new();
        for wf in &matched {
            let id = new_id("wrun");
            let now = now_secs();
            let inserted = c.execute(
                "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'webhook', ?4, 'created', ?5, ?5)",
                params![id, root, wf, event_id, now],
            );
            match inserted {
                Ok(_) => started.push(id),
                Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok::<Vec<String>, String>(started)
    })?;
    launch_runs(app, root, EVT_WEBHOOK_TRIGGERED, &runs);
    Ok(Some(runs))
}

/// 事件重放：触发历史一条事件以相同载荷再触发一次——读原事件（type / payload / correlation），
/// 登记一条新事件（source = replay；独立 event_id 天然绕开同事件去重索引），按原类型走事件分派。
/// 每次调用确定性地各登记一条运行（幂等机制：同一事件行不重复、重复调用不报错不脏写）。
pub fn replay_event(app: &App, root: &str, event_id: &str) -> Res<Vec<String>> {
    let (type_, payload_raw, correlation) = app.db().with_read(root, |c| {
        c.query_row(
            "SELECT type, payload_json, correlation_id FROM events WHERE id = ?1 AND vault_root = ?2",
            params![event_id, root],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("事件不存在：{event_id}"))
    })?;
    let payload: serde_json::Value = serde_json::from_str(&payload_raw).unwrap_or(serde_json::json!({}));
    let runs = app.db().with(root, |c| {
        let new_id = record_event(c, root, &type_, "replay", payload, &correlation)?;
        dispatch_starts(c, root, &type_, &new_id)
    })?;
    launch_runs(app, root, &type_, &runs);
    Ok(runs)
}

// ---------- 定义（definition_json 的形状与保存校验，PRD §1） ----------

/// 17 种节点（PRD §1 + T-28 的 schedule / file + T-58 的 webhook 触发与 loop_each / parallel 编排节点
/// + T-111 统一引擎的三类新节点：skill_step 技能步骤 / mcp_tool 网关工具 / script 脚本沙箱）
pub const NODE_TYPES: [&str; 17] = [
    "manual_trigger",
    "event_trigger",
    "schedule_trigger",
    "file_trigger",
    "webhook_trigger",
    "ai_analysis",
    "knowledge_search",
    "agent_execute",
    "human_approval",
    "save_knowledge",
    "create_task",
    "update_task",
    "loop_each",
    "parallel",
    "skill_step",
    "mcp_tool",
    "script",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TriggerDef {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub event_type: String,
    /// PRD 字段：保留位，MVP 不做过滤语义（命中 event_type 即触发）
    #[serde(default)]
    pub event_filter: String,
    /// 定时触发的调度表达式（`5m` / `1h` / `*/5 * * * *`），kind = schedule 时必填
    #[serde(default)]
    pub schedule: String,
    /// 文件触发的路径模式（`notes/*.md`），kind = file 时必填
    #[serde(default)]
    pub pattern: String,
    /// Webhook 触发的调用令牌（保存时服务端生成回填；调用方经 `x-nova-token` 头携带）
    #[serde(default)]
    pub token: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RetryDef {
    #[serde(default)]
    pub max_attempts: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NodeDef {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub params: serde_json::Value,
    /// {目标参数: "$nodes.<node_id>.<output_key>"} 引用前序节点输出，或字面量
    #[serde(default)]
    pub input_map: serde_json::Value,
    #[serde(default)]
    pub output_key: String,
    #[serde(default)]
    pub on_error: String,
    #[serde(default)]
    pub retry: RetryDef,
    #[serde(default)]
    pub next: String,
    #[serde(default)]
    pub next_false: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorkflowDef {
    pub trigger: TriggerDef,
    pub nodes: Vec<NodeDef>,
}

/// 保存校验（PRD §1/§4）：首节点必须是触发类型；next / next_false 只许指向更后下标的节点
/// （前向分支天然无环）；未知目标同样拒绝——它也不是「后面的节点」
pub fn validate_def(def: &WorkflowDef) -> Res<()> {
    if !matches!(def.trigger.kind.as_str(), "manual" | "event" | "schedule" | "file" | "webhook") {
        return Err(format!("未知的触发方式：{}", def.trigger.kind));
    }
    if def.trigger.kind == "event" && def.trigger.event_type.trim().is_empty() {
        return Err("事件触发必须填写事件类型".into());
    }
    if def.trigger.kind == "schedule" {
        if def.trigger.schedule.trim().is_empty() {
            return Err("定时触发必须填写调度表达式".into());
        }
        parse_schedule(&def.trigger.schedule).map_err(|e| format!("定时表达式无效：{e}"))?;
    }
    if def.trigger.kind == "file" && def.trigger.pattern.trim().is_empty() {
        return Err("文件触发必须填写路径模式".into());
    }
    let first = def.nodes.first().ok_or("工作流至少要有一个触发节点")?;
    let want = match def.trigger.kind.as_str() {
        "manual" => "manual_trigger",
        "event" => "event_trigger",
        "schedule" => "schedule_trigger",
        "webhook" => "webhook_trigger",
        _ => "file_trigger",
    };
    if first.kind != want {
        return Err("工作流必须以触发节点（手动 / 事件 / 定时 / 文件 / Webhook）开头。".into());
    }
    let mut index_of: HashMap<&str, usize> = HashMap::new();
    for (i, n) in def.nodes.iter().enumerate() {
        if n.id.trim().is_empty() {
            return Err("节点 id 不能为空".into());
        }
        if index_of.contains_key(n.id.as_str()) {
            return Err(format!("节点 id 重复：{}", n.id));
        }
        if !NODE_TYPES.contains(&n.kind.as_str()) {
            return Err(format!("未知节点类型：{}", n.kind));
        }
        if !matches!(n.on_error.as_str(), "" | "fail" | "continue") {
            return Err(format!("on_error 只认 fail / continue：{}", n.on_error));
        }
        if n.retry.max_attempts < 0 {
            return Err("重试次数不能为负".into());
        }
        if n.kind == "agent_execute" {
            let rt = n.params.get("runtime").and_then(|v| v.as_str()).unwrap_or_default().trim();
            if !rt.is_empty() && rt != "pi-sdk" && !crate::agent_gateway::AGENT_IDS.contains(&rt) {
                return Err(format!(
                    "Agent 执行节点 {} 的运行时无效：{rt}（nova-pi 或 {}）",
                    n.id,
                    crate::agent_gateway::AGENT_IDS.join(" / ")
                ));
            }
            let th = n.params.get("thinking").and_then(|v| v.as_str()).unwrap_or_default().trim();
            if !th.is_empty() && !matches!(th, "off" | "low" | "mid" | "high") {
                return Err(format!("Agent 执行节点 {} 的思考强度只认 off / low / mid / high", n.id));
            }
        }
        if n.kind == "loop_each" {
            loop_params(&n).map_err(|e| format!("循环节点 {} 参数无效：{e}", n.id))?;
        }
        if n.kind == "parallel" {
            parallel_params(&n).map_err(|e| format!("并行节点 {} 参数无效：{e}", n.id))?;
        }
        if n.kind == "skill_step" {
            let skill = n.params.get("skill").and_then(|v| v.as_str()).unwrap_or_default().trim();
            if skill.is_empty() {
                return Err(format!("技能步骤 {} 缺少技能 id", n.id));
            }
            // 表单把 params 存成 JSON 对象字符串（textarea），API 直发是对象——两形态都收
            if let Some(raw) = n.params.get("params") {
                let parsed: Option<serde_json::Map<String, serde_json::Value>> = match raw {
                    serde_json::Value::Object(o) => Some(o.clone()),
                    serde_json::Value::String(s) => serde_json::from_str(s).ok(),
                    _ => None,
                };
                match parsed {
                    Some(obj) if obj.keys().any(|k| k.trim().is_empty()) => {
                        return Err(format!("技能步骤 {} 有空白参数名", n.id));
                    }
                    Some(_) => {}
                    None => return Err(format!("技能步骤 {} 的 params 必须是对象（或 JSON 对象字符串）", n.id)),
                }
            }
            if !n.output_key.trim().is_empty()
                && !n.output_key.trim().chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err(format!("节点 {} 的输出名「{}」只允许字母数字与 -_", n.id, n.output_key.trim()));
            }
        }
        if n.kind == "mcp_tool" {
            for key in ["server", "tool"] {
                if n.params.get(key).and_then(|v| v.as_str()).unwrap_or_default().trim().is_empty() {
                    return Err(format!("MCP 工具节点 {} 缺少 {key}", n.id));
                }
            }
        }
        if n.kind == "script" {
            if n.params.get("code").and_then(|v| v.as_str()).unwrap_or_default().trim().is_empty() {
                return Err(format!("脚本节点 {} 缺少代码", n.id));
            }
            for d in script_domains(&n.params)? {
                if !valid_domain_entry(&d) {
                    return Err(format!("脚本节点 {} 的白名单域名无效：{d}（形如 example.com 或 *.example.com）", n.id));
                }
            }
        }
        index_of.insert(n.id.as_str(), i);
    }
    for (i, n) in def.nodes.iter().enumerate() {
        for target in [n.next.trim(), n.next_false.trim()] {
            if target.is_empty() {
                continue;
            }
            match index_of.get(target) {
                Some(&j) if j > i => {}
                _ => return Err("工作流分支不允许回环，只能指向后面的节点。".into()),
            }
        }
    }
    Ok(())
}

/// 子步骤白名单（loop_each / parallel 的 steps 只许复用六个既有动作节点；嵌套编排 / 触发 / 审批拒绝）
const ACTION_NODES: [&str; 6] = ["ai_analysis", "knowledge_search", "agent_execute", "save_knowledge", "create_task", "update_task"];

/// 子步骤数组结构与动作白名单校验（上限：单组 20 步，防病态配置）
fn check_steps(steps: &serde_json::Value) -> Res<()> {
    let arr = steps.as_array().ok_or("steps 必须是子步骤数组")?;
    if arr.is_empty() {
        return Err("至少要有一个子步骤".into());
    }
    if arr.len() > 20 {
        return Err("子步骤至多 20 个".into());
    }
    for s in arr {
        let kind = s.get("type").and_then(|v| v.as_str()).unwrap_or_default();
        if !ACTION_NODES.contains(&kind) {
            return Err(format!("子步骤只允许动作节点（{}），不支持：{kind}", ACTION_NODES.join(" / ")));
        }
    }
    Ok(())
}

/// 循环节点参数：items（数组字面量 / JSON 数组字符串，≤200 项；或 input_map.items 的 $nodes 引用）
/// + steps 子步骤
fn loop_params(n: &NodeDef) -> Res<()> {
    check_steps(n.params.get("steps").ok_or("缺少 steps 子步骤")?)?;
    match n.params.get("items") {
        Some(serde_json::Value::Array(a)) => {
            if a.len() > 200 {
                return Err("items 至多 200 项".into());
            }
        }
        Some(serde_json::Value::String(s)) => {
            let parsed: serde_json::Value =
                serde_json::from_str(s).map_err(|_| "items 字符串必须是 JSON 数组".to_string())?;
            if parsed.as_array().map(|a| a.len()).unwrap_or(0) > 200 {
                return Err("items 至多 200 项".into());
            }
        }
        Some(_) => return Err("items 必须是数组或 JSON 数组字符串".into()),
        None => {
            let r = n.input_map.get("items").and_then(|v| v.as_str()).unwrap_or_default();
            if !r.trim().starts_with("$nodes.") {
                return Err("必须提供 items（数组字面量、JSON 数组字符串或 input_map 的 $nodes 引用）".into());
            }
        }
    }
    Ok(())
}

/// 并行分支参数：branches（1..=8 支，每支为子步骤数组）；fork-join 语义：全部跑完节点才成功
fn parallel_params(n: &NodeDef) -> Res<()> {
    let branches = n
        .params
        .get("branches")
        .ok_or("缺少 branches 分支")?
        .as_array()
        .ok_or("branches 必须是数组的数组")?;
    if branches.is_empty() {
        return Err("至少要有一个分支".into());
    }
    if branches.len() > 8 {
        return Err("分支至多 8 个".into());
    }
    for b in branches {
        check_steps(b).map_err(|e| format!("分支子步骤无效：{e}"))?;
    }
    Ok(())
}

// ---------- T-111 三类新节点的参数解析与执行面 ----------

/// 技能步骤的系统提示词（沿 AI_NODE_SYSTEM 口径：技能提示词本体是用户消息）
const SKILL_NODE_SYSTEM: &str = "你是 Nova 工作流的技能执行节点。直接输出执行结果正文，不写开场白。";

/// 脚本沙箱事件（Rust → 桌面壳主进程）：payload = { id, script, allowed_domains, timeout_secs }，
/// 壳起 utilityProcess 跑完后经 `__workflow_script_complete` 带 id 回传（B4：`__` 前缀 = 壳内部命令）
pub const SCRIPT_EVENT: &str = "workflow-script-request";
/// 单脚本执行上限（秒）：壳侧超时杀 utilityProcess 进程，Rust 侧等 70s 收尾
pub const SCRIPT_TIMEOUT_SECS: i64 = 60;
/// Rust 侧等待回传的上限（壳的 60s 杀进程 + 回传余量）；测试形态调小成毫秒级
static SCRIPT_WAIT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(70_000);

#[cfg(test)]
fn set_script_wait_ms(ms: u64) {
    SCRIPT_WAIT_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

/// 脚本回传登记（script 节点阻塞等待 → 桌面壳回传解除）。key = 每次执行生成的唯一 id
static SCRIPT_WAITERS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, std::sync::mpsc::Sender<(bool, serde_json::Value, String)>>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// 桌面壳回传脚本结果（dispatch `__workflow_script_complete` 调用）：
/// 有在等的节点则投递返回 true；无（超时已放弃 / 重复回传）= false 静默丢弃
pub fn complete_script(id: &str, ok: bool, output: serde_json::Value, error: &str) -> bool {
    let tx = crate::util::lock(&SCRIPT_WAITERS).remove(id);
    match tx {
        Some(tx) => tx.send((ok, output, error.to_string())).is_ok(),
        None => false,
    }
}

/// 脚本节点执行：发沙箱请求（壳事件桥）→ 阻塞等回传。壳不在（Tauri 遗留形态 / 单元测试）= 超时报错
fn script_exec(app: &App, code: &str, domains: Vec<String>) -> Res<serde_json::Value> {
    let id = new_id("wsc");
    let (tx, rx) = std::sync::mpsc::channel::<(bool, serde_json::Value, String)>();
    crate::util::lock(&SCRIPT_WAITERS).insert(id.clone(), tx);
    app.emit_value(
        SCRIPT_EVENT,
        serde_json::json!({ "id": id, "script": code, "allowed_domains": domains, "timeout_secs": SCRIPT_TIMEOUT_SECS }),
    );
    let wait = std::time::Duration::from_millis(SCRIPT_WAIT_MS.load(std::sync::atomic::Ordering::Relaxed));
    match rx.recv_timeout(wait) {
        Ok((true, output, _)) => Ok(output),
        Ok((false, _, error)) => Err(if error.is_empty() { "脚本执行失败".into() } else { error }),
        Err(_) => {
            crate::util::lock(&SCRIPT_WAITERS).remove(&id);
            Err(format!("脚本沙箱在 {}s 内未回传结果（需要桌面壳执行脚本；或脚本超过 {}s 已被终止）", wait.as_secs(), SCRIPT_TIMEOUT_SECS))
        }
    }
}

/// 脚本节点白名单域名（params.allowed_domains）：数组或 JSON 数组字符串；缺省 = 空（全禁）
fn script_domains(params: &serde_json::Value) -> Res<Vec<String>> {
    match params.get("allowed_domains") {
        None | Some(serde_json::Value::Null) => Ok(Vec::new()),
        Some(serde_json::Value::Array(a)) => Ok(a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()),
        Some(serde_json::Value::String(s)) if s.trim().is_empty() => Ok(Vec::new()),
        Some(serde_json::Value::String(s)) => serde_json::from_str(s).map_err(|_| "allowed_domains 不是合法的 JSON 数组".to_string()),
        Some(_) => Err("allowed_domains 必须是字符串数组".into()),
    }
}

/// 白名单条目合法性：`example.com` 精确 / `*.example.com` 子域通配（执行侧同口径）
fn valid_domain_entry(entry: &str) -> bool {
    let host = entry.trim().trim_start_matches("*.").trim_start_matches('.');
    !host.is_empty() && host.len() <= 253 && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

/// 参数模板解析（T-61 skill_step 语义原样迁移）：{{prev.output}} / {{<输出名>}} → vars 里的值；
/// 未知占位原样保留（与技能参数替换「未声明的占位不动」同口径）；注入值超 20k 字符截断
const WF_INJECT_CAP: usize = 20_000;

static WF_VAR_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\{\{\s*([^{}]+?)\s*\}\}").unwrap());

fn wf_resolve(template: &str, vars: &HashMap<String, String>) -> String {
    WF_VAR_RE
        .replace_all(template, |c: &regex::Captures| match vars.get(c[1].trim()) {
            Some(v) => {
                let n = v.chars().count();
                if n > WF_INJECT_CAP {
                    format!("{}\n…（注入内容过长，已截断）", v.chars().take(WF_INJECT_CAP).collect::<String>())
                } else {
                    v.clone()
                }
            }
            None => c[0].to_string(),
        })
        .into_owned()
}

/// skill_step 的模板变量表：prev.output = 逆序最近一个有产出的前序动作节点（非触发/审批/编排）的
/// 文本输出；各前序节点声明的 output_key（迁移前的 {{输出名}}）同样映射
fn skill_vars(nodes: &[NodeDef], node: &NodeDef, outputs: &serde_json::Map<String, serde_json::Value>) -> HashMap<String, String> {
    let mut vars = HashMap::new();
    let Some(i) = nodes.iter().position(|n| n.id == node.id) else { return vars };
    let text_of = |o: &serde_json::Value| o.get("text").and_then(|t| t.as_str()).map(str::to_string).unwrap_or_else(|| o.to_string());
    for n in nodes[..i].iter().rev() {
        if matches!(n.kind.as_str(), "manual_trigger" | "event_trigger" | "schedule_trigger" | "file_trigger" | "webhook_trigger" | "human_approval") {
            continue;
        }
        let Some(out) = outputs.get(n.id.as_str()) else { continue };
        vars.entry("prev.output".to_string()).or_insert_with(|| text_of(out));
        if !n.output_key.is_empty() {
            vars.insert(n.output_key.clone(), text_of(out));
        }
    }
    vars
}

/// AI 运行时的配置目录（技能提示词渲染需要 home）：sidecar = 登记的 NOVA_HOME，壳形态 = config_dir
fn rt_home(rt: &crate::ai::AiRt) -> Res<std::path::PathBuf> {
    match rt {
        crate::ai::AiRt::Dir(p) => Ok(p.clone()),
        crate::ai::AiRt::Shell(h) => crate::settings::config_dir(h),
    }
}

// ---------- 定时表达式与文件模式（schedule / file 触发的参数解析） ----------

/// 定时表达式（TriggerDef.schedule）：`10s` / `5m` / `2h` / `1d` 间隔，或五段 cron
/// `分 时 日 月 周`（段支持 `*`、`*/步长`、`a-b`、`a,b`、`a-b/步长`；周日 = 0，兼容 7）。
#[derive(Clone, Debug, PartialEq)]
pub enum Schedule {
    /// 间隔秒数
    Interval(i64),
    /// 每段一个位集（值减基值后置位）；dom_any / dow_any 记该段是否为裸 `*`
    /// （标准 cron 语义：日与周都受限时命中其一即可）
    Cron { bits: [u64; 5], dom_any: bool, dow_any: bool },
}

/// 各段（基值, 取值个数）：分 0-59 / 时 0-23 / 日 1-31 / 月 1-12 / 周 0-7
const CRON_FIELDS: [(u64, u64); 5] = [(0, 60), (0, 24), (1, 31), (1, 12), (0, 7)];

pub fn parse_schedule(expr: &str) -> Res<Schedule> {
    let expr = expr.trim();
    for (unit, mul) in [("s", 1i64), ("m", 60i64), ("h", 3600i64), ("d", 86400i64)] {
        if let Some(num) = expr.strip_suffix(unit) {
            let n: i64 = num.parse().map_err(|_| format!("无法识别的定时表达式：{expr}"))?;
            let secs = n.checked_mul(mul).ok_or("间隔过大")?;
            if secs < 1 {
                return Err("间隔至少 1 秒".into());
            }
            if secs > 366 * 86400 {
                return Err("间隔最长 366 天".into());
            }
            return Ok(Schedule::Interval(secs));
        }
    }
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(format!("cron 需要 5 段（分 时 日 月 周）：{expr}"));
    }
    let mut bits = [0u64; 5];
    let mut dom_any = false;
    let mut dow_any = false;
    for (i, field) in fields.iter().enumerate() {
        let (b, any) = parse_cron_field(field, i)?;
        bits[i] = b;
        if i == 2 {
            dom_any = any;
        }
        if i == 4 {
            dow_any = any;
        }
    }
    Ok(Schedule::Cron { bits, dom_any, dow_any })
}

/// 一段的位集（值减基值后置位）与是否为裸 `*`
fn parse_cron_field(spec: &str, idx: usize) -> Res<(u64, bool)> {
    let (base, count) = CRON_FIELDS[idx];
    let mut bits = 0u64;
    let mut any = false;
    for item in spec.split(',') {
        let item = item.trim();
        let (range, step) = match item.split_once('/') {
            Some((r, s)) => (r, s.parse::<u64>().map_err(|_| format!("步长无效：{item}"))?.max(1)),
            None => (item, 1),
        };
        let (lo, hi) = if range == "*" {
            any = true;
            (base, base + count - 1)
        } else if let Some((a, b)) = range.split_once('-') {
            let (lo, hi) = (cron_value(a, base, count)?, cron_value(b, base, count)?);
            if lo > hi {
                return Err(format!("区间无效：{item}"));
            }
            (lo, hi)
        } else {
            let v = cron_value(range, base, count)?;
            (v, v)
        };
        let mut v = lo;
        while v <= hi {
            bits |= 1 << (v - base);
            v += step;
        }
    }
    Ok((bits, any))
}

/// 单值合法性（周字段的 7 归零为周日）
fn cron_value(v: &str, base: u64, count: u64) -> Res<u64> {
    let n: i64 = v.trim().parse().map_err(|_| format!("数值无效：{v}"))?;
    let n = if count == 7 && n == 7 { 0 } else { n };
    if n < base as i64 || n >= (base + count) as i64 {
        return Err(format!("取值超出范围：{v}"));
    }
    Ok(n as u64)
}

impl Schedule {
    /// from（秒）之后的下一次到期（秒）。cron 逐分钟扫描，当日/当月不命中按天跳，上限 366 天。
    pub fn next_after(&self, from: i64) -> i64 {
        match *self {
            Schedule::Interval(secs) => from + secs,
            Schedule::Cron { bits, dom_any, dow_any } => {
                use chrono::{Datelike, Duration, TimeZone, Timelike, Utc};
                let stamp = |secs: i64| Utc.timestamp_opt(secs, 0).single();
                let Some(start) = stamp(from) else { return from };
                let limit = start + Duration::days(366);
                let day_hit = |d: chrono::NaiveDate| -> bool {
                    let dom = (bits[2] >> (d.day() - 1)) & 1 != 0;
                    let dow = (bits[4] >> d.weekday().num_days_from_sunday()) & 1 != 0;
                    if dom_any && dow_any {
                        dom || dow
                    } else {
                        dom && dow
                    }
                };
                let mut cur = from.div_euclid(60) * 60 + 60;
                while let Some(t) = stamp(cur) {
                    if t >= limit {
                        return from;
                    }
                    let d = t.date_naive();
                    if (bits[3] >> (d.month() - 1)) & 1 == 0 || !day_hit(d) {
                        // 当月 / 当日不命中：跳到明天零点再扫（按天跳步，防长扫描）
                        cur += 86400;
                        if let Some(t2) = stamp(cur) {
                            cur = t2.with_hour(0).and_then(|t| t.with_minute(0)).and_then(|t| t.with_second(0)).unwrap_or(t2).timestamp();
                        }
                        continue;
                    }
                    if (bits[1] >> t.hour()) & 1 != 0 && (bits[0] >> t.minute()) & 1 != 0 {
                        return cur;
                    }
                    cur += 60;
                }
                from
            }
        }
    }
}

/// 文件触发的路径模式（TriggerDef.pattern）：`/` 分段的轻量 glob——`*` 单段内任意、
/// `**` 跨段任意、`?` 单字符。匹配对象是库内相对路径（watch.rs 回填，`/` 分隔）。
pub fn glob_match(pattern: &str, path: &str) -> bool {
    glob_segs(&glob_split(pattern), &glob_split(path))
}

fn glob_segs(pat: &[&str], val: &[&str]) -> bool {
    match pat.first() {
        None => val.is_empty(),
        Some(&"**") => (0..=val.len()).any(|skip| glob_segs(&pat[1..], &val[skip..])),
        Some(seg) => !val.is_empty() && glob_chars(seg, val[0]) && glob_segs(&pat[1..], &val[1..]),
    }
}

/// 单段通配（`*` / `?`）
fn glob_chars(pat: &str, val: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let v: Vec<char> = val.chars().collect();
    glob_go(&p, &v)
}

/// 切段（去空段）——闭包返回引用切片有生命周期麻烦，用普通函数
fn glob_split(s: &str) -> Vec<&str> {
    s.split('/').filter(|p| !p.is_empty()).collect()
}

fn glob_go(p: &[char], v: &[char]) -> bool {
    match p.first() {
        None => v.is_empty(),
        Some('*') => (0..=v.len()).any(|skip| glob_go(&p[1..], &v[skip..])),
        Some('?') => !v.is_empty() && glob_go(&p[1..], &v[1..]),
        Some(c) => v.first() == Some(c) && glob_go(&p[1..], &v[1..]),
    }
}

// ---------- 行结构与视图 ----------

#[derive(Clone, Debug)]
struct WorkflowRow {
    id: String,
    name: String,
    enabled: bool,
    definition_json: String,
    created_at: i64,
    updated_at: i64,
}

const WORKFLOW_SQL: &str = "SELECT id, name, enabled, definition_json, created_at, updated_at FROM workflows";

fn workflow_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkflowRow> {
    Ok(WorkflowRow {
        id: r.get(0)?,
        name: r.get(1)?,
        enabled: r.get::<_, i64>(2)? != 0,
        definition_json: r.get(3)?,
        created_at: r.get(4)?,
        updated_at: r.get(5)?,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WorkflowView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    /// 定义原文解析；解析不了给 null（界面按保存时的定义展示）
    pub definition: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

fn parse_json<T: serde::de::DeserializeOwned>(text: &str, fallback: T) -> T {
    serde_json::from_str(text).unwrap_or(fallback)
}

impl WorkflowRow {
    fn view(&self) -> WorkflowView {
        WorkflowView {
            id: self.id.clone(),
            name: self.name.clone(),
            enabled: self.enabled,
            definition: parse_json(&self.definition_json, serde_json::Value::Null),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
    fn def(&self) -> Res<WorkflowDef> {
        serde_json::from_str(&self.definition_json).map_err(|e| format!("工作流定义无法解析：{e}"))
    }
}

#[derive(Clone, Debug)]
struct RunRow {
    id: String,
    workflow_id: String,
    trigger_kind: String,
    event_id: String,
    state: String,
    current_node: String,
    error: String,
    created_at: i64,
    updated_at: i64,
}

const RUN_SQL: &str =
    "SELECT r.id, r.workflow_id, r.trigger_kind, r.event_id, r.state, r.current_node, r.error, r.created_at, r.updated_at FROM workflow_runs r";

fn run_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RunRow> {
    Ok(RunRow {
        id: r.get(0)?,
        workflow_id: r.get(1)?,
        trigger_kind: r.get(2)?,
        event_id: r.get(3)?,
        state: r.get(4)?,
        current_node: r.get(5)?,
        error: r.get(6)?,
        created_at: r.get(7)?,
        updated_at: r.get(8)?,
    })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WorkflowRunView {
    pub id: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub trigger_kind: String,
    pub event_id: String,
    pub state: String,
    pub current_node: String,
    pub error: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl RunRow {
    fn view(self, workflow_name: String) -> WorkflowRunView {
        WorkflowRunView {
            id: self.id,
            workflow_id: self.workflow_id,
            workflow_name,
            trigger_kind: self.trigger_kind,
            event_id: self.event_id,
            state: self.state,
            current_node: self.current_node,
            error: self.error,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct NodeLogView {
    pub id: String,
    pub run_id: String,
    pub node_id: String,
    pub node_type: String,
    pub state: String,
    pub attempt: i64,
    pub input: serde_json::Value,
    pub output: serde_json::Value,
    pub duration_ms: i64,
    pub error: String,
    pub created_at: i64,
    pub updated_at: i64,
}

// ---------- 状态机（PRD §3：主链 + 三失败态；completed / cancelled 终态不可逆） ----------

pub fn can_transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("created", "running")
            | ("created", "cancelled")
            | ("running", "waiting_approval")
            | ("waiting_approval", "running")
            | ("running", "completed")
            | ("running", "failed")
            | ("running", "cancelled")
            | ("running", "interrupted")
            | ("waiting_approval", "cancelled")
            | ("failed", "running")
            | ("interrupted", "running")
    )
}

pub fn set_run_state(conn: &Connection, root: &str, id: &str, to: &str) -> Res<()> {
    let row = get_run_row(conn, id)?.ok_or_else(|| format!("运行不存在：{id}"))?;
    if !can_transition(&row.state, to) {
        return Err(format!("不允许的状态变更：{} → {}（{}）", row.state, to, root));
    }
    conn.execute("UPDATE workflow_runs SET state = ?2, updated_at = ?3 WHERE id = ?1", params![id, to, now_secs()])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 启动清扫时写入 error 的文案（沿 research / orchestrator 的「重启中断」口径）
pub const INTERRUPTED_TEXT: &str = "上次工作流运行因应用退出中断。";

/// 审批驳回且无 next_false 的取消文案（PRD §4 原文）
pub const REJECT_NO_BRANCH_TEXT: &str = "该工作流在审批节点被驳回且无驳回分支，已取消运行。";

/// 手动运行停用工作流的文案（PRD §4 原文）
pub const DISABLED_TEXT: &str = "工作流已停用，请先启用再运行。";

// ---------- 读 ----------

fn get_workflow_row(conn: &Connection, id: &str) -> Res<Option<WorkflowRow>> {
    let mut stmt = conn.prepare(&format!("{WORKFLOW_SQL} WHERE id = ?1")).map_err(|e| e.to_string())?;
    stmt.query_row([id], workflow_row).optional().map_err(|e| e.to_string())
}

pub fn get_workflow(conn: &Connection, id: &str) -> Res<Option<WorkflowView>> {
    Ok(get_workflow_row(conn, id)?.map(|r| r.view()))
}

/// 工作流清单（最近更新的在前）
pub fn list_workflows(conn: &Connection, root: &str) -> Res<Vec<WorkflowView>> {
    let mut stmt = conn
        .prepare(&format!("{WORKFLOW_SQL} WHERE vault_root = ?1 ORDER BY updated_at DESC, rowid DESC"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([root], workflow_row).map_err(|e| e.to_string())?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?.iter().map(WorkflowRow::view).collect())
}

fn get_run_row(conn: &Connection, id: &str) -> Res<Option<RunRow>> {
    let mut stmt = conn.prepare(&format!("{RUN_SQL} WHERE r.id = ?1")).map_err(|e| e.to_string())?;
    stmt.query_row([id], run_row).optional().map_err(|e| e.to_string())
}

fn run_view(conn: &Connection, row: RunRow) -> Res<WorkflowRunView> {
    let name: String = conn
        .query_row("SELECT name FROM workflows WHERE id = ?1", [&row.workflow_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    Ok(row.view(name))
}

/// 执行历史（最近更新的在前）
pub fn list_runs(conn: &Connection, root: &str) -> Res<Vec<WorkflowRunView>> {
    let mut stmt = conn
        .prepare(&format!("{RUN_SQL} WHERE r.vault_root = ?1 ORDER BY r.updated_at DESC, r.rowid DESC"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([root], run_row).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?.into_iter().map(|row| run_view(conn, row)).collect()
}

/// 一次运行的节点日志（落库顺序，即执行顺序；同节点多次尝试按 attempt 排）
pub fn list_node_logs(conn: &Connection, run_id: &str) -> Res<Vec<NodeLogView>> {
    let mut stmt = conn
        .prepare(
            "SELECT id, run_id, node_id, node_type, state, attempt, input_json, output_json, duration_ms, error, created_at, updated_at
             FROM workflow_node_logs WHERE run_id = ?1 ORDER BY rowid",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([run_id], |r| {
            Ok(NodeLogView {
                id: r.get(0)?,
                run_id: r.get(1)?,
                node_id: r.get(2)?,
                node_type: r.get(3)?,
                state: r.get(4)?,
                attempt: r.get(5)?,
                input: parse_json(&r.get::<_, String>(6)?, serde_json::json!({})),
                output: parse_json(&r.get::<_, String>(7)?, serde_json::json!({})),
                duration_ms: r.get(8)?,
                error: r.get(9)?,
                created_at: r.get(10)?,
                updated_at: r.get(11)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

/// 运行上下文：已完成节点的输出（节点 id → output），引用解析与续跑判断都从这读。
/// 后写的覆盖先写的（同节点多次尝试取最后一次成功的）
fn context_outputs(conn: &Connection, run_id: &str) -> Res<serde_json::Map<String, serde_json::Value>> {
    let mut stmt = conn
        .prepare("SELECT node_id, output_json FROM workflow_node_logs WHERE run_id = ?1 AND state = 'succeeded' ORDER BY rowid")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([run_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut out = serde_json::Map::new();
    for row in rows {
        let (node_id, output) = row.map_err(|e| e.to_string())?;
        out.insert(node_id, parse_json(&output, serde_json::json!({})));
    }
    Ok(out)
}

/// 触发历史行（events 表投影；触发器配置 UI 的历史区直接消费）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EventView {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub source: String,
    pub timestamp: i64,
    pub correlation_id: String,
}

/// 触发历史（events 倒序，最近在前；limit 条）
pub fn list_events(conn: &Connection, root: &str, limit: i64) -> Res<Vec<EventView>> {
    let mut stmt = conn
        .prepare("SELECT id, type, source, timestamp, correlation_id FROM events WHERE vault_root = ?1 ORDER BY timestamp DESC, rowid DESC LIMIT ?2")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![root, limit], |r| {
            Ok(EventView { id: r.get(0)?, kind: r.get(1)?, source: r.get(2)?, timestamp: r.get(3)?, correlation_id: r.get(4)? })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

// ---------- 工作流 CRUD ----------

/// 新建（保存时校验定义；PRD §4 两条校验文案都在这里）
pub fn create_workflow(conn: &Connection, root: &str, name: &str, definition: serde_json::Value) -> Res<WorkflowView> {
    let name = name.trim();
    if name.is_empty() {
        return Err("工作流名称不能为空".into());
    }
    let mut def: WorkflowDef = serde_json::from_value(definition).map_err(|e| format!("工作流定义无法解析：{e}"))?;
    if def.trigger.kind == "webhook" && def.trigger.token.trim().is_empty() {
        def.trigger.token = new_id("wht"); // Webhook 调用令牌：服务端生成，保存时回填进定义
    }
    validate_def(&def)?;
    let now = now_secs();
    let id = new_id("wf");
    conn.execute(
        "INSERT INTO workflows (id, vault_root, name, enabled, definition_json, created_at, updated_at) VALUES (?1, ?2, ?3, 1, ?4, ?5, ?5)",
        params![id, root, name, serde_json::to_string(&def).map_err(|e| e.to_string())?, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(get_workflow(conn, &id)?.unwrap_or_else(|| unreachable!("刚插入的行必须能读回来")))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct WorkflowPatch {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub definition: Option<serde_json::Value>,
}

/// 逐字段补丁（启停 / 改名 / 换定义；换定义同样过保存校验）
pub fn patch_workflow(conn: &Connection, id: &str, patch: WorkflowPatch) -> Res<WorkflowView> {
    let row = get_workflow_row(conn, id)?.ok_or_else(|| format!("工作流不存在：{id}"))?;
    if let Some(name) = &patch.name {
        if name.trim().is_empty() {
            return Err("工作流名称不能为空".into());
        }
    }
    let def_json = match &patch.definition {
        Some(value) => {
            let mut def: WorkflowDef = serde_json::from_value(value.clone()).map_err(|e| format!("工作流定义无法解析：{e}"))?;
            if def.trigger.kind == "webhook" && def.trigger.token.trim().is_empty() {
                def.trigger.token = new_id("wht");
            }
            validate_def(&def)?;
            serde_json::to_string(&def).map_err(|e| e.to_string())?
        }
        None => row.definition_json.clone(),
    };
    conn.execute(
        "UPDATE workflows SET name = COALESCE(?2, name), enabled = COALESCE(?3, enabled), definition_json = ?4, updated_at = ?5 WHERE id = ?1",
        params![
            id,
            patch.name.as_deref().map(str::trim),
            patch.enabled.map(|v| v as i64),
            def_json,
            now_secs()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(get_workflow(conn, id)?.unwrap_or_else(|| unreachable!("刚更新过的行必须能读回来")))
}

/// 删除（定义 + 全部运行与节点日志一并清；三连删在写连接里，行级原子）
pub fn delete_workflow(conn: &Connection, root: &str, id: &str) -> Res<()> {
    // 补跑待决一并摘除（删掉的任务不再提示）
    crate::util::lock(&CATCHUP_PENDING).remove(&(root.to_string(), id.to_string()));
    get_workflow_row(conn, id)?.ok_or_else(|| format!("工作流不存在：{id}"))?;
    conn.execute(
        "DELETE FROM workflow_node_logs WHERE run_id IN (SELECT id FROM workflow_runs WHERE workflow_id = ?1)",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM workflow_runs WHERE workflow_id = ?1", params![id]).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM workflows WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- T-111 迁移器：orchestrator T-61 的技能编排工作流（.nova/workflows/<名>.json）→ 统一引擎 ----------

/// 旧 T-61 定义的形状（steps 顺序 + 参数模板 + 命名输出）；未知字段忽略
#[derive(Deserialize)]
struct LegacyWf {
    #[serde(default)]
    name: String,
    #[serde(default)]
    runtime: String,
    #[serde(default)]
    steps: Vec<LegacyStep>,
}

#[derive(Deserialize)]
struct LegacyStep {
    #[serde(default)]
    skill: String,
    #[serde(default)]
    params: HashMap<String, String>,
    #[serde(rename = "as", default)]
    output_as: String,
}

/// 旧定义 → 统一引擎定义：manual 触发 + skill_step 线性链。参数模板原样保留（执行期解析
/// {{prev.output}} / {{输出名}}，见 skill_vars）；runtime 字段保留进节点 params 作 provenance
/// （执行一律走 AI 运行时活跃条目投影，不再直连 CLI）。
fn legacy_def(legacy: LegacyWf) -> Res<WorkflowDef> {
    if legacy.steps.is_empty() {
        return Err("旧定义没有步骤".into());
    }
    let mut nodes = Vec::with_capacity(legacy.steps.len() + 1);
    nodes.push(NodeDef {
        id: "t1".into(),
        kind: "manual_trigger".into(),
        params: serde_json::json!({}),
        input_map: serde_json::json!({}),
        output_key: String::new(),
        on_error: String::new(),
        retry: RetryDef::default(),
        next: "s1".into(),
        next_false: String::new(),
    });
    for (i, s) in legacy.steps.iter().enumerate() {
        nodes.push(NodeDef {
            id: format!("s{}", i + 1),
            kind: "skill_step".into(),
            params: serde_json::json!({ "skill": s.skill, "params": s.params, "runtime": legacy.runtime }),
            input_map: serde_json::json!({}),
            output_key: s.output_as.trim().to_string(),
            on_error: String::new(),
            retry: RetryDef::default(),
            next: if i + 1 < legacy.steps.len() { format!("s{}", i + 2) } else { String::new() },
            next_false: String::new(),
        });
    }
    Ok(WorkflowDef { trigger: TriggerDef { kind: "manual".into(), event_type: String::new(), event_filter: String::new(), schedule: String::new(), pattern: String::new(), token: String::new() }, nodes })
}

/// 迁移库内 .nova/workflows/ 的旧定义 → workflows 表。成功的删定义与运行历史文件（运行历史不迁：
/// 运行史已由统一引擎落库），失败的保留原文件并汇总进返回错误（下次工作流清单拉取自动重试）。
pub fn migrate_legacy_workflows(app: &App, root: &str) -> Vec<String> {
    let dir = std::path::Path::new(root).join(".nova").join("workflows");
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".json") && !n.ends_with(".runs.json"))
        .collect();
    names.sort();
    let mut errors = Vec::new();
    for name in names {
        let stem = name.trim_end_matches(".json").to_string();
        let migrated = app.db().with(root, |c| {
            let text = std::fs::read_to_string(dir.join(&name)).map_err(|e| e.to_string())?;
            let legacy: LegacyWf = serde_json::from_str(&text).map_err(|e| format!("旧定义解析失败：{e}"))?;
            // 工作流名 = 旧定义 name（缺省回落文件名）；名字走 workflows 表列，定义本体不含
            let wf_name = if legacy.name.trim().is_empty() { stem.clone() } else { legacy.name.trim().to_string() };
            let def = legacy_def(legacy)?;
            create_workflow(c, root, &wf_name, serde_json::to_value(&def).map_err(|e| e.to_string())?)
        });
        match migrated {
            Ok(_) => {
                let _ = std::fs::remove_file(dir.join(&name));
                let _ = std::fs::remove_file(dir.join(format!("{stem}.runs.json")));
            }
            Err(e) => errors.push(format!("{name}：{e}")),
        }
    }
    if !errors.is_empty() {
        tracing::warn!("旧技能编排工作流迁移未完成：{}", errors.join("；"));
    }
    errors
}

// ---------- 运行的发起 / 取消 / 审批 / 清扫 / 续跑 ----------

/// 手动运行（PRD §4：停用的工作流拒绝手动运行）
pub fn start_manual_run(conn: &Connection, root: &str, workflow_id: &str) -> Res<WorkflowRunView> {
    let wf = get_workflow_row(conn, workflow_id)?.ok_or_else(|| format!("工作流不存在：{workflow_id}"))?;
    if !wf.enabled {
        return Err(DISABLED_TEXT.into());
    }
    let now = now_secs();
    let id = new_id("wrun");
    conn.execute(
        "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'manual', '', 'created', ?4, ?4)",
        params![id, root, workflow_id, now],
    )
    .map_err(|e| e.to_string())?;
    run_view(conn, get_run_row(conn, &id)?.unwrap_or_else(|| unreachable!("刚插入的行必须能读回来")))
}

/// 用户取消：created / running / waiting_approval → cancelled（终态）。
/// 当前节点的在途日志记 error=「用户取消」（running → failed；审批挂起 waiting → skipped）
pub fn cancel_run(conn: &Connection, root: &str, id: &str) -> Res<WorkflowRunView> {
    let row = get_run_row(conn, id)?.ok_or_else(|| format!("运行不存在：{id}"))?;
    let _ = root;
    if !can_transition(&row.state, "cancelled") {
        return Err(format!("运行当前状态（{}）不可取消", row.state));
    }
    let now = now_secs();
    let n = conn.execute(
        "UPDATE workflow_runs SET state = 'cancelled', updated_at = ?3 WHERE id = ?1 AND state = ?2",
        params![id, row.state, now],
    )
    .map_err(|e| e.to_string())?;
    gate_updated(conn, id, n, "不可取消")?;
    conn.execute(
        "UPDATE workflow_node_logs SET state = 'failed', error = '用户取消', updated_at = ?3 WHERE run_id = ?1 AND node_id = ?2 AND state = 'running'",
        params![id, row.current_node, now],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE workflow_node_logs SET state = 'skipped', error = '用户取消', updated_at = ?3 WHERE run_id = ?1 AND node_id = ?2 AND state = 'waiting'",
        params![id, row.current_node, now],
    )
    .map_err(|e| e.to_string())?;
    run_view(conn, get_run_row(conn, id)?.unwrap_or_else(|| unreachable!("刚更新过的行必须能读回来")))
}

/// T-09 rows-affected 判定：带状态闸门的 UPDATE 命中 0 行 = 「读校验 → 写入」的微秒间隙里
/// 状态被并发推进（用户取消 / 清扫）。回读现态报错（沿用各入口既定文案），杜绝静默空写后
/// 按过期假设继续（空批准 / 空取消 / 终态运行被复活）。
fn gate_updated(conn: &Connection, run_id: &str, affected: usize, denied: &str) -> Res<()> {
    if affected > 0 {
        return Ok(());
    }
    let state = get_run_row(conn, run_id)?.map(|r| r.state).unwrap_or_default();
    Err(format!("运行当前状态（{state}）{denied}"))
}
/// 审批闸门（复用确认闸门语义）：批准 → 节点 succeeded、走 next；驳回 → 走 next_false，
/// 无驳回分支则取消运行（PRD §4 文案）。审批后续节点在调用方线程继续执行。
/// 运行状态闸门先行（T-09）：0 行 = 「读校验 → 写入」微秒间隙被并发推进，报错收场不静默
pub fn approve_run(app: &App, rt: Option<&crate::ai::AiRt>, root: &str, run_id: &str, approved: bool) -> Res<WorkflowRunView> {
    let row = get_run_row_with(app, root, run_id)?;
    if row.state != "waiting_approval" {
        return Err(format!("运行当前状态（{}）不在审批挂起", row.state));
    }
    let def = workflow_def_with(app, root, &row.workflow_id)?;
    let node = def
        .nodes
        .iter()
        .find(|n| n.id == row.current_node)
        .ok_or_else(|| format!("审批节点不存在：{}", row.current_node))?
        .clone();
    if node.kind != "human_approval" {
        return Err(format!("当前节点（{}）不是人工审批", node.id));
    }
    let now = now_secs();
    let output = serde_json::json!({ "approved": approved }).to_string();
    if !approved && node.next_false.trim().is_empty() {
        app.db().with(root, |c| {
            let n = c
                .execute(
                    "UPDATE workflow_runs SET state = 'cancelled', error = ?2, current_node = '', updated_at = ?3 WHERE id = ?1 AND state = 'waiting_approval'",
                    params![run_id, REJECT_NO_BRANCH_TEXT, now],
                )
                .map_err(|e| e.to_string())?;
            gate_updated(c, run_id, n, "不在审批挂起")?;
            c.execute(
                "UPDATE workflow_node_logs SET state = 'failed', error = ?3, updated_at = ?4 WHERE run_id = ?1 AND node_id = ?2 AND state = 'waiting'",
                params![run_id, node.id, REJECT_NO_BRANCH_TEXT, now],
            )
            .map_err(|e| e.to_string())
        })?;
        return get_run_with(app, root, run_id);
    }
    let follower = if approved { node.next.trim().to_string() } else { node.next_false.trim().to_string() };
    app.db().with(root, |c| {
        let n = if follower.is_empty() {
            c.execute(
                "UPDATE workflow_runs SET state = 'running', current_node = '', updated_at = ?2 WHERE id = ?1 AND state = 'waiting_approval'",
                params![run_id, now],
            )
            .map_err(|e| e.to_string())?
        } else {
            c.execute(
                "UPDATE workflow_runs SET state = 'running', current_node = ?2, updated_at = ?3 WHERE id = ?1 AND state = 'waiting_approval'",
                params![run_id, follower, now],
            )
            .map_err(|e| e.to_string())?
        };
        gate_updated(c, run_id, n, "不在审批挂起")?;
        c.execute(
            "UPDATE workflow_node_logs SET state = 'succeeded', output_json = ?3, updated_at = ?4 WHERE run_id = ?1 AND node_id = ?2 AND state = 'waiting'",
            params![run_id, node.id, output, now],
        )
        .map_err(|e| e.to_string())
    })?;
    if follower.is_empty() {
        app.db().with(root, |c| {
            let n = c
                .execute(
                    "UPDATE workflow_runs SET state = 'completed', updated_at = ?2 WHERE id = ?1 AND state = 'running'",
                    params![run_id, now_secs()],
                )
                .map_err(|e| e.to_string())?;
            gate_updated(c, run_id, n, "不在审批挂起")
        })?;
        notify_run_finished(app, root, &row.workflow_id, "completed", "");
        return get_run_with(app, root, run_id);
    }
    execute_run(app, rt, root, run_id)
}

/// 重启清扫（沿 sweep_runs）：running → interrupted；waiting_approval 是人工闸门，跨重启保留不动
pub fn sweep_runs(conn: &Connection, root: &str) -> Res<usize> {
    conn.execute(
        "UPDATE workflow_runs SET state = 'interrupted', error = ?2, updated_at = ?3 WHERE vault_root = ?1 AND state = 'running'",
        params![root, INTERRUPTED_TEXT, now_secs()],
    )
    .map_err(|e| e.to_string())
}

/// 重跑（failed / interrupted → running）：自首个未完成节点续跑（沿 failed→planning 先例）
pub fn resume_run(app: &App, rt: Option<&crate::ai::AiRt>, root: &str, run_id: &str) -> Res<WorkflowRunView> {
    let row = get_run_row_with(app, root, run_id)?;
    if !matches!(row.state.as_str(), "failed" | "interrupted") {
        return Err(format!("运行当前状态（{}）不能重跑，只有失败或中断的运行可以续跑", row.state));
    }
    let def = workflow_def_with(app, root, &row.workflow_id)?;
    let done = app.db().with_read(root, |c| context_outputs(c, run_id))?;
    let next = def
        .nodes
        .iter()
        .find(|n| !done.contains_key(n.id.as_str()))
        .map(|n| n.id.clone())
        .ok_or("没有可续跑的节点：全部节点都已完成")?;
    app.db().with(root, |c| {
        let n = c
            .execute(
                "UPDATE workflow_runs SET state = 'running', current_node = ?2, error = '', updated_at = ?3 WHERE id = ?1 AND state IN ('failed', 'interrupted')",
                params![run_id, next, now_secs()],
            )
            .map_err(|e| e.to_string())?;
        gate_updated(c, run_id, n, "不能重跑，只有失败或中断的运行可以续跑")
    })?;
    execute_run(app, rt, root, run_id)
}

// ---------- 运行时（逐节点执行 / 重试 / 节点日志 / 取消点） ----------

/// 执行引擎：从 current_node 起逐节点推进，following next / next_false，尾节点（next 为空）完成运行。
/// 每个节点先写 running 日志再执行（取消据此定位在途节点），每个 attempt 更新同一行。
/// 运行在节点间被取消（state 不再是 running）时立即收场，不再回写
pub fn execute_run(app: &App, rt: Option<&crate::ai::AiRt>, root: &str, run_id: &str) -> Res<WorkflowRunView> {
    loop {
        let row = get_run_row_with(app, root, run_id)?;
        if row.state != "running" {
            // 用户取消 / 清扫 / 审批挂起：外部已推进状态，这里只回读
            return get_run_with(app, root, run_id);
        }
        let def = workflow_def_with(app, root, &row.workflow_id)?;
        // current_node 为空 = 首节点开始（发起运行刚进 running）；指向已删除的节点按错误收场
        let node = match def.nodes.iter().find(|n| n.id == row.current_node) {
            Some(n) => n.clone(),
            None if row.current_node.is_empty() => {
                let first = def.nodes.first().ok_or("工作流至少要有一个触发节点")?.clone();
                app.db().with(root, |c| {
                    c.execute(
                        "UPDATE workflow_runs SET current_node = ?2, updated_at = ?3 WHERE id = ?1",
                        params![run_id, first.id, now_secs()],
                    )
                    .map_err(|e| e.to_string())
                })?;
                first
            }
            None => return Err(format!("节点不存在：{}", row.current_node)),
        };

        // 人工审批：挂起等待（不进重试环，审批命令负责恢复推进）
        if node.kind == "human_approval" {
            let input = resolve_input(&node, &app.db().with_read(root, |c| context_outputs(c, run_id))?)?;
            let now = now_secs();
            app.db().with(root, |c| {
                c.execute(
                    "INSERT INTO workflow_node_logs (id, run_id, node_id, node_type, state, attempt, input_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, 'waiting', 1, ?5, ?6, ?6)",
                    params![new_id("nlog"), run_id, node.id, node.kind, input.to_string(), now],
                )
                .map_err(|e| e.to_string())?;
                c.execute(
                    "UPDATE workflow_runs SET state = 'waiting_approval', updated_at = ?2 WHERE id = ?1 AND state = 'running'",
                    params![run_id, now],
                )
                .map_err(|e| e.to_string())
            })?;
            return get_run_with(app, root, run_id);
        }

        let outputs = app.db().with_read(root, |c| context_outputs(c, run_id))?;
        let input = resolve_input(&node, &outputs)?;
        let max_attempts = node.retry.max_attempts.clamp(1, 10);
        let event_payload = event_payload_with(app, root, &row.event_id)?;
        let mut outcome: Result<serde_json::Value, String> = Ok(serde_json::json!({}));
        for attempt in 1..=max_attempts {
            let log_id = new_id("nlog");
            let started = Instant::now();
            app.db().with(root, |c| {
                c.execute(
                    "INSERT INTO workflow_node_logs (id, run_id, node_id, node_type, state, attempt, input_json, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, 'running', ?5, ?6, ?7, ?7)",
                    params![log_id, run_id, node.id, node.kind, attempt, input.to_string(), now_secs()],
                )
                .map_err(|e| e.to_string())
            })?;
            outcome = exec_node_once(app, rt, root, &def.nodes, &node, &input, &outputs, &event_payload);
            let (state, output, error) = match &outcome {
                Ok(v) => ("succeeded".to_string(), v.to_string(), String::new()),
                Err(e) => ("failed".to_string(), serde_json::json!({}).to_string(), e.clone()),
            };
            app.db().with(root, |c| {
                c.execute(
                    "UPDATE workflow_node_logs SET state = ?2, output_json = ?3, duration_ms = ?4,
                     error = (CASE WHEN error = '用户取消' THEN error ELSE ?5 END), updated_at = ?6 WHERE id = ?1",
                    params![log_id, state, output, started.elapsed().as_millis() as i64, error, now_secs()],
                )
                .map_err(|e| e.to_string())
            })?;
            // 节点执行期间用户取消：状态已外部推进，立即收场（cancel_run 已在在途日志记「用户取消」）
            if app.db().with_read(root, |c| Ok::<String, String>(get_run_row(c, run_id)?.map(|r| r.state).unwrap_or_default()))? != "running" {
                return get_run_with(app, root, run_id);
            }
            if outcome.is_ok() {
                break;
            }
        }

        match &outcome {
            Ok(_) => {
                advance(app, root, run_id, node.next.trim())?;
                if node.next.trim().is_empty() {
                    // 通知开关（T-130①）：agent 节点 params.notify=false = 完成不打扰（失败仍按既有口径通知）
                    if node.params.get("notify") != Some(&serde_json::Value::Bool(false)) {
                        notify_run_finished(app, root, &row.workflow_id, "completed", "");
                    }
                    return get_run_with(app, root, run_id);
                }
            }
            Err(error) => {
                if node.on_error == "continue" {
                    // 容错：最后一次失败的日志改 skipped，走 next_false（没有则沿 next）
                    app.db().with(root, |c| {
                        c.execute(
                            "UPDATE workflow_node_logs SET state = 'skipped' WHERE run_id = ?1 AND node_id = ?2 AND attempt = ?3",
                            params![run_id, node.id, max_attempts],
                        )
                        .map_err(|e| e.to_string())
                    })?;
                    let follower = if node.next_false.trim().is_empty() { node.next.trim().to_string() } else { node.next_false.trim().to_string() };
                    advance(app, root, run_id, &follower)?;
                    if follower.is_empty() {
                        return get_run_with(app, root, run_id);
                    }
                } else {
                    // 重试耗尽且 on_error=fail：run → failed，error = 节点原始错误（PRD §4）
                    app.db().with(root, |c| {
                        c.execute(
                            "UPDATE workflow_runs SET state = 'failed', error = ?2, updated_at = ?3 WHERE id = ?1 AND state = 'running'",
                            params![run_id, error, now_secs()],
                        )
                        .map_err(|e| e.to_string())
                    })?;
                    notify_run_finished(app, root, &row.workflow_id, "failed", error);
                    return get_run_with(app, root, run_id);
                }
            }
        }
    }
}

/// 推进 current_node；后继为空 = 运行完成
fn advance(app: &App, root: &str, run_id: &str, follower: &str) -> Res<()> {
    app.db().with(root, |c| {
        if follower.is_empty() {
            c.execute(
                "UPDATE workflow_runs SET state = 'completed', current_node = '', updated_at = ?2 WHERE id = ?1 AND state = 'running'",
                params![run_id, now_secs()],
            )
            .map_err(|e| e.to_string())?;
        } else {
            c.execute(
                "UPDATE workflow_runs SET current_node = ?2, updated_at = ?3 WHERE id = ?1 AND state = 'running'",
                params![run_id, follower, now_secs()],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok::<(), String>(())
    })
}

/// input_map 解析（PRD §1）：字面量直取；`$nodes.<node_id>.<output_key>` 引用前序成功节点的输出
/// （节点输出是字符串时按 `text` 键取）。引用不到 = 节点错误
fn resolve_input(node: &NodeDef, outputs: &serde_json::Map<String, serde_json::Value>) -> Res<serde_json::Value> {
    let mut params = node.params.as_object().cloned().unwrap_or_default();
    if let Some(map) = node.input_map.as_object() {
        for (key, value) in map {
            let raw = value.as_str().unwrap_or_default();
            let resolved = match raw.strip_prefix("$nodes.") {
                Some(rest) => {
                    let (node_id, output_key) = rest.split_once('.').ok_or_else(|| format!("非法的节点引用：{raw}"))?;
                    let out = outputs.get(node_id).ok_or_else(|| format!("引用的节点还没有输出：{raw}"))?;
                    if let Some(text) = out.as_str() {
                        if output_key == "text" {
                            serde_json::Value::String(text.to_string())
                        } else {
                            return Err(format!("引用的节点输出不存在：{raw}"));
                        }
                    } else {
                        out.get(output_key)
                            .cloned()
                            .ok_or_else(|| format!("引用的节点输出不存在：{raw}"))?
                    }
                }
                None => serde_json::Value::String(raw.to_string()),
            };
            params.insert(key.clone(), resolved);
        }
    }
    Ok(serde_json::Value::Object(params))
}

/// 触发事件的 payload（恢复一律从表读）
fn event_payload_with(app: &App, root: &str, event_id: &str) -> Res<serde_json::Value> {
    if event_id.is_empty() {
        return Ok(serde_json::json!({}));
    }
    app.db().with_read(root, |c| {
        let raw: String = c
            .query_row("SELECT payload_json FROM events WHERE id = ?1", [event_id], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or_else(|| "{}".into());
        Ok::<serde_json::Value, String>(parse_json(&raw, serde_json::json!({})))
    })
}

/// 节点参数取结构化值：数组 / 对象直取（API 定义），字符串按 JSON 解析（表单输入都是字符串）
fn json_param(input: &serde_json::Value, key: &str, what: &str) -> Res<serde_json::Value> {
    match input.get(key) {
        Some(v @ (serde_json::Value::Array(_) | serde_json::Value::Object(_))) => Ok(v.clone()),
        Some(serde_json::Value::String(s)) => serde_json::from_str(s).map_err(|_| format!("{what} 不是合法的 JSON")),
        _ => Err(format!("{what} 不能为空")),
    }
}

/// 子步骤 input_map 里的 `$item` / `$item.<key>` 替换为当前列表项（其余键原样保留）
fn sub_item(map: &serde_json::Value, item: &serde_json::Value) -> serde_json::Value {
    let Some(obj) = map.as_object() else { return map.clone() };
    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        let replaced = match v.as_str() {
            Some("$item") => Some(item.clone()),
            Some(s) => s.strip_prefix("$item.").and_then(|key| item.get(key)).cloned(),
            None => None,
        };
        out.insert(k.clone(), replaced.unwrap_or_else(|| v.clone()));
    }
    serde_json::Value::Object(out)
}

/// 逐个执行子步骤（loop 每项一轮 / parallel 每分支一轮），返回最后一步的输出。
/// 子步骤失败直接上抛（节点级 on_error / 重试语义由引擎统一处理）；触发的运行不在这层。
fn run_steps(
    app: &App,
    rt: Option<&crate::ai::AiRt>,
    root: &str,
    steps: &[serde_json::Value],
    item: &serde_json::Value,
) -> Res<serde_json::Value> {
    // 子步骤拿不到定义与运行上下文（def 只在 execute_run 侧）——skill_step 的模板变量与
    // $nodes 引用在子步骤里都不可用（白名单本就不放它们进来）
    let no_outputs = serde_json::Map::new();
    let mut last = serde_json::json!({});
    for (j, s) in steps.iter().enumerate() {
        let node = NodeDef {
            id: format!("$step{j}"),
            kind: s.get("type").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            params: s.get("params").cloned().unwrap_or_default(),
            input_map: sub_item(&s.get("input_map").cloned().unwrap_or_default(), item),
            output_key: String::new(),
            on_error: String::new(),
            retry: RetryDef::default(),
            next: String::new(),
            next_false: String::new(),
        };
        let input = resolve_input(&node, &no_outputs)?;
        last = exec_node_once(app, rt, root, &[], &node, &input, &no_outputs, &serde_json::json!({}))?;
    }
    Ok(last)
}

// ---------- T-130①：agent_execute 的派发参数面（外部 CLI 走 T-114 管线；nova-pi 走前端工具环） ----------

/// nova-pi（pi-sdk）执行的派发事件（Rust → 渲染层）：payload = { id, root, goal, thinking }，
/// 前端 piRuntime 工具环跑一轮后经 automation_agent_complete 带 id 回传（脚本沙箱同构）。
pub const AGENT_PI_EVENT: &str = "workflow-agent-request";
/// nova-pi 回传等待上限（秒）：与外部 CLI 的看门狗同量级（工具环可能长跑）；测试形态调小
const AGENT_PI_WAIT_SECS: u64 = 1800;
static AGENT_PI_WAIT_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(AGENT_PI_WAIT_SECS * 1000);

#[cfg(test)]
fn set_agent_pi_wait_ms(ms: u64) {
    AGENT_PI_WAIT_MS.store(ms, std::sync::atomic::Ordering::Relaxed);
}

/// 回传登记表（每次执行生成唯一 id）
static AGENT_PI_WAITERS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, std::sync::mpsc::Sender<(bool, String, String)>>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// 渲染层回传 nova-pi 结果（dispatch automation_agent_complete）：有在等的节点投递返回 true；
/// 无（超时已放弃 / 重复回传）= false 静默丢弃
pub fn complete_agent_pi(id: &str, ok: bool, output: String, error: &str) -> bool {
    let tx = crate::util::lock(&AGENT_PI_WAITERS).remove(id);
    match tx {
        Some(tx) => tx.send((ok, output, error.to_string())).is_ok(),
        None => false,
    }
}

/// agent_execute 的执行派发：外部 CLI（claude / codex / opencode / pi→pi-cli / omp）走
/// agent_task（T-114/T-119 管线：只读白名单 + 运行坞卡 + 步骤流），阻塞轮询到终态取产出；
/// nova-pi（pi-sdk）发 AGENT_PI_EVENT 交前端工具环，阻塞等回传。会话恢复锚不用于自动化任务：
/// 每轮新会话（裁定⑥）。返回 (任务 id, 产出文本)。
fn dispatch_agent(app: &App, root: &str, goal: &str, runtime: &str, thinking: &str, timeout_secs: u64) -> Res<(String, String)> {
    if runtime == "pi-sdk" {
        let output = pi_turn_via_frontend(app, root, goal, thinking)?;
        return Ok((String::new(), output));
    }
    // settings 口径 'pi' = 系统 pi CLI，网关注册名 pi-cli（前端 gatewayIdOf 同映射）
    let runtime = if runtime == "pi" { "pi-cli" } else { runtime };
    let task = crate::agent_task::spawn(app, root, goal, runtime, timeout_secs, "task", None)?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(timeout_secs + 60);
    loop {
        if let Some(v) = crate::agent_task::status(&task.id) {
            match v.state.as_str() {
                "done" => return Ok((task.id, v.output)),
                "failed" | "killed" => {
                    return Err(if v.error.is_empty() { format!("Agent 执行未完成（{}）", v.state) } else { v.error })
                }
                _ => {}
            }
        }
        if std::time::Instant::now() >= deadline {
            return Err(format!("Agent 执行超过 {}s 未完成，已放弃等待（看门狗随后会停掉该任务）", timeout_secs));
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
}

/// nova-pi（pi-sdk）执行：Rust 不代跑 pi 工具环——发 AGENT_PI_EVENT 给渲染层（piRuntime 跑一轮，
/// thinking = 任务卡选择的思考强度，随轮映射模型条目），阻塞等 automation_agent_complete 回传。
/// 壳不在（遗留形态 / 单元测试）或超时未回传 = 节点错误。
fn pi_turn_via_frontend(app: &App, root: &str, goal: &str, thinking: &str) -> Res<String> {
    let id = new_id("wag");
    let (tx, rx) = std::sync::mpsc::channel::<(bool, String, String)>();
    crate::util::lock(&AGENT_PI_WAITERS).insert(id.clone(), tx);
    app.emit_value(AGENT_PI_EVENT, serde_json::json!({ "id": id, "root": root, "goal": goal, "thinking": thinking }));
    let wait = std::time::Duration::from_millis(AGENT_PI_WAIT_MS.load(std::sync::atomic::Ordering::Relaxed));
    match rx.recv_timeout(wait) {
        Ok((true, output, _)) => Ok(output),
        Ok((false, _, error)) => Err(if error.is_empty() { "nova-pi 执行失败".into() } else { error }),
        Err(_) => {
            crate::util::lock(&AGENT_PI_WAITERS).remove(&id);
            Err(format!("nova-pi 执行在 {}s 内未回传结果（需要桌面壳渲染层执行；或任务超过上限已放弃）", wait.as_secs()))
        }
    }
}

/// 任务节点的项目解析（T-162）：先按卡路径直认，再按卡名在 projects_folder 里找。都没有 = 节点错误
fn resolve_card(app: &App, root: &str, project: &str) -> Res<String> {
    let project = project.trim();
    if project.is_empty() {
        return Err("任务节点的项目不能为空（项目卡的路径或名称）".into());
    }
    let config = app.handle().and_then(|h| crate::settings::load(h).ok()).unwrap_or_default();
    let folder = crate::settings::sanitize_projects_folder(&config.projects_folder);
    let hit: Option<String> = app
        .db()
        .with_read(root, |c| -> Result<Option<String>, String> {
            if crate::projects::is_card(c, project)? {
                return Ok(Some(project.to_string()));
            }
            let prefix = format!("{folder}/%");
            let mut stmt = c.prepare("SELECT path, body FROM notes WHERE path LIKE ?1 AND substr(path, -3) = '.md'").map_err(|e| e.to_string())?;
            let rows = stmt.query_map([prefix], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
            for row in rows {
                let (path, body) = row.map_err(|e| e.to_string())?;
                if let Some(card) = crate::projects::parse_card(&path, &body) {
                    if card.name == project {
                        return Ok(Some(path));
                    }
                }
            }
            Ok(None)
        })
        .map_err(|e| e)?;
    hit.ok_or_else(|| format!("项目不存在：{project}"))
}

/// agent_execute 的产物落盘（T-130①）：单文件 = <output_dir>/<日期>.md（同日重跑自动加序号）。
/// Nova 写盘（创建任务即授权，合规则 9(3)）；agent 保持只读白名单，Nova 只写这一个产物文件。
/// 沿 save_knowledge 落盘语义：safe_join 防越界 → 唯一化路径 → 自写标记 → 原子写 → 同步索引。
fn write_artifact(app: &App, root: &str, dir: &str, content: &str) -> Res<String> {
    let dir = dir.trim().trim_matches('/');
    if dir.is_empty() {
        return Err("输出目录不能为空".into());
    }
    let rel = format!("{}/{}.md", dir, chrono::Local::now().format("%Y-%m-%d"));
    let full = crate::vault::unique_path(safe_join(std::path::Path::new(root), &rel)?);
    let rel = rel_path(std::path::Path::new(root), &full);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    Ok(rel)
}

const AI_NODE_SYSTEM: &str = "你是 Nova 工作流的 AI 分析节点。直接输出分析结果正文，不写开场白。";

/// rt = AI 运行时形态（壳句柄或 sidecar 的 NOVA_HOME）；None = 单元测试形态，AI/检索节点拒绝。
/// nodes = 同一工作流的节点序列（skill_step 的 {{prev.output}} / {{输出名}} 模板变量从这定位；
/// 子步骤传空 = 无模板变量）；outputs = 已完成节点的输出表。
fn exec_node_once(
    app: &App,
    rt: Option<&crate::ai::AiRt>,
    root: &str,
    nodes: &[NodeDef],
    node: &NodeDef,
    input: &serde_json::Value,
    outputs: &serde_json::Map<String, serde_json::Value>,
    event_payload: &serde_json::Value,
) -> Res<serde_json::Value> {
    let text_of = |key: &str| input.get(key).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    match node.kind.as_str() {
        "manual_trigger" => Ok(serde_json::json!({ "trigger": "manual" })),
        "event_trigger" | "schedule_trigger" | "file_trigger" | "webhook_trigger" => Ok(event_payload.clone()),
        "ai_analysis" => {
            let prompt = text_of("prompt");
            if prompt.is_empty() {
                return Err("AI 分析节点的提示词不能为空".into());
            }
            let rt = rt.ok_or("AI 节点需要应用运行时（单元测试形态不可用）")?;
            let raw = crate::ai::complete_once(app, rt, AI_NODE_SYSTEM, &prompt)?;
            Ok(serde_json::json!({ "text": raw.trim() }))
        }
        "knowledge_search" => {
            let query = text_of("query");
            if query.is_empty() {
                return Err("知识检索节点的查询词不能为空".into());
            }
            let rt = rt.ok_or("知识检索节点需要应用运行时（单元测试形态不可用）")?;
            let hits = crate::ai::retrieve_hits(app, rt, root, &query, 5).map_err(|e| format!("知识检索失败：{e}"))?;
            let hits: Vec<serde_json::Value> = hits
                .iter()
                .take(5)
                .map(|h| {
                    serde_json::json!({
                        "path": h.path,
                        "title": h.title,
                        "snippet": h.text.chars().take(120).collect::<String>(),
                    })
                })
                .collect();
            Ok(serde_json::json!({ "hits": hits }))
        }
        "agent_execute" => {
            let goal = text_of("goal");
            if goal.is_empty() {
                return Err("Agent 执行节点的目标不能为空".into());
            }
            let runtime_raw = text_of("runtime");
            // 空缺省保持旧口径 claude（卡片任务显式带 runtime；nova-pi = pi-sdk 走前端工具环）
            let runtime = if runtime_raw.is_empty() { "claude" } else { runtime_raw.as_str() };
            if runtime != "pi-sdk" && !crate::agent_gateway::AGENT_IDS.contains(&runtime) {
                return Err(format!("未知运行时：{runtime}（nova-pi 或 {}）", crate::agent_gateway::AGENT_IDS.join(" / ")));
            }
            let thinking = text_of("thinking");
            let timeout_secs = match input.get("timeout_secs") {
                Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0),
                Some(serde_json::Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
                _ => 0,
            };
            let timeout_secs = if timeout_secs > 0 { timeout_secs as u64 } else { crate::agent_task::RUN_TIMEOUT_SECS };
            let (task_id, output) = dispatch_agent(app, root, &goal, runtime, &thinking, timeout_secs)?;
            let mut out = serde_json::json!({ "run_id": task_id, "state": "done", "text": output });
            // 产物落盘（输出目录参数在位时）：自动化/<任务名>/<日期>.md，Nova 唯一写盘（agent 只读白名单）
            let dir = text_of("output_dir");
            if !dir.is_empty() {
                if output.trim().is_empty() {
                    return Err("Agent 未产出文本，产物未写".into());
                }
                out["path"] = serde_json::Value::String(write_artifact(app, root, &dir, &output)?);
            }
            Ok(out)
        }
        "save_knowledge" => {
            let content = if text_of("content").is_empty() { text_of("text") } else { text_of("content") };
            if content.is_empty() {
                return Err("知识落盘节点的内容不能为空".into());
            }
            let title_raw = text_of("title");
            let title = if title_raw.is_empty() { "工作流成果" } else { title_raw.as_str() };
            let folder_raw = text_of("folder");
            let folder = if folder_raw.is_empty() { "pages" } else { folder_raw.as_str() };
            // 沿 research save_report 落盘语义：标题安全化、重名追加序号、原子写 + 同步索引
            let rel = format!("{folder}/{}.md", crate::ai::research::title_from_question(title));
            let full = crate::vault::unique_path(safe_join(std::path::Path::new(root), &rel)?);
            let rel = rel_path(std::path::Path::new(root), &full);
            app.mark_self_write(&full);
            crate::notes::write_atomic(&full, content.as_bytes())?;
            crate::index::index_paths(app, root, &[rel.clone()])?;
            Ok(serde_json::json!({ "path": rel }))
        }
        "create_task" => {
            let title = text_of("title");
            if title.is_empty() {
                return Err("新建任务节点的任务名不能为空".into());
            }
            // T-162：任务 = 项目卡 `## 任务` 节的勾选行；project 参数 = 卡路径或卡名（都缺 = 节点错误）
            let project = resolve_card(app, root, &text_of("project"))?;
            let card = crate::projects::task_add(app, root, &project, &title, &text_of("due_date"), false, false, "")?;
            Ok(serde_json::json!({ "project": card.path, "title": title, "status": "todo" }))
        }
        "update_task" => {
            let title = text_of("title");
            if title.is_empty() {
                return Err("更新任务节点的任务名不能为空".into());
            }
            let status = text_of("status");
            if status.is_empty() {
                return Err("更新任务节点的目标状态不能为空".into());
            }
            let project = resolve_card(app, root, &text_of("project"))?;
            let card = crate::projects::get_card(app, root, &project)?;
            let t = card.tasks.iter().find(|t| t.text == title).ok_or_else(|| format!("任务不存在：{title}"))?;
            let card = crate::projects::task_set_state(app, root, &project, t.line, &title, status.as_str())?;
            let now = card.tasks.iter().find(|t| t.text == title).map(|t| t.state.as_str()).unwrap_or(status.as_str()).to_string();
            Ok(serde_json::json!({ "project": card.path, "title": title, "status": now }))
        }
        "loop_each" => {
            let steps = json_param(input, "steps", "子步骤 steps")?;
            let steps = steps.as_array().ok_or("子步骤 steps 必须是数组")?;
            let items = json_param(input, "items", "列表 items")?;
            let items = items.as_array().ok_or("列表 items 必须是数组")?;
            let mut results = Vec::with_capacity(items.len());
            for item in items {
                results.push(run_steps(app, rt, root, steps, item)?);
            }
            Ok(serde_json::json!({ "count": results.len(), "results": results }))
        }
        "skill_step" => {
            let skill = text_of("skill");
            if skill.is_empty() {
                return Err("技能步骤的技能 id 不能为空".into());
            }
            let rt = rt.ok_or("技能步骤需要应用运行时（单元测试形态不可用）")?;
            // 参数模板先解析（{{prev.output}} / {{输出名}} → 前序文本输出），再交给技能提示词替换；
            // params 表单形态是 JSON 对象字符串，这里与保存校验同口径双形态都收
            let mut params = HashMap::new();
            let raw_params = match input.get("params") {
                Some(serde_json::Value::Object(_)) | Some(serde_json::Value::String(_)) => json_param(input, "params", "技能参数")?,
                _ => serde_json::json!({}),
            };
            if let Some(obj) = raw_params.as_object() {
                for (k, v) in obj {
                    let s = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string());
                    params.insert(k.clone(), s);
                }
            }
            let vars = skill_vars(nodes, node, outputs);
            let params: HashMap<String, String> = params.into_iter().map(|(k, v)| (k, wf_resolve(&v, &vars))).collect();
            let home = rt_home(rt)?;
            let Some(active) = crate::skills::active_dir(&home, Some(root), &skill, "", &[], &params)? else {
                return Err(format!("技能「{skill}」不可用：不存在、已停用，或它不是提示词型技能"));
            };
            // entry_type != prompt 的技能没有可执行提示词（沿 T-61 工作流步骤的拒绝口径）
            let prompt = active.prompt.ok_or_else(|| format!("技能「{skill}」没有可执行提示词：只有提示词型（prompt）技能能作为工作流步骤"))?;
            let raw = crate::ai::complete_once(app, rt, SKILL_NODE_SYSTEM, &prompt)?;
            Ok(serde_json::json!({ "text": raw.trim() }))
        }
        "mcp_tool" => {
            let server = text_of("server");
            let tool = text_of("tool");
            if server.is_empty() || tool.is_empty() {
                return Err("MCP 工具节点需要 server 与 tool".into());
            }
            let arguments = match input.get("arguments") {
                None | Some(serde_json::Value::Null) => serde_json::json!({}),
                Some(v @ (serde_json::Value::Object(_) | serde_json::Value::Array(_))) => v.clone(),
                Some(serde_json::Value::String(s)) => {
                    serde_json::from_str(s).map_err(|_| "arguments 不是合法的 JSON")?
                }
                Some(_) => return Err("arguments 必须是对象".into()),
            };
            // 既有 P5 网关面：授权过滤 + 写类逐次确认都在 Hub::execute 内（不旁路）
            let text = crate::mcp::shared_hub()?.execute(None, &server, &tool, &arguments)?;
            Ok(serde_json::json!({ "text": text }))
        }
        "script" => {
            let code = text_of("code");
            if code.is_empty() {
                return Err("脚本节点的代码不能为空".into());
            }
            let domains = script_domains(input)?;
            script_exec(app, &code, domains)
        }
        "parallel" => {
            let branches = json_param(input, "branches", "分支 branches")?;
            let branches = branches.as_array().ok_or("分支 branches 必须是数组的数组")?;
            // ponytail: 分支顺序执行——fork-join 语义（全完成才继续）不变，换来零调度风险；
            // 分支真并行等出现长耗时分支叠加的场景再说（引擎已是线程化触发，无新增面）
            let no_item = serde_json::Value::Object(serde_json::Map::new());
            let mut outs = Vec::with_capacity(branches.len());
            for branch in branches {
                let steps = branch.as_array().ok_or("每个分支必须是子步骤数组")?;
                outs.push(run_steps(app, rt, root, steps, &no_item)?);
            }
            Ok(serde_json::json!({ "branches": outs }))
        }
        other => Err(format!("未知节点类型：{other}")),
    }
}

// ---------- 带 App 的读（执行引擎全走这里；单测够不着的形态收口在此） ----------

fn get_run_row_with(app: &App, root: &str, id: &str) -> Res<RunRow> {
    app.db()
        .with_read(root, |c| get_run_row(c, id))?
        .ok_or_else(|| format!("运行不存在：{id}"))
}

fn get_run_with(app: &App, root: &str, id: &str) -> Res<WorkflowRunView> {
    let row = get_run_row_with(app, root, id)?;
    app.db().with_read(root, |c| run_view(c, row))
}

fn workflow_def_with(app: &App, root: &str, workflow_id: &str) -> Res<WorkflowDef> {
    let row = app
        .db()
        .with_read(root, |c| get_workflow_row(c, workflow_id))?
        .ok_or_else(|| format!("工作流不存在：{workflow_id}"))?;
    row.def()
}

// ---------- Tauri 命令（全部 authorize_root + state::blocking；独立注册段，回滚 = 摘除） ----------

#[tauri::command]
pub async fn workflow_create(handle: tauri::AppHandle, root: String, name: String, definition: serde_json::Value) -> Result<WorkflowView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| create_workflow(c, &root, &name, definition))).await
}

#[tauri::command]
pub async fn workflow_get(handle: tauri::AppHandle, root: String, id: String) -> Result<Option<WorkflowView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| get_workflow(c, &id))).await
}

#[tauri::command]
pub async fn workflow_list(handle: tauri::AppHandle, root: String) -> Result<Vec<WorkflowView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_workflows(c, &root))).await
}

#[tauri::command]
pub async fn workflow_patch(handle: tauri::AppHandle, root: String, id: String, patch: WorkflowPatch) -> Result<WorkflowView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| patch_workflow(c, &id, patch))).await
}

/// 手动运行（命令线程同步执行，沿 run_plan / run_execute 先例）；停用的工作流拒绝
#[tauri::command]
pub async fn workflow_run(handle: tauri::AppHandle, root: String, id: String) -> Result<WorkflowRunView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |app| {
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &id))?;
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running"))?;
        execute_run(app, crate::ai::current(app).as_ref(), &root, &run.id)
    })
    .await
}

/// 重跑失败 / 中断的运行（自首个未完成节点续跑）
#[tauri::command]
pub async fn workflow_run_resume(handle: tauri::AppHandle, root: String, run_id: String) -> Result<WorkflowRunView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |app| resume_run(app, crate::ai::current(app).as_ref(), &root, &run_id)).await
}

#[tauri::command]
pub async fn workflow_run_cancel(handle: tauri::AppHandle, root: String, run_id: String) -> Result<WorkflowRunView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| cancel_run(c, &root, &run_id))).await
}

/// 审批闸门应答（批准 / 驳回）；后续节点同步执行完再返回
#[tauri::command]
pub async fn workflow_run_approve(handle: tauri::AppHandle, root: String, run_id: String, approved: bool) -> Result<WorkflowRunView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |app| approve_run(app, crate::ai::current(app).as_ref(), &root, &run_id, approved)).await
}

#[tauri::command]
pub async fn workflow_runs(handle: tauri::AppHandle, root: String) -> Result<Vec<WorkflowRunView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_runs(c, &root))).await
}

#[tauri::command]
pub async fn workflow_node_logs(handle: tauri::AppHandle, root: String, run_id: String) -> Result<Vec<NodeLogView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_node_logs(c, &run_id))).await
}

/// 启动清扫：上次进程留下的 running → interrupted。返回清扫行数
#[tauri::command]
pub async fn workflow_sweep(handle: tauri::AppHandle, root: String) -> Result<usize, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| sweep_runs(c, &root))).await
}

/// 触发历史（events 表倒序，最近 100 条）
#[tauri::command]
pub async fn automation_events(handle: tauri::AppHandle, root: String) -> Result<Vec<EventView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_events(c, &root, 100))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vector::tests::mem;

    /// 测试夹具：建一张卡（工作流任务节点的落点，T-162 后任务都在卡内）
    fn seed_card(app: &App, root: &str) -> String {
        crate::projects::create_card(app, root, &Default::default(), "工作流项目", "", "medium", &[]).unwrap().path
    }

    /// 卡内任务文本清单（todo 投影直读）
    fn card_texts(app: &App, root: &str, path: &str) -> Vec<String> {
        crate::projects::get_card(app, root, path).unwrap().tasks.into_iter().map(|t| t.text).collect()
    }

    /// 建一个三节点线性工作流（n2 建任务 → n3 把它推到 doing），返回 workflow id。
    /// 项目 = 「工作流项目」卡；真正执行的用例要先 `seed_card`
    fn linear_wf(conn: &Connection, root: &str, name: &str, retry: i64) -> String {
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "create_task", "params": { "project": "工作流项目", "title": "工作流建的任务" }, "next": "n3" },
                { "id": "n3", "type": "update_task", "input_map": { "project": "工作流项目", "title": "$nodes.n2.title", "status": "doing" }, "retry": { "max_attempts": retry } }
            ]
        });
        create_workflow(conn, root, name, def).unwrap().id
    }

    fn events_of(conn: &Connection, type_: &str) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare("SELECT type, payload_json FROM events WHERE type = ?1 ORDER BY rowid")
            .unwrap();
        let rows = stmt.query_map([type_], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap();
        rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
    }

    fn run_logs(conn: &Connection, run_id: &str) -> Vec<NodeLogView> {
        list_node_logs(conn, run_id).unwrap()
    }

    /// 单运行读取（测试用；生产路径走 list_runs / get_run_with）
    fn get_run(conn: &Connection, id: &str) -> Res<WorkflowRunView> {
        let row = get_run_row(conn, id)?.ok_or_else(|| format!("运行不存在：{id}"))?;
        run_view(conn, row)
    }

    // ---------- PRD 验收 1：四发射点各一条，type / payload / correlation 断言 ----------

    #[test]
    fn four_emit_points_record_events() {
        let dir = crate::util::test_dir("auto-emit-tasks");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        // ① task.created / task.updated（projects task_add / task_set_state 成功处）
        let path = seed_card(&app, &root);
        crate::projects::task_add(&app, &root, &path, "发射点任务", "", false, false, "").unwrap();
        let created = app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_TASK_CREATED))).unwrap();
        assert_eq!(created.len(), 1, "task_add 恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&created[0].1).unwrap();
        assert_eq!(payload["project"], path.as_str());
        assert_eq!(payload["title"], "发射点任务");
        assert_eq!(payload["status"], "todo");
        let ev_id: String = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT correlation_id FROM events WHERE type = ?1", [EVT_TASK_CREATED], |r| r.get(0)))
            .unwrap();
        assert_eq!(ev_id, format!("{path}::发射点任务"), "correlation_id = 卡路径::文本");

        let card = crate::projects::get_card(&app, &root, &path).unwrap();
        let t = card.tasks.iter().find(|t| t.text == "发射点任务").unwrap();
        crate::projects::task_set_state(&app, &root, &path, t.line, "发射点任务", "doing").unwrap();
        let updated = app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_TASK_UPDATED))).unwrap();
        assert_eq!(updated.len(), 1);
        let payload: serde_json::Value = serde_json::from_str(&updated[0].1).unwrap();
        assert_eq!(payload["title"], "发射点任务");
        assert_eq!(payload["status"], "doing");
        // ② run.state_changed（orchestrator patch_run 状态写点）：同库同一 App（发射点断言不受库切换干扰）
        let run = app
            .db()
            .with(&root, |c| crate::orchestrator::create_run(c, &root, &path, "", "目标", "pi"))
            .unwrap();
        app.db().with(&root, |c| c.execute("UPDATE agent_runs SET state = 'running' WHERE id = ?1", [&run.id]).map_err(|e| e.to_string())).unwrap();
        app.db()
            .with(&root, |c| crate::orchestrator::patch_run(c, &root, &run.id, crate::orchestrator::RunPatch { state: Some("verifying".into()), ..Default::default() }))
            .unwrap();
        let changed = app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_RUN_STATE_CHANGED))).unwrap();
        assert_eq!(changed.len(), 1, "状态写点恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&changed[0].1).unwrap();
        assert_eq!(payload["run_id"], run.id.as_str());
        assert_eq!(payload["from"], "running");
        assert_eq!(payload["to"], "verifying");
        // 无状态变更的 patch（只补步骤）不发射
        app.db()
            .with(&root, |c| crate::orchestrator::patch_run(c, &root, &run.id, crate::orchestrator::RunPatch { output_text: Some("x".into()), ..Default::default() }))
            .unwrap();
        assert_eq!(app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_RUN_STATE_CHANGED))).unwrap().len(), 1);

        // ③ doc.saved（notes.rs save_strict 成功返回处）
        let dir = crate::util::test_dir("auto-emit-doc");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        crate::notes::save_strict(&app, &root, "a.md", "# A", "").unwrap();
        let saved: Vec<(String, String)> = app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_DOC_SAVED))).unwrap();
        assert_eq!(saved.len(), 1, "save_strict 恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&saved[0].1).unwrap();
        assert_eq!(payload["path"], "a.md");
        assert_eq!(payload["created"], true);

        // ④ research.completed（research.rs save_report 落库完成处）
        let dir = crate::util::test_dir("auto-emit-research");
        let root = dir.to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        let app = App::new();
        app.grant(&root);
        let task = app.db().with(&root, |c| crate::ai::research::create(c, &root, "问题", "tavily")).unwrap();
        app.db()
            .with(&root, |c| {
                crate::ai::research::patch(c, &task.id, crate::ai::research::TaskPatch { state: Some("running".into()), ..Default::default() })
            })
            .unwrap();
        app.db()
            .with(&root, |c| {
                crate::ai::research::patch(c, &task.id, crate::ai::research::TaskPatch { state: Some("waiting_confirmation".into()), ..Default::default() })
            })
            .unwrap();
        crate::ai::research::save_report(&app, &root, &task.id, "pages", "# 报告").unwrap();
        let completed: Vec<(String, String)> = app.db().with_read(&root, |c| Ok::<_, String>(events_of(c, EVT_RESEARCH_COMPLETED))).unwrap();
        assert_eq!(completed.len(), 1, "save_report 恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&completed[0].1).unwrap();
        assert_eq!(payload["research_id"], task.id.as_str());
        assert_eq!(payload["question"], "问题");
        assert_eq!(payload["saved_path"], "pages/问题.md");
    }

    // ---------- PRD 验收 2：同一 event_id 二次触发，workflow_runs 行数不变 ----------

    #[test]
    fn duplicate_event_does_not_start_the_same_workflow_twice() {
        let conn = mem();
        let def = serde_json::json!({
            "trigger": { "type": "event", "event_type": EVT_RESEARCH_COMPLETED },
            "nodes": [
                { "id": "n1", "type": "event_trigger", "next": "n2" },
                { "id": "n2", "type": "create_task", "params": { "title": "事件任务" } }
            ]
        });
        let wf = create_workflow(&conn, "/v", "事件工作流", def).unwrap().id;
        let ev = record_event(&conn, "/v", EVT_RESEARCH_COMPLETED, "research", serde_json::json!({ "research_id": "r1" }), "r1").unwrap();

        let first = dispatch_starts(&conn, "/v", EVT_RESEARCH_COMPLETED, &ev).unwrap();
        assert_eq!(first.len(), 1, "首次触发登记一条运行");
        let second = dispatch_starts(&conn, "/v", EVT_RESEARCH_COMPLETED, &ev).unwrap();
        assert!(second.is_empty(), "重放静默跳过");
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM workflow_runs", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1, "workflow_runs 行数不变");

        // 事件类型不匹配 / 停用的工作流不触发
        assert!(dispatch_starts(&conn, "/v", EVT_DOC_SAVED, &ev).unwrap().is_empty());
        patch_workflow(&conn, &wf, WorkflowPatch { enabled: Some(false), ..Default::default() }).unwrap();
        let ev2 = record_event(&conn, "/v", EVT_RESEARCH_COMPLETED, "research", serde_json::json!({}), "r2").unwrap();
        assert!(dispatch_starts(&conn, "/v", EVT_RESEARCH_COMPLETED, &ev2).unwrap().is_empty(), "停用不触发");
    }

    // ---------- PRD 验收 3：三节点顺序工作流，node_logs 3 行 succeeded，input_map 引用取值正确 ----------

    #[test]
    fn three_node_workflow_executes_with_input_map_refs() {
        let dir = crate::util::test_dir("auto-three-node");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let path = seed_card(&app, &root);
        let wf = app.db().with(&root, |c| Ok::<_, String>(linear_wf(c, &root, "建任务并推进", 1))).unwrap();
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "completed", "三节点走完");
        assert_eq!(done.current_node, "", "完成清空 current_node");

        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert_eq!(logs.len(), 3, "node_logs 3 行");
        assert!(logs.iter().all(|l| l.state == "succeeded"), "{:?}", logs.iter().map(|l| l.state.clone()).collect::<Vec<_>>());
        assert_eq!(logs[2].input["title"], "工作流建的任务", "$nodes.n2.title 引用取到了任务文本");
        assert_eq!(logs[2].input["status"], "doing", "字面量直取");

        // 引用真的解析到了：任务被推到 doing（盘上行带 @doing）
        let raw = std::fs::read_to_string(dir.join("projects/工作流项目.md")).unwrap();
        assert!(raw.contains("- [ ] 工作流建的任务 @doing"), "任务行推到 doing：{raw}");
        let _ = path;
        // create_task 节点顺带发了 task.created 事件（发射点在 projects 核内）
        let created: i64 = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM events WHERE type = ?1", [EVT_TASK_CREATED], |r| r.get(0)))
            .unwrap();
        assert_eq!(created, 1);
    }

    // ---------- PRD 验收 4：max_attempts=3 的失败节点落 3 行 attempt 日志后 run=failed ----------

    #[test]
    fn retry_exhaustion_fails_the_run_with_attempt_logs() {
        let dir = crate::util::test_dir("auto-retry");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        seed_card(&app, &root);
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "update_task", "params": { "project": "工作流项目", "title": "不存在的任务", "status": "doing" }, "retry": { "max_attempts": 3 } }
            ]
        });
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "会失败的工作流", def)).unwrap().id;
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "failed");
        assert_eq!(done.error, "任务不存在：不存在的任务", "run.error = 节点原始错误透传");

        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert_eq!(logs.len(), 4, "触发节点 1 行 + 失败节点 3 行");
        let failed: Vec<_> = logs.iter().filter(|l| l.node_id == "n2").collect();
        assert_eq!(failed.len(), 3, "3 次 attempt 各一行");
        assert_eq!(failed.iter().map(|l| l.attempt).collect::<Vec<_>>(), [1, 2, 3]);
        assert!(failed.iter().all(|l| l.state == "failed" && !l.error.is_empty()));
    }

    // ---------- PRD 验收 5：审批挂起 / 批准恢复 / 驳回无分支取消 ----------

    #[test]
    fn approval_gate_suspends_approves_and_rejects() {
        let dir = crate::util::test_dir("auto-approval");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let card_path = seed_card(&app, &root);
        let gate_wf = |next_false: bool| {
            let mut gate = serde_json::json!({ "id": "n2", "type": "human_approval", "params": { "prompt": "确认后继续" }, "next": "n3" });
            if next_false {
                gate["next_false"] = serde_json::json!("n4");
                // 驳回分支：直接结束（n4 无 next）
            }
            serde_json::json!({
                "trigger": { "type": "manual" },
                "nodes": [
                    { "id": "n1", "type": "manual_trigger", "next": "n2" },
                    gate,
                    { "id": "n3", "type": "create_task", "params": { "project": "工作流项目", "title": "批准后建的任务" } },
                    { "id": "n4", "type": "create_task", "params": { "project": "工作流项目", "title": "驳回后建的任务" } }
                ]
            })
        };

        // 批准：挂起 → running → completed，任务建成
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "审批工作流", gate_wf(false))).unwrap().id;
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let suspended = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(suspended.state, "waiting_approval", "进入审批节点挂起");
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert_eq!(logs.last().unwrap().state, "waiting", "审批节点日志 = waiting");
        assert_eq!(logs.last().unwrap().node_id, "n2");
        // 挂起时重复执行不动（审批命令负责恢复）
        let again = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(again.state, "waiting_approval");
        let approved = approve_run(&app, None, &root, &run.id, true).unwrap();
        assert_eq!(approved.state, "completed", "批准后走到完成");
        assert!(card_texts(&app, &root, &card_path).contains(&"批准后建的任务".to_string()), "批准分支的任务建成：{:?}", card_texts(&app, &root, &card_path));
        // 驳回分支的节点没走：无日志
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert!(!logs.iter().any(|l| l.node_id == "n4"), "分支未走的节点零日志");

        // 驳回且无 next_false：取消 + PRD 文案
        let wf2 = app.db().with(&root, |c| create_workflow(c, &root, "驳回工作流", gate_wf(false))).unwrap().id;
        let run2 = app.db().with(&root, |c| start_manual_run(c, &root, &wf2)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run2.id, "running")).unwrap();
        execute_run(&app, None, &root, &run2.id).unwrap();
        let rejected = approve_run(&app, None, &root, &run2.id, false).unwrap();
        assert_eq!(rejected.state, "cancelled");
        assert_eq!(rejected.error, "该工作流在审批节点被驳回且无驳回分支，已取消运行。");

        // 驳回且有 next_false：走驳回分支
        let wf3 = app.db().with(&root, |c| create_workflow(c, &root, "驳回分支工作流", gate_wf(true))).unwrap().id;
        let run3 = app.db().with(&root, |c| start_manual_run(c, &root, &wf3)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run3.id, "running")).unwrap();
        execute_run(&app, None, &root, &run3.id).unwrap();
        let rejected = approve_run(&app, None, &root, &run3.id, false).unwrap();
        assert_eq!(rejected.state, "completed", "驳回分支走到 n4 完成运行");
        assert!(card_texts(&app, &root, &card_path).contains(&"驳回后建的任务".to_string()), "驳回分支的任务建成");
    }

    // ---------- T-09：rows-affected 判定（读校验 → 写入 微秒间隙的 TOCTOU 硬化） ----------

    #[test]
    fn stale_gate_writes_are_rejected_with_the_live_state() {
        let conn = mem();
        let wf = linear_wf(&conn, "/v", "T-09 闸门", 1);
        let run = start_manual_run(&conn, "/v", &wf).unwrap();
        // 并发推进（用户取消 / 清扫）先落：审批挂起已被翻走
        conn.execute("UPDATE workflow_runs SET state = 'cancelled' WHERE id = ?1", [&run.id]).unwrap();
        // 带状态闸门的写入命中 0 行（硬化前静默空写后照常继续）
        let n = conn
            .execute(
                "UPDATE workflow_runs SET state = 'running', current_node = 'n2', updated_at = 1 WHERE id = ?1 AND state = 'waiting_approval'",
                [&run.id],
            )
            .unwrap();
        assert_eq!(n, 0, "闸门空写");
        let e = gate_updated(&conn, &run.id, n, "不在审批挂起").unwrap_err();
        assert!(e.contains("运行当前状态（cancelled）不在审批挂起"), "{e}");
        assert!(gate_updated(&conn, &run.id, 1, "不在审批挂起").is_ok(), "闸门命中放行");
    }

    // ---------- PRD 验收 6：running 中取消 → run=cancelled、当前节点 error=「用户取消」 ----------

    #[test]
    fn cancelling_a_running_run_marks_the_current_node() {
        let dir = crate::util::test_dir("auto-cancel");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let wf = app.db().with(&root, |c| Ok::<_, String>(linear_wf(c, &root, "会被取消", 1))).unwrap();
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        // 模拟 n2 在途：current_node 已推进、running 日志先行（运行时逐节点先写 running 行）
        app.db()
            .with(&root, |c| {
                c.execute("UPDATE workflow_runs SET current_node = 'n2' WHERE id = ?1", [&run.id]).map_err(|e| e.to_string())?;
                c.execute(
                    "INSERT INTO workflow_node_logs (id, run_id, node_id, node_type, state, attempt, created_at, updated_at)
                     VALUES ('log-x', ?1, 'n2', 'create_task', 'running', 1, 1, 1)",
                    [&run.id],
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        let cancelled = app.db().with(&root, |c| cancel_run(c, &root, &run.id)).unwrap();
        assert_eq!(cancelled.state, "cancelled");
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].state, "failed", "在途节点日志转 failed");
        assert_eq!(logs[0].error, "用户取消");
        // 已取消的运行不再推进（execute_run 对非 running 直接返回）
        let stalled = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(stalled.state, "cancelled");
        assert_eq!(app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap().len(), 1, "取消后零新日志");
        // 终态再取消被状态表拒绝
        assert!(app.db().with(&root, |c| cancel_run(c, &root, &run.id)).is_err());
    }

    // ---------- PRD 验收 7：回环定义保存被拒，文案精确匹配 §4 ----------

    #[test]
    fn backward_branch_definitions_are_rejected_with_exact_text() {
        let conn = mem();
        // 首节点非触发类型
        let bad_first = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [ { "id": "n1", "type": "create_task" } ]
        });
        assert_eq!(
            create_workflow(&conn, "/v", "坏首节点", bad_first).unwrap_err(),
            "工作流必须以触发节点（手动 / 事件 / 定时 / 文件 / Webhook）开头。"
        );
        // next 指回更前的节点
        let backward = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger" },
                { "id": "n2", "type": "create_task", "next": "n1" }
            ]
        });
        assert_eq!(
            create_workflow(&conn, "/v", "回环", backward).unwrap_err(),
            "工作流分支不允许回环，只能指向后面的节点。"
        );
        // next_false 指向自己 / 不存在的节点同样拒绝（都不是「后面的节点」）
        let self_loop = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger" },
                { "id": "n2", "type": "human_approval", "next_false": "n2", "next": "n3" },
                { "id": "n3", "type": "create_task" }
            ]
        });
        assert_eq!(
            create_workflow(&conn, "/v", "自环", self_loop).unwrap_err(),
            "工作流分支不允许回环，只能指向后面的节点。"
        );
        let dangling = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger" },
                { "id": "n2", "type": "create_task", "next": "n9" }
            ]
        });
        assert!(create_workflow(&conn, "/v", "悬空", dangling).is_err());
        // 前向分支合法：next_false 指向更后的节点
        let forward = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger" },
                { "id": "n2", "type": "human_approval", "next_false": "n4", "next": "n3" },
                { "id": "n3", "type": "create_task" },
                { "id": "n4", "type": "create_task" }
            ]
        });
        assert!(create_workflow(&conn, "/v", "前向分支", forward).is_ok());
    }

    // ---------- 清扫与续跑（§3：running→interrupted；failed/interrupted→running 自首个未完成节点续跑） ----------

    #[test]
    fn sweep_marks_running_and_resume_continues_from_first_unfinished_node() {
        let dir = crate::util::test_dir("auto-resume");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let path = seed_card(&app, &root);
        let wf = app.db().with(&root, |c| Ok::<_, String>(linear_wf(c, &root, "可续跑", 1))).unwrap();

        // 清扫：running → interrupted，waiting_approval 保留
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let gate = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "human_approval" }
            ]
        });
        let wf_gate = app.db().with(&root, |c| create_workflow(c, &root, "挂起中", gate)).unwrap().id;
        let run_gate = app.db().with(&root, |c| start_manual_run(c, &root, &wf_gate)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run_gate.id, "running")).unwrap();
        execute_run(&app, None, &root, &run_gate.id).unwrap();
        let swept = app.db().with(&root, |c| sweep_runs(c, &root)).unwrap();
        assert_eq!(swept, 1, "只清扫 running");
        assert_eq!(app.db().with_read(&root, |c| get_run(c, &run_gate.id)).unwrap().state, "waiting_approval", "审批挂起跨重启保留");
        let interrupted = app.db().with_read(&root, |c| get_run(c, &run.id)).unwrap();
        assert_eq!(interrupted.state, "interrupted");
        assert_eq!(interrupted.error, "上次工作流运行因应用退出中断。");

        // 续跑：interrupted → running，自首个未完成节点（n2）继续到完成
        let resumed = resume_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(resumed.state, "completed");
        assert_eq!(card_texts(&app, &root, &path).len(), 1, "只补跑了未完成的节点");
        // completed 不能重跑
        assert!(resume_run(&app, None, &root, &run.id).is_err());
    }
    // ---------- T-28 第二批：定时表达式（间隔 / 五段 cron） ----------

    #[test]
    fn schedule_expressions_parse_and_resolve() {
        // 间隔
        assert_eq!(parse_schedule("90s").unwrap(), Schedule::Interval(90));
        assert_eq!(parse_schedule("5m").unwrap(), Schedule::Interval(300));
        assert_eq!(parse_schedule(" 1h ").unwrap(), Schedule::Interval(3600));
        assert_eq!(parse_schedule("1d").unwrap(), Schedule::Interval(86400));
        assert_eq!(Schedule::Interval(90).next_after(100), 190);
        // 非法
        assert!(parse_schedule("0s").is_err());
        assert!(parse_schedule("abc").is_err());
        assert!(parse_schedule("* * *").is_err());
        assert!(parse_schedule("60 * * * *").is_err());
        assert!(parse_schedule("0 0 * * 8").is_err());

        // cron：1970-01-01 00:00 UTC = 0（周四）
        let daily = parse_schedule("30 9 * * *").unwrap();
        assert_eq!(daily.next_after(0), 34200, "当天 9:30");
        let quarter = parse_schedule("*/15 * * * *").unwrap();
        assert_eq!(quarter.next_after(34201), 35100, "9:30 后下一刻 = 9:45");
        assert_eq!(quarter.next_after(35100), 36000, "整分命中也顺延到下一刻");
        let sunday = parse_schedule("0 0 * * 0").unwrap();
        assert_eq!(sunday.next_after(0), 259200, "下一个周日 = 1970-01-04");
        assert_eq!(parse_schedule("0 0 * * 7").unwrap(), sunday, "周字段 7 归零为周日");
    }

    // ---------- T-28 第二批：文件模式 glob ----------

    #[test]
    fn glob_patterns_match_vault_paths() {
        assert!(glob_match("notes/*.md", "notes/a.md"));
        assert!(!glob_match("notes/*.md", "notes/sub/a.md"), "* 不跨段");
        assert!(glob_match("**/*.md", "notes/sub/a.md"));
        assert!(glob_match("*.md", "a.md"));
        assert!(!glob_match("*.md", "sub/a.md"));
        assert!(glob_match("pages/报告*.md", "pages/报告final.md"), "中文字面量");
        assert!(glob_match("a?c.md", "abc.md"));
        assert!(!glob_match("a?c.md", "ac.md"));
        assert!(glob_match("**", "notes/sub/a.md"));
        assert!(glob_match("**", ""), "** 允许零段");
    }

    // ---------- T-28 第二批：定时到期 / 文件触发去重 / 触发历史 ----------

    #[test]
    fn schedule_tick_fires_due_workflows_once() {
        let conn = mem();
        let def = serde_json::json!({
            "trigger": { "type": "schedule", "schedule": "1h" },
            "nodes": [
                { "id": "n1", "type": "schedule_trigger" },
                { "id": "n2", "type": "create_task", "params": { "title": "定时任务" } }
            ]
        });
        let wf = create_workflow(&conn, "/v", "每小时", def).unwrap().id;
        let created: i64 = conn.query_row("SELECT created_at FROM workflows WHERE id = ?1", [&wf], |r| r.get(0)).unwrap();

        // 未到期：next_after(created_at) = +1h > now
        assert!(schedule_tick(&conn, "/v", created).unwrap().is_empty());
        // 到期：登记一条 schedule 运行 + 一条 schedule.due 事件
        let runs = schedule_tick(&conn, "/v", created + 3600).unwrap();
        assert_eq!(runs.len(), 1);
        let kind: String = conn.query_row("SELECT trigger_kind FROM workflow_runs WHERE id = ?1", [&runs[0]], |r| r.get(0)).unwrap();
        assert_eq!(kind, "schedule");
        assert_eq!(events_of(&conn, EVT_SCHEDULE_DUE).len(), 1);
        // 锚点已前移到这次运行的 created_at（真实墙钟）：到期点之前的心跳不再补发
        let fired_at: i64 = conn.query_row("SELECT created_at FROM workflow_runs WHERE id = ?1", [&runs[0]], |r| r.get(0)).unwrap();
        assert!(schedule_tick(&conn, "/v", fired_at + 3599).unwrap().is_empty());
        assert_eq!(events_of(&conn, EVT_SCHEDULE_DUE).len(), 1, "错过多个周期只补发一次");
        // 到期点之后再次触发（真实链路：下一周期心跳）
        assert_eq!(schedule_tick(&conn, "/v", fired_at + 3600).unwrap().len(), 1);
        // 停用不触发
        patch_workflow(&conn, &wf, WorkflowPatch { enabled: Some(false), ..Default::default() }).unwrap();
        assert!(schedule_tick(&conn, "/v", fired_at + 7200).unwrap().is_empty());
    }

    #[test]
    fn file_triggers_dedupe_batch_and_match_patterns() {
        let dir = crate::util::test_dir("auto-file-trig");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let mk = |name: &str, pattern: &str| {
            let def = serde_json::json!({
                "trigger": { "type": "file", "pattern": pattern },
                "nodes": [
                    { "id": "n1", "type": "file_trigger" },
                    { "id": "n2", "type": "create_task", "params": { "title": format!("文件任务-{name}") } }
                ]
            });
            app.db().with(&root, |c| create_workflow(c, &root, name, def)).unwrap().id
        };
        mk("笔记触发", "notes/*.md");
        mk("全库触发", "**/*.md");
        let count_events = |type_: &str| -> i64 {
            app.db()
                .with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM events WHERE type = ?1", [type_], |r| r.get(0)))
                .unwrap()
        };
        let run_count = || -> usize { app.db().with_read(&root, |c| list_runs(c, &root)).unwrap().len() };

        // 同批次重复路径去重：notes/a.md 出现两次，每工作流仍只登记一条运行
        on_fs_batch(&app, &root, &["notes/a.md".into(), "notes/a.md".into(), "notes/b.md".into()]);
        assert_eq!(run_count(), 2, "两个工作流各一条");
        let runs = app.db().with_read(&root, |c| list_runs(c, &root)).unwrap();
        assert!(runs.iter().all(|r| r.trigger_kind == "file"));
        assert_eq!(count_events(EVT_FILE_CHANGED), 1, "一批次一事件");

        // 不匹配的路径零登记
        on_fs_batch(&app, &root, &["other/x.txt".into()]);
        assert_eq!(run_count(), 2);
        // 空批次零事件
        on_fs_batch(&app, &root, &[]);
        assert_eq!(count_events(EVT_FILE_CHANGED), 1);
        // 再次匹配：事件触发链路照常再登记
        on_fs_batch(&app, &root, &["notes/a.md".into()]);
        assert_eq!(run_count(), 4);
        assert_eq!(count_events(EVT_FILE_CHANGED), 2);
    }

    #[test]
    fn trigger_history_lists_events_newest_first() {
        let conn = mem();
        let a = record_event(&conn, "/v", EVT_DOC_SAVED, "notes", serde_json::json!({}), "p1").unwrap();
        let b = record_event(&conn, "/v", EVT_SCHEDULE_DUE, "scheduler", serde_json::json!({}), "w1").unwrap();
        conn.execute("UPDATE events SET timestamp = 5 WHERE id = ?1", [&b]).unwrap();
        conn.execute("UPDATE events SET timestamp = 9 WHERE id = ?1", [&a]).unwrap();
        let evs = list_events(&conn, "/v", 10).unwrap();
        assert_eq!(evs.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), [a.as_str(), b.as_str()], "timestamp 倒序");
        assert_eq!(evs[0].kind, EVT_DOC_SAVED);
        assert_eq!(evs[1].correlation_id, "w1");
        assert_eq!(list_events(&conn, "/v", 1).unwrap().len(), 1, "limit 生效");
        assert!(list_events(&conn, "/other", 10).unwrap().is_empty(), "按库隔离");
    }

    // ---------- T-28 第二批：schedule / file 定义的保存校验 ----------

    #[test]
    fn schedule_and_file_trigger_definitions_validate_params() {
        let conn = mem();
        let bad_expr = serde_json::json!({
            "trigger": { "type": "schedule", "schedule": "每周八" },
            "nodes": [ { "id": "n1", "type": "schedule_trigger" } ]
        });
        assert!(create_workflow(&conn, "/v", "坏表达式", bad_expr).is_err());
        let empty_expr = serde_json::json!({
            "trigger": { "type": "schedule", "schedule": "  " },
            "nodes": [ { "id": "n1", "type": "schedule_trigger" } ]
        });
        assert_eq!(create_workflow(&conn, "/v", "空表达式", empty_expr).unwrap_err(), "定时触发必须填写调度表达式");
        let empty_pattern = serde_json::json!({
            "trigger": { "type": "file", "pattern": "" },
            "nodes": [ { "id": "n1", "type": "file_trigger" } ]
        });
        assert_eq!(create_workflow(&conn, "/v", "空模式", empty_pattern).unwrap_err(), "文件触发必须填写路径模式");
        // 首节点类型与触发方式不匹配
        let wrong_first = serde_json::json!({
            "trigger": { "type": "schedule", "schedule": "5m" },
            "nodes": [ { "id": "n1", "type": "event_trigger" } ]
        });
        assert_eq!(
            create_workflow(&conn, "/v", "首节点不配", wrong_first).unwrap_err(),
            "工作流必须以触发节点（手动 / 事件 / 定时 / 文件 / Webhook）开头。"
        );
        // 合法定时 / 文件定义
        let ok_schedule = serde_json::json!({
            "trigger": { "type": "schedule", "schedule": "*/5 * * * *" },
            "nodes": [ { "id": "n1", "type": "schedule_trigger" } ]
        });
        assert!(create_workflow(&conn, "/v", "合法定时", ok_schedule).is_ok());
        let ok_file = serde_json::json!({
            "trigger": { "type": "file", "pattern": "notes/*.md" },
            "nodes": [ { "id": "n1", "type": "file_trigger" } ]
        });
        assert!(create_workflow(&conn, "/v", "合法文件", ok_file).is_ok());
    }

    // ---------- T-58：循环节点（items 逐项执行子步骤） ----------

    #[test]
    fn loop_node_runs_steps_per_item_and_step_failure_fails_the_run() {
        let dir = crate::util::test_dir("auto-loop");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "loop_each", "params": {
                    "items": ["甲", "乙"],
                    "steps": [ { "type": "create_task", "input_map": { "project": "工作流项目", "title": "$item" } } ]
                }, "next": "n3" },
                { "id": "n3", "type": "create_task", "params": { "project": "工作流项目", "title": "循环后" } }
            ]
        });
        let card_path = seed_card(&app, &root);
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "循环工作流", def)).unwrap().id;
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "completed", "循环逐项跑完再走后继节点");
        let card_texts_owned = card_texts(&app, &root, &card_path);
        let titles: Vec<_> = card_texts_owned.iter().map(String::as_str).collect();
        assert!(titles.contains(&"甲") && titles.contains(&"乙") && titles.contains(&"循环后"), "{titles:?}");
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        let loop_log = logs.iter().find(|l| l.node_id == "n2").unwrap();
        assert_eq!(loop_log.output["count"], 2, "每项产出一条结果");
        assert_eq!(
            loop_log.output["results"][0]["title"].as_str().map(|s| !s.is_empty()).unwrap_or(false),
            true,
            "$item 引用进子步骤 input_map"
        );

        // 项内子步骤失败 → 运行失败（节点级 on_error=fail 默认，错误透传）
        let bad = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "loop_each", "params": {
                    "items": ["tk-不存在"],
                    "steps": [ { "type": "update_task", "input_map": { "project": "工作流项目", "title": "$item", "status": "doing" } } ]
                } }
            ]
        });
        // 复用上面的卡（同一测试内不再开新卡）
        let _ = &card_path;
        let wf2 = app.db().with(&root, |c| create_workflow(c, &root, "循环失败", bad)).unwrap().id;
        let run2 = app.db().with(&root, |c| start_manual_run(c, &root, &wf2)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run2.id, "running")).unwrap();
        let failed = execute_run(&app, None, &root, &run2.id).unwrap();
        assert_eq!(failed.state, "failed");
        assert_eq!(failed.error, "任务不存在：tk-不存在");
    }

    // ---------- T-58：并行分支（fork-join：全部分支跑完节点才继续） ----------

    #[test]
    fn parallel_node_joins_all_branches_and_branch_failure_fails_the_run() {
        let dir = crate::util::test_dir("auto-parallel");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "parallel", "params": {
                    "branches": [
                        [ { "type": "create_task", "params": { "project": "工作流项目", "title": "并甲" } } ],
                        [ { "type": "create_task", "params": { "project": "工作流项目", "title": "并乙" } } ]
                    ]
                }, "next": "n3" },
                { "id": "n3", "type": "create_task", "params": { "project": "工作流项目", "title": "join 之后" } }
            ]
        });
        let card_path = seed_card(&app, &root);
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "并行工作流", def)).unwrap().id;
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "completed", "全部分支跑完才继续（join）");
        let card_texts_owned = card_texts(&app, &root, &card_path);
        let titles: Vec<_> = card_texts_owned.iter().map(String::as_str).collect();
        assert!(titles.contains(&"并甲") && titles.contains(&"并乙") && titles.contains(&"join 之后"), "{titles:?}");
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        let par_log = logs.iter().find(|l| l.node_id == "n2").unwrap();
        assert_eq!(par_log.output["branches"].as_array().map(Vec::len), Some(2), "每分支一条输出");

        // 分支失败 → 节点失败 → 运行失败（fork-join 全成才算成）
        let bad = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "parallel", "params": {
                    "branches": [
                        [ { "type": "create_task", "params": { "project": "工作流项目", "title": "好的分支" } } ],
                        [ { "type": "update_task", "params": { "project": "工作流项目", "title": "不存在的任务", "status": "doing" } } ]
                    ]
                } }
            ]
        });
        let wf2 = app.db().with(&root, |c| create_workflow(c, &root, "并行失败", bad)).unwrap().id;
        let run2 = app.db().with(&root, |c| start_manual_run(c, &root, &wf2)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run2.id, "running")).unwrap();
        let failed = execute_run(&app, None, &root, &run2.id).unwrap();
        assert_eq!(failed.state, "failed");
    }

    // ---------- T-58：Webhook 触发（token 常量比对；错 token 拒绝；停用不触发） ----------

    #[test]
    fn webhook_trigger_rejects_wrong_token_and_matches_the_right_one() {
        let dir = crate::util::test_dir("auto-webhook");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let def = serde_json::json!({
            "trigger": { "type": "webhook" },
            "nodes": [
                { "id": "n1", "type": "webhook_trigger", "next": "n2" },
                { "id": "n2", "type": "create_task", "params": { "project": "工作流项目", "title": "hook 建的任务" } }
            ]
        });
        let card_path = seed_card(&app, &root);
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "Webhook 工作流", def)).unwrap().id;
        let token = app.db().with_read(&root, |c| {
            let raw: String = c.query_row("SELECT definition_json FROM workflows WHERE id = ?1", [&wf], |r| r.get(0)).map_err(|e| e.to_string())?;
            let def: WorkflowDef = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            Ok::<_, String>(def.trigger.token)
        }).unwrap();
        assert!(!token.is_empty(), "保存时自动生成 token");

        // 错误 / 空 token：拒绝（None），零运行零事件
        assert!(webhook_trigger(&app, &root, "wrong-token", serde_json::json!({ "a": 1 })).unwrap().is_none());
        assert!(webhook_trigger(&app, &root, "", serde_json::json!({})).unwrap().is_none());
        assert_eq!(app.db().with_read(&root, |c| list_runs(c, &root)).unwrap().len(), 0, "错 token 零运行");
        assert_eq!(app.db().with_read(&root, |c| list_events(c, &root, 10)).unwrap().len(), 0, "错 token 零事件");

        // 正确 token：登记一条 webhook 运行 + 一条事件（载荷 = 请求体）
        let runs = webhook_trigger(&app, &root, &token, serde_json::json!({ "title": "hook" })).unwrap().unwrap();
        assert_eq!(runs.len(), 1);
        let all = app.db().with_read(&root, |c| list_runs(c, &root)).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].trigger_kind, "webhook");
        let evs = app.db().with_read(&root, |c| list_events(c, &root, 10)).unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].kind, EVT_WEBHOOK_TRIGGERED);
        assert_eq!(evs[0].source, "webhook");

        // 端到端：登记的运行转 running 执行——触发节点吐出 POST 载荷，动作节点照常跑完
        app.db().with(&root, |c| set_run_state(c, &root, &runs[0], "running")).unwrap();
        let done = execute_run(&app, None, &root, &runs[0]).unwrap();
        assert_eq!(done.state, "completed", "webhook 运行执行到完成");
        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &runs[0]))).unwrap();
        assert_eq!(logs[0].node_type, "webhook_trigger");
        assert_eq!(logs[0].output["title"], "hook", "触发节点输出 = POST 载荷");
        assert!(card_texts(&app, &root, &card_path).contains(&"hook 建的任务".to_string()), "动作节点建出任务");
        assert_eq!(app.db().with_read(&root, |c| list_runs(c, &root)).unwrap().len(), 1);

        app.db().with(&root, |c| patch_workflow(c, &wf, WorkflowPatch { enabled: Some(false), ..Default::default() })).unwrap();
        // 停用后：token 不再命中（enabled 过滤在扫描层，None = 一律 401，不泄露启停状态）
        assert!(webhook_trigger(&app, &root, &token, serde_json::json!({})).unwrap().is_none());
        assert_eq!(app.db().with_read(&root, |c| list_runs(c, &root)).unwrap().len(), 1);
    }

    // ---------- T-58：事件重放（同载荷再触发一次；可重复调用不脏写） ----------

    #[test]
    fn event_replay_retriggers_once_per_call_with_same_payload() {
        let dir = crate::util::test_dir("auto-replay");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let def = serde_json::json!({
            "trigger": { "type": "event", "event_type": EVT_DOC_SAVED },
            "nodes": [ { "id": "n1", "type": "event_trigger" } ]
        });
        let _wf = app.db().with(&root, |c| create_workflow(c, &root, "事件工作流", def)).unwrap().id;
        let ev = app.db().with(&root, |c| record_event(c, &root, EVT_DOC_SAVED, "notes", serde_json::json!({ "path": "a.md" }), "a.md")).unwrap();
        let first = app.db().with(&root, |c| dispatch_starts(c, &root, EVT_DOC_SAVED, &ev)).unwrap();
        assert_eq!(first.len(), 1, "首次触发一条运行");

        // 重放：独立新事件行（绕开同事件去重索引）+ 一条新运行，载荷与原事件一致
        let replayed = replay_event(&app, &root, &ev).unwrap();
        assert_eq!(replayed.len(), 1, "一次重放登记一条运行");
        let all = app.db().with_read(&root, |c| list_runs(c, &root)).unwrap();
        assert_eq!(all.len(), 2, "原运行 + 重放运行");
        let replay_row = all.iter().find(|r| r.id == replayed[0]).unwrap();
        assert_ne!(replay_row.event_id, first[0], "重放挂在独立事件上");
        let payloads: Vec<String> = app
            .db()
            .with_read(&root, |c| {
                let mut stmt = c.prepare("SELECT payload_json FROM events WHERE type = ?1 ORDER BY rowid").map_err(|e| e.to_string())?;
                let rows = stmt.query_map([EVT_DOC_SAVED], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
                rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(payloads.len(), 2);
        assert_eq!(payloads[0], payloads[1], "同载荷重放");
        let evs = app.db().with_read(&root, |c| list_events(c, &root, 10)).unwrap();
        assert!(evs.iter().any(|e| e.source == "replay"), "重放行 source 可辨");

        // 再次重放：再登记一条，不报错（幂等机制：重复调用只加运行不脏写）
        assert_eq!(replay_event(&app, &root, &ev).unwrap().len(), 1);
        assert_eq!(app.db().with_read(&root, |c| list_runs(c, &root)).unwrap().len(), 3);

        // 无匹配工作流的事件类型零触发；不存在的事件报错；跨库事件不可见
        let other = app.db().with(&root, |c| record_event(c, &root, EVT_TASK_CREATED, "projects", serde_json::json!({}), "t1")).unwrap();
        assert!(replay_event(&app, &root, &other).unwrap().is_empty());
        assert!(replay_event(&app, &root, "ev-不存在").is_err());
    }

    // ---------- T-58：定义校验（webhook token 生成 / loop parallel 参数边界） ----------

    #[test]
    fn loop_parallel_webhook_definitions_validate_params() {
        let conn = mem();
        // webhook：token 空缺 → 保存自动生成回填
        let hook = serde_json::json!({ "trigger": { "type": "webhook" }, "nodes": [ { "id": "n1", "type": "webhook_trigger" } ] });
        let wf = create_workflow(&conn, "/v", "hook", hook).unwrap();
        assert!(
            !wf.definition.get("trigger").and_then(|t| t.get("token")).and_then(|v| v.as_str()).unwrap_or_default().is_empty(),
            "自动生成 token"
        );
        // loop：缺 steps / 白名单外子步骤 / 缺 items
        let no_steps = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "loop_each", "params": { "items": [] } } ] });
        assert!(create_workflow(&conn, "/v", "缺 steps", no_steps).is_err());
        let bad_step = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "loop_each", "params": { "items": [1], "steps": [ { "type": "human_approval" } ] } } ] });
        assert!(create_workflow(&conn, "/v", "审批子步骤", bad_step).is_err(), "嵌套编排 / 触发 / 审批拒绝");
        let no_items = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "loop_each", "params": { "steps": [ { "type": "create_task" } ] } } ] });
        assert!(create_workflow(&conn, "/v", "缺 items", no_items).is_err());
        // items：JSON 数组字符串（表单形态）与 $nodes 引用均合法
        let string_items = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "loop_each", "params": { "items": "[\"a\",\"b\"]", "steps": [ { "type": "create_task" } ] } } ] });
        assert!(create_workflow(&conn, "/v", "字符串 items", string_items).is_ok());
        let ref_items = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "loop_each", "params": { "steps": [ { "type": "create_task" } ] }, "input_map": { "items": "$nodes.n0.hits" } } ] });
        assert!(create_workflow(&conn, "/v", "引用 items", ref_items).is_ok());
        // parallel：缺 branches / 超分支上限 / 嵌套 loop 拒绝
        let no_branches = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "parallel", "params": {} } ] });
        assert!(create_workflow(&conn, "/v", "缺分支", no_branches).is_err());
        let nine: Vec<_> = (0..9).map(|_| serde_json::json!([{ "type": "create_task" }])).collect();
        let too_many = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "parallel", "params": { "branches": nine } } ] });
        assert!(create_workflow(&conn, "/v", "分支超限", too_many).is_err());
        let nested = serde_json::json!({ "trigger": { "type": "manual" }, "nodes": [
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "parallel", "params": { "branches": [ [ { "type": "loop_each", "params": { "items": [], "steps": [ { "type": "create_task" } ] } } ] ] } } ] });
        assert!(create_workflow(&conn, "/v", "嵌套循环", nested).is_err(), "子步骤白名单外（含嵌套编排）拒绝");
    }

    // ---------- T-111：三类新节点的校验与执行 ----------

    #[test]
    fn t111_node_types_validate() {
        let conn = mem();
        let wf = |nodes: serde_json::Value| serde_json::json!({ "trigger": { "type": "manual" }, "nodes": nodes });
        let ok = |name: &str, nodes| create_workflow(&conn, "/v", name, wf(nodes)).is_ok();
        let bad = |name: &str, nodes| create_workflow(&conn, "/v", name, wf(nodes)).is_err();

        // skill_step：合法（params 缺省 = 无参数；output_key 沿 T-61 输出名口径）
        assert!(ok("技能合法", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": { "skill": "digest" }, "output_key": "out" } ])));
        assert!(bad("技能缺 id", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": {} } ])), "缺 skill");
        assert!(bad("技能坏输出名", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": { "skill": "s" }, "output_key": "a.b" } ])), "输出名带点");
        assert!(bad("技能坏参数", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": { "skill": "s", "params": "x" } } ])), "params 非对象");
        // 表单形态：params 是 JSON 对象字符串
        assert!(ok("技能字符串参数", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": { "skill": "s", "params": "{\"a\":\"1\"}" } } ])));
        assert!(bad("技能坏参数字符串", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "skill_step", "params": { "skill": "s", "params": "not json" } } ])), "params 非法 JSON");

        // mcp_tool / script：缺关键字段拒绝
        assert!(ok("工具合法", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "mcp_tool", "params": { "server": "srv", "tool": "search" } } ])));
        assert!(bad("工具缺 server", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "mcp_tool", "params": { "tool": "t" } } ])));
        assert!(ok("脚本合法", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "script", "params": { "code": "return 1", "allowed_domains": ["example.com", "*.example.com"] } } ])));
        assert!(bad("脚本缺代码", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "script", "params": {} } ])));
        assert!(bad("脚本坏域名", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "script", "params": { "code": "x", "allowed_domains": ["not a domain!"] } } ])));
        assert!(bad("脚本坏域名形状", serde_json::json!([
            { "id": "n1", "type": "manual_trigger", "next": "n2" },
            { "id": "n2", "type": "script", "params": { "code": "x", "allowed_domains": 3 } } ])));
    }

    #[test]
    fn wf_resolve_replaces_known_vars_keeps_unknown_and_caps_injection() {
        let vars = HashMap::from([
            ("prev.output".to_string(), "上一步产出".to_string()),
            ("digest".to_string(), "摘要内容".to_string()),
        ]);
        assert_eq!(wf_resolve("把 {{ prev.output }} 转成标题", &vars), "把 上一步产出 转成标题");
        assert_eq!(wf_resolve("基于 {{digest}} 写三条要点", &vars), "基于 摘要内容 写三条要点");
        assert_eq!(wf_resolve("未知 {{nope}} 不动，{{prev.output}} 替换", &vars), "未知 {{nope}} 不动，上一步产出 替换");
        assert_eq!(wf_resolve("没有占位", &vars), "没有占位");
        let long = "长".repeat(WF_INJECT_CAP + 10);
        let out = wf_resolve("{{prev.output}}", &HashMap::from([("prev.output".to_string(), long)]));
        assert_eq!(out.chars().count(), WF_INJECT_CAP + "\n…（注入内容过长，已截断）".chars().count(), "注入截断");
    }

    #[test]
    fn skill_vars_collects_prev_and_named_outputs() {
        let ndef = |id: &str, kind: &str, output_key: &str| NodeDef {
            id: id.into(),
            kind: kind.into(),
            output_key: output_key.into(),
            ..nodes_stub()
        };
        let nodes = vec![ndef("t1", "manual_trigger", ""), ndef("s1", "skill_step", "digest"), ndef("s2", "skill_step", "")];
        let mut outputs = serde_json::Map::new();
        outputs.insert("s1".into(), serde_json::json!({ "text": "第一步产出" }));
        let vars = skill_vars(&nodes, &nodes[2], &outputs);
        assert_eq!(vars.get("prev.output").map(String::as_str), Some("第一步产出"), "prev = 最近有产出的前序步骤");
        assert_eq!(vars.get("digest").map(String::as_str), Some("第一步产出"), "命名输出同源");
        assert!(skill_vars(&nodes, &nodes[0], &outputs).is_empty(), "触发节点自身无前序动作");
        assert!(skill_vars(&nodes, &nodes[2], &serde_json::Map::new()).is_empty(), "前序无产出 = 无变量");
    }

    /// 占位 NodeDef（用例只关心 id/kind/output_key，其余字段给默认）
    fn nodes_stub() -> NodeDef {
        NodeDef {
            id: String::new(),
            kind: String::new(),
            params: serde_json::json!({}),
            input_map: serde_json::json!({}),
            output_key: String::new(),
            on_error: String::new(),
            retry: RetryDef::default(),
            next: String::new(),
            next_false: String::new(),
        }
    }

    #[test]
    fn script_node_reports_sandbox_unavailable_and_registry_roundtrips() {
        // 回传登记：有在等的 waiter → 投递成功；重复回传 = false
        let (tx, rx) = std::sync::mpsc::channel();
        crate::util::lock(&SCRIPT_WAITERS).insert("wsc-test".into(), tx);
        assert!(complete_script("wsc-test", true, serde_json::json!({ "text": "你好" }), ""));
        let (ok, out, err) = rx.recv().unwrap();
        assert!(ok && err.is_empty());
        assert_eq!(out["text"], "你好");
        assert!(!complete_script("wsc-test", false, serde_json::json!({}), "迟到"), "重复回传丢弃");

        // 无壳形态：请求发出后无人回传 → 快速超时报错（登记项清理）
        set_script_wait_ms(200);
        let app = App::new();
        let node = NodeDef { id: "s1".into(), kind: "script".into(), params: serde_json::json!({ "code": "return 1" }), ..nodes_stub() };
        let input = serde_json::json!({ "code": "return 1" });
        let no_outputs = serde_json::Map::new();
        let e = exec_node_once(&app, None, "/v", &[], &node, &input, &no_outputs, &serde_json::json!({})).unwrap_err();
        assert!(e.contains("脚本沙箱"), "{e}");
        assert!(crate::util::lock(&SCRIPT_WAITERS).is_empty(), "超时后登记项已清");
    }

    #[test]
    fn mcp_tool_requires_ready_gateway() {
        let app = App::new();
        let node = NodeDef { id: "s1".into(), kind: "mcp_tool".into(), params: serde_json::json!({ "server": "srv", "tool": "t" }), ..nodes_stub() };
        let input = serde_json::json!({ "server": "srv", "tool": "t" });
        let no_outputs = serde_json::Map::new();
        let e = exec_node_once(&app, None, "/v", &[], &node, &input, &no_outputs, &serde_json::json!({})).unwrap_err();
        assert!(e.contains("MCP 网关未就绪"), "{e}");
    }

    #[test]
    fn delete_workflow_removes_definition_runs_and_logs() {
        let conn = mem();
        let id = linear_wf(&conn, "/v", "要删的", 1);
        conn.execute("INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at) VALUES ('r1', '/v', ?1, 'manual', '', 'failed', 1, 1)", params![id]).unwrap();
        conn.execute("INSERT INTO workflow_node_logs (id, run_id, node_id, node_type, state, attempt, created_at, updated_at) VALUES ('l1', 'r1', 'n2', 'create_task', 'failed', 1, 1, 1)", []).unwrap();
        delete_workflow(&conn, "/v", &id).unwrap();
        let left: i64 = conn.query_row(
            "SELECT (SELECT COUNT(*) FROM workflows) + (SELECT COUNT(*) FROM workflow_runs) + (SELECT COUNT(*) FROM workflow_node_logs)",
            [],
            |r| r.get(0),
        )
        .unwrap();
        assert_eq!(left, 0, "定义 / 运行 / 日志全清");
        assert_eq!(delete_workflow(&conn, "/v", "wf-无").unwrap_err(), "工作流不存在：wf-无");
    }

    // ---------- T-111：迁移器（orchestrator T-61 定义 → 统一引擎） ----------

    #[test]
    fn legacy_workflows_migrate_to_skill_step_chains() {
        let dir = crate::util::test_dir("auto-migrate");
        let root = dir.to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join(".nova").join("workflows")).unwrap();
        let good = r#"{
            "name": "晨报",
            "description": "两步编排",
            "runtime": "claude",
            "steps": [
                { "skill": "digest", "params": { "material": "今天是周一" }, "as": "digest" },
                { "skill": "title", "params": { "content": "{{prev.output}}" } }
            ]
        }"#;
        std::fs::write(dir.join(".nova").join("workflows").join("晨报.json"), good).unwrap();
        std::fs::write(dir.join(".nova").join("workflows").join("晨报.runs.json"), r#"{"runs":[]}"#).unwrap();
        std::fs::write(dir.join(".nova").join("workflows").join("坏.json"), "not json").unwrap();

        let app = App::new();
        app.grant(&root);
        let errors = migrate_legacy_workflows(&app, &root);
        assert!(errors.iter().any(|e| e.contains("坏.json")), "坏文件保留并报错：{errors:?}");

        // 迁移结果：manual 触发 + skill_step 链，参数模板与输出名原样保留，runtime 进 params
        let rows = app.db().with_read(&root, |c| list_workflows(c, &root)).unwrap();
        assert_eq!(rows.len(), 1, "{:?}", rows.iter().map(|w| &w.name).collect::<Vec<_>>());
        let def = rows[0].definition.as_object().unwrap();
        let nodes = def["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 3);
        assert_eq!(nodes[0]["type"], "manual_trigger");
        assert_eq!(nodes[1]["type"], "skill_step");
        assert_eq!(nodes[1]["params"]["skill"], "digest");
        assert_eq!(nodes[1]["params"]["runtime"], "claude", "runtime 字段保留");
        assert_eq!(nodes[1]["params"]["params"]["material"], "今天是周一");
        assert_eq!(nodes[1]["output_key"], "digest");
        assert_eq!(nodes[1]["next"], "s2");
        assert_eq!(nodes[2]["params"]["params"]["content"], "{{prev.output}}", "模板原样保留（执行期解析）");
        assert_eq!(nodes[2]["next"], "");

        // 文件清理：定义 + 运行历史都删；再跑一遍 = 无事发生（幂等）
        assert!(!dir.join(".nova").join("workflows").join("晨报.json").exists());
        assert!(!dir.join(".nova").join("workflows").join("晨报.runs.json").exists());
        assert!(dir.join(".nova").join("workflows").join("坏.json").exists(), "失败文件保留待修");
        let again = migrate_legacy_workflows(&app, &root);
        assert!(again.iter().all(|e| e.contains("坏.json")), "重跑只报坏文件（成功的不再迁）：{again:?}");
        assert_eq!(app.db().with_read(&root, |c| list_workflows(c, &root)).unwrap().len(), 1, "不重复迁移");

        // 缺步骤的旧定义保留原文件
        std::fs::write(dir.join(".nova").join("workflows").join("空.json"), r#"{ "name": "空", "steps": [] }"#).unwrap();
        let errors = migrate_legacy_workflows(&app, &root);
        assert!(errors.iter().any(|e| e.contains("空.json")), "{errors:?}");
        assert!(dir.join(".nova").join("workflows").join("空.json").exists());
    }

    // ---------- RvRust #9：后台执行并发帽 ----------

    #[test]
    fn run_gate_caps_concurrent_background_runs_at_four() {
        // 模拟批量 100 次 run 排队：同时至多 4 个在跑（= 帽值），且全部跑完（无饿死）
        let gate = std::sync::Arc::new(RunGate::new(4));
        let live = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let peak = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let start = std::sync::Arc::new(std::sync::Barrier::new(100));
        let mut handles = Vec::new();
        for _ in 0..100 {
            let (gate, live, peak, start) = (gate.clone(), live.clone(), peak.clone(), start.clone());
            handles.push(std::thread::spawn(move || {
                start.wait();
                let _permit = gate.acquire();
                let cur = live.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                peak.fetch_max(cur, std::sync::atomic::Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(30));
                live.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(peak.load(std::sync::atomic::Ordering::SeqCst), 4, "100 个排队 run 的同时在跑数 = 帽值 4");
    }

    // ---------- T-130①：agent_execute 派发参数面 ----------

    #[test]
    fn agent_execute_params_validate_at_save() {
        let conn = mem();
        let mk = |runtime: &str, thinking: &str| {
            serde_json::json!({
                "trigger": { "type": "schedule", "schedule": "1d" },
                "nodes": [
                    { "id": "s1", "type": "schedule_trigger", "next": "a1" },
                    { "id": "a1", "type": "agent_execute", "params": { "goal": "拉取资讯", "runtime": runtime, "thinking": thinking }, "next": "" }
                ]
            })
        };
        let err = create_workflow(&conn, "/v", "坏运行时", mk("bogus", "")).unwrap_err();
        assert!(err.contains("运行时无效"), "{err}");
        let err = create_workflow(&conn, "/v", "坏思考", mk("pi-sdk", "boost")).unwrap_err();
        assert!(err.contains("思考强度"), "{err}");
        create_workflow(&conn, "/v", "pi-sdk 通过", mk("pi-sdk", "mid")).unwrap();
        create_workflow(&conn, "/v", "cli 通过", mk("codex", "")).unwrap();
    }

    #[test]
    fn agent_pi_turn_times_out_without_shell_and_registry_roundtrips() {
        set_agent_pi_wait_ms(50);
        let app = App::new();
        let err = dispatch_agent(&app, "/v", "目标", "pi-sdk", "", 600).unwrap_err();
        assert!(err.contains("未回传"), "{err}");
        // 回传给已放弃的 id = false（登记表已清；未知 id 同样静默丢弃）
        assert!(!complete_agent_pi("wag-none", true, "x".into(), ""));
    }

    #[test]
    fn agent_execute_artifact_lands_as_single_date_file() {
        let dir = crate::util::test_dir("auto-agent-artifact");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let rel = write_artifact(&app, &root, "自动化/市场资讯", "# 笔记").unwrap();
        assert!(rel.starts_with("自动化/市场资讯/") && rel.ends_with(".md"), "{rel}");
        assert!(dir.join(&rel).is_file(), "产物文件落盘：{rel}");
        // 同日再跑：唯一化，不覆盖
        let rel2 = write_artifact(&app, &root, "自动化/市场资讯", "# 笔记二").unwrap();
        assert_ne!(rel, rel2);
        assert!(dir.join(&rel2).is_file());
    }

    // ---------- T-130①：补跑（启动错过 → 提示卡） ----------

    /// 建一个每日定时任务并拨到过期（锚点 = 工作流 created_at，前移两天）
    fn overdue_daily_wf(conn: &Connection, root: &str, name: &str) -> String {
        let id = create_workflow(
            conn,
            root,
            name,
            serde_json::json!({
                "trigger": { "type": "schedule", "schedule": "1d" },
                "nodes": [
                    { "id": "s1", "type": "schedule_trigger", "next": "a1" },
                    { "id": "a1", "type": "agent_execute", "params": { "goal": "拉取资讯", "runtime": "pi-sdk" }, "next": "" }
                ]
            }),
        )
        .unwrap()
        .id;
        conn.execute("UPDATE workflows SET created_at = ?2 WHERE id = ?1", params![id, now_secs() - 2 * 86400]).unwrap();
        id
    }

    #[test]
    fn catchup_scan_gates_the_tick_and_run_or_skip_resolves_it() {
        let dir = crate::util::test_dir("auto-catchup");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let run_wf = app.db().with(&root, |c| Ok::<String, String>(overdue_daily_wf(c, &root, "补跑日报"))).unwrap();
        let skip_wf = app.db().with(&root, |c| Ok::<String, String>(overdue_daily_wf(c, &root, "跳过日报"))).unwrap();

        // 扫描：两个都过期 → 进待决；心跳被闸住，不自动补跑
        assert_eq!(app.db().with_read(&root, |c| catchup_due(c, &root, now_secs())).unwrap().len(), 2);
        catchup_scan(&app, &root);
        assert!(app.db().with(&root, |c| schedule_tick(c, &root, now_secs())).unwrap().is_empty(), "待决期间心跳不补跑");

        // [补跑一次]：登记一条 schedule 运行并转后台（测试形态无 AI 运行时，仅登记）+ 摘待决
        let runs = catchup_run(&app, &root, &run_wf).unwrap();
        assert_eq!(runs.len(), 1, "补跑恰登记一条运行");
        let kind: String = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT trigger_kind FROM workflow_runs WHERE id = ?1", [&runs[0]], |r| r.get(0)))
            .unwrap();
        assert_eq!(kind, "schedule");

        // [跳过]：落一条 cancelled 的 schedule 行（锚点前移）+ 摘待决；心跳不再触发
        app.db().with(&root, |c| catchup_skip(c, &root, &skip_wf)).unwrap();
        let cancelled: i64 = app
            .db()
            .with_read(&root, |c| {
                c.query_row(
                    "SELECT COUNT(*) FROM workflow_runs WHERE workflow_id = ?1 AND trigger_kind = 'schedule' AND state = 'cancelled'",
                    [&skip_wf],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert_eq!(cancelled, 1, "跳过留痕：一条 cancelled 的 schedule 行");
        assert!(app.db().with(&root, |c| schedule_tick(c, &root, now_secs())).unwrap().is_empty(), "跳过后锚点已前移，心跳不触发");
    }

    /// AC10b 回归锁（重启场景，FuncTest 实证缺口）：上一进程建每分钟任务并 T0 真触发（schedule
    /// 运行行在案，锚点=其 created_at）→ 杀进程 → 新进程（新 App，同库）启动扫描 → 待决登记 →
    /// 心跳被闸 → 视图挂载恢复查询可见 → [跳过] 清待决且心跳不再触发。全链 = 启动扫描→查询→关卡。
    #[test]
    fn restart_rescans_missed_interval_and_view_restores_pending() {
        let dir = crate::util::test_dir("auto-catchup-restart");
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        let t0 = now_secs() - 75; // AC10b 口径：T0 触发后杀进程，重启时已错过一个周期
        // 「上一进程」：建每分钟任务，T0 真触发（登记 schedule 运行行 = 锚点）
        let app1 = App::new();
        app1.grant(&root);
        let wf = app1
            .db()
            .with(&root, |c| -> Result<String, String> {
                let id = create_workflow(
                    c,
                    &root,
                    "重启巡检",
                    serde_json::json!({
                        "trigger": { "type": "schedule", "schedule": "1m" },
                        "nodes": [
                            { "id": "s1", "type": "schedule_trigger", "next": "a1" },
                            { "id": "a1", "type": "agent_execute", "params": { "goal": "巡检", "runtime": "pi-sdk" }, "next": "" }
                        ]
                    }),
                )?
                .id;
                c.execute(
                    "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
                     VALUES ('wrun-t0', ?1, ?2, 'schedule', '', 'completed', ?3, ?3)",
                    params![root, id, t0],
                )
                .map_err(|e| e.to_string())?;
                Ok(id)
            })
            .unwrap();
        drop(app1); // 杀进程：连接释放，库在盘上

        // 「下一进程」：重启同库 → 启动扫描发现关闭期间到期 → 待决登记；心跳被闸不自动补跑
        let app2 = App::new();
        app2.grant(&root);
        assert_eq!(app2.db().with_read(&root, |c| catchup_due(c, &root, now_secs())).unwrap().len(), 1, "锚点=T0 运行，重启时已过期");
        catchup_scan(&app2, &root);
        assert!(app2.db().with(&root, |c| schedule_tick(c, &root, now_secs())).unwrap().is_empty(), "待决期间心跳不补跑");

        // 视图挂载恢复查询（automation_catchup_pending）：提示卡数据可见（命名结构，非元组）
        assert_eq!(
            app2.db().with_read(&root, |c| catchup_pending(c, &root)).unwrap(),
            vec![CatchupItem { workflow_id: wf.clone(), name: "重启巡检".into() }]
        );

        // [跳过] → 待决清除（恢复查询为空）；锚点随 cancelled 行前移，心跳不再触发
        app2.db().with(&root, |c| catchup_skip(c, &root, &wf)).unwrap();
        assert!(app2.db().with_read(&root, |c| catchup_pending(c, &root)).unwrap().is_empty(), "跳过后待决清除");
        assert!(app2.db().with(&root, |c| schedule_tick(c, &root, now_secs())).unwrap().is_empty(), "跳过后锚点前移，心跳不触发");
    }
}
