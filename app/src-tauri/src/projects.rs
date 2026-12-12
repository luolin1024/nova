//! Projects/Tasks 原生核心 MVP（PRD `docs/prd/2026-12-06-Projects-Tasks-MVP-PRD.md`）：
//! 五表（projects / tasks / task_deps / project_docs / project_activity）之上的命令层。
//! 拆分与本模块同 research.rs：核心函数只吃 `&Connection`（单测直用内存库，命名 create_project 等），
//! Tauri 命令统一 `authorize_root` + `state::blocking`（命名 project_create 等）；
//! 活动时间线在状态变更命令内写入，前端零自行维护。独立文件独立命令注册段，回滚 = 摘除（PRD 结构决策）。

use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::state::{self, App};
use crate::util::{now_secs, rel_path, safe_join, Res};

// ---------- 状态机（PRD §3 状态流转） ----------

/// 项目：planning → active；active ↔ paused；active/paused → done；任意 → archived；archived → active
pub fn can_transition_project(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("planning", "active")
            | ("active", "paused")
            | ("paused", "active")
            | ("active", "done")
            | ("paused", "done")
            | ("planning", "archived")
            | ("active", "archived")
            | ("paused", "archived")
            | ("done", "archived")
            | ("archived", "active")
    )
}

/// 任务：todo ↔ doing；doing → done | cancelled；done → doing；cancelled → todo
pub fn can_transition_task(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("todo", "doing")
            | ("doing", "todo")
            | ("doing", "done")
            | ("doing", "cancelled")
            | ("done", "doing")
            | ("cancelled", "todo")
    )
}

const PRIORITIES: [&str; 3] = ["low", "medium", "high"];

fn status_text(from: &str, to: &str) -> String {
    format!("不允许的状态变更：{from} → {to}")
}

fn priority_ok(p: &str) -> bool {
    PRIORITIES.contains(&p)
}

/// ISO 日期（YYYY-MM-DD）或空（未设）。宽松校验：位数与分隔符对即可，日历按字典序排
fn date_ok(d: &str) -> bool {
    d.is_empty()
        || (d.len() == 10
            && d.as_bytes()[4] == b'-'
            && d.as_bytes()[7] == b'-'
            && d.chars().enumerate().all(|(i, c)| (i == 4 || i == 7) || c.is_ascii_digit()))
}

// ---------- id ----------

static SEQ: AtomicU64 = AtomicU64::new(0);

/// id：时间 + 进程内序号 + pid 做 blake3，同进程不撞、跨机不撞。
/// orchestrator.rs 的 run/artifact/memory id 复用同一条生成（前缀区分）
pub(crate) fn new_id(prefix: &str) -> String {
    let raw = format!("{}-{}-{}", now_secs(), SEQ.fetch_add(1, Ordering::Relaxed), std::process::id());
    format!("{prefix}-{}", &crate::util::blake3_hex(raw.as_bytes())[..24])
}

// ---------- 行结构 ----------

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ProjectView {
    pub id: String,
    pub name: String,
    pub goal: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub start_date: String,
    pub due_date: String,
    pub tags: Vec<String>,
    /// 团队成员（T-57 只读预留）：JSON 数组，命令面无写路径——真协作后置（PRD Non-goal）
    pub members: Vec<String>,
    /// 关联代码仓库（Agent Gateway / PRD 2026-12-06 §1）：仅接受本机存在的目录，置空即解绑
    pub repo_path: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug)]
struct ProjectRow {
    id: String,
    name: String,
    goal: String,
    description: String,
    status: String,
    priority: String,
    start_date: String,
    due_date: String,
    tags: String,
    members: String,
    repo_path: String,
    created_at: i64,
    updated_at: i64,
}

const PROJECT_SQL: &str =
    "SELECT id, name, goal, description, status, priority, start_date, due_date, tags, members, repo_path, created_at, updated_at FROM projects";

fn project_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        id: r.get(0)?,
        name: r.get(1)?,
        goal: r.get(2)?,
        description: r.get(3)?,
        status: r.get(4)?,
        priority: r.get(5)?,
        start_date: r.get(6)?,
        due_date: r.get(7)?,
        tags: r.get(8)?,
        members: r.get(9)?,
        repo_path: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

fn parse_json<T: serde::de::DeserializeOwned>(text: &str, fallback: T) -> T {
    serde_json::from_str(text).unwrap_or(fallback)
}

impl ProjectRow {
    fn view(&self) -> ProjectView {
        ProjectView {
            id: self.id.clone(),
            name: self.name.clone(),
            goal: self.goal.clone(),
            description: self.description.clone(),
            status: self.status.clone(),
            priority: self.priority.clone(),
            start_date: self.start_date.clone(),
            due_date: self.due_date.clone(),
            tags: parse_json(&self.tags, Vec::new()),
            members: parse_json(&self.members, Vec::new()),
            repo_path: self.repo_path.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TaskView {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub notes: String,
    pub status: String,
    pub priority: String,
    pub start_date: String,
    pub due_date: String,
    pub parent_id: String,
    /// Agent 执行联动回填（T-57）：'' | '<state>:<agent_task_id>'，只写现有 agent 命令的结果
    pub agent_status: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub sort_order: i64,
}
#[derive(Clone, Debug)]
struct TaskRow {
    id: String,
    project_id: String,
    title: String,
    notes: String,
    status: String,
    priority: String,
    start_date: String,
    due_date: String,
    parent_id: String,
    agent_status: String,
    created_at: i64,
    updated_at: i64,
    sort_order: i64,
}
const TASK_SQL: &str = "SELECT id, project_id, title, notes, status, priority, start_date, due_date, parent_id, sort_order, agent_status, created_at, updated_at FROM tasks";

fn task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRow> {
    Ok(TaskRow {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        notes: r.get(3)?,
        status: r.get(4)?,
        priority: r.get(5)?,
        start_date: r.get(6)?,
        due_date: r.get(7)?,
        parent_id: r.get(8)?,
        sort_order: r.get(9)?,
        agent_status: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

impl TaskRow {
    fn view(&self) -> TaskView {
        TaskView {
            id: self.id.clone(),
            project_id: self.project_id.clone(),
            title: self.title.clone(),
            notes: self.notes.clone(),
            status: self.status.clone(),
            priority: self.priority.clone(),
            start_date: self.start_date.clone(),
            due_date: self.due_date.clone(),
            parent_id: self.parent_id.clone(),
            sort_order: self.sort_order,
            agent_status: self.agent_status.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// 列尾顺位：(vault_root, project_id, status) 一列内当前最大 sort_order + 1（空列从 0 起）
fn next_order(conn: &Connection, root: &str, project_id: &str, status: &str) -> Res<i64> {
    conn.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM tasks WHERE vault_root = ?1 AND project_id = ?2 AND status = ?3",
        params![root, project_id, status],
        |r| r.get(0),
    )
    .map_err(str_err)
}


/// 时间线里的一条（payload 是写入时的 JSON：事件相关字段随 kind 而定）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ActivityView {
    pub id: String,
    pub project_id: String,
    pub kind: String,
    pub payload: serde_json::Value,
    pub created_at: i64,
}

/// 依赖边（task 依赖 depends_on）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DepView {
    pub task_id: String,
    pub depends_on: String,
}

// ---------- 活动写入（命令层在状态变更时调用；前端零维护） ----------

fn str_err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// 记一条项目活动。未归属项目（我的任务）没有时间线；payload 序列化失败时落空对象。
/// orchestrator.rs 的运行状态变更（kind='run'）复用同一条写入
pub(crate) fn record(conn: &Connection, root: &str, project_id: &str, kind: &str, payload: serde_json::Value) -> Res<()> {
    if project_id.is_empty() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO project_activity (id, vault_root, project_id, kind, payload, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![new_id("pa"), root, project_id, kind, payload.to_string(), now_secs()],
    )
    .map_err(str_err)?;
    Ok(())
}

// ---------- 项目 CRUD ----------

/// 新建项目（status=planning）。name 非空校验 + 写 created 活动
pub fn create_project(conn: &Connection, root: &str, name: &str, goal: &str, priority: &str) -> Res<ProjectView> {
    let name = name.trim();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    if !priority_ok(priority) {
        return Err(format!("未知的优先级：{priority}"));
    }
    let now = now_secs();
    let id = new_id("pj");
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute(
        "INSERT INTO projects (id, vault_root, name, goal, priority, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![id, root, name, goal.trim(), priority, now],
    )
    .map_err(str_err)?;
    record(&tx, root, &id, "created", serde_json::json!({ "name": name }))?;
    tx.commit().map_err(str_err)?;
    Ok(get_project(conn, &id)?.unwrap_or_else(|| unreachable!("刚插入的行必须能读回来")))
}

pub fn get_project(conn: &Connection, id: &str) -> Res<Option<ProjectView>> {
    let mut stmt = conn.prepare(&format!("{PROJECT_SQL} WHERE id = ?1")).map_err(str_err)?;
    stmt.query_row([id], project_row).optional().map_err(str_err).map(|o| o.map(|r| r.view()))
}

/// 某个库的全部项目，最近更新的在前
pub fn list_projects(conn: &Connection, root: &str) -> Res<Vec<ProjectView>> {
    let mut stmt =
        conn.prepare(&format!("{PROJECT_SQL} WHERE vault_root = ?1 ORDER BY updated_at DESC, rowid DESC")).map_err(str_err)?;
    let rows = stmt.query_map([root], project_row).map_err(str_err)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)?.iter().map(ProjectRow::view).collect())
}

/// 逐字段补丁。status 流转按 PRD 状态表校验；发生状态变更写 status_changed，其余字段变更写 updated
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ProjectPatch {
    pub name: Option<String>,
    pub goal: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub start_date: Option<String>,
    pub due_date: Option<String>,
    pub tags: Option<Vec<String>>,
    /// 关联仓库目录：非空时目录必须存在；置空即解绑（PRD 2026-12-06 §1）
    pub repo_path: Option<String>,
}

pub fn patch_project(conn: &Connection, root: &str, id: &str, patch: ProjectPatch) -> Res<ProjectView> {
    let row = get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?;
    if let Some(name) = &patch.name {
        if name.trim().is_empty() {
            return Err("名称不能为空".into());
        }
    }
    if let Some(p) = &patch.priority {
        if !priority_ok(p) {
            return Err(format!("未知的优先级：{p}"));
        }
    }
    for d in [&patch.start_date, &patch.due_date].into_iter().flatten() {
        if !date_ok(d) {
            return Err(format!("非法日期：{d}（应为 YYYY-MM-DD）"));
        }
    }
    let repo_path = patch.repo_path.as_deref().map(str::trim);
    if let Some(repo) = repo_path {
        // 只在换绑（与现值不同）时校验目录存在；置空 = 解绑不校验
        if !repo.is_empty() && repo != row.repo_path && !std::path::Path::new(repo).is_dir() {
            return Err(format!("仓库路径不可用：{repo}（目录不存在或未授权）"));
        }
    }
    let status_changed = patch.status.as_deref().is_some_and(|to| to != row.status);
    if let Some(to) = &patch.status {
        if !can_transition_project(&row.status, to) {
            return Err(status_text(&row.status, to));
        }
    }
    let now = now_secs();
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute(
        "UPDATE projects SET name = COALESCE(?2, name), goal = COALESCE(?3, goal), description = COALESCE(?4, description),
         status = COALESCE(?5, status), priority = COALESCE(?6, priority), start_date = COALESCE(?7, start_date),
         due_date = COALESCE(?8, due_date), tags = COALESCE(?9, tags), repo_path = COALESCE(?10, repo_path), updated_at = ?11 WHERE id = ?1",
        params![
            id,
            patch.name.as_deref().map(str::trim),
            patch.goal.as_deref().map(str::trim),
            patch.description,
            patch.status,
            patch.priority,
            patch.start_date,
            patch.due_date,
            patch.tags.as_ref().map(|t| serde_json::to_string(t).unwrap_or_else(|_| "[]".into())),
            repo_path,
            now
        ],
    )
    .map_err(str_err)?;
    if status_changed {
        record(&tx, root, id, "status_changed", serde_json::json!({ "from": row.status, "to": patch.status }))?;
    } else {
        record(&tx, root, id, "updated", serde_json::json!({}))?;
    }
    tx.commit().map_err(str_err)?;
    Ok(get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?)
}

/// 删除项目（PRD：不删任务——任务 project_id 置空落入「我的任务」，每个受影响的任务写一条 activity；
/// project_docs 跟随删除，任务依赖与活动行保留供追溯）。返回受影响的任务数
pub fn delete_project(conn: &Connection, root: &str, id: &str) -> Res<usize> {
    get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?;
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    let tasks = list_tasks(conn, root, Some(id.to_string()), None, None, None)?;
    tx.execute("UPDATE tasks SET project_id = '', updated_at = ?2 WHERE project_id = ?1", params![id, now_secs()])
        .map_err(str_err)?;
    tx.execute("DELETE FROM project_docs WHERE project_id = ?1", [id]).map_err(str_err)?;
    for t in &tasks {
        record(&tx, root, id, "task_changed", serde_json::json!({ "event": "project_deleted", "title": t.title }))?;
    }
    tx.execute("DELETE FROM projects WHERE id = ?1", [id]).map_err(str_err)?;
    tx.commit().map_err(str_err)?;
    Ok(tasks.len())
}

/// 手动决策记录（kind=decision，用户输入文本进 payload）
pub fn add_decision(conn: &Connection, root: &str, id: &str, text: &str) -> Res<ActivityView> {
    get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?;
    let text = text.trim();
    if text.is_empty() {
        return Err("决策内容不能为空".into());
    }
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    record(&tx, root, id, "decision", serde_json::json!({ "text": text }))?;
    tx.commit().map_err(str_err)?;
    latest_activity(conn, id).map(|o| o.expect("刚插入的活动必须能读回来"))
}

// ---------- 任务 CRUD ----------

/// 新建任务。parent_id 一层父子：parent 不得再有 parent；归属项目时写 task_changed
#[allow(clippy::too_many_arguments)]
pub fn create_task(
    conn: &Connection,
    root: &str,
    project_id: &str,
    title: &str,
    notes: &str,
    priority: &str,
    due_date: &str,
    parent_id: &str,
) -> Res<TaskView> {
    let title = title.trim();
    if title.is_empty() {
        return Err("名称不能为空".into());
    }
    if !priority_ok(priority) {
        return Err(format!("未知的优先级：{priority}"));
    }
    if !date_ok(due_date) {
        return Err(format!("非法日期：{due_date}（应为 YYYY-MM-DD）"));
    }
    let project_id = project_id.trim();
    if !project_id.is_empty() && get_project(conn, project_id)?.is_none() {
        return Err("项目不存在或已删除".into());
    }
    if !parent_id.is_empty() {
        let parent = get_task(conn, parent_id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
        if !parent.parent_id.is_empty() {
            return Err("子任务下不能再建子任务".into());
        }
    }
    let now = now_secs();
    let order = next_order(conn, root, project_id, "todo")?;
    let id = new_id("tk");
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute(
        "INSERT INTO tasks (id, vault_root, project_id, title, notes, priority, due_date, parent_id, sort_order, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
        params![id, root, project_id, title, notes.trim(), priority, due_date, parent_id, order, now],
    )
    .map_err(str_err)?;
    record(&tx, root, project_id, "task_changed", serde_json::json!({ "event": "created", "title": title }))?;
    // 发射点（PRD 2026-12-07 §2）：task.created 与业务同事务入库；失败不阻塞建任务
    let _ = crate::automation::record_event(
        &tx,
        root,
        crate::automation::EVT_TASK_CREATED,
        "projects",
        serde_json::json!({ "task_id": id, "project_id": project_id, "status": "todo" }),
        &id,
    );
    tx.commit().map_err(str_err)?;
    Ok(get_task(conn, &id)?.unwrap_or_else(|| unreachable!("刚插入的行必须能读回来")))
}

pub fn get_task(conn: &Connection, id: &str) -> Res<Option<TaskView>> {
    let mut stmt = conn.prepare(&format!("{TASK_SQL} WHERE id = ?1")).map_err(str_err)?;
    stmt.query_row([id], task_row).optional().map_err(str_err).map(|o| o.map(|r| r.view()))
}

/// 任务清单。project_id：None = 全部；Some('') = 我的任务（未归属）；Some(id) = 该项目。
/// status / 到期日区间按需过滤；看板列内顺序 = updated_at 降序
pub fn list_tasks(
    conn: &Connection,
    root: &str,
    project_id: Option<String>,
    status: Option<String>,
    due_from: Option<String>,
    due_to: Option<String>,
) -> Res<Vec<TaskView>> {
    let mut sql = format!("{TASK_SQL} WHERE vault_root = ?1");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(root.to_string())];
    if let Some(p) = &project_id {
        args.push(Box::new(p.clone()));
        sql.push_str(&format!(" AND project_id = ?{}", args.len()));
    }
    if let Some(s) = &status {
        args.push(Box::new(s.clone()));
        sql.push_str(&format!(" AND status = ?{}", args.len()));
    }
    if let Some(d) = &due_from {
        args.push(Box::new(d.clone()));
        sql.push_str(&format!(" AND due_date >= ?{}", args.len()));
    }
    if let Some(d) = &due_to {
        args.push(Box::new(d.clone()));
        sql.push_str(&format!(" AND due_date <= ?{}", args.len()));
    }
    sql.push_str(" ORDER BY updated_at DESC, rowid DESC");
    let mut stmt = conn.prepare(&sql).map_err(str_err)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter().map(|b| b.as_ref())), task_row)
        .map_err(str_err)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)?.iter().map(TaskRow::view).collect())
}

/// 逐字段补丁（status 不走这里：move_task_status 是唯一通道，避免一次调用混两件事）。
/// project_id 变更 = 归属调整；旧项目与新项目各写一条 task_changed
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct TaskPatch {
    pub title: Option<String>,
    pub notes: Option<String>,
    pub priority: Option<String>,
    pub start_date: Option<String>,
    pub due_date: Option<String>,
    pub project_id: Option<String>,
    /// Agent 执行联动回填（T-57）：状态标记 `running:<id>` / `done:<id>` …；长度封顶防垃圾入库
    pub agent_status: Option<String>,
}

pub fn patch_task(conn: &Connection, root: &str, id: &str, patch: TaskPatch) -> Res<TaskView> {
    let row = get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    if let Some(title) = &patch.title {
        if title.trim().is_empty() {
            return Err("名称不能为空".into());
        }
    }
    if let Some(p) = &patch.priority {
        if !priority_ok(p) {
            return Err(format!("未知的优先级：{p}"));
        }
    }
    if let Some(s) = &patch.agent_status {
        if s.len() > 128 {
            return Err("agent 状态标记过长".into());
        }
    }
    for d in [&patch.start_date, &patch.due_date].into_iter().flatten() {
        if !date_ok(d) {
            return Err(format!("非法日期：{d}（应为 YYYY-MM-DD）"));
        }
    }
    if let Some(pid) = &patch.project_id {
        if !pid.is_empty() && get_project(conn, pid)?.is_none() {
            return Err("项目不存在或已删除".into());
        }
    }
    let now = now_secs();
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    // 归属调整时旧项目也要留痕（任务离开了这个项目）
    let moved_from = patch.project_id.as_deref().filter(|p| *p != row.project_id).map(|_| row.project_id.clone());
    // 归属调整 = 换列：先算新列列尾顺位再挪（主 UPDATE 落库后算会把自身算进去）
    let new_order = if moved_from.is_some() {
        Some(next_order(&tx, root, patch.project_id.as_deref().unwrap_or_default(), &row.status)?)
    } else {
        None
    };
    tx.execute(
        "UPDATE tasks SET title = COALESCE(?2, title), notes = COALESCE(?3, notes), priority = COALESCE(?4, priority),
         start_date = COALESCE(?5, start_date), due_date = COALESCE(?6, due_date), project_id = COALESCE(?7, project_id),
         agent_status = COALESCE(?8, agent_status), updated_at = ?9 WHERE id = ?1",
        params![
            id,
            patch.title.as_deref().map(str::trim),
            patch.notes.as_deref().map(str::trim),
            patch.priority,
            patch.start_date,
            patch.due_date,
            patch.project_id,
            patch.agent_status.as_deref().map(str::trim),
            now
        ],
    )
    .map_err(str_err)?;
    if let Some(order) = new_order {
        tx.execute("UPDATE tasks SET sort_order = ?2 WHERE id = ?1", params![id, order]).map_err(str_err)?;
    }
    if let Some(from) = &moved_from {
        record(&tx, root, from, "task_changed", serde_json::json!({ "event": "moved_out", "title": row.title }))?;
    }
    let new_project = moved_from.map(|_| patch.project_id.clone().unwrap_or_default()).unwrap_or_else(|| row.project_id.clone());
    record(&tx, root, &new_project, "task_changed", serde_json::json!({ "event": "updated", "title": row.title }))?;
    // 发射点（PRD 2026-12-07 §2）：task.updated 与业务同事务入库；失败不阻塞改任务
    let _ = crate::automation::record_event(
        &tx,
        root,
        crate::automation::EVT_TASK_UPDATED,
        "projects",
        serde_json::json!({ "task_id": id, "project_id": new_project, "status": row.status }),
        id,
    );
    tx.commit().map_err(str_err)?;
    Ok(get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?)
}

/// 看板拖拽的唯一通道：只改状态并落到目标列列尾（T-57 排序语义）。任务有归属时写 status_changed
pub fn move_task_status(conn: &Connection, root: &str, id: &str, to: &str) -> Res<TaskView> {
    let row = get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    if to == row.status {
        return Ok(row);
    }
    if !can_transition_task(&row.status, to) {
        return Err(status_text(&row.status, to));
    }
    let order = next_order(conn, root, &row.project_id, to)?;
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute("UPDATE tasks SET status = ?2, sort_order = ?3, updated_at = ?4 WHERE id = ?1", params![id, to, order, now_secs()])
        .map_err(str_err)?;
    record(&tx, root, &row.project_id, "status_changed", serde_json::json!({ "from": row.status, "to": to, "title": row.title }))?;
    // 发射点（T-57 工作流联动）：状态变更 = task.updated 事件（payload 带 from/to），工作流触发面与 patch_task 同型
    let _ = crate::automation::record_event(
        &tx,
        root,
        crate::automation::EVT_TASK_UPDATED,
        "projects",
        serde_json::json!({ "task_id": id, "project_id": row.project_id, "status": to, "from": row.status, "to": to }),
        id,
    );
    tx.commit().map_err(str_err)?;
    Ok(get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?)
}

/// 看板列内排序（T-57）：id 移到 before_id 之前；before_id 空 = 列尾。同列内 0..n 全量重排，
/// 不动 updated_at（排序不是内容变更，不写时间线）。跨列拒绝：跨列走 move_task_status。
pub fn reorder_task(conn: &Connection, root: &str, id: &str, before_id: &str) -> Res<TaskView> {
    let row = get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    let before_id = before_id.trim();
    if before_id == id {
        return Ok(row); // 落在自己身上：原位不动
    }
    let mut column: Vec<String> = {
        let mut stmt = conn
            .prepare(&format!("{TASK_SQL} WHERE vault_root = ?1 AND project_id = ?2 AND status = ?3 ORDER BY sort_order, rowid"))
            .map_err(str_err)?;
        let rows = stmt
            .query_map(params![root, row.project_id, row.status], |r| r.get::<_, String>(0))
            .map_err(str_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)?
    };
    let pos = column.iter().position(|x| x == id).ok_or_else(|| "任务不存在或已删除".to_string())?;
    column.remove(pos);
    let insert_at = if before_id.is_empty() {
        column.len()
    } else {
        column
            .iter()
            .position(|x| x == before_id)
            .ok_or_else(|| format!("排序目标与任务不在同一列：{before_id}"))?
    };
    column.insert(insert_at, id.to_string());
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    for (i, tid) in column.iter().enumerate() {
        tx.execute("UPDATE tasks SET sort_order = ?2 WHERE id = ?1", params![tid, i as i64]).map_err(str_err)?;
    }
    tx.commit().map_err(str_err)?;
    Ok(get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?)
}

/// 删除任务（依赖边跟随删除；有归属时写 task_changed）
pub fn delete_task(conn: &Connection, root: &str, id: &str) -> Res<()> {
    let row = get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute("DELETE FROM task_deps WHERE task_id = ?1 OR depends_on = ?1", [id]).map_err(str_err)?;
    tx.execute("DELETE FROM tasks WHERE id = ?1", [id]).map_err(str_err)?;
    record(&tx, root, &row.project_id, "task_changed", serde_json::json!({ "event": "deleted", "title": row.title }))?;
    tx.commit().map_err(str_err)?;
    Ok(())
}

// ---------- 依赖（防环：插入前 DFS，含自依赖） ----------

/// 会成环（含自依赖）时拒绝；报错文案见 PRD §4
pub fn add_dep(conn: &Connection, root: &str, id: &str, depends_on: &str) -> Res<Vec<DepView>> {
    let from = get_task(conn, id)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    let to = get_task(conn, depends_on)?.ok_or_else(|| "任务不存在或已删除".to_string())?;
    if id == depends_on || reaches(conn, depends_on, id, root)? {
        return Err("无法添加依赖：会形成循环依赖".into());
    }
    let _ = (&from, &to);
    conn.execute(
        "INSERT OR IGNORE INTO task_deps (task_id, depends_on, vault_root) VALUES (?1, ?2, ?3)",
        params![id, depends_on, root],
    )
    .map_err(str_err)?;
    list_deps(conn, id)
}

/// DFS：from 沿依赖边（X → X 所依赖的任务）能否到达 target
fn reaches(conn: &Connection, from: &str, target: &str, root: &str) -> Res<bool> {
    let mut seen = std::collections::HashSet::from([from.to_string()]);
    let mut stack = vec![from.to_string()];
    while let Some(cur) = stack.pop() {
        if cur == target {
            return Ok(true);
        }
        let mut stmt = conn.prepare("SELECT depends_on FROM task_deps WHERE task_id = ?1 AND vault_root = ?2").map_err(str_err)?;
        let nexts = stmt
            .query_map(params![cur, root], |r| r.get::<_, String>(0))
            .map_err(str_err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(str_err)?;
        for n in nexts {
            if seen.insert(n.clone()) {
                stack.push(n);
            }
        }
    }
    Ok(false)
}

pub fn remove_dep(conn: &Connection, id: &str, depends_on: &str) -> Res<Vec<DepView>> {
    conn.execute("DELETE FROM task_deps WHERE task_id = ?1 AND depends_on = ?2", params![id, depends_on]).map_err(str_err)?;
    list_deps(conn, id)
}

pub fn list_deps(conn: &Connection, id: &str) -> Res<Vec<DepView>> {
    let mut stmt = conn.prepare("SELECT task_id, depends_on FROM task_deps WHERE task_id = ?1 ORDER BY rowid").map_err(str_err)?;
    let rows = stmt
        .query_map([id], |r| Ok(DepView { task_id: r.get(0)?, depends_on: r.get(1)? }))
        .map_err(str_err)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)
}

// ---------- 文档关联（不复制文件，实体仍在知识库） ----------

/// 关联一篇知识库文档。文件必须真实存在；关联对象是研究落盘的报告时记 research_completed，
/// 其余记 doc_changed（活动写入在命令事务内）
pub fn link_doc(
    conn: &Connection,
    root_dir: &std::path::Path,
    root: &str,
    id: &str,
    doc_path: &str,
) -> Res<(bool, ActivityView)> {
    get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?;
    let doc_path = doc_path.trim();
    let full = safe_join(root_dir, doc_path).map_err(|_| format!("文档不存在：{doc_path}"))?;
    if !full.is_file() {
        return Err(format!("文档不存在：{doc_path}"));
    }
    // 研究完成的落库路径（W1 research_tasks.saved_path 命中 = 这篇是某次研究的报告）
    let is_research: bool = {
        let hit: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM research_tasks WHERE vault_root = ?1 AND saved_path = ?2 AND state = 'completed'",
                params![root, doc_path],
                |r| r.get(0),
            )
            .map_err(str_err)?;
        hit > 0
    };
    let kind = if is_research { "research_completed" } else { "doc_changed" };
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    tx.execute(
        "INSERT OR IGNORE INTO project_docs (project_id, doc_path, vault_root) VALUES (?1, ?2, ?3)",
        params![id, doc_path, root],
    )
    .map_err(str_err)?;
    record(&tx, root, id, kind, serde_json::json!({ "path": doc_path, "event": "linked" }))?;
    tx.commit().map_err(str_err)?;
    Ok((is_research, latest_activity(conn, id)?.expect("刚插入的活动必须能读回来")))
}

/// 解除关联（project_docs 行删除；写 doc_changed 留痕）
pub fn unlink_doc(conn: &Connection, root: &str, id: &str, doc_path: &str) -> Res<ActivityView> {
    get_project(conn, id)?.ok_or_else(|| "项目不存在或已删除".to_string())?;
    let tx = conn.unchecked_transaction().map_err(str_err)?;
    let removed = tx
        .execute("DELETE FROM project_docs WHERE project_id = ?1 AND doc_path = ?2", params![id, doc_path])
        .map_err(str_err)?;
    if removed == 0 {
        return Err(format!("未关联的文档：{doc_path}"));
    }
    record(&tx, root, id, "doc_changed", serde_json::json!({ "path": doc_path, "event": "unlinked" }))?;
    tx.commit().map_err(str_err)?;
    latest_activity(conn, id)?.ok_or_else(|| format!("未关联的文档：{doc_path}"))
}

pub fn list_docs(conn: &Connection, id: &str) -> Res<Vec<String>> {
    let mut stmt = conn.prepare("SELECT doc_path FROM project_docs WHERE project_id = ?1 ORDER BY rowid").map_err(str_err)?;
    let rows = stmt.query_map([id], |r| r.get::<_, String>(0)).map_err(str_err)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)
}

// ---------- 时间线 ----------

fn latest_activity(conn: &Connection, project_id: &str) -> Res<Option<ActivityView>> {
    activity_page(conn, project_id, 1, 0).map(|v| v.into_iter().next())
}

/// 活动时间线（分页；新的在前）
pub fn activity_page(conn: &Connection, project_id: &str, limit: usize, offset: usize) -> Res<Vec<ActivityView>> {
    let mut stmt = conn
        .prepare("SELECT id, project_id, kind, payload, created_at FROM project_activity WHERE project_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2 OFFSET ?3")
        .map_err(str_err)?;
    let rows = stmt
        .query_map(params![project_id, limit, offset], |r| {
            Ok(ActivityView {
                id: r.get(0)?,
                project_id: r.get(1)?,
                kind: r.get(2)?,
                payload: parse_json(&r.get::<_, String>(3)?, serde_json::json!({})),
                created_at: r.get(4)?,
            })
        })
        .map_err(str_err)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)
}

// ---------- AI 进度总结落盘（沿 research_save_report 语义：确认后的正文原子写 + 索引 + 关联） ----------

/// 文件名安全化：文件系统非法字符替换成空格，取前 30 字，空兜底
fn title_for(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' | '\t' => ' ',
            _ => c,
        })
        .collect();
    let title: String = cleaned.trim().chars().take(30).collect();
    let title = title.trim();
    if title.is_empty() { "项目".into() } else { title.into() }
}

/// 进度总结落盘：写到笔记文件夹、自动关联本项目（doc_changed）。`folder` 由命令层从设置取
pub fn save_summary(app: &App, root: &str, id: &str, folder: &str, content: &str) -> Res<String> {
    let project = app
        .db()
        .with_read(root, |c| get_project(c, id))?
        .ok_or_else(|| "项目不存在或已删除".to_string())?;
    let content = content.trim();
    if content.is_empty() {
        return Err("总结内容为空，未落盘".into());
    }
    let folder = if folder.trim().is_empty() { "pages" } else { folder.trim() };
    let rel = format!("{folder}/{} 进度总结.md", title_for(&project.name));
    let full = crate::vault::unique_path(safe_join(std::path::Path::new(root), &rel)?);
    let rel = rel_path(std::path::Path::new(root), &full);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    app.db().with(root, |c| link_doc(c, std::path::Path::new(root), root, id, &rel).map(|_| ()))?;
    Ok(rel)
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn project_create(handle: tauri::AppHandle, root: String, name: String, goal: String, priority: String) -> Result<ProjectView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| create_project(c, &root, &name, &goal, &priority))).await
}

#[tauri::command]
pub async fn project_get(handle: tauri::AppHandle, root: String, id: String) -> Result<Option<ProjectView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| get_project(c, &id))).await
}

#[tauri::command]
pub async fn project_list(handle: tauri::AppHandle, root: String) -> Result<Vec<ProjectView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_projects(c, &root))).await
}

#[tauri::command]
pub async fn project_patch(handle: tauri::AppHandle, root: String, id: String, patch: ProjectPatch) -> Result<ProjectView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| patch_project(c, &root, &id, patch))).await
}

#[tauri::command]
pub async fn project_delete(handle: tauri::AppHandle, root: String, id: String) -> Result<usize, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| delete_project(c, &root, &id))).await
}

#[tauri::command]
pub async fn project_add_decision(handle: tauri::AppHandle, root: String, id: String, text: String) -> Result<ActivityView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| add_decision(c, &root, &id, &text))).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn task_create(
    handle: tauri::AppHandle,
    root: String,
    project_id: String,
    title: String,
    notes: String,
    priority: String,
    due_date: String,
    parent_id: String,
) -> Result<TaskView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let task = app.db().with(&root, |c| create_task(c, &root, &project_id, &title, &notes, &priority, &due_date, &parent_id))?;
        // 发射点收尾：事件触发的工作流登记 + 实时推送（PRD 2026-12-07 §2）
        crate::automation::dispatch_and_launch(app, &root, crate::automation::EVT_TASK_CREATED, &task.id);
        Ok(task)
    })
    .await
}

#[tauri::command]
pub async fn task_get(handle: tauri::AppHandle, root: String, id: String) -> Result<Option<TaskView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| get_task(c, &id))).await
}

#[tauri::command]
pub async fn task_list(
    handle: tauri::AppHandle,
    root: String,
    project_id: Option<String>,
    status: Option<String>,
    due_from: Option<String>,
    due_to: Option<String>,
) -> Result<Vec<TaskView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_tasks(c, &root, project_id, status, due_from, due_to))).await
}

#[tauri::command]
pub async fn task_patch(handle: tauri::AppHandle, root: String, id: String, patch: TaskPatch) -> Result<TaskView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let task = app.db().with(&root, |c| patch_task(c, &root, &id, patch))?;
        // 发射点收尾：事件触发的工作流登记 + 实时推送（PRD 2026-12-07 §2）
        crate::automation::dispatch_and_launch(app, &root, crate::automation::EVT_TASK_UPDATED, &task.id);
        Ok(task)
    })
    .await
}

#[tauri::command]
pub async fn task_delete(handle: tauri::AppHandle, root: String, id: String) -> Result<(), String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| delete_task(c, &root, &id))).await
}

#[tauri::command]
pub async fn task_move_status(handle: tauri::AppHandle, root: String, id: String, to: String) -> Result<TaskView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| move_task_status(c, &root, &id, &to))).await
}

#[tauri::command]
pub async fn task_reorder(handle: tauri::AppHandle, root: String, id: String, before_id: String) -> Result<TaskView, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| reorder_task(c, &root, &id, &before_id))).await
}

#[tauri::command]
pub async fn task_add_dep(handle: tauri::AppHandle, root: String, id: String, depends_on: String) -> Result<Vec<DepView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| add_dep(c, &root, &id, &depends_on))).await
}

#[tauri::command]
pub async fn task_remove_dep(handle: tauri::AppHandle, root: String, id: String, depends_on: String) -> Result<Vec<DepView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| remove_dep(c, &id, &depends_on))).await
}

#[tauri::command]
pub async fn task_list_deps(handle: tauri::AppHandle, root: String, id: String) -> Result<Vec<DepView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_deps(c, &id))).await
}

#[tauri::command]
pub async fn project_link_doc(handle: tauri::AppHandle, root: String, id: String, doc_path: String) -> Result<String, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let (research, _) =
            app.db().with(&root, |c| link_doc(c, std::path::Path::new(&root), &root, &id, &doc_path))?;
        Ok(if research { "research_completed".to_string() } else { "doc_changed".to_string() })
    })
    .await
}

#[tauri::command]
pub async fn project_unlink_doc(handle: tauri::AppHandle, root: String, id: String, doc_path: String) -> Result<(), String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| unlink_doc(c, &root, &id, &doc_path).map(|_| ()))).await
}

#[tauri::command]
pub async fn project_list_docs(handle: tauri::AppHandle, root: String, id: String) -> Result<Vec<String>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| list_docs(c, &id))).await
}

#[tauri::command]
pub async fn project_list_activity(
    handle: tauri::AppHandle,
    root: String,
    id: String,
    limit: usize,
    offset: usize,
) -> Result<Vec<ActivityView>, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with_read(&root, |c| activity_page(c, &id, limit.max(1).min(200), offset))).await
}

#[tauri::command]
pub async fn project_save_summary(handle: tauri::AppHandle, root: String, id: String, content: String) -> Result<String, String> {
    crate::state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |app| {
        let folder = crate::settings::load(&handle).map(|s| s.pages_folder).unwrap_or_default();
        save_summary(app, &root, &id, &folder, &content)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vector::tests::mem;

    fn proj(conn: &Connection, root: &str, name: &str) -> ProjectView {
        create_project(conn, root, name, "", "medium").unwrap()
    }

    fn task(conn: &Connection, root: &str, project: &str, title: &str) -> TaskView {
        create_task(conn, root, project, title, "", "medium", "", "").unwrap()
    }

    fn kinds(conn: &Connection, project: &str) -> Vec<String> {
        activity_page(conn, project, 200, 0).unwrap().into_iter().map(|a| a.kind).collect()
    }

    // ---------- 状态机 ----------

    #[test]
    fn project_transitions_follow_the_prd_table() {
        for (from, to) in [
            ("planning", "active"),
            ("active", "paused"),
            ("paused", "active"),
            ("active", "done"),
            ("paused", "done"),
            ("planning", "archived"),
            ("active", "archived"),
            ("paused", "archived"),
            ("done", "archived"),
            ("archived", "active"),
        ] {
            assert!(can_transition_project(from, to), "{from} → {to} 必须合法");
        }
        for (from, to) in
            [("planning", "done"), ("planning", "paused"), ("done", "active"), ("archived", "done"), ("done", "paused"), ("active", "planning"), ("archived", "planning"), ("done", "done")]
        {
            assert!(!can_transition_project(from, to), "{from} → {to} 必须非法");
        }
    }

    #[test]
    fn task_transitions_follow_the_prd_table() {
        for (from, to) in
            [("todo", "doing"), ("doing", "todo"), ("doing", "done"), ("doing", "cancelled"), ("done", "doing"), ("cancelled", "todo")]
        {
            assert!(can_transition_task(from, to), "{from} → {to} 必须合法");
        }
        for (from, to) in
            [("todo", "done"), ("todo", "cancelled"), ("done", "cancelled"), ("cancelled", "doing"), ("cancelled", "done"), ("todo", "todo"), ("planning", "active")]
        {
            assert!(!can_transition_task(from, to), "{from} → {to} 必须非法");
        }
    }

    /// PRD 验收 5：项目/任务非法流转被拒，报错文案精确匹配 §4
    #[test]
    fn illegal_transitions_are_rejected_with_prd_wording() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let e = patch_project(&conn, "/v", &p.id, ProjectPatch { status: Some("done".into()), ..Default::default() }).unwrap_err();
        assert_eq!(e, "不允许的状态变更：planning → done");
        // 合法流转：planning → active → paused → done → archived → active（恢复）
        for to in ["active", "paused", "done", "archived", "active"] {
            let v = patch_project(&conn, "/v", &p.id, ProjectPatch { status: Some(to.into()), ..Default::default() }).unwrap();
            assert_eq!(v.status, to);
        }
        let t = task(&conn, "/v", &p.id, "乙");
        let e = move_task_status(&conn, "/v", &t.id, "done").unwrap_err();
        assert_eq!(e, "不允许的状态变更：todo → done", "看板非法拖拽被拒");
        let e = move_task_status(&conn, "/v", &t.id, "不存在的状态").unwrap_err();
        assert_eq!(e, "不允许的状态变更：todo → 不存在的状态");
        // 合法：todo → doing → done → doing（重开）
        for to in ["doing", "done", "doing"] {
            assert_eq!(move_task_status(&conn, "/v", &t.id, to).unwrap().status, to);
        }
    }

    // ---------- 防环（PRD 验收 4） ----------

    #[test]
    fn deps_reject_cycles_and_self_dependency() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let a = task(&conn, "/v", &p.id, "A");
        let b = task(&conn, "/v", &p.id, "B");
        let c = task(&conn, "/v", &p.id, "C");
        add_dep(&conn, "/v", &a.id, &b.id).unwrap();
        // 自依赖
        let e = add_dep(&conn, "/v", &a.id, &a.id).unwrap_err();
        assert_eq!(e, "无法添加依赖：会形成循环依赖");
        // 直接成环
        let e = add_dep(&conn, "/v", &b.id, &a.id).unwrap_err();
        assert_eq!(e, "无法添加依赖：会形成循环依赖");
        // 长环：A→B、B→C 后 C→A 也成环
        add_dep(&conn, "/v", &b.id, &c.id).unwrap();
        let e = add_dep(&conn, "/v", &c.id, &a.id).unwrap_err();
        assert_eq!(e, "无法添加依赖：会形成循环依赖");
        // 重复插入幂等（INSERT OR IGNORE）：A 名下仍只有一条边
        assert_eq!(add_dep(&conn, "/v", &a.id, &b.id).unwrap().len(), 1);
        // 解除后不再成环
        let deps = remove_dep(&conn, &b.id, &c.id).unwrap();
        assert_eq!(deps.len(), 0);
        let deps = add_dep(&conn, "/v", &c.id, &a.id).unwrap();
        assert_eq!(deps, vec![DepView { task_id: c.id.clone(), depends_on: a.id.clone() }]);
        // 目标不存在
        let e = add_dep(&conn, "/v", &a.id, "tk-不存在").unwrap_err();
        assert_eq!(e, "任务不存在或已删除");
    }

    // ---------- 一层父子 ----------

    #[test]
    fn grandchildren_are_rejected() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let parent = task(&conn, "/v", &p.id, "父");
        let child = create_task(&conn, "/v", &p.id, "子", "", "medium", "", &parent.id).unwrap();
        assert_eq!(child.parent_id, parent.id);
        let e = create_task(&conn, "/v", &p.id, "孙", "", "medium", "", &child.id).unwrap_err();
        assert_eq!(e, "子任务下不能再建子任务");
        // 父不存在
        let e = create_task(&conn, "/v", &p.id, "孤儿", "", "medium", "", "tk-无").unwrap_err();
        assert_eq!(e, "任务不存在或已删除");
    }

    // ---------- 校验与报错文案（PRD §4） ----------

    #[test]
    fn validation_and_missing_entities_use_prd_wording() {
        let conn = mem();
        assert_eq!(create_project(&conn, "/v", "  ", "", "medium").unwrap_err(), "名称不能为空");
        assert_eq!(create_task(&conn, "/v", "", "", "", "medium", "", "").unwrap_err(), "名称不能为空");
        assert_eq!(patch_project(&conn, "/v", "pj-无", ProjectPatch::default()).unwrap_err(), "项目不存在或已删除");
        assert_eq!(patch_task(&conn, "/v", "tk-无", TaskPatch::default()).unwrap_err(), "任务不存在或已删除");
        assert_eq!(move_task_status(&conn, "/v", "tk-无", "doing").unwrap_err(), "任务不存在或已删除");
        assert_eq!(delete_project(&conn, "/v", "pj-无").unwrap_err(), "项目不存在或已删除");
        assert_eq!(add_decision(&conn, "/v", "pj-无", "x").unwrap_err(), "项目不存在或已删除");
        assert_eq!(link_doc(&conn, std::path::Path::new("/v"), "/v", "pj-无", "a.md").unwrap_err(), "项目不存在或已删除");
        // 任务归属不存在的项目
        assert_eq!(create_task(&conn, "/v", "pj-无", "任务", "", "medium", "", "").unwrap_err(), "项目不存在或已删除");
        // 优先级枚举
        assert_eq!(create_project(&conn, "/v", "甲", "", "urgent").unwrap_err(), "未知的优先级：urgent");
        // 日期格式：非法日期在实体校验之前就拒绝；合法日期照常写入
        let p = proj(&conn, "/v", "甲");
        assert_eq!(
            patch_project(&conn, "/v", &p.id, ProjectPatch { due_date: Some("2026/12/01".into()), ..Default::default() }).unwrap_err(),
            "非法日期：2026/12/01（应为 YYYY-MM-DD）"
        );
        assert_eq!(
            patch_project(&conn, "/v", &p.id, ProjectPatch { due_date: Some("2026-12-011".into()), ..Default::default() }).unwrap_err(),
            "非法日期：2026-12-011（应为 YYYY-MM-DD）"
        );
        patch_project(&conn, "/v", &p.id, ProjectPatch { due_date: Some("2026-12-01".into()), ..Default::default() }).unwrap();
        assert_eq!(get_project(&conn, &p.id).unwrap().unwrap().due_date, "2026-12-01");
    }

    // ---------- 删项目（PRD 验收 6） ----------

    #[test]
    fn deleting_a_project_keeps_tasks_and_writes_activity() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let a = task(&conn, "/v", &p.id, "A");
        let b = task(&conn, "/v", &p.id, "B");
        let free = task(&conn, "/v", "", "散任务");
        let freed = patch_task(&conn, "/v", &free.id, TaskPatch { project_id: Some("".into()), ..Default::default() }).unwrap();
        assert_eq!(freed.project_id, "", "未归属任务不受影响");

        let affected = delete_project(&conn, "/v", &p.id).unwrap();
        assert_eq!(affected, 2, "删除返回受影响的任务数");
        assert!(get_project(&conn, &p.id).unwrap().is_none());
        let all = list_tasks(&conn, "/v", Some("".into()), None, None, None).unwrap();
        let titles: Vec<&str> = all.iter().map(|t| t.title.as_str()).collect();
        assert!(titles.contains(&"A") && titles.contains(&"B") && titles.contains(&"散任务"), "任务全部保留：{titles:?}");
        for t in list_tasks(&conn, "/v", None, None, None, None).unwrap().iter().filter(|t| t.id == a.id || t.id == b.id) {
            assert_eq!(t.project_id, "", "任务 project_id 置空落入我的任务");
        }
        // 每个受影响的任务一条 activity（留在已删项目名下供追溯）
        let acts = activity_page(&conn, &p.id, 200, 0).unwrap();
        let deletes: Vec<_> = acts.iter().filter(|a| a.payload["event"] == "project_deleted").collect();
        assert_eq!(deletes.len(), 2, "activity 各一条：{deletes:?}");
    }

    // ---------- 活动六类 + decision（PRD 验收 7） ----------

    #[test]
    fn all_activity_kinds_are_recorded_by_commands() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲"); // created
        let t = task(&conn, "/v", &p.id, "A"); // task_changed
        patch_project(&conn, "/v", &p.id, ProjectPatch { goal: Some("目标".into()), ..Default::default() }).unwrap(); // updated
        move_task_status(&conn, "/v", &t.id, "doing").unwrap(); // status_changed

        // doc_changed：真关联一篇文档
        let dir = crate::util::test_dir("projects-activity-docs");
        let root = dir.to_string_lossy().into_owned();
        std::fs::write(dir.join("笔记.md"), "# 笔记\n").unwrap();
        let (research, _) = link_doc(&conn, &dir, &root, &p.id, "笔记.md").unwrap();
        assert!(!research);

        // research_completed：把一篇文档登记成已完成研究的落盘报告
        conn.execute(
            "INSERT INTO research_tasks (id, vault_root, question, state, saved_path, created_at, updated_at) VALUES ('r1', ?1, '问', 'completed', '报告.md', 1, 1)",
            [&root],
        )
        .unwrap();
        std::fs::write(dir.join("报告.md"), "# 报告\n").unwrap();
        let (research, _) = link_doc(&conn, &dir, &root, &p.id, "报告.md").unwrap();
        assert!(research, "命中的是研究落盘报告");

        add_decision(&conn, &root, &p.id, "改用增量索引").unwrap(); // decision

        let acts = activity_page(&conn, &p.id, 200, 0).unwrap();
        let kinds_list: Vec<&str> = acts.iter().map(|a| a.kind.as_str()).collect();
        for expected in ["created", "updated", "status_changed", "task_changed", "doc_changed", "research_completed", "decision"] {
            assert!(kinds_list.contains(&expected), "缺 {expected}：{kinds_list:?}");
        }
        let decision = acts.iter().find(|a| a.kind == "decision").unwrap();
        assert_eq!(decision.payload["text"], "改用增量索引");
        // created 在最前（时间线新的在前：created_at 秒级相同按 rowid 倒排）
        assert_eq!(kinds_list.last().copied(), Some("created"));
        // 未归属项目的任务不写活动
        let free = task(&conn, &root, "", "散任务");
        move_task_status(&conn, &root, &free.id, "doing").unwrap();
        assert_eq!(activity_page(&conn, "", 200, 0).unwrap().len(), 0);
        assert_eq!(kinds(&conn, &p.id).len(), 7);
        // 分页：limit=2 取最新两条
        assert_eq!(activity_page(&conn, &p.id, 2, 0).unwrap().len(), 2);
    }

    // ---------- 文档关联（PRD 验收 8） ----------

    #[test]
    fn linking_docs_does_not_touch_the_files() {
        let dir = crate::util::test_dir("projects-link-doc");
        let root = dir.to_string_lossy().into_owned();
        std::fs::write(dir.join("笔记.md"), "# 笔记\n正文\n").unwrap();
        let before = std::fs::metadata(dir.join("笔记.md")).unwrap().modified().unwrap();
        let content = std::fs::read(dir.join("笔记.md")).unwrap();

        let conn = mem();
        let p = proj(&conn, &root, "甲");
        let (research, _) = link_doc(&conn, &dir, &root, &p.id, "笔记.md").unwrap();
        assert!(!research);
        assert_eq!(list_docs(&conn, &p.id).unwrap(), vec!["笔记.md".to_string()]);
        // 不存在的文档拒绝，文案精确匹配
        let e = link_doc(&conn, &dir, &root, &p.id, "没有.md").unwrap_err();
        assert_eq!(e, "文档不存在：没有.md");
        // 越界路径拒绝（safe_join）
        let e = link_doc(&conn, &dir, &root, &p.id, "../外部.md").unwrap_err();
        assert_eq!(e, "文档不存在：../外部.md");

        // 文件本体不动（内容逐字节 + mtime）
        let after = std::fs::metadata(dir.join("笔记.md")).unwrap().modified().unwrap();
        assert_eq!(before, after, "mtime 不变");
        assert_eq!(std::fs::read(dir.join("笔记.md")).unwrap(), content);

        // 解除关联：行删除 + doc_changed 留痕
        unlink_doc(&conn, &root, &p.id, "笔记.md").unwrap();
        assert!(list_docs(&conn, &p.id).unwrap().is_empty());
        let ks = kinds(&conn, &p.id);
        assert_eq!(ks.iter().filter(|k| **k == "doc_changed").count(), 2, "link + unlink 各一条：{ks:?}");
        // 重复解除
        assert!(unlink_doc(&conn, &root, &p.id, "笔记.md").is_err());
    }

    // ---------- 清单与过滤 ----------

    #[test]
    fn task_list_filters_by_project_status_and_dates() {
        let conn = mem();
        let p1 = proj(&conn, "/v", "甲");
        let p2 = proj(&conn, "/v", "乙");
        let a = create_task(&conn, "/v", &p1.id, "A", "", "high", "2026-12-10", "").unwrap();
        create_task(&conn, "/v", &p1.id, "B", "", "low", "2026-12-20", "").unwrap();
        create_task(&conn, "/v", &p2.id, "C", "", "medium", "", "").unwrap();
        create_task(&conn, "/v", "", "散", "", "medium", "", "").unwrap();
        move_task_status(&conn, "/v", &a.id, "doing").unwrap();

        assert_eq!(list_tasks(&conn, "/v", None, None, None, None).unwrap().len(), 4, "全部");
        assert_eq!(
            list_tasks(&conn, "/v", Some("".into()), None, None, None).unwrap().iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["散"],
            "我的任务"
        );
        assert_eq!(list_tasks(&conn, "/v", Some(p1.id.clone()), None, None, None).unwrap().len(), 2, "项目内只显本项目");
        assert_eq!(
            list_tasks(&conn, "/v", None, Some("doing".into()), None, None).unwrap().iter().map(|t| t.title.as_str()).collect::<Vec<_>>(),
            ["A"]
        );
        let window = list_tasks(&conn, "/v", None, None, Some("2026-12-01".into()), Some("2026-12-15".into())).unwrap();
        assert_eq!(window.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(), ["A"], "到期日区间");
        assert_eq!(list_tasks(&conn, "/别的库", None, None, None, None).unwrap().len(), 0);
    }

    // ---------- 归属调整 ----------

    #[test]
    fn moving_a_task_between_projects_leaves_traces_on_both() {
        let conn = mem();
        let p1 = proj(&conn, "/v", "甲");
        let p2 = proj(&conn, "/v", "乙");
        let t = task(&conn, "/v", &p1.id, "A");
        patch_task(&conn, "/v", &t.id, TaskPatch { project_id: Some(p2.id.clone()), ..Default::default() }).unwrap();
        assert_eq!(get_task(&conn, &t.id).unwrap().unwrap().project_id, p2.id);
        assert_eq!(list_tasks(&conn, "/v", Some(p1.id.clone()), None, None, None).unwrap().len(), 0);
        let ks = kinds(&conn, &p1.id);
        assert!(ks.iter().any(|k| k == "task_changed"), "旧项目留痕：{ks:?}");
        // 移到我的任务（project_id = ''）
        patch_task(&conn, "/v", &t.id, TaskPatch { project_id: Some("".into()), ..Default::default() }).unwrap();
        assert_eq!(list_tasks(&conn, "/v", Some("".into()), None, None, None).unwrap().len(), 1);
    }

    // ---------- 进度总结落盘 ----------

    #[test]
    fn save_summary_writes_links_and_records_activity() {
        let dir = crate::util::test_dir("projects-save-summary");
        let root = dir.to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        let app = App::new();
        app.grant(&root);

        let p = app.db().with(&root, |c| create_project(c, &root, "索引重构", "", "high")).unwrap();
        let e = save_summary(&app, &root, &p.id, "pages", "  \n").unwrap_err();
        assert!(e.contains("总结内容为空"), "{e}");
        let rel = save_summary(&app, &root, &p.id, "pages", "# 本周进展\n\n完成了数据层。").unwrap();
        assert_eq!(rel, "pages/索引重构 进度总结.md");
        let on_disk = std::fs::read_to_string(dir.join(&rel)).unwrap();
        assert_eq!(on_disk, "# 本周进展\n\n完成了数据层。", "落盘 = 确认后的正文");
        // 自动关联 + activity
        let docs = app.db().with_read(&root, |c| list_docs(c, &p.id)).unwrap();
        assert_eq!(docs, vec![rel.clone()]);
        let ks: Vec<String> = app.db().with_read(&root, |c| -> Res<_> { Ok(kinds(c, &p.id)) }).unwrap();
        assert!(ks.contains(&"doc_changed".to_string()) && ks.contains(&"created".to_string()), "{ks:?}");
        // 重名追加序号
        let rel2 = save_summary(&app, &root, &p.id, "pages", "# 第二周").unwrap();
        assert_eq!(rel2, "pages/索引重构 进度总结 2.md");
        // 项目不存在
        assert!(save_summary(&app, &root, "pj-无", "pages", "x").is_err());
    }

    #[test]
    fn ids_and_titles_are_safe() {
        let a = new_id("pj");
        let b = new_id("pj");
        assert_ne!(a, b);
        assert!(a.starts_with("pj-"));
        assert_eq!(title_for("a/b\\c:d*e?f\"g<h>i|j"), "a b c d e f g h i j");
        assert_eq!(title_for("   "), "项目");
        let long: String = "长".repeat(50);
        assert_eq!(title_for(&long).chars().count(), 30);
    }

    /// 仓库关联（Agent Gateway PRD §1/§3）：非空必须指向存在的目录，置空即解绑
    #[test]
    fn repo_path_validates_directory_and_unbinds_on_empty() {
        let dir = crate::util::test_dir("projects-repo");
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let conn = mem();
        let p = proj(&conn, "/v", "仓库项目");
        let missing = dir.join("不存在");
        let e = patch_project(&conn, "/v", &p.id, ProjectPatch { repo_path: Some(missing.to_string_lossy().into_owned()), ..Default::default() }).unwrap_err();
        assert_eq!(e, format!("仓库路径不可用：{}（目录不存在或未授权）", missing.to_string_lossy()), "PRD §3 文案");
        let v = patch_project(&conn, "/v", &p.id, ProjectPatch { repo_path: Some(repo.to_string_lossy().into_owned()), ..Default::default() }).unwrap();
        assert_eq!(v.repo_path, repo.to_string_lossy(), "关联仓库");
        // 重复提交同一值不重复校验（目录被删后仍可改别的字段）
        std::fs::remove_dir_all(&repo).unwrap();
        assert!(patch_project(&conn, "/v", &p.id, ProjectPatch { goal: Some("换目标".into()), ..Default::default() }).is_ok());
        // 置空解绑
        let v = patch_project(&conn, "/v", &p.id, ProjectPatch { repo_path: Some("  ".into()), ..Default::default() }).unwrap();
        assert_eq!(v.repo_path, "", "置空即解绑");
    }

    // ---------- 看板列内排序（T-57） ----------

    /// 列内顺序 = sort_order 升序（建任务追加列尾、拖拽重排 0..n、刷新后保持）
    #[test]
    fn reorder_sorts_within_column_and_persists() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let a = task(&conn, "/v", &p.id, "A");
        let b = task(&conn, "/v", &p.id, "B");
        let c = task(&conn, "/v", &p.id, "C");
        let col = |conn: &Connection| -> Vec<String> {
            let mut stmt = conn.prepare(&format!("{TASK_SQL} WHERE vault_root = '/v' AND project_id = ?1 AND status = 'todo' ORDER BY sort_order, rowid")).unwrap();
            let rows = stmt.query_map([&p.id], |r| r.get::<_, String>(0)).unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        // 新建追加列尾（不挤到旧任务前面）
        assert_eq!(col(&conn), vec![a.id.clone(), b.id.clone(), c.id.clone()]);
        // C 拖到 A 前面：0..n 全量重排，刷新（重读）保持
        reorder_task(&conn, "/v", &c.id, &a.id).unwrap();
        assert_eq!(col(&conn), vec![c.id.clone(), a.id.clone(), b.id.clone()]);
        // 列尾（before_id 空）
        reorder_task(&conn, "/v", &c.id, "").unwrap();
        assert_eq!(col(&conn), vec![a.id.clone(), b.id.clone(), c.id.clone()]);
        // 落在自己身上 = 原位不动；不存在的目标拒绝且列序不变
        assert_eq!(reorder_task(&conn, "/v", &a.id, &a.id).unwrap().id, a.id);
        let e = reorder_task(&conn, "/v", &a.id, "tk-无").unwrap_err();
        assert_eq!(e, "排序目标与任务不在同一列：tk-无");
        assert_eq!(col(&conn), vec![a.id.clone(), b.id.clone(), c.id.clone()]);
        // 排序不动 updated_at（不是内容变更）
        let before = get_task(&conn, &b.id).unwrap().unwrap().updated_at;
        reorder_task(&conn, "/v", &b.id, &a.id).unwrap();
        assert_eq!(get_task(&conn, &b.id).unwrap().unwrap().updated_at, before);
        // 任务不存在
        assert_eq!(reorder_task(&conn, "/v", "tk-无", "").unwrap_err(), "任务不存在或已删除");
    }

    /// 排序按列隔离：跨列的 sort_order 互不干扰；换状态/换项目落到新列列尾
    #[test]
    fn sort_order_is_scoped_per_column_and_moves_reappend() {
        let conn = mem();
        let p1 = proj(&conn, "/v", "甲");
        let p2 = proj(&conn, "/v", "乙");
        let a = task(&conn, "/v", &p1.id, "A");
        let b = task(&conn, "/v", &p1.id, "B");
        // B 换到 doing：落到 doing 列列尾（todo 只剩 A），todo 列序不受干扰
        move_task_status(&conn, "/v", &b.id, "doing").unwrap();
        assert_eq!(get_task(&conn, &b.id).unwrap().unwrap().sort_order, 0);
        // 归属调整：A 挪到项目乙 → 乙的 todo 列列尾
        patch_task(&conn, "/v", &a.id, TaskPatch { project_id: Some(p2.id.clone()), ..Default::default() }).unwrap();
        assert_eq!(get_task(&conn, &a.id).unwrap().unwrap().sort_order, 0);
        // 跨列重排拒绝（跨列走 move_task_status）
        let e = reorder_task(&conn, "/v", &b.id, &a.id).unwrap_err();
        assert_eq!(e, format!("排序目标与任务不在同一列：{}", a.id));
    }

    // ---------- T-57 后半：工作流联动 / Agent 回填 / members 只读 ----------

    /// 状态变更发射 task.updated 事件（工作流联动入口）：payload 带 from/to，correlation_id = 任务 id
    #[test]
    fn move_task_status_emits_task_updated_event() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let t = task(&conn, "/v", &p.id, "A");
        move_task_status(&conn, "/v", &t.id, "doing").unwrap();
        let count = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM events WHERE vault_root = '/v' AND type = 'task.updated' AND correlation_id = ?1",
                [&t.id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(count(&conn), 1, "状态变更必须落一条 task.updated 事件");
        let payload: String = conn
            .query_row(
                "SELECT payload_json FROM events WHERE correlation_id = ?1 AND type = 'task.updated'",
                [&t.id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(payload.contains(r#""from":"todo""#) && payload.contains(r#""to":"doing""#), "{payload}");
        // 同状态幂等（提前 return）不重复发事件
        move_task_status(&conn, "/v", &t.id, "doing").unwrap();
        assert_eq!(count(&conn), 1);
    }

    /// agent_status 预留字段的读写回路（T-57 Agent 执行联动：读现有命令结果回填任务卡）
    #[test]
    fn task_patch_persists_agent_status() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        let t = task(&conn, "/v", &p.id, "A");
        assert_eq!(get_task(&conn, &t.id).unwrap().unwrap().agent_status, "", "默认空");
        let v = patch_task(&conn, "/v", &t.id, TaskPatch { agent_status: Some("  running:agt-1  ".into()), ..Default::default() }).unwrap();
        assert_eq!(v.agent_status, "running:agt-1", "写入去首尾空白");
        assert_eq!(get_task(&conn, &t.id).unwrap().unwrap().agent_status, "running:agt-1");
        // 未带 agent_status 的补丁不清掉已有标记（COALESCE 语义）
        patch_task(&conn, "/v", &t.id, TaskPatch { title: Some("改名".into()), ..Default::default() }).unwrap();
        assert_eq!(get_task(&conn, &t.id).unwrap().unwrap().agent_status, "running:agt-1");
        // 过长标记拒绝
        let long = "x".repeat(129);
        assert_eq!(patch_task(&conn, "/v", &t.id, TaskPatch { agent_status: Some(long), ..Default::default() }).unwrap_err(), "agent 状态标记过长");
    }

    /// members 只读展示（T-57 团队协作 UI 数据源）：列存在即读，命令面无写路径（真协作后置）
    #[test]
    fn project_view_reads_members_column() {
        let conn = mem();
        let p = proj(&conn, "/v", "甲");
        assert!(get_project(&conn, &p.id).unwrap().unwrap().members.is_empty(), "默认空数组");
        conn.execute("UPDATE projects SET members = '[\"alice\",\"bob\"]' WHERE id = ?1", [&p.id]).unwrap();
        assert_eq!(get_project(&conn, &p.id).unwrap().unwrap().members, vec!["alice".to_string(), "bob".to_string()]);
        assert_eq!(list_projects(&conn, "/v").unwrap()[0].members.len(), 2);
    }
}
