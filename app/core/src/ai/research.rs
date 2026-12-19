//! W1 AI Research（PRD `docs/prd/2026-12-04-AI-Research-MVP-PRD.md`）：研究任务表、六态状态机
//! 与报告落盘的专用命令。拆解/检索/报告的模型调用与并发编排在前端 Pi 通道（ADR-053：
//! `piRuntime.ts` + `lib/research.ts`），Rust 只管状态的持久化与校验、启动清扫，以及
//! 全流程唯一一次写库动作（报告经 Diff 确认后的原子落盘 + 索引）。
//!
//! 安全边界：搜索 Key 只进钥匙串（[`crate::ai::research_key_get`]），来源正文只经
//! user 数据通道回填模型（包裹声明见前端 `lib/research.ts` 的提示词组装），本模块不拼提示词。

use std::io::Read as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::state::App;
use crate::util::{blake3_hex, now_secs, rel_path, safe_join, Res};

// ---------- 配置（ai.json 的 research 段；Key 不在这里，见钥匙串） ----------

/// 官方搜索端点（配置常量；`*_base_url` 留空时用）
pub const TAVILY_API: &str = "https://api.tavily.com";
pub const BRAVE_API: &str = "https://api.search.brave.com";
/// 单来源正文截断（PRD 字段表 source_body_limit）。任务内抓取并发上限（fetch_concurrency=3）
/// 同样固定禁配，由前端编排器执行（`lib/research.ts` 的 FETCH_CONCURRENCY）
pub const SOURCE_BODY_LIMIT: usize = 16 * 1024;

/// 搜索引擎链的引擎枚举（六项打磨 2026-12-06）：顺序即优先级
pub const ENGINES: [&str; 4] = ["duckduckgo", "searxng", "tavily", "brave"];

/// 引擎的界面名（跳过提示与标签用）
pub fn engine_label(engine: &str) -> String {
    match engine {
        "duckduckgo" => "DuckDuckGo".into(),
        "searxng" => "SearXNG".into(),
        "tavily" => "Tavily".into(),
        "brave" => "Brave".into(),
        _ => engine.to_string(),
    }
}

/// 引擎清单规整：只留枚举内引擎、去重保序；空清单回落
/// ——存量 ai.json 有 `provider`（旧单选）时迁移成单引擎链，全新配置默认 DDG（PRD 字段表）
pub fn sanitize_engines(mut engines: Vec<String>, legacy_provider: Option<&str>) -> Vec<String> {
    engines = engines.into_iter().map(|e| e.trim().to_ascii_lowercase()).collect();
    engines.retain(|e| ENGINES.contains(&e.as_str()));
    let mut seen = std::collections::HashSet::new();
    engines.retain(|e| seen.insert(e.clone()));
    if engines.is_empty() {
        return match legacy_provider.filter(|p| ENGINES.contains(&p)) {
            Some(p) => vec![p.to_string()],
            None => vec!["duckduckgo".to_string()],
        };
    }
    engines
}

/// 研究搜索配置（PRD 字段表 research.* / 六项打磨 search.*）。存在于 ai.json 的 `research` 段；
/// Key 只进钥匙串，`*_base_url` 供假端点冒烟 / 自托管（与对话 base_url 同级信任）。
/// `provider` 是旧单选字段，只在存量文件迁移（[`sanitize_engines`]）时读一次，不再对外。
/// 缺字段哨兵：ai.json 没有 `engines` 时解析为空链（容器级 serde(default) 会填 Default 的 DDG，
/// 那样 [`sanitize_engines`] 就认不出「存量 provider 需要迁移」——e2e s5 用探针测试钉死过这个坑）
fn no_engines() -> Vec<String> {
    Vec::new()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ResearchSettings {
    #[serde(default = "no_engines")]
    pub engines: Vec<String>,
    pub searxng_url: String,
    pub provider: Option<String>,
    pub max_sub_questions: usize,
    pub max_sources: usize,
    pub tavily_base_url: String,
    pub brave_base_url: String,
}

impl Default for ResearchSettings {
    fn default() -> Self {
        Self { engines: vec!["duckduckgo".into()], searxng_url: String::new(), provider: None, max_sub_questions: 5, max_sources: 10, tavily_base_url: String::new(), brave_base_url: String::new() }
    }
}

impl ResearchSettings {
    /// 非法值回落 / 越界夹回（PRD：max_sub_questions 3-8、max_sources 5-20）
    pub fn sanitize(mut self) -> Self {
        self.engines = sanitize_engines(std::mem::take(&mut self.engines), self.provider.as_deref());
        let trim_url = |u: &str| u.trim().trim_end_matches('/').to_string();
        self.searxng_url = {
            let u = trim_url(&self.searxng_url);
            if u.starts_with("http://") || u.starts_with("https://") { u } else { String::new() }
        };
        self.tavily_base_url = trim_url(&self.tavily_base_url);
        self.brave_base_url = trim_url(&self.brave_base_url);
        self.max_sub_questions = self.max_sub_questions.clamp(3, 8);
        self.max_sources = self.max_sources.clamp(5, 20);
        self
    }

    /// provider 的 API 基址：配置了自建端点就用自建的，否则官方地址
    pub fn base_url_of(&self, provider: &str) -> &str {
        match provider {
            "brave" if !self.brave_base_url.is_empty() => &self.brave_base_url,
            "tavily" if !self.tavily_base_url.is_empty() => &self.tavily_base_url,
            "brave" => BRAVE_API,
            _ => TAVILY_API,
        }
    }
}

/// 钥匙串账户名（`ai/mod.rs` key_entry 同一服务名 Nova）
pub const TAVILY_KEY_ACCOUNT: &str = "research-tavily-key";
pub const BRAVE_KEY_ACCOUNT: &str = "research-brave-key";

// ---------- 六态状态机（PRD 状态流转表） ----------

/// 合法流转；completed / cancelled 终态不可逆，failed 只能经「重试 / 重新执行」回 running
pub fn can_transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("pending", "running")
            | ("running", "waiting_confirmation")
            | ("running", "failed")
            | ("running", "cancelled")
            | ("waiting_confirmation", "running")
            | ("waiting_confirmation", "cancelled")
            | ("failed", "running")
    )
}

/// stage：断点续跑粒度（拆解 / 检索 / 报告）
fn stage_ok(stage: &str) -> bool {
    matches!(stage, "breakdown" | "retrieval" | "report")
}

/// 启动清扫时写入 error 的文案（PRD 报错文案表「重启中断」）
pub const INTERRUPTED_TEXT: &str = "上次研究任务因应用退出中断。";

// ---------- 表的行结构 ----------

/// 一条子问题（≤8 条可编辑；enabled = 关闭后后续检索不含它）
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubQuestion {
    pub text: String,
    pub enabled: bool,
}

/// 一条来源（PRD sources：url/域名/标题/抓取态/印证）。`body` 是抓取正文（截断 ≤16KB），
/// 随任务落库让报告阶段断点续跑不必重新抓取；界面拿到的卡片不含它（[`TaskView`]）
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Source {
    pub url: String,
    pub domain: String,
    pub title: String,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub fetched: bool,
    /// 印证标记由 Rust 在落库时重算（[`corroborate`]），前端传来的值忽略
    #[serde(default)]
    pub corroborated: bool,
    #[serde(default)]
    pub body: String,
}

/// 界面的来源卡：正文不回传（WebView 只渲染卡片与引用编号）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SourceCard {
    pub url: String,
    pub domain: String,
    pub title: String,
    pub snippet: String,
    pub fetched: bool,
    pub corroborated: bool,
}

impl Source {
    fn card(&self) -> SourceCard {
        SourceCard { url: self.url.clone(), domain: self.domain.clone(), title: self.title.clone(), snippet: self.snippet.clone(), fetched: self.fetched, corroborated: self.corroborated }
    }
}

/// 界面看到的一条研究任务
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TaskView {
    pub id: String,
    pub question: String,
    pub state: String,
    pub stage: String,
    pub provider: String,
    pub sub_questions: Vec<SubQuestion>,
    pub sources: Vec<SourceCard>,
    pub report_draft: String,
    pub saved_path: String,
    pub error: String,
    /// 缺信息澄清（T-156 随任务落库）：发起时落问题、作答时落回答——换挂载面/重启后问题卡可回放
    pub clarify_question: String,
    pub clarify_answer: String,
    pub interrupted: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// 会话归属（T-182）：已落库会话 id；NULL = 未归属（存量未知行，会话流不渲染）
    #[serde(default)]
    pub conversation_id: Option<i64>,
    /// 未落库句柄归属（T-182）：发起时的会话句柄键，落库后由 research_rebind 收编
    #[serde(default)]
    pub session_key: String,
}

/// 库里的一行（sources json 含正文）
#[derive(Clone, Debug)]
struct TaskRow {
    id: String,
    question: String,
    state: String,
    stage: String,
    provider: String,
    sub_questions: String,
    sources: String,
    report_draft: String,
    saved_path: String,
    error: String,
    clarify_question: String,
    clarify_answer: String,
    interrupted: bool,
    created_at: i64,
    updated_at: i64,
    conversation_id: Option<i64>,
    session_key: String,
}

const ROW_SQL: &str = "SELECT id, question, state, stage, provider, sub_questions, sources, report_draft, saved_path, error, interrupted, created_at, updated_at, clarify_question, clarify_answer, conversation_id, session_key FROM research_tasks";

fn row_of(r: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRow> {
    Ok(TaskRow {
        id: r.get(0)?,
        question: r.get(1)?,
        state: r.get(2)?,
        stage: r.get(3)?,
        provider: r.get(4)?,
        sub_questions: r.get(5)?,
        sources: r.get(6)?,
        report_draft: r.get(7)?,
        saved_path: r.get(8)?,
        error: r.get(9)?,
        interrupted: r.get::<_, i64>(10)? != 0,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
        clarify_question: r.get(13)?,
        clarify_answer: r.get(14)?,
        conversation_id: r.get(15)?,
        session_key: r.get(16)?,
    })
}

fn parse_json<T: serde::de::DeserializeOwned>(text: &str, fallback: T) -> T {
    serde_json::from_str(text).unwrap_or(fallback)
}

impl TaskRow {
    fn view(&self) -> TaskView {
        TaskView {
            id: self.id.clone(),
            question: self.question.clone(),
            state: self.state.clone(),
            stage: self.stage.clone(),
            provider: self.provider.clone(),
            sub_questions: parse_json(&self.sub_questions, Vec::new()),
            sources: parse_json::<Vec<Source>>(&self.sources, Vec::new()).iter().map(Source::card).collect(),
            report_draft: self.report_draft.clone(),
            saved_path: self.saved_path.clone(),
            error: self.error.clone(),
            clarify_question: self.clarify_question.clone(),
            clarify_answer: self.clarify_answer.clone(),
            conversation_id: self.conversation_id,
            session_key: self.session_key.clone(),
            interrupted: self.interrupted,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

// ---------- 任务 id 与报告标题 ----------

static SEQ: AtomicU64 = AtomicU64::new(0);

/// 任务 id：时间 + 进程内序号 + pid 做 blake3，同进程不撞、跨机不撞
pub fn new_id() -> String {
    let raw = format!("{}-{}-{}", now_secs(), SEQ.fetch_add(1, Ordering::Relaxed), std::process::id());
    format!("rt-{}", &blake3_hex(raw.as_bytes())[..24])
}

/// 报告标题 = 问题派生：去掉换行与文件系统非法字符，取前 30 字；空问题兜底「研究报告」
pub fn title_from_question(question: &str) -> String {
    let cleaned: String = question
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' | '\t' => ' ',
            _ => c,
        })
        .collect();
    let title: String = cleaned.trim().chars().take(30).collect();
    let title = title.trim();
    if title.is_empty() { "研究报告".into() } else { title.into() }
}

// ---------- CRUD（conn 注入，测试直接用内存库） ----------

/// 某个库的全部研究任务，最近更新的在前
pub fn list(conn: &Connection, root: &str) -> Res<Vec<TaskView>> {
    let mut stmt = conn.prepare(&format!("{ROW_SQL} WHERE vault_root = ?1 ORDER BY updated_at DESC, rowid DESC")).map_err(str_err)?;
    let rows = stmt.query_map([root], row_of).map_err(str_err)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)?.iter().map(TaskRow::view).collect())
}

/// 会话视图的清单（T-182 会话归属）：只还当前会话自己的任务——
/// 已落库会话按 conversation_id；未落库句柄按 session_key（归属 NULL 的存量行两边都不还，
/// 只能经重新发起替代——归属无从考证，宁缺勿串）
pub fn list_for(
    conn: &Connection,
    root: &str,
    conversation_id: Option<i64>,
    session_key: &str,
) -> Res<Vec<TaskView>> {
    let sql = format!(
        "{ROW_SQL} WHERE vault_root = ?1 AND (CASE WHEN ?2 IS NULL THEN conversation_id IS NULL AND session_key = ?3 ELSE conversation_id = ?2 END) ORDER BY updated_at DESC, rowid DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(str_err)?;
    let rows = stmt
        .query_map(rusqlite::params![root, conversation_id, session_key], row_of)
        .map_err(str_err)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>().map_err(str_err)?.iter().map(TaskRow::view).collect())
}

/// 句柄收编（T-182）：未落库会话发出首条消息落库后，把挂在该句柄上的任务改绑到新会话。
/// 只动 conversation_id IS NULL 的行——已绑会话的任务不因重放而漂移
pub fn rebind(
    conn: &Connection,
    root: &str,
    session_key: &str,
    conversation_id: i64,
) -> Res<usize> {
    conn.execute(
        "UPDATE research_tasks SET conversation_id = ?3, updated_at = updated_at WHERE vault_root = ?1 AND session_key = ?2 AND conversation_id IS NULL",
        rusqlite::params![root, session_key, conversation_id],
    )
    .map_err(str_err)
}

fn get_row(conn: &Connection, id: &str) -> Res<Option<TaskRow>> {
    let mut stmt = conn.prepare(&format!("{ROW_SQL} WHERE id = ?1")).map_err(str_err)?;
    stmt.query_row([id], row_of).optional().map_err(str_err)
}

fn str_err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// 新建任务（pending / breakdown）。同一时刻至多 1 个进行中的研究（PRD 裁定「并行」），
/// 已有 running / waiting_confirmation 时按报错文案表拒绝
pub fn create(
    conn: &Connection,
    root: &str,
    question: &str,
    provider: &str,
    conversation_id: Option<i64>,
    session_key: &str,
) -> Res<TaskView> {
    // provider 存引擎链（六项打磨：`>` 连接的启用序）；每段都必须在枚举内
    let chain: Vec<&str> = provider.split('>').map(str::trim).filter(|s| !s.is_empty()).collect();
    if chain.is_empty() || chain.iter().any(|e| !ENGINES.contains(e)) {
        return Err(format!("未知的搜索 provider「{provider}」"));
    }
    let question = question.trim();
    if question.is_empty() {
        return Err("研究问题不能为空".into());
    }
    let active: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM research_tasks WHERE vault_root = ?1 AND state IN ('pending', 'running', 'waiting_confirmation')",
            [root],
            |r| r.get(0),
        )
        .map_err(str_err)?;
    if active > 0 {
        return Err("已有研究任务进行中，完成后可发起新任务。".into());
    }
    let now = now_secs();
    let id = new_id();
    let chain = chain.join(">");
    conn.execute(
        "INSERT INTO research_tasks (id, vault_root, question, state, stage, provider, conversation_id, session_key, created_at, updated_at) VALUES (?1, ?2, ?3, 'pending', 'breakdown', ?4, ?5, ?6, ?7, ?7)",
        params![id, root, question, chain, conversation_id, session_key, now],
    )
    .map_err(str_err)?;
    Ok(get_row(conn, &id)?.unwrap_or_else(|| unreachable!("刚插入的行必须能读回来")).view())
}

/// 逐字段补丁（前端编排器每次状态推进 / 数据落库调用一次）。state 流转按 PRD 状态表校验，
/// 非法跳转直接拒绝——WebView 再怎么改参数也造不出状态机外的状态
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct TaskPatch {
    pub state: Option<String>,
    pub stage: Option<String>,
    pub sub_questions: Option<Vec<SubQuestion>>,
    pub sources: Option<Vec<Source>>,
    pub report_draft: Option<String>,
    pub error: Option<String>,
    pub clarify_question: Option<String>,
    pub clarify_answer: Option<String>,
}

pub fn patch(conn: &Connection, id: &str, task_patch: TaskPatch) -> Res<TaskView> {
    let row = get_row(conn, id)?.ok_or_else(|| format!("研究任务不存在：{id}"))?;
    if let Some(state) = &task_patch.state {
        if state != &row.state && !can_transition(&row.state, state) {
            return Err(format!("非法的状态流转：{} → {state}", row.state));
        }
    }
    if let Some(stage) = &task_patch.stage {
        if !stage_ok(stage) {
            return Err(format!("未知的阶段：{stage}"));
        }
    }
    let sub_questions = task_patch.sub_questions.map(|subs| {
        let mut subs: Vec<SubQuestion> = subs.into_iter().take(8).filter(|s| !s.text.trim().is_empty()).collect();
        for s in &mut subs {
            s.text = s.text.trim().to_string();
        }
        serde_json::to_string(&subs).unwrap_or_else(|_| "[]".into())
    });
    let sources = task_patch.sources.map(|mut sources| {
        let mut sources: Vec<Source> = sources.drain(..).take(20).collect();
        // 交叉验证在这里重算（Rust 是印证标记的唯一真源）：编排器只交来源与正文
        corroborate(&mut sources);
        serde_json::to_string(&sources).unwrap_or_else(|_| "[]".into())
    });
    conn.execute(
        "UPDATE research_tasks SET state = COALESCE(?2, state), stage = COALESCE(?3, stage), sub_questions = COALESCE(?4, sub_questions),
         sources = COALESCE(?5, sources), report_draft = COALESCE(?6, report_draft), error = COALESCE(?7, error),
         clarify_question = COALESCE(?8, clarify_question), clarify_answer = COALESCE(?9, clarify_answer), updated_at = ?10 WHERE id = ?1",
        params![
            id,
            task_patch.state,
            task_patch.stage,
            sub_questions,
            sources,
            task_patch.report_draft,
            task_patch.error,
            task_patch.clarify_question,
            task_patch.clarify_answer,
            now_secs()
        ],
    )
    .map_err(str_err)?;
    Ok(get_row(conn, id)?.ok_or_else(|| format!("研究任务不存在：{id}"))?.view())
}

/// 用户取消：running / waiting_confirmation → cancelled（终态；已发出的外部调用不回退）
pub fn cancel(conn: &Connection, id: &str) -> Res<TaskView> {
    let row = get_row(conn, id)?.ok_or_else(|| format!("研究任务不存在：{id}"))?;
    if !can_transition(&row.state, "cancelled") {
        return Err(format!("任务当前状态（{}）不可取消", row.state));
    }
    patch(conn, id, TaskPatch { state: Some("cancelled".into()), ..Default::default() })
}

/// 启动清扫（PRD「中断」）：上一次进程留下的 running / waiting_confirmation 全部标
/// failed(interrupted)，卡片由此给出「重新执行」。返回清扫的行数
pub fn sweep(conn: &Connection) -> Res<usize> {
    conn.execute(
        "UPDATE research_tasks SET state = 'failed', error = ?1, interrupted = 1, updated_at = ?2 WHERE state IN ('running', 'waiting_confirmation')",
        params![INTERRUPTED_TEXT, now_secs()],
    )
    .map_err(str_err)
}

/// 报告落盘（全流程唯一一次写库）：Diff 确认后的正文写到新建文档默认位置，标题由问题派生、
/// 重名追加序号；原子写（[`crate::notes::write_atomic`]）+ 同步索引（[`crate::index::index_paths`]），
/// 任务置 completed 并记下落盘路径。正文里的 [[双链]] 随索引自动解析。
/// `folder` 由命令层从设置取（新建文档默认位置），核心函数保持可测
pub fn save_report(app: &App, root: &str, id: &str, folder: &str, content: &str) -> Res<String> {
    let row = app.db().with(root, |c| get_row(c, id))?.ok_or_else(|| format!("研究任务不存在：{id}"))?;
    if row.state != "waiting_confirmation" {
        return Err(format!("任务当前状态（{}）不能落盘报告", row.state));
    }
    let content = content.trim();
    if content.is_empty() {
        return Err("报告内容为空，未落盘".into());
    }
    let folder = if folder.trim().is_empty() { "pages" } else { folder.trim() };
    let rel = format!("{folder}/{}.md", title_from_question(&row.question));
    let full = crate::vault::unique_path(safe_join(std::path::Path::new(root), &rel)?);
    let rel = rel_path(std::path::Path::new(root), &full);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    app.db().with(root, |c| {
        c.execute("UPDATE research_tasks SET state = 'completed', saved_path = ?2, updated_at = ?3 WHERE id = ?1", params![id, rel, now_secs()])
            .map_err(str_err)?;
        // 发射点（PRD 2026-12-07 §2）：research.completed 与业务同事务入库；失败不阻塞落盘
        let _ = crate::automation::record_event(
            c,
            root,
            crate::automation::EVT_RESEARCH_COMPLETED,
            "research",
            serde_json::json!({ "research_id": id, "question": row.question, "saved_path": rel }),
            id,
        );
        Ok::<(), String>(())
    })?;
    // 事务提交后收尾：登记事件触发的工作流（同事件去重）→ 后台执行 + 实时推送
    crate::automation::dispatch_and_launch(app, root, crate::automation::EVT_RESEARCH_COMPLETED, id);
    Ok(rel)
}

// ---------- 搜索与抓取（Rust 侧执行；Key 只在这里，URL 由 provider 配置决定） ----------

/// 搜索结果的一条（前端编排器收集成 [`Source`]）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub domain: String,
}

/// URL 的展示域名：主机名小写（IPv6 保留括号内形式）、去掉 www. 前缀与端口
pub fn domain_of(url: &str) -> String {
    let rest = url.split("://").nth(1).unwrap_or("");
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host.strip_prefix("www.").map(str::to_string).unwrap_or(host)
}

fn search_error(status: u16, body: &str) -> String {
    // 错误形状各家不同：openai/brave 是 error.message / error；Tavily（FastAPI）是 {"detail":{"error":…}} 或 {"detail":…}。
    // 都取不到再退回原文前 160 字（T-144：401 时用户必须看到「密钥无效」原文，否则以为配置没生效）
    let detail: String = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            v["error"]["message"].as_str().or_else(|| v["error"].as_str()).or_else(|| v["detail"]["error"].as_str()).or_else(|| v["detail"].as_str()).map(str::to_string)
        })
        .unwrap_or_else(|| body.trim().chars().take(160).collect());
    if matches!(status, 401 | 403 | 429) {
        return format!("搜索服务拒绝请求：{detail}。请到 设置 → 智能体 → 研究搜索 核对该引擎已保存的 API Key（额度耗尽、误填模型服务的 Key 都会被拒绝）。");
    }
    format!("搜索服务返回错误（HTTP {status}）：{detail}")
}

/// provider 的请求形状（relay.rs 只管传输）：tavily POST /search，brave GET 带查询串
pub fn search_request_of(provider: &str, query: &str, max: usize) -> crate::ai::relay::SearchRequest {
    if provider == "brave" {
        crate::ai::relay::SearchRequest::Get { path: format!("/res/v1/web/search?q={}&count={max}", encode_query(query)) }
    } else {
        crate::ai::relay::SearchRequest::Post { path: "/search".into(), body: serde_json::json!({ "query": query, "max_results": max }).to_string() }
    }
}

/// 查询串的最小编码：非 URL 安全字符全部百分号转义（含中文与 & ? =）
fn encode_query(text: &str) -> String {
    let mut out = String::new();
    for byte in text.trim().as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 解析 provider 的搜索响应（tavily results[].content / brave web.results[].description）
fn parse_search(provider: &str, text: &str) -> Res<Vec<SearchHit>> {
    let v: serde_json::Value = serde_json::from_str(text).map_err(|e| format!("搜索服务返回的内容无法解析：{e}"))?;
    let items = if provider == "brave" { &v["web"]["results"] } else { &v["results"] };
    let empty = Vec::new();
    let list = items.as_array().unwrap_or(&empty);
    Ok(list
        .iter()
        .filter_map(|item| {
            let url = item["url"].as_str()?.to_string();
            if !url.starts_with("http") {
                return None;
            }
            Some(SearchHit {
                title: item["title"].as_str().unwrap_or_default().chars().take(200).collect(),
                snippet: item["content"].as_str().or_else(|| item["description"].as_str()).unwrap_or_default().chars().take(400).collect(),
                domain: domain_of(&url),
                url,
            })
        })
        .collect())
}

// ---------- 搜索引擎链（六项打磨 2026-12-06）：按启用序逐级降级，全链失败才终局 ----------

/// 跳过类提示（PRD 报错文案表）：引擎启用但配置缺失时本轮跳过，不终局
pub fn searxng_url_missing_notice() -> String {
    "已启用 SearXNG，请填写实例地址；本轮已跳过该引擎。".into()
}
pub fn key_missing_notice(engine: &str) -> String {
    format!("已启用 {}，请填入 API Key；本轮已跳过该引擎。", engine_label(engine))
}
/// 全链失败文案（PRD 报错文案表）
pub const CHAIN_ALL_FAILED: &str = "所有启用的搜索引擎都失败了，请检查引擎配置或稍后重试。";

/// 链内降级时给界面的提示（引擎名 + 失败原因）
fn degrade_notice(engine: &str, err: &str) -> String {
    format!("{} 搜索失败，已降级到下一引擎：{}", engine_label(engine), err)
}

/// 一次搜索引擎调用的结果：命中清单或该级失败原因（链据此降级）
pub type EngineAttempt = Result<Vec<SearchHit>, String>;

/// 引擎链结果：命中 + 沿途的降级 / 跳过提示（界面按步骤展示）。
/// 全链失败时 `hits` 为空、`error` 带 PRD 终局文案——notices 仍然回传给界面降级可见
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ChainOutcome {
    pub hits: Vec<SearchHit>,
    pub notices: Vec<String>,
    /// 实际返回命中的引擎；空 = 全链失败
    pub engine: String,
    /// 全链失败时的报错文案；成功为空
    pub error: String,
}

/// 按 `settings.engines` 顺序逐个尝试；第 i 级失败 / 跳过自动降到第 i+1 级，
/// 任一级成功即返回（PRD 状态流转表）。`attempt` 是引擎调用注入点（生产走真实网络，测试注入假实现）。
/// 降级提示：错误信息里已带引擎名或本就是 PRD 跳过文案的原样保留，其余补引擎名前缀
pub fn chain_search(settings: &ResearchSettings, mut attempt: impl FnMut(&str) -> EngineAttempt) -> ChainOutcome {
    let mut notices = Vec::new();
    for engine in &settings.engines {
        match attempt(engine) {
            Ok(hits) => return ChainOutcome { hits, notices, engine: engine.clone(), error: String::new() },
            Err(err) => {
                let label = engine_label(engine);
                let notice = if err.contains(&label) || err.starts_with("已启用") { err } else { degrade_notice(engine, &err) };
                notices.push(notice);
            }
        }
    }
    // 全链失败聚合引擎归因（UiuxW6 P2-B）：只回常量，失败卡的密钥归因（needsKey）失灵，
    // 用户也无从知道每一级为什么挂——把沿途 notices 原样带上
    let error = if notices.is_empty() { CHAIN_ALL_FAILED.into() } else { format!("{CHAIN_ALL_FAILED}（{}）", notices.join("；")) };
    ChainOutcome { hits: Vec::new(), notices, engine: String::new(), error }
}

/// 单引擎的一次搜索（编排器的 [`chain_search`] 注入点）。缺配置返回跳过文案，
/// 网络 / 上游失败返回具体原因——都由链降级，不在这里终局
pub fn engine_attempt(dir: &std::path::Path, engine: &str, settings: &ResearchSettings, query: &str, max: usize) -> EngineAttempt {
    match engine {
        "duckduckgo" => search_ddg(query, max),
        "searxng" => {
            if settings.searxng_url.is_empty() {
                return Err(searxng_url_missing_notice());
            }
            let request = crate::ai::relay::SearchRequest::Get { path: format!("/search?format=json&q={}", encode_query(query)) };
            let target = crate::ai::relay::SearchTarget { base_url: settings.searxng_url.clone(), key: String::new(), header: "" };
            fetch_json_search(&target, &request, "searxng")
        }
        "tavily" | "brave" => {
            let target = crate::ai::relay::search_target(dir, engine).map_err(|e| {
                // 缺 Key 的引导文案换成 PRD 链内跳过口径；其余（明文 http 等）原样
                if e.contains("密钥") { key_missing_notice(engine) } else { e }
            })?;
            let request = search_request_of(engine, query, max);
            fetch_json_search(&target, &request, engine)
        }
        other => Err(format!("未知的搜索引擎「{other}」")),
    }
}

/// 发请求 + 按 JSON 形状解析（tavily / brave / searxng 三家同构：results[].title/url/content）
fn fetch_json_search(target: &crate::ai::relay::SearchTarget, request: &crate::ai::relay::SearchRequest, provider: &str) -> EngineAttempt {
    let (status, body) = crate::ai::relay::search_request(target, request)?;
    if status != 200 {
        return Err(search_error(status, &body));
    }
    parse_search(provider, &body)
}

/// DDG 专用 15s 读超时的 agent（best-effort 引擎不等共享 agent 的 120s）；
/// UA 用正常浏览器串（PRD：UA 正常），允许重定向（html 端点偶发 302）
fn ddg_agent() -> ureq::Agent {
    const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(15))
        .user_agent(UA)
        .redirects(2)
        .build()
}

/// 响应体上限（与 relay 的搜索体同一量级）
const CHAIN_BODY_CAP: usize = 512 * 1024;

static DDG_ANCHOR_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r#"<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>(.*?)</a>"#).unwrap());
static DDG_SNIPPET_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r#"<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</a>"#).unwrap());
static TAG_RE_MIN: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"<[^>]+>").unwrap());

/// 百分号解码（uddg 参数）；`+` 当空格
fn url_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                out.push(u8::from_str_radix(hex, 16).unwrap_or(bytes[i]));
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 去标签 + 最小实体还原（DDG 片段里的 &amp; &quot; &#x27; &lt; &gt;）
fn html_text(html: &str) -> String {
    let stripped = TAG_RE_MIN.replace_all(html, "");
    stripped
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

/// DuckDuckGo html 版结果解析（best-effort：上游改版解析为空即视为该级失败，链自动降级）
pub fn parse_ddg(html: &str, max: usize) -> Vec<SearchHit> {
    let mut snippets = DDG_SNIPPET_RE.captures_iter(html);
    DDG_ANCHOR_RE
        .captures_iter(html)
        .filter_map(|cap| {
            let href = cap.get(1)?.as_str();
            // html 端点的结果链接包在 //duckduckgo.com/l/?uddg=<真实 URL>&rut=… 里；先截到 rut 前再解码
            let url = href.split("uddg=").nth(1).unwrap_or(href).split('&').next().map(url_decode).unwrap_or_default();
            if !url.starts_with("http") {
                return None;
            }
            let snippet = snippets.next().map(|s| html_text(s.get(1).map(|m| m.as_str()).unwrap_or(""))).unwrap_or_default();
            Some(SearchHit {
                title: html_text(&cap.get(2).map(|m| m.as_str()).unwrap_or("")).chars().take(200).collect(),
                snippet: snippet.chars().take(400).collect(),
                domain: domain_of(&url),
                url,
            })
        })
        .take(max)
        .collect()
}

/// DuckDuckGo 免 key 搜索（html 端点；best-effort）
fn search_ddg(query: &str, max: usize) -> EngineAttempt {
    let sent = ddg_agent().get(&format!("https://html.duckduckgo.com/html/?q={}", encode_query(query))).call();
    match sent {
        Ok(resp) => {
            let mut html = String::new();
            let _ = resp.into_reader().take((CHAIN_BODY_CAP + 1) as u64).read_to_string(&mut html);
            let hits = parse_ddg(&html, max);
            if hits.is_empty() {
                return Err("DuckDuckGo 返回的内容无法解析（上游可能已改版）".into());
            }
            Ok(hits)
        }
        Err(ureq::Error::Status(status, _)) => Err(format!("DuckDuckGo 返回 HTTP {status}")),
        Err(ureq::Error::Transport(t)) => Err(format!("DuckDuckGo 连接失败：{t}")),
    }
}

/// 研究搜索状态（AiStatus 的 research 段；界面据此展示引擎链与直达设置）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ResearchStatus {
    /// 启用引擎链（顺序 = 优先级）
    pub engines: Vec<String>,
    /// SearXNG 实例地址（非机密；设置草稿回填用，避免整对象保存把它抹掉）
    pub searxng_url: String,
    pub tavily_key_set: bool,
    /// 已存 Tavily Key 的前 7 位（诊断用：一眼看出存的是不是真 Tavily Key——T-144 事故里存的是测试 Key）
    pub tavily_key_head: Option<String>,
    pub brave_key_set: bool,
    /// 已存 Brave Key 的前 7 位（同上）
    pub brave_key_head: Option<String>,
    pub max_sub_questions: usize,
    pub max_sources: usize,
}

/// 已存 Key 的前 7 位（None = 未存）；只给头不给体，诊断「存的是哪把 Key」足够
fn key_head(account: &str) -> Option<String> {
    crate::ai::research_key_get(account).map(|k| k.trim().to_string()).filter(|k| !k.is_empty()).map(|k| k.chars().take(7).collect())
}

/// dir 形态的研究子节状态（nova-core sidecar）：与 [`status`] 同一管线
pub fn status_dir(dir: &std::path::Path) -> Res<ResearchStatus> {
    let settings = crate::ai::GlobalAi::load(dir).research;
    Ok(ResearchStatus {
        tavily_key_set: crate::ai::research_key_get(TAVILY_KEY_ACCOUNT).is_some_and(|k| !k.trim().is_empty()),
        tavily_key_head: key_head(TAVILY_KEY_ACCOUNT),
        brave_key_set: crate::ai::research_key_get(BRAVE_KEY_ACCOUNT).is_some_and(|k| !k.trim().is_empty()),
        brave_key_head: key_head(BRAVE_KEY_ACCOUNT),
        engines: settings.engines.clone(),
        searxng_url: settings.searxng_url.clone(),
        max_sub_questions: settings.max_sub_questions,
        max_sources: settings.max_sources,
    })
}

/// 两个来源是否「一致」（交叉验证）：正文归一化后的字符 4-gram Jaccard 相似度
/// 达到阈值即算互相印证。只看正文开头 2KB——一致性判断不需要整篇。
/// orchestrator 的经验查重（入库前相似命中 → 更新 confidence 而非新建）复用同一条判定
pub(crate) fn similar(a: &str, b: &str) -> bool {
    const THRESHOLD: f64 = 0.18;
    let norm = |t: &str| -> Vec<char> {
        t.chars().take(2048).map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else if c.is_alphanumeric() { c } else { ' ' }).collect()
    };
    let grams = |chars: &[char]| -> std::collections::HashSet<Vec<char>> {
        if chars.len() < 4 {
            return std::collections::HashSet::new();
        }
        chars.windows(4).map(|w| w.to_vec()).collect()
    };
    let (ga, gb) = (grams(&norm(a)), grams(&norm(b)));
    if ga.is_empty() || gb.is_empty() {
        return false;
    }
    let inter = ga.intersection(&gb).count();
    let union = ga.union(&gb).count();
    inter as f64 / union as f64 >= THRESHOLD
}

/// 交叉验证：每条来源被 ≥1 条「不同域名」的来源印证 → corroborated（PRD：≥2 独立域名一致内容
/// = 多源印证）。就地改写 `corroborated`，返回互相印证的对数
pub fn corroborate(sources: &mut [Source]) -> usize {
    let bodies: Vec<String> = sources.iter().map(|s| s.body.clone()).collect();
    let domains: Vec<String> = sources.iter().map(|s| s.domain.clone()).collect();
    let mut pairs = 0;
    for i in 0..sources.len() {
        let mut hit = false;
        for j in 0..sources.len() {
            if i == j || domains[i] == domains[j] || bodies[i].is_empty() || bodies[j].is_empty() {
                continue;
            }
            if similar(&bodies[i], &bodies[j]) {
                hit = true;
                pairs += 1;
            }
        }
        sources[i].corroborated = hit;
    }
    pairs
}

// ---------- 研究命令面（dispatch 承载） ----------

/// 每进程每库一次的清扫登记（nova-core dispatch 的 research_sweep 用）：多挂载面（坞/窗格/浮层）
/// 各自挂载都会触发 research_sweep——同进程内只有首见库真正清扫，后续调用不动本进程在途的
/// running / waiting_confirmation；真正换进程（应用重启，登记随进程清零）才把上次留下的打断
pub fn mark_swept(root: &str) -> bool {
    static SWEPT: std::sync::Mutex<Option<std::collections::HashSet<String>>> = std::sync::Mutex::new(None);
    SWEPT.lock().unwrap().get_or_insert_with(Default::default).insert(root.to_string())
}

/// 设置 → AI → 研究搜索：保存配置段与两把 Key（Key 三态语义与对话 Key 一致）
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ResearchConfigPatch {
    /// 启用引擎链（顺序 = 优先级）
    pub engines: Option<Vec<String>>,
    pub searxng_url: Option<String>,
    pub max_sub_questions: Option<usize>,
    pub max_sources: Option<usize>,
    pub tavily_key: Option<String>,
    pub brave_key: Option<String>,
    pub clear_tavily_key: Option<bool>,
    pub clear_brave_key: Option<bool>,
    pub tavily_base_url: Option<String>,
    pub brave_base_url: Option<String>,
}

/// 设置 → AI → 研究搜索的 dir 核心（nova-core sidecar 同管线）：保存配置段与两把 Key
/// （Key 三态语义与对话 Key 一致），返回保存后的状态投影
pub fn apply_config_dir(dir: &std::path::Path, patch: &ResearchConfigPatch) -> Res<ResearchStatus> {
    let mut config = crate::ai::GlobalAi::load(dir);
    if let Some(v) = &patch.engines {
        config.research.engines = v.clone();
    }
    if let Some(v) = &patch.searxng_url {
        config.research.searxng_url = v.trim().trim_end_matches('/').to_string();
    }
    if let Some(v) = patch.max_sub_questions {
        config.research.max_sub_questions = v;
    }
    if let Some(v) = patch.max_sources {
        config.research.max_sources = v;
    }
    if let Some(v) = &patch.tavily_base_url {
        config.research.tavily_base_url = v.trim().trim_end_matches('/').to_string();
    }
    if let Some(v) = &patch.brave_base_url {
        config.research.brave_base_url = v.trim().trim_end_matches('/').to_string();
    }
    config.research = config.research.clone().sanitize();
    let set_key = |account: &str, key: &Option<String>, clear: Option<bool>| -> Res<()> {
        if clear == Some(true) {
            return crate::ai::research_key_set(account, None);
        }
        if let Some(key) = key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            crate::ai::research_key_set(account, Some(key))?;
        }
        Ok(())
    };
    set_key(TAVILY_KEY_ACCOUNT, &patch.tavily_key, patch.clear_tavily_key)?;
    set_key(BRAVE_KEY_ACCOUNT, &patch.brave_key, patch.clear_brave_key)?;
    config.save(dir)?;
    status_dir(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::vector::tests::mem;

    fn task(conn: &Connection, root: &str, question: &str) -> TaskView {
        create(conn, root, question, "tavily", None, "").unwrap()
    }

    /// 直插一行任意状态的任务（单实例校验只挡同库新建，清扫要覆盖上次进程留下的多行）
    fn raw_task(conn: &Connection, root: &str, question: &str, state: &str) -> String {
        raw_task_at(conn, root, question, state, None, "")
    }

    fn raw_task_at(
        conn: &Connection,
        root: &str,
        question: &str,
        state: &str,
        conversation_id: Option<i64>,
        session_key: &str,
    ) -> String {
        let id = new_id();
        conn.execute(
            "INSERT INTO research_tasks (id, vault_root, question, state, provider, conversation_id, session_key, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'tavily', ?5, ?6, 1, 1)",
            rusqlite::params![id, root, question, state, conversation_id, session_key],
        )
        .unwrap();
        id
    }

    // ---------- 会话归属（T-182）：跨会话泄漏修复的状态语义 ----------

    #[test]
    fn create_stores_binding_and_list_for_scopes() {
        let conn = mem();
        let bound = create(&conn, "/v", "已落库会话的任务", "tavily", Some(7), "ignored").unwrap();
        assert_eq!(bound.conversation_id, Some(7));
        let handle = create(&conn, "/v", "未落库句柄的任务", "tavily", None, "k1").unwrap_or_else(|_| {
            // 单飞行挡同库新建：直插等价行（绕守卫，归属语义一致）
            let id = raw_task_at(&conn, "/v", "未落库句柄的任务", "pending", None, "k1");
            get_row(&conn, &id).unwrap().unwrap().view()
        });
        assert_eq!(handle.conversation_id, None);
        assert_eq!(handle.session_key, "k1");
        // legacy 直插（迁移前的存量行：两归属皆空）
        let legacy_id = raw_task(&conn, "/v", "存量未知归属", "failed");

        let conv7 = list_for(&conn, "/v", Some(7), "whatever").unwrap();
        assert_eq!(conv7.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec![bound.id.as_str()], "已落库视图只还自己的任务");
        let handle_view = list_for(&conn, "/v", None, "k1").unwrap();
        assert_eq!(handle_view.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec![handle.id.as_str()], "句柄视图只还自己的任务");
        assert!(list_for(&conn, "/v", Some(8), "other").unwrap().is_empty(), "别的会话视图为空");
        assert!(list_for(&conn, "/v", None, "unknown").unwrap().is_empty(), "未知句柄视图为空");
        let all = list(&conn, "/v").unwrap();
        assert_eq!(all.len(), 3, "库级清单（坞面口径）仍见全部，含 legacy");
        assert!(all.iter().any(|t| t.id == legacy_id));
    }

    #[test]
    fn rebind_adopts_handle_tasks_exactly_once() {
        let conn = mem();
        raw_task_at(&conn, "/v", "句柄任务A", "pending", None, "k1");
        raw_task_at(&conn, "/v", "句柄任务B", "pending", None, "k1");
        raw_task_at(&conn, "/v", "别人会话的任务", "pending", Some(9), "k2");
        let moved = rebind(&conn, "/v", "k1", 7).unwrap();
        assert_eq!(moved, 2, "只收编本句柄的未归属任务");
        let conv7 = list_for(&conn, "/v", Some(7), "").unwrap();
        assert_eq!(conv7.len(), 2);
        assert!(conv7.iter().all(|t| t.conversation_id == Some(7)));
        assert!(list_for(&conn, "/v", None, "k1").unwrap().is_empty(), "收编后句柄视图清空");
        assert_eq!(list_for(&conn, "/v", Some(9), "").unwrap().len(), 1, "其他会话任务不被波及");
        // 重放收编：已绑会话的任务不因再次 rebind 漂移
        let again = rebind(&conn, "/v", "k1", 99).unwrap();
        assert_eq!(again, 0);
        assert_eq!(list_for(&conn, "/v", Some(7), "").unwrap().len(), 2);
        assert!(list_for(&conn, "/v", Some(99), "").unwrap().is_empty());
    }

    // ---------- 状态机 ----------

    #[test]
    fn transitions_follow_the_prd_table() {
        for (from, to) in [
            ("pending", "running"),
            ("running", "waiting_confirmation"),
            ("waiting_confirmation", "running"),
            ("running", "failed"),
            ("running", "cancelled"),
            ("waiting_confirmation", "cancelled"),
            ("failed", "running"),
        ] {
            assert!(can_transition(from, to), "{from} → {to} 必须合法");
        }
        for (from, to) in
            [("pending", "completed"), ("pending", "failed"), ("completed", "running"), ("cancelled", "running"), ("failed", "waiting_confirmation"), ("running", "pending"), ("completed", "failed")]
        {
            assert!(!can_transition(from, to), "{from} → {to} 必须非法");
        }
    }

    #[test]
    fn patch_rejects_transitions_outside_the_table() {
        let conn = mem();
        let t = task(&conn, "/v", "问题");
        let e = patch(&conn, &t.id, TaskPatch { state: Some("completed".into()), ..Default::default() }).unwrap_err();
        assert!(e.contains("非法的状态流转"), "{e}");
        let e = patch(&conn, &t.id, TaskPatch { stage: Some("elsewhere".into()), ..Default::default() }).unwrap_err();
        assert!(e.contains("未知的阶段"), "{e}");
        // 合法推进：pending → running → waiting_confirmation，数据随流转落库
        let t = patch(&conn, &t.id, TaskPatch { state: Some("running".into()), stage: Some("breakdown".into()), ..Default::default() }).unwrap();
        assert_eq!(t.state, "running");
        let t = patch(
            &conn,
            &t.id,
            TaskPatch {
                state: Some("waiting_confirmation".into()),
                sub_questions: Some(vec![
                    SubQuestion { text: " 甲 ".into(), enabled: true },
                    SubQuestion { text: String::new(), enabled: true },
                    SubQuestion { text: "乙".into(), enabled: true },
                ]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(t.sub_questions.len(), 2, "空子问题剔除");
        assert_eq!(t.sub_questions[0].text, "甲", "首尾空白去除");
        // 终态不可逆
        patch(&conn, &t.id, TaskPatch { state: Some("cancelled".into()), ..Default::default() }).unwrap();
        assert!(patch(&conn, &t.id, TaskPatch { state: Some("running".into()), ..Default::default() }).is_err());
    }
    /// T-156 澄清持久化：问题/回答随任务落库（换挂载面、重启恢复都走 research_list 回读）；
    /// 发起新澄清轮清空旧回答——卡面的「已答状态」永远对应当前问题
    #[test]
    fn clarify_question_and_answer_persist_with_the_task() {
        let conn = mem();
        let t = task(&conn, "/v", "问题");
        patch(&conn, &t.id, TaskPatch { state: Some("running".into()), ..Default::default() }).unwrap();
        let t = patch(&conn, &t.id, TaskPatch { state: Some("waiting_confirmation".into()), clarify_question: Some("范围是哪一年？".into()), clarify_answer: Some(String::new()), ..Default::default() }).unwrap();
        assert_eq!(t.clarify_question, "范围是哪一年？");
        assert_eq!(t.clarify_answer, "", "发起澄清时清空旧回答");
        let listed = list(&conn, "/v").unwrap();
        assert_eq!(listed[0].clarify_question, "范围是哪一年？", "list 回读（恢复路径）");
        let t = patch(&conn, &t.id, TaskPatch { state: Some("running".into()), clarify_answer: Some("2024 年".into()), ..Default::default() }).unwrap();
        assert_eq!((t.clarify_question.as_str(), t.clarify_answer.as_str()), ("范围是哪一年？", "2024 年"), "问题与已答状态并存");
        patch(&conn, &t.id, TaskPatch { state: Some("waiting_confirmation".into()), clarify_question: Some("聚焦哪个产品？".into()), clarify_answer: Some(String::new()), ..Default::default() }).unwrap();
        let listed = list(&conn, "/v").unwrap();
        assert_eq!((listed[0].clarify_question.as_str(), listed[0].clarify_answer.as_str()), ("聚焦哪个产品？", ""), "新问题不带旧回答");
    }
    /// T-156 收口①的前置：多挂载面各自挂载都调 sweep，同进程第二次调用不得清扫（在途澄清卡保命）
    #[test]
    fn sweep_is_registered_once_per_process_per_root() {
        assert!(mark_swept("/t156-sweep-a"), "首见库登记为真");
        assert!(!mark_swept("/t156-sweep-a"), "同库第二次调用不再清扫");
        assert!(mark_swept("/t156-sweep-b"), "换库重新登记");
    }

    #[test]
    fn create_enforces_single_instance_and_caps() {
        let conn = mem();
        let a = task(&conn, "/v", "第一个问题");
        let e = create(&conn, "/v", "第二个", "tavily", None, "").unwrap_err();
        assert_eq!(e, "已有研究任务进行中，完成后可发起新任务。");
        // 取消走 running（PRD 状态表：pending 没有取消态）
        patch(&conn, &a.id, TaskPatch { state: Some("running".into()), ..Default::default() }).unwrap();
        patch(&conn, &a.id, TaskPatch { state: Some("cancelled".into()), ..Default::default() }).unwrap();
        // 终态放行新任务；completed/cancelled 不复用——再次研究 = 新任务
        let b = task(&conn, "/v", "第二个问题");
        assert_ne!(a.id, b.id);
        // 空问题与未知 provider 拒绝
        assert!(create(&conn, "/v", "  ", "tavily", None, "").is_err());
        assert!(create(&conn, "/v", "x", "serper", None, "").is_err());
        // 换库互不影响
        assert_eq!(create(&conn, "/别的库", "别的库的问题", "brave", None, "").unwrap().provider, "brave");
    }

    /// PRD「中断」：启动清扫把上次进程留下的 running / waiting_confirmation 标 failed(interrupted)，
    /// 终态与 pending 不动；文案进 error，interrupted 置位
    #[test]
    fn sweep_marks_stale_running_and_waiting_as_interrupted() {
        let conn = mem();
        let a = raw_task(&conn, "/v", "甲", "running");
        let b = raw_task(&conn, "/v", "乙", "waiting_confirmation");
        conn.execute("UPDATE research_tasks SET report_draft = '草稿' WHERE id = ?1", [&b]).unwrap();
        let c = raw_task(&conn, "/v", "丙", "pending"); // pending：不扫
        let d = raw_task(&conn, "/v", "丁", "completed"); // 终态：不扫

        assert_eq!(sweep(&conn).unwrap(), 2);
        let all = list(&conn, "/v").unwrap();
        let find = |id: &str| all.iter().find(|t| t.id == id).unwrap();
        let a2 = find(&a);
        assert_eq!((a2.state.as_str(), a2.interrupted), ("failed", true), "running 清扫成 failed(interrupted)");
        assert_eq!(a2.error, INTERRUPTED_TEXT);
        let b2 = find(&b);
        assert_eq!(b2.state, "failed", "waiting_confirmation 同样清扫");
        assert_eq!(b2.report_draft, "草稿", "草稿已持久化：重新执行可直达报告确认步");
        assert!(!find(&c).interrupted && find(&c).state == "pending", "pending 不动");
        assert_eq!(find(&d).state, "completed", "终态不动");
        // 幂等
        assert_eq!(sweep(&conn).unwrap(), 0);
    }

    #[test]
    fn list_orders_by_recency_and_strips_bodies() {
        let conn = mem();
        let a = task(&conn, "/v", "旧问题");
        patch(&conn, &a.id, TaskPatch { state: Some("running".into()), ..Default::default() }).unwrap();
        patch(&conn, &a.id, TaskPatch { state: Some("cancelled".into()), ..Default::default() }).unwrap();
        let b = task(&conn, "/v", "新问题");
        patch(
            &conn,
            &b.id,
            TaskPatch {
                sources: Some(vec![Source {
                    url: "https://example.com/a".into(),
                    domain: "example.com".into(),
                    title: "例".into(),
                    snippet: "摘要".into(),
                    fetched: true,
                    corroborated: false,
                    body: "十六 KB 的正文……".into(),
                }]),
                ..Default::default()
            },
        )
        .unwrap();
        let all = list(&conn, "/v").unwrap();
        assert_eq!(all.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), [b.id.as_str(), a.id.as_str()], "最近更新的在前");
        let s = &all[0].sources[0];
        assert_eq!((s.url.as_str(), s.fetched), ("https://example.com/a", true));
        assert!(!serde_json::to_string(&all[0]).unwrap().contains("十六 KB"), "正文不回传界面");
        assert_eq!(list(&conn, "/无任务的库").unwrap().len(), 0);
    }

    // ---------- 标题派生 ----------

    #[test]
    fn report_titles_derive_from_the_question_safely() {
        assert_eq!(title_from_question("Rust 生态里有哪些 MCP 实现？"), "Rust 生态里有哪些 MCP 实现？");
        assert_eq!(title_from_question("a/b\\c:d*e?f\"g<h>i|j"), "a b c d e f g h i j", "文件系统非法字符替换成空格");
        assert_eq!(title_from_question("  换\n行  "), "换 行");
        let long: String = "长".repeat(50);
        assert_eq!(title_from_question(&long).chars().count(), 30, "标题最多 30 字");
        assert_eq!(title_from_question("   "), "研究报告", "空问题兜底");
    }

    // ---------- 域名 ----------

    #[test]
    fn domains_are_the_display_host_without_www() {
        assert_eq!(domain_of("https://www.example.com/a?b=1"), "example.com");
        assert_eq!(domain_of("http://Docs.Example.COM:8080/x#y"), "docs.example.com", "小写、去端口");
        assert_eq!(domain_of("https://sub.www.example.cn/"), "sub.www.example.cn", "www. 只剥前缀，域中段不动");
        assert_eq!(domain_of("https://[::1]:8443/x"), "::1", "IPv6 去端口取括号内主机");
        assert_eq!(domain_of("notaurl"), "");
    }

    // ---------- 交叉验证 ----------

    #[test]
    fn corroboration_needs_two_independent_domains_with_matching_content() {
        let shared = "本地优先的知识库把数据留在用户自己的文件夹里，索引只是派生缓存。";
        let mut sources = vec![
            Source { url: "https://a.com/1".into(), domain: "a.com".into(), title: "甲".into(), snippet: String::new(), fetched: true, corroborated: false, body: format!("{shared} 甲的补充。") },
            Source { url: "https://b.com/1".into(), domain: "b.com".into(), title: "乙".into(), snippet: String::new(), fetched: true, corroborated: false, body: format!("{shared} 乙的补充，措辞不同。") },
            // 同域名的第三篇：与乙（不同域名）内容一致，也算被印证
            Source { url: "https://a.com/2".into(), domain: "a.com".into(), title: "丙".into(), snippet: String::new(), fetched: true, corroborated: false, body: shared.to_string() },
            Source { url: "https://c.com/1".into(), domain: "c.com".into(), title: "丁".into(), snippet: String::new(), fetched: false, corroborated: false, body: String::new() },
        ];
        corroborate(&mut sources);
        assert!(sources[0].corroborated && sources[1].corroborated, "两个独立域名内容一致 → 多源印证");
        assert!(sources[2].corroborated, "丙与乙不同域名且内容一致 → 同样印证");
        assert!(!sources[3].corroborated, "没有正文的不参与印证");

        // 只有同域名互相抄：不算独立印证，全退回「单源」
        let mut same_domain = vec![
            Source { url: "https://a.com/1".into(), domain: "a.com".into(), title: String::new(), snippet: String::new(), fetched: true, corroborated: false, body: shared.to_string() },
            Source { url: "https://a.com/2".into(), domain: "a.com".into(), title: String::new(), snippet: String::new(), fetched: true, corroborated: false, body: shared.to_string() },
        ];
        corroborate(&mut same_domain);
        assert!(!same_domain[0].corroborated && !same_domain[1].corroborated, "同域名不算独立印证");

        // 内容完全不相干：都退回「单源」
        let mut far = vec![
            Source { url: "https://a.com/1".into(), domain: "a.com".into(), title: String::new(), snippet: String::new(), fetched: true, corroborated: false, body: "数据库索引是 B 树".into() },
            Source { url: "https://b.com/1".into(), domain: "b.com".into(), title: String::new(), snippet: String::new(), fetched: true, corroborated: false, body: "今天天气晴朗，适合散步".into() },
        ];
        corroborate(&mut far);
        assert!(!far[0].corroborated && !far[1].corroborated, "不一致 → 单源");
    }

    // ---------- 搜索解析与报错 ----------

    #[test]
    fn search_results_are_parsed_per_provider() {
        let tavily = r#"{"results":[
            {"title":"Tavily 结果","url":"https://www.tavily.com/#x","content":"正文摘要"},
            {"title":"坏条目","url":"ftp://nope","content":"x"}
        ]}"#;
        let hits = parse_search("tavily", tavily).unwrap();
        assert_eq!(hits.len(), 1, "非 http 的条目丢弃");
        assert_eq!((hits[0].title.as_str(), hits[0].domain.as_str(), hits[0].snippet.as_str()), ("Tavily 结果", "tavily.com", "正文摘要"));

        let brave = r#"{"web":{"results":[{"title":"Brave 结果","url":"https://example.com/a","description":"描述"}]}}"#;
        let hits = parse_search("brave", brave).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!((hits[0].title.as_str(), hits[0].snippet.as_str()), ("Brave 结果", "描述"));
        assert!(parse_search("tavily", "not json").is_err());
        assert_eq!(parse_search("tavily", r#"{"results":[]}"#).unwrap().len(), 0);
    }

    #[test]
    fn search_errors_carry_the_prd_wording() {
        let e = search_error(401, r#"{"error":{"message":"Invalid API key"}}"#);
        assert_eq!(e, "搜索服务拒绝请求：Invalid API key。请到 设置 → 智能体 → 研究搜索 核对该引擎已保存的 API Key（额度耗尽、误填模型服务的 Key 都会被拒绝）。");
        // Tavily（FastAPI）的错误形状 {"detail":{"error":…}} / {"detail":…} 同样要取出原文（T-144 事故里被丢成整段 JSON）
        let e = search_error(401, r#"{"detail":{"error":"Unauthorized: missing or invalid API key."}}"#);
        assert!(e.contains("Unauthorized: missing or invalid API key"), "{e}");
        assert!(e.contains("研究搜索"), "{e}");
        assert!(search_error(400, r#"{"detail":"Invalid request payload"}"#).contains("Invalid request payload"));
        assert!(search_error(429, "quota").contains("研究搜索"));
        assert!(search_error(500, "boom").contains("HTTP 500"), "其余状态带状态码与详情");
    }


    #[test]
    fn query_encoding_and_request_shapes_follow_the_providers() {
        let request = search_request_of("tavily", "双链 笔记", 10);
        match &request {
            crate::ai::relay::SearchRequest::Post { path, body } => {
                assert_eq!(path, "/search");
                assert!(body.contains("双链"), "tavily 走 JSON body，中文原样：{body}");
            }
            other => panic!("tavily 是 POST：{other:?}"),
        }
        let request = search_request_of("brave", "双链 & 笔记?", 10);
        match &request {
            crate::ai::relay::SearchRequest::Get { path } => assert_eq!(path, "/res/v1/web/search?q=%E5%8F%8C%E9%93%BE%20%26%20%E7%AC%94%E8%AE%B0%3F&count=10", "brave 走 GET，查询串全量百分号转义"),
            other => panic!("brave 是 GET：{other:?}"),
        }
    }

    // ---------- 配置 ----------

    #[test]
    fn research_settings_clamp_and_fall_back() {
        let s = ResearchSettings::default().sanitize();
        assert_eq!((s.engines, s.max_sub_questions, s.max_sources), (vec!["duckduckgo".to_string()], 5, 10), "默认 DDG 免 key / 5 / 10");
        let s = ResearchSettings { engines: vec!["serper".into(), "tavily".into(), "tavily".into(), "  brave  ".into()], max_sub_questions: 1, max_sources: 99, ..Default::default() }.sanitize();
        assert_eq!(
            (s.engines.clone(), s.max_sub_questions, s.max_sources),
            (vec!["tavily".to_string(), "brave".to_string()], 3, 20),
            "非法引擎剔除、去重保序、越界夹回（PRD 3-8 / 5-20）"
        );
        assert_eq!(s.base_url_of("tavily"), TAVILY_API, "默认官方端点");
        let custom = ResearchSettings { tavily_base_url: " http://127.0.0.1:8000/ ".into(), ..Default::default() }.sanitize();
        assert_eq!(custom.base_url_of("tavily"), "http://127.0.0.1:8000", "自建端点去空白与尾斜杠");
        assert_eq!(custom.base_url_of("brave"), BRAVE_API);
        // 空链 + 旧 provider 字段（存量 ai.json）→ 迁移成单引擎链；provider 缺失 → DDG 默认
        let legacy = ResearchSettings { engines: Vec::new(), provider: Some("brave".into()), ..Default::default() }.sanitize();
        assert_eq!(legacy.engines, vec!["brave".to_string()], "存量 provider 迁移为引擎链");
        assert_eq!(ResearchSettings { engines: Vec::new(), provider: None, ..Default::default() }.sanitize().engines, vec!["duckduckgo".to_string()]);
        // SearXNG URL：去空白尾斜杠、非 http(s) 回空
        let sx = ResearchSettings { searxng_url: " http://127.0.0.1:8888/ ".into(), ..Default::default() }.sanitize();
        assert_eq!(sx.searxng_url, "http://127.0.0.1:8888");
        assert_eq!(ResearchSettings { searxng_url: "ftp://x".into(), ..Default::default() }.sanitize().searxng_url, "");
    }

    /// 引擎链（六项打磨）：按启用序执行、成功即终止、失败 / 跳过逐级降级、全链失败出 PRD 文案
    #[test]
    fn chain_follows_enabled_order_and_degrades() {
        let settings = ResearchSettings { engines: vec!["duckduckgo".into(), "searxng".into(), "tavily".into()], ..Default::default() };
        let mut order: Vec<String> = Vec::new();
        let outcome = chain_search(&settings, |engine| {
            order.push(engine.to_string());
            match engine {
                "duckduckgo" => Err("DuckDuckGo 返回 HTTP 403".into()),
                "searxng" => Err(searxng_url_missing_notice()),
                _ => Ok(vec![SearchHit { title: "T".into(), url: "https://a.com".into(), snippet: String::new(), domain: "a.com".into() }]),
            }
        });
        assert_eq!(order, ["duckduckgo", "searxng", "tavily"], "按 UI 启用序执行");
        assert_eq!(outcome.engine, "tavily");
        assert!(outcome.error.is_empty());
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.notices.len(), 2, "两级失败各留一条降级提示");
        assert_eq!(outcome.notices[0], "DuckDuckGo 返回 HTTP 403", "错误已带引擎名：原样保留");
        assert_eq!(outcome.notices[1], searxng_url_missing_notice(), "SearXNG 缺 URL 的跳过文案进 notices");

        let all_fail = chain_search(&settings, |_| Err("x".into()));
        assert!(all_fail.hits.is_empty() && all_fail.engine.is_empty());
        // UiuxW6 P2-B：聚合文案带每级原因（含引擎名与归因），失败卡的密钥归因才能命中
        assert!(all_fail.error.starts_with(CHAIN_ALL_FAILED), "{all_fail:?}");
        assert!(all_fail.error.contains("Tavily 搜索失败，已降级到下一引擎：x"), "{all_fail:?}");
        assert_eq!(all_fail.notices.len(), 3, "全链失败也回传全部降级提示");

        // 真实 401 形状：缺 Key 跳过文案进聚合，needsKey（密钥/Key）命中
        let key_fail = chain_search(&settings, |e| if e == "tavily" { Err(key_missing_notice(e)) } else { Err("x".into()) });
        assert!(key_fail.error.contains(&key_missing_notice("tavily")), "{key_fail:?}");
        assert!(key_fail.error.contains("API Key"), "{key_fail:?}");

        let first_ok = chain_search(&settings, |e| {
            Ok(if e == "duckduckgo" {
                vec![SearchHit { title: "D".into(), url: "https://d.com".into(), snippet: String::new(), domain: "d.com".into() }]
            } else {
                Vec::new()
            })
        });
        assert_eq!(first_ok.engine, "duckduckgo", "链头成功即终止");
        assert!(first_ok.notices.is_empty());
    }

    /// 引擎缺配置的跳过文案（PRD 报错文案表）
    #[test]
    fn skip_notices_carry_the_prd_wording() {
        assert_eq!(searxng_url_missing_notice(), "已启用 SearXNG，请填写实例地址；本轮已跳过该引擎。");
        assert_eq!(key_missing_notice("tavily"), "已启用 Tavily，请填入 API Key；本轮已跳过该引擎。");
        assert_eq!(key_missing_notice("brave"), "已启用 Brave，请填入 API Key；本轮已跳过该引擎。");
        assert_eq!(CHAIN_ALL_FAILED, "所有启用的搜索引擎都失败了，请检查引擎配置或稍后重试。");
    }

    /// DDG html 结果解析：uddg 包裹链接还原真实 URL、去标签与实体、非 http 条目丢弃
    #[test]
    fn ddg_html_results_are_parsed() {
        let html = r##"<div class="result">
            <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fq%3D1&amp;rut=abc">Example <b>标题</b> &amp; 更多</a>
            <a class="result__snippet" href="#">摘要 &quot;引号&quot; 正文</a>
        </div>
        <a class="result__a" href="ftp://bad">坏条目</a>"##;
        let hits = parse_ddg(html, 10);
        assert_eq!(hits.len(), 1, "非 http 与 uddg 之外的条目丢弃");
        assert_eq!(hits[0].url, "https://example.com/a?q=1");
        assert_eq!(hits[0].title, "Example 标题 & 更多");
        assert_eq!(hits[0].snippet, "摘要 \"引号\" 正文");
        assert_eq!(hits[0].domain, "example.com");
        assert!(parse_ddg("<div>没有结果</div>", 10).is_empty(), "改版解析为空 = 该级失败");
    }

    /// 存量 ai.json 迁移（e2e s5 形状）：文件只有 provider 没有 engines → 迁移成单引擎链；
    /// 全新配置（无 research 段）→ Default 落 DDG。字段级 serde default 是这个迁移的前提
    #[test]
    fn legacy_ai_json_migrates_provider_to_engine_chain() {
        let raw = r##"{
  "base_url": "http://127.0.0.1:18601/v1",
  "chat_model": "mock-chat",
  "embed_model": "mock-embed",
  "api_protocol": "openai",
  "offline": false,
  "research": {
    "provider": "tavily",
    "max_sub_questions": 5,
    "max_sources": 10,
    "tavily_base_url": "http://127.0.0.1:18661",
    "brave_base_url": ""
  }
}"##;
        let rs: ResearchSettings = serde_json::from_value(serde_json::from_str::<serde_json::Value>(raw).unwrap()["research"].clone()).unwrap();
        assert!(rs.engines.is_empty(), "缺 engines 字段解析为空（迁移哨兵）");
        assert_eq!(rs.clone().sanitize().engines, vec!["tavily".to_string()], "存量 provider 迁移为单引擎链");
        // 整个 Config 形状同一路径
        let cfg: crate::ai::Config = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.research.sanitize().engines, vec!["tavily".to_string()]);
        // 已有 engines 的文件：provider 不再回头干扰
        let cfg2: crate::ai::Config =
            serde_json::from_str(r##"{"research": {"engines": ["duckduckgo"], "provider": "brave"}}"##).unwrap();
        assert_eq!(cfg2.research.sanitize().engines, vec!["duckduckgo".to_string()], "engines 非空 = 现行配置优先");
    }

    /// create 的 provider 参数 = 引擎链（`>` 连接），段全在枚举内才收
    #[test]
    fn create_validates_engine_chain() {
        let conn = mem();
        let ok = create(&conn, "/v", "问题", "duckduckgo>tavily", None, "").unwrap();
        assert_eq!(ok.provider, "duckduckgo>tavily", "链归一化后落库");
        assert!(create(&conn, "/v", "问题", "serper", None, "").is_err());
        assert!(create(&conn, "/v", "问题", "", None, "").is_err());
        assert!(create(&conn, "/v", "问题", "tavily>serper", None, "").is_err(), "任一段非法整链拒绝");
    }

    #[test]
    fn task_ids_are_unique() {
        let a = new_id();
        let b = new_id();
        assert_ne!(a, b);
        assert!(a.starts_with("rt-"));
    }

    // ---------- 报告落盘 ----------

    /// 真实落盘 + 索引 + 哈希比对（验收自测项）：报告写到笔记文件夹、进清单、
    /// 正文里的 [[双链]] 在链接表里可解析
    #[test]
    fn save_report_writes_indexes_and_completes_the_task() {
        let dir = crate::util::test_dir("research-save-report");
        let root = dir.to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("pages")).unwrap();
        // 先有一篇被双链指向的笔记
        crate::notes::write_atomic(&dir.join("pages/索引原理.md"), "# 索引原理\n\n正文\n".as_bytes()).unwrap();
        let app = App::new();
        app.grant(&root);
        crate::index::index_paths(&app, &root, &["pages/索引原理.md".to_string()]).unwrap();

        let task = app.db().with(&root, |c| create(c, &root, "索引是怎么增量更新的？", "tavily", None, "")).unwrap();
        app.db().with(&root, |c| patch(c, &task.id, TaskPatch { state: Some("running".into()), ..Default::default() })).unwrap();

        // 未到确认闸门不能落盘
        let e = save_report(&app, &root, &task.id, "pages", "# 报告").unwrap_err();
        assert!(e.contains("不能落盘"), "{e}");

        app.db().with(&root, |c| {
            patch(c, &task.id, TaskPatch { state: Some("waiting_confirmation".into()), report_draft: Some("草稿".into()), ..Default::default() })
        })
        .unwrap();
        let report = "# 索引是怎么增量更新的？\n\n结论见 [1]。\n\n相关：[[索引原理]]\n";
        let rel = save_report(&app, &root, &task.id, "pages", report).unwrap();
        assert_eq!(rel, "pages/索引是怎么增量更新的？.md", "标题 = 问题派生，落在笔记文件夹");

        // 磁盘内容逐字节一致（哈希比对）
        let on_disk = std::fs::read_to_string(dir.join(&rel)).unwrap();
        assert_eq!(on_disk, report.trim(), "落盘 = 确认后的正文（首尾空白规整）");
        // 进了清单、链接解析到目标
        let metas = crate::index::list_notes(app.db(), &root).unwrap();
        assert!(metas.iter().any(|m| m.path == rel), "{:?}", metas.iter().map(|m| m.path.clone()).collect::<Vec<_>>());
        let info = note_info_of(&app, &root, &rel);
        assert!(info.iter().any(|p| p == "pages/索引原理.md"), "双链已解析：{info:?}");

        // 终态：completed + saved_path；重复落盘拒绝
        let done = app.db().with_read(&root, |c| get_row(c, &task.id)).unwrap().unwrap();
        assert_eq!((done.state.as_str(), done.saved_path.as_str()), ("completed", rel.as_str()));
        assert!(save_report(&app, &root, &task.id, "pages", "再来一次").is_err());

        // 重名追加序号（再建一个同问题任务落盘）
        let again = app.db().with(&root, |c| create(c, &root, "索引是怎么增量更新的？", "tavily", None, "")).unwrap();
        app.db()
            .with(&root, |c| {
                patch(c, &again.id, TaskPatch { state: Some("running".into()), ..Default::default() })
                    .and_then(|_| patch(c, &again.id, TaskPatch { state: Some("waiting_confirmation".into()), ..Default::default() }))
            })
            .unwrap();
        let rel2 = save_report(&app, &root, &again.id, "pages", "# 第二篇").unwrap();
        assert_eq!(rel2, "pages/索引是怎么增量更新的？ 2.md", "重名追加「 2」");
    }

    /// 检查 note_info 的正向链接目标路径（存在则返回路径清单，查询失败给空）
    fn note_info_of(app: &App, root: &str, path: &str) -> Vec<String> {
        match crate::search::note_info(app, root, path) {
            Ok(info) => info.forward.iter().map(|l| l.path.clone()).collect(),
            Err(_) => Vec::new(),
        }
    }

    #[test]
    fn an_empty_report_is_refused() {
        let dir = crate::util::test_dir("research-save-empty");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        let t = app.db().with(&root, |c| create(c, &root, "问", "tavily", None, "")).unwrap();
        app.db()
            .with(&root, |c| {
                patch(c, &t.id, TaskPatch { state: Some("running".into()), ..Default::default() })
                    .and_then(|_| patch(c, &t.id, TaskPatch { state: Some("waiting_confirmation".into()), ..Default::default() }))
            })
            .unwrap();
        let e = save_report(&app, &root, &t.id, "pages", "   \n").unwrap_err();
        assert!(e.contains("报告内容为空"), "{e}");
    }
}
