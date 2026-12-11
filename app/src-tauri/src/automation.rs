//! Automation MVP（PRD `docs/prd/2026-12-07-Automation-MVP-PRD.md`）：V16 四表之上的事件发射与
//! 工作流运行时。events 表持久化四个既有提交点（research 落盘 / run 状态写点 / 文档保存 / 任务增改）
//! 的最小事件；workflows 存线性 + 前向分支的定义（9 种节点，保存时校验，天然无环）；
//! workflow_runs 沿 orchestrator 八态形态裁出七态链，全量落库 + 重启清扫；workflow_node_logs
//! 每次尝试一行。事件触发的工作流在发射点登记 run（部分唯一索引做同一事件不重复触发），
//! 在后台线程执行；手动运行在命令线程同步执行。
//!
//! 节点复用既有管线：ai_analysis / knowledge_search 走 `crate::ai` 的 complete_once / retrieve_hits
//! （openai/anthropic 双协议自适配零新代码）；agent_execute 调 Orchestrator create_run→approve→
//! execute_claude 既有链；create_task / update_task 写 projects.rs 既有表；save_knowledge 沿
//! research save_report 落盘语义。human_approval 挂起等待，复用确认闸门语义（批准走 next，
//! 驳回走 next_false，无驳回分支则取消运行）。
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

/// 事件触发的后台执行：created → running 后进运行时。线程内失败落 run.error，不外抛
fn spawn_execute(app: &App, rt: crate::ai::AiRt, root: &str, run_id: &str) {
    let app = app.clone();
    let root = root.to_string();
    let run_id = run_id.to_string();
    std::thread::spawn(move || {
        let started = app.db().with(&root, |c| set_run_state(c, &root, &run_id, "running"));
        if started.is_ok() {
            let _ = execute_run(&app, Some(&rt), &root, &run_id);
        }
    });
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
        Ok(runs) => {
            if let Some(rt) = crate::ai::current(app) {
                for run_id in &runs {
                    spawn_execute(app, rt.clone(), root, run_id);
                }
            }
            notify(app, root, event_type);
        }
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
        if def.trigger.kind != "event" || def.trigger.event_type != event_type {
            continue;
        }
        let id = new_id("wrun");
        let now = now_secs();
        let inserted = conn.execute(
            "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'event', ?4, 'created', ?5, ?5)",
            params![id, root, workflow_id, event_id, now],
        );
        match inserted {
            Ok(_) => started.push(id),
            Err(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(started)
}

// ---------- 定义（definition_json 的形状与保存校验，PRD §1） ----------

/// 9 种节点（PRD §1）
pub const NODE_TYPES: [&str; 9] = [
    "manual_trigger",
    "event_trigger",
    "ai_analysis",
    "knowledge_search",
    "agent_execute",
    "human_approval",
    "save_knowledge",
    "create_task",
    "update_task",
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
    if !matches!(def.trigger.kind.as_str(), "manual" | "event") {
        return Err(format!("未知的触发方式：{}", def.trigger.kind));
    }
    if def.trigger.kind == "event" && def.trigger.event_type.trim().is_empty() {
        return Err("事件触发必须填写事件类型".into());
    }
    let first = def.nodes.first().ok_or("工作流至少要有一个触发节点")?;
    let want = if def.trigger.kind == "manual" { "manual_trigger" } else { "event_trigger" };
    if first.kind != want {
        return Err("工作流必须以「手动触发」或「事件触发」节点开头。".into());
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

// ---------- 工作流 CRUD ----------

/// 新建（保存时校验定义；PRD §4 两条校验文案都在这里）
pub fn create_workflow(conn: &Connection, root: &str, name: &str, definition: serde_json::Value) -> Res<WorkflowView> {
    let name = name.trim();
    if name.is_empty() {
        return Err("工作流名称不能为空".into());
    }
    let def: WorkflowDef = serde_json::from_value(definition).map_err(|e| format!("工作流定义无法解析：{e}"))?;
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
            let def: WorkflowDef = serde_json::from_value(value.clone()).map_err(|e| format!("工作流定义无法解析：{e}"))?;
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

        let input = resolve_input(&node, &app.db().with_read(root, |c| context_outputs(c, run_id))?)?;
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
            outcome = exec_node_once(app, rt, root, &node, &input, &event_payload);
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

const AI_NODE_SYSTEM: &str = "你是 Nova 工作流的 AI 分析节点。直接输出分析结果正文，不写开场白。";

/// rt = AI 运行时形态（壳句柄或 sidecar 的 NOVA_HOME）；None = 单元测试形态，AI/检索节点拒绝。
fn exec_node_once(
    app: &App,
    rt: Option<&crate::ai::AiRt>,
    root: &str,
    node: &NodeDef,
    input: &serde_json::Value,
    event_payload: &serde_json::Value,
) -> Res<serde_json::Value> {
    let text_of = |key: &str| input.get(key).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    match node.kind.as_str() {
        "manual_trigger" => Ok(serde_json::json!({ "trigger": "manual" })),
        "event_trigger" => Ok(event_payload.clone()),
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
            let runtime = if runtime_raw.is_empty() { "claude" } else { runtime_raw.as_str() };
            if runtime != "claude" {
                return Err("自动化 Agent 执行节点仅支持 claude 运行时（pi 由前端工具环驱动，无法在后端代跑）".into());
            }
            let project_id = text_of("project_id");
            let task_id = text_of("task_id");
            // 既有链：create_run →（自动化代行计划闸门）approve → execute 等待执行段完成
            let run = app.db().with(root, |c| crate::orchestrator::create_run(c, root, &project_id, &task_id, &goal, runtime))?;
            app.db().with(root, |c| {
                c.execute(
                    "UPDATE agent_runs SET state = 'waiting_approval', updated_at = ?2 WHERE id = ?1 AND state = 'created'",
                    params![run.id, now_secs()],
                )
                .map_err(|e| e.to_string())?;
                crate::orchestrator::approve_plan(c, root, &run.id, None)
            })?;
            let done = crate::orchestrator::execute_claude(app, root, &run.id)?;
            Ok(serde_json::json!({ "run_id": run.id, "state": done.state }))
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
            let priority_raw = text_of("priority");
            let task = app.db().with(root, |c| {
                projects::create_task(
                    c,
                    root,
                    &text_of("project_id"),
                    &title,
                    &text_of("notes"),
                    if priority_raw.is_empty() { "medium" } else { priority_raw.as_str() },
                    &text_of("due_date"),
                    "",
                )
            })?;
            Ok(serde_json::json!({ "task_id": task.id, "title": task.title, "status": task.status }))
        }
        "update_task" => {
            let task_id = text_of("task_id");
            if task_id.is_empty() {
                return Err("更新任务节点的任务 id 不能为空".into());
            }
            let status = text_of("status");
            if status.is_empty() {
                return Err("更新任务节点的目标状态不能为空".into());
            }
            let task = app.db().with(root, |c| projects::move_task_status(c, root, &task_id, &status))?;
            Ok(serde_json::json!({ "task_id": task.id, "status": task.status }))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vector::tests::mem;

    /// 建一个三节点线性工作流（n2 建任务 → n3 把它推到 doing），返回 workflow id
    fn linear_wf(conn: &Connection, root: &str, name: &str, retry: i64) -> String {
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "create_task", "params": { "title": "工作流建的任务" }, "next": "n3" },
                { "id": "n3", "type": "update_task", "input_map": { "task_id": "$nodes.n2.task_id", "status": "doing" }, "retry": { "max_attempts": retry } }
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
        let conn = mem();

        // ① task.created / task.updated（projects.rs create_task / patch_task 成功处，与业务同事务）
        let t = crate::projects::create_task(&conn, "/v", "", "发射点任务", "", "medium", "", "").unwrap();
        let created = events_of(&conn, EVT_TASK_CREATED);
        assert_eq!(created.len(), 1, "create_task 恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&created[0].1).unwrap();
        assert_eq!(payload["task_id"], t.id.as_str());
        assert_eq!(payload["project_id"], "");
        assert_eq!(payload["status"], "todo");
        let ev_id: String = conn.query_row("SELECT correlation_id FROM events WHERE type = ?1", [EVT_TASK_CREATED], |r| r.get(0)).unwrap();
        assert_eq!(ev_id, t.id, "correlation_id = task id");

        crate::projects::patch_task(&conn, "/v", &t.id, crate::projects::TaskPatch { title: Some("改名".into()), ..Default::default() }).unwrap();
        let updated = events_of(&conn, EVT_TASK_UPDATED);
        assert_eq!(updated.len(), 1);
        let payload: serde_json::Value = serde_json::from_str(&updated[0].1).unwrap();
        assert_eq!(payload["task_id"], t.id.as_str());
        assert_eq!(payload["status"], "todo");

        // ② run.state_changed（orchestrator patch_run 状态写点）
        let p = crate::projects::create_project(&conn, "/v", "发射项目", "", "medium").unwrap();
        let run = crate::orchestrator::create_run(&conn, "/v", &p.id, "", "目标", "pi").unwrap();
        // 先推进到 running（合法流转链，绕过模型调用）
        conn.execute("UPDATE agent_runs SET state = 'running' WHERE id = ?1", [&run.id]).unwrap();
        crate::orchestrator::patch_run(&conn, "/v", &run.id, crate::orchestrator::RunPatch { state: Some("verifying".into()), ..Default::default() }).unwrap();
        let changed = events_of(&conn, EVT_RUN_STATE_CHANGED);
        assert_eq!(changed.len(), 1, "状态写点恰增 1 行");
        let payload: serde_json::Value = serde_json::from_str(&changed[0].1).unwrap();
        assert_eq!(payload["run_id"], run.id.as_str());
        assert_eq!(payload["from"], "running");
        assert_eq!(payload["to"], "verifying");
        // 无状态变更的 patch（只补步骤）不发射
        crate::orchestrator::patch_run(&conn, "/v", &run.id, crate::orchestrator::RunPatch { output_text: Some("x".into()), ..Default::default() }).unwrap();
        assert_eq!(events_of(&conn, EVT_RUN_STATE_CHANGED).len(), 1);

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
        let wf = app.db().with(&root, |c| Ok::<_, String>(linear_wf(c, &root, "建任务并推进", 1))).unwrap();
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "completed", "三节点走完");
        assert_eq!(done.current_node, "", "完成清空 current_node");

        let logs = app.db().with_read(&root, |c| Ok::<_, String>(run_logs(c, &run.id))).unwrap();
        assert_eq!(logs.len(), 3, "node_logs 3 行");
        assert!(logs.iter().all(|l| l.state == "succeeded"), "{:?}", logs.iter().map(|l| l.state.clone()).collect::<Vec<_>>());
        assert_eq!(logs[2].input["task_id"].as_str().map(|s| !s.is_empty()).unwrap_or(false), true, "$nodes.n2.task_id 引用取到了任务 id");
        assert_eq!(logs[2].input["status"], "doing", "字面量直取");

        // 引用真的解析到了：任务被推到 doing
        let task_id = logs[1].output["task_id"].as_str().unwrap().to_string();
        let task = app.db().with_read(&root, |c| crate::projects::get_task(c, &task_id)).unwrap().unwrap();
        assert_eq!(task.status, "doing");
        // create_task 节点顺带发了 task.created 事件（既有发射点，零新代码）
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
        let def = serde_json::json!({
            "trigger": { "type": "manual" },
            "nodes": [
                { "id": "n1", "type": "manual_trigger", "next": "n2" },
                { "id": "n2", "type": "update_task", "params": { "task_id": "tk-不存在", "status": "doing" }, "retry": { "max_attempts": 3 } }
            ]
        });
        let wf = app.db().with(&root, |c| create_workflow(c, &root, "会失败的工作流", def)).unwrap().id;
        let run = app.db().with(&root, |c| start_manual_run(c, &root, &wf)).unwrap();
        app.db().with(&root, |c| set_run_state(c, &root, &run.id, "running")).unwrap();
        let done = execute_run(&app, None, &root, &run.id).unwrap();
        assert_eq!(done.state, "failed");
        assert_eq!(done.error, "任务不存在或已删除", "run.error = 节点原始错误透传");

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
                    { "id": "n3", "type": "create_task", "params": { "title": "批准后建的任务" } },
                    { "id": "n4", "type": "create_task", "params": { "title": "驳回后建的任务" } }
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
        let tasks = app.db().with_read(&root, |c| crate::projects::list_tasks(c, &root, None, None, None, None)).unwrap();
        assert!(tasks.iter().any(|t| t.title == "批准后建的任务"), "批准分支的任务建成：{:?}", tasks.iter().map(|t| t.title.clone()).collect::<Vec<_>>());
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
        let tasks = app.db().with_read(&root, |c| crate::projects::list_tasks(c, &root, None, None, None, None)).unwrap();
        assert!(tasks.iter().any(|t| t.title == "驳回后建的任务"), "驳回分支的任务建成");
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
            "工作流必须以「手动触发」或「事件触发」节点开头。"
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
        let tasks = app.db().with_read(&root, |c| crate::projects::list_tasks(c, &root, None, None, None, None)).unwrap();
        assert_eq!(tasks.len(), 1, "只补跑了未完成的节点");
        // completed 不能重跑
        assert!(resume_run(&app, None, &root, &run.id).is_err());
    }
}
