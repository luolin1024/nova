//! 项目卡（PRD `docs/prd/2026-12-16-项目重设计.md`，T-162）：项目 = 一篇 md——
//! `{projects_folder}/<名>.md`，frontmatter（type/status/priority/start/due/tags/repo）+ 正文
//! （首段=目标+描述、`## 文档` wiki 链接行、`## 任务` GFM 勾选行、`## 记录` 日期列表行）。
//! 任务复用 todo.rs 勾选行管线（`@doing`/`@取消` 为本项目新增标记），md 唯一事实源（硬规则 9.2：
//! 删 `.nova/` 重建零丢失）；SQLite 只剩投影（notes/todos 已有）与在途 agent_status 缓存列。
//! 识别 = frontmatter `type: project`（ADR-047 属性）；非项目 md / 非法 frontmatter 静默不识别。
//! 全部写盘走 `mark_self_write` + `index_paths`（防 watcher 回环，todos 投影与 todos-changed
//! 事件由索引管线自然发出）。核心函数只吃文件与连接（单测直用），Tauri 命令统一
//! `authorize_root` + `state::blocking`。

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::index::{frontmatter_of, parse_frontmatter};
use crate::state::{self, App};
use crate::todo::{apply_task_state, can_transition_task, parse_line, task_state, todo_line, TodoLine};
use crate::util::{now_secs, rel_path, safe_join, Res};

/// 卡片三个节的标题（PRD §3.1 字段表）
const SEC_DOCS: &str = "文档";
const SEC_TASKS: &str = "任务";
const SEC_RECORDS: &str = "记录";

/// 迁移导出的记录行标记（重试幂等判据：同名文件且含此行 = 上次导出已写，覆盖重写）
const MIGRATION_MARKER: &str = "从旧版项目数据迁移";

const PROJECT_STATUSES: [&str; 5] = ["planning", "active", "paused", "done", "archived"];
const PRIORITIES: [&str; 3] = ["low", "medium", "high"];

fn today_iso() -> String {
    chrono::Local::now().date_naive().format("%Y-%m-%d").to_string()
}

/// 项目状态合法流转（沿用旧图，PRD §4：不改）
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

/// ISO 日期（YYYY-MM-DD）或空。宽松校验同旧口径
fn date_ok(d: &str) -> bool {
    d.is_empty()
        || (d.len() == 10
            && d.as_bytes()[4] == b'-'
            && d.as_bytes()[7] == b'-'
            && d.chars().enumerate().all(|(i, c)| (i == 4 || i == 7) || c.is_ascii_digit()))
}

// ---------- id（orchestrator / automation 复用） ----------

static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// id：时间 + 进程内序号 + pid 做 blake3，同进程不撞、跨机不撞
pub(crate) fn new_id(prefix: &str) -> String {
    let raw = format!("{}-{}-{}", now_secs(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed), std::process::id());
    format!("{prefix}-{}", &crate::util::blake3_hex(raw.as_bytes())[..24])
}

// ---------- 行结构 ----------

/// 看板上的一条任务 = 卡内勾选行。`line` 是 md 行号（写回定位，行序即列序，任何写盘后调用方
/// 重拉 project_get）；嵌套 = 缩进一层（沿旧 taskTree 一层父子）；agent_status 是 todos 缓存列
/// 按 (路径, 文本) 重连的在途派活状态（'' | '<state>:<agent_task_id>'）
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct CardTask {
    pub line: i64,
    pub text: String,
    /// todo / doing / done / cancelled（PRD §4 勾选行状态）
    pub state: String,
    pub due: String,
    pub important: bool,
    pub urgent: bool,
    pub done_at: String,
    pub nested: bool,
    pub agent_status: String,
}

/// 一张项目卡（md 的完整投影；list 也回全量——卡片就几篇，body 已在内存）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ProjectCard {
    /// 库内相对路径（身份键：归属 = 勾选行所在文件即项目卡，无需 id）
    pub path: String,
    pub name: String,
    pub status: String,
    pub priority: String,
    pub start: String,
    pub due: String,
    pub tags: Vec<String>,
    /// 关联代码仓库（claude 运行时执行目录；置空即解绑）
    pub repo: String,
    /// 正文首段（目标 + 描述合一，PRD：独立 description 字段取消）
    pub goal: String,
    /// `## 文档` 节的库内路径（wiki 链接行剥出）
    pub docs: Vec<String>,
    /// `## 记录` 节原始行（`- yyyy-mm-dd …`，追加式）
    pub records: Vec<String>,
    pub tasks: Vec<CardTask>,
}

impl ProjectCard {
    /// 进度 done/total（done 含 cancelled——结单即离场）
    pub fn done_count(&self) -> usize {
        self.tasks.iter().filter(|t| t.state == "done" || t.state == "cancelled").count()
    }
}

// ---------- 解析 ----------

/// frontmatter 属性表（type/status/priority/start/due/repo + 其余未知键）
fn props_of(content: &str) -> Vec<(String, String)> {
    match frontmatter_of(content) {
        Some(yaml) => parse_frontmatter(yaml).props,
        None => Vec::new(),
    }
}

fn prop<'a>(props: &'a [(String, String)], key: &str) -> &'a str {
    props.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str()).unwrap_or("")
}

/// yaml 标签串拆数组：`[甲, 乙]` / `甲 乙`（parse_frontmatter 把行内数组拼成空格分隔）
fn split_tags(raw: &str) -> Vec<String> {
    raw.split(|c| c == ',' || c == ' ')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// 一节的行范围（内容起、内容止-不含）：标题行之后到下一个 `## ` 标题或文件尾，掐掉节尾空行
fn section_range(lines: &[&str], title: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|l| l.trim_end() == format!("## {title}"))? + 1;
    let mut end = lines.len();
    for (i, l) in lines.iter().enumerate().skip(start) {
        if l.starts_with("## ") {
            end = i;
            break;
        }
    }
    while end > start && lines[end - 1].trim().is_empty() {
        end -= 1;
    }
    Some((start, end))
}

/// 正文首段（H1 之后到第一个 `## ` 之前的非空行块；多行同块按 \n 连接）
fn goal_of(lines: &[&str]) -> String {
    let h1 = lines.iter().position(|l| l.starts_with("# ")).map(|i| i + 1).unwrap_or(0);
    let head = lines.iter().skip(h1).take_while(|l| !l.starts_with("## "));
    let mut block: Vec<&str> = Vec::new();
    for l in head {
        if l.trim().is_empty() {
            if !block.is_empty() {
                break; // 首段结束
            }
            continue;
        }
        block.push(l.trim());
    }
    block.join("\n")
}

/// wiki 链接行剥路径：`- [[pages/xxx]]` → pages/xxx；裸路径行也收（容错外部编辑）
fn doc_of_line(raw: &str) -> Option<String> {
    let t = raw.trim().trim_start_matches('-').trim();
    if t.is_empty() {
        return None;
    }
    if let (Some(a), Some(b)) = (t.find("[["), t.find("]]")) {
        if b > a + 2 {
            return Some(t[a + 2..b].trim().to_string());
        }
    }
    Some(t.trim_matches('`').to_string())
}

/// 从 md 内容解析项目卡。非项目（缺 frontmatter / type != project）→ None（静默不识别，PRD 报错口径）
pub fn parse_card(path: &str, content: &str) -> Option<ProjectCard> {
    let props = props_of(content);
    if prop(&props, "type") != "project" {
        return None;
    }
    let fm_tags = frontmatter_of(content).map(|y| parse_frontmatter(y).tags).unwrap_or_default();
    let lines: Vec<&str> = content.lines().collect();
    let name = lines
        .iter()
        .find(|l| l.starts_with("# "))
        .map(|l| l[2..].trim().to_string())
        .unwrap_or_else(|| crate::index::title_of(path, ""));
    let status = prop(&props, "status");
    let priority = prop(&props, "priority");
    let tasks = section_range(&lines, SEC_TASKS)
        .map(|(s, e)| {
            lines[s..e]
                .iter()
                .enumerate()
                .filter_map(|(i, raw)| {
                    let nested = raw.starts_with(' ') || raw.starts_with('\t');
                    parse_line(raw).map(|l| CardTask {
                        line: (s + i) as i64,
                        text: l.text.clone(),
                        state: task_state(&l).to_string(),
                        due: l.due.clone(),
                        important: l.important,
                        urgent: l.urgent,
                        done_at: l.done_at.clone(),
                        nested,
                        agent_status: String::new(),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let docs = section_range(&lines, SEC_DOCS)
        .map(|(s, e)| lines[s..e].iter().filter_map(|raw| doc_of_line(raw)).collect())
        .unwrap_or_default();
    let records = section_range(&lines, SEC_RECORDS)
        .map(|(s, e)| {
            lines[s..e]
                .iter()
                .map(|l| l.trim().trim_start_matches("- ").trim().to_string())
                .filter(|l| !l.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Some(ProjectCard {
        path: path.to_string(),
        name,
        status: if status.is_empty() { "planning".into() } else { status.to_string() },
        priority: if priority.is_empty() { "medium".into() } else { priority.to_string() },
        start: prop(&props, "start").to_string(),
        due: prop(&props, "due").to_string(),
        tags: if fm_tags.is_empty() { split_tags(prop(&props, "tags")) } else { fm_tags },
        repo: prop(&props, "repo").to_string(),
        goal: goal_of(&lines),
        docs,
        records,
        tasks,
    })
}

/// notes 投影里的卡（conn 侧读面：orchestrator / automation 的归属校验、repo 关联与材料收集）。
/// None = 不是项目卡（普通笔记 / 已删除）
pub fn card_of(conn: &Connection, path: &str) -> Res<Option<ProjectCard>> {
    let body: Option<String> = conn
        .query_row("SELECT body FROM notes WHERE path = ?1", [path], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(body.and_then(|b| parse_card(path, &b)))
}

/// 这是库内一张项目卡吗（运行归属校验用）
pub fn is_card(conn: &Connection, path: &str) -> Res<bool> {
    card_of(conn, path).map(|c| c.is_some())
}

// ---------- 序列化（写盘方向） ----------

/// frontmatter 块（已知键序在前，未知属性键值原样保留在后）
fn frontmatter_md(card: &ProjectCard, extra_props: &[(String, String)]) -> String {
    let tags = if card.tags.is_empty() { String::new() } else { format!("[{}]", card.tags.join(", ")) };
    let mut out = vec![
        "---".to_string(),
        "type: project".to_string(),
        format!("status: {}", card.status),
        format!("priority: {}", card.priority),
        format!("start: {}", card.start),
        format!("due: {}", card.due),
        format!("tags: {tags}"),
        format!("repo: {}", card.repo),
    ];
    for (k, v) in extra_props {
        if !["type", "status", "priority", "start", "due", "tags", "repo", "frontmatter"].contains(&k.as_str()) {
            out.push(format!("{k}: {v}"));
        }
    }
    out.push("---".into());
    out.join("\n")
}

/// 整卡 md（创建/迁移导出用）。字段行序固定；文档/任务/记录三节按 PRD 结构留空节
pub fn card_markdown(card: &ProjectCard, extra_props: &[(String, String)]) -> String {
    let mut out = frontmatter_md(card, extra_props);
    out.push_str(&format!("\n\n# {}\n\n", card.name));
    if !card.goal.is_empty() {
        out.push_str(&card.goal);
        out.push_str("\n\n");
    }
    out.push_str(&format!("## {SEC_DOCS}\n\n"));
    for d in &card.docs {
        out.push_str(&format!("- [[{d}]]\n"));
    }
    out.push_str(&format!("\n## {SEC_TASKS}\n\n"));
    for t in &card.tasks {
        let l = TodoLine {
            text: t.text.clone(),
            done: t.state == "done" || t.state == "cancelled",
            cancelled: t.state == "cancelled",
            doing: t.state == "doing",
            due: t.due.clone(),
            important: t.important,
            urgent: t.urgent,
            done_at: if t.state == "done" { t.done_at.clone() } else { String::new() },
            ..Default::default()
        };
        let indent = if t.nested { "  " } else { "" };
        out.push_str(&format!("{indent}{}\n", todo_line(&l)));
    }
    out.push_str(&format!("\n## {SEC_RECORDS}\n\n"));
    for r in &card.records {
        out.push_str(&format!("- {r}\n"));
    }
    out
}

/// 文件名安全化（旧口径沿用）：非法字符替换空格、取前 30 字、空兜底
pub(crate) fn title_for(name: &str) -> String {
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

/// 卡片基础路径：`{projects_folder}/{名}.md`（不唯一化——迁移重试的「我们的半成品」判据要先看原名）
pub(crate) fn card_base(root: &str, folder: &str, name: &str) -> Res<PathBuf> {
    safe_join(Path::new(root), &format!("{folder}/{}.md", title_for(name)))
}

// ---------- 文件读写（读文本 → 行内 splice → 原子写 + 重索引） ----------

/// 写盘三件套：登记自写、原子写（BOM/CRLF 保真）、重索引（todos 投影与 todos-changed 随管线发出）
fn write_card(app: &App, root: &str, full: &Path, content: &str) -> Res<()> {
    app.mark_self_write(full);
    crate::notes::write_atomic(full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel_path(Path::new(root), full)])?;
    // 索引耗时可能吃满 1s 自写窗口（T-151 实测 1.3s）：尾部续登记盖住 watcher 事件到达
    app.mark_self_write(full);
    Ok(())
}

fn read_card_file(root: &str, path: &str) -> Res<(PathBuf, String)> {
    let full = safe_join(Path::new(root), path)?;
    if !full.is_file() {
        return Err(format!("项目卡不存在或已删除：{path}"));
    }
    let t = crate::notes::read_text(&full)?;
    Ok((full, t.content))
}

/// 行 splice（LF 归一内容）：Some = 替换，None = 删除
fn splice(content: &mut String, idx: usize, line: Option<&str>) {
    let ends_nl = content.ends_with('\n');
    let mut lines: Vec<&str> = content.lines().collect();
    match line {
        Some(l) => lines[idx] = l,
        None => {
            lines.remove(idx);
        }
    }
    let mut out = lines.join("\n");
    if ends_nl {
        out.push('\n');
    }
    *content = out;
}

/// 在节尾追加一行（节不存在 = 文件尾补 `## 标题` 再加；节尾空行保持节间空行）
fn append_to_section(content: &mut String, title: &str, line: &str) {
    let lines: Vec<&str> = content.lines().collect();
    let at = match section_range(&lines, title) {
        Some((_, e)) => {
            let mut at = e;
            // 节尾若是文件末尾前的空行区，插在最后一段内容后
            while at > 0 && lines[at - 1].trim().is_empty() {
                at -= 1;
            }
            at
        }
        None => {
            let mut out = content.trim_end().to_string();
            out.push_str(&format!("\n\n## {title}\n"));
            *content = out;
            content.lines().count()
        }
    };
    let ends_nl = content.ends_with('\n');
    let mut ls: Vec<&str> = content.lines().collect();
    ls.insert(at.min(ls.len()), line);
    let mut out = ls.join("\n");
    if ends_nl {
        out.push('\n');
    }
    *content = out;
}

/// 替换一节的整段内容（AI 写盘闸门：DiffView 确认后的文本原样落节）
fn replace_section(content: &mut String, title: &str, body: &str) -> Res<()> {
    let lines: Vec<&str> = content.lines().collect();
    let Some((s, e)) = section_range(&lines, title) else {
        append_to_section(content, title, body.trim_end());
        return Ok(());
    };
    let ends_nl = content.ends_with('\n');
    let mut ls: Vec<String> = lines.iter().map(|l| (*l).to_string()).collect();
    let new_lines: Vec<&str> = body.trim_end().lines().collect();
    ls.splice(s..e, new_lines.into_iter().map(str::to_string));
    let mut out = ls.join("\n");
    if ends_nl {
        out.push('\n');
    }
    *content = out;
    Ok(())
}

/// 删一节里匹配的行（文档取消关联用）
fn remove_in_section(content: &mut String, title: &str, needle: &str) -> Res<()> {
    let lines: Vec<&str> = content.lines().collect();
    let Some((s, e)) = section_range(&lines, title) else {
        return Err(format!("没有「{title}」节：{needle}"));
    };
    let hit = (s..e).find(|&i| doc_of_line(lines[i]).as_deref() == Some(needle));
    match hit {
        Some(i) => {
            splice(content, i, None);
            Ok(())
        }
        None => Err(format!("未关联的文档：{needle}")),
    }
}

// ---------- frontmatter 补丁 ----------

/// 校验并落 frontmatter 补丁；状态流转合法时追加记录行。返回新内容
fn apply_patch(card: &ProjectCard, patch: &ProjectPatch, extra_props: &[(String, String)]) -> Res<(String, Option<(String, String)>)> {
    let mut next = card.clone();
    if let Some(name) = &patch.name {
        let name = name.trim();
        if name.is_empty() {
            return Err("名称不能为空".into());
        }
        next.name = name.to_string();
    }
    if let Some(p) = &patch.priority {
        if !PRIORITIES.contains(&p.as_str()) {
            return Err(format!("未知的优先级：{p}"));
        }
        next.priority = p.clone();
    }
    for d in [&patch.start, &patch.due].into_iter().flatten() {
        if !date_ok(d) {
            return Err(format!("非法日期：{d}（应为 YYYY-MM-DD）"));
        }
    }
    if let Some(d) = &patch.start {
        next.start = d.clone();
    }
    if let Some(d) = &patch.due {
        next.due = d.clone();
    }
    if let Some(t) = &patch.tags {
        next.tags = t.clone();
    }
    if let Some(repo) = &patch.repo {
        let repo = repo.trim();
        // 只在换绑（与现值不同）时校验目录存在；置空 = 解绑不校验（旧口径）
        if !repo.is_empty() && repo != card.repo && !Path::new(repo).is_dir() {
            return Err(format!("仓库路径不可用：{repo}（目录不存在）"));
        }
        next.repo = repo.to_string();
    }
    let mut transition = None;
    if let Some(to) = &patch.status {
        if !PROJECT_STATUSES.contains(&to.as_str()) {
            return Err(format!("未知的项目状态：{to}"));
        }
        if to.as_str() != card.status {
            if !can_transition_project(&card.status, to) {
                return Err(format!("不允许的状态变更：{} → {to}", card.status));
            }
            transition = Some((card.status.clone(), to.clone()));
            next.status = to.clone();
        }
    }
    if let Some(goal) = &patch.goal {
        next.goal = goal.trim().to_string();
    }
    let mut body = card_markdown(&next, extra_props);
    if let Some((from, to)) = &transition {
        append_to_section(&mut body, SEC_RECORDS, &format!("- {} 状态：{from} → {to}", today_iso()));
    }
    Ok((body, transition))
}

/// 写回后重读（保证返回值与盘上内容一致）
fn write_and_reload(app: &App, root: &str, full: &Path, rel: &str, content: &str) -> Res<ProjectCard> {
    write_card(app, root, full, content)?;
    let (_, fresh) = read_card_file(root, rel)?;
    parse_card(rel, &fresh).ok_or_else(|| "写入后内容不再是有效的项目卡".to_string())
}

// ---------- 读面 ----------

/// 某库全部项目卡（projects_folder 扫 notes 投影 + frontmatter type 识别；最近建在前）。
/// agent_status 缓存列一并接上（(路径, 文本) 重连）
pub fn list_cards(conn: &Connection, folder: &str) -> Res<Vec<ProjectCard>> {
    let prefix = format!("{folder}/%");
    let mut stmt = conn
        .prepare("SELECT path, body FROM notes WHERE path LIKE ?1 AND substr(path, -3) = '.md' ORDER BY rowid DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([prefix], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut cards: Vec<ProjectCard> = Vec::new();
    let mut statuses: Vec<(String, String, String)> = {
        let mut s = conn
            .prepare("SELECT note_path, text, agent_status FROM todos WHERE source='note' AND agent_status != ''")
            .map_err(|e| e.to_string())?;
        let rows = s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    for row in rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())? {
        let (path, body) = row;
        if let Some(mut card) = parse_card(&path, &body) {
            for t in &mut card.tasks {
                t.agent_status = statuses
                    .iter()
                    .position(|(p, txt, _)| p == &path && txt == &t.text)
                    .map(|i| statuses.remove(i).2)
                    .unwrap_or_default();
            }
            cards.push(card);
        }
    }
    Ok(cards)
}

/// 单卡全量（直接读 md 文件——md 唯一事实源，索引滞后也不影响读准）
pub fn get_card(app: &App, root: &str, path: &str) -> Res<ProjectCard> {
    let (_, content) = read_card_file(root, path)?;
    let mut card = parse_card(path, &content).ok_or_else(|| format!("不是有效的项目卡：{path}"))?;
    let statuses: Vec<(String, String)> = app.db().with_read(root, |c| {
        let mut stmt =
            c.prepare("SELECT text, agent_status FROM todos WHERE note_path=?1 AND source='note' AND agent_status != ''").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([path], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
    })?;
    for t in &mut card.tasks {
        t.agent_status = statuses.iter().find(|(txt, _)| txt == &t.text).map(|(_, s)| s.clone()).unwrap_or_default();
    }
    Ok(card)
}

// ---------- 写面（命令核心） ----------

/// 新建项目卡：`{projects_folder}/{名}.md`，记录节写创建行，模板 = 预置任务清单逐条追加。
/// 返回落盘后的卡（path 已按实际文件名）
pub fn create_card(app: &App, root: &str, config: &crate::settings::AppSettings, name: &str, goal: &str, priority: &str, template: &[String]) -> Res<ProjectCard> {
    let name = name.trim();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    if !PRIORITIES.contains(&priority) {
        return Err(format!("未知的优先级：{priority}"));
    }
    let folder = crate::settings::sanitize_projects_folder(&config.projects_folder);
    let today = today_iso();
    let card = ProjectCard {
        path: String::new(),
        name: name.to_string(),
        status: "planning".into(),
        priority: priority.to_string(),
        start: String::new(),
        due: String::new(),
        tags: Vec::new(),
        repo: String::new(),
        goal: goal.trim().to_string(),
        docs: Vec::new(),
        records: vec![format!("{today} 项目创建")],
        tasks: template.iter().map(|t| CardTask {
            line: 0,
            text: t.trim().to_string(),
            state: "todo".into(),
            due: String::new(),
            important: false,
            urgent: false,
            done_at: String::new(),
            nested: false,
            agent_status: String::new(),
        }).collect(),
    };
    // 重名走后缀（unique_path「 2」「 3」）：用户数据不被覆盖
    let full = crate::vault::unique_path(card_base(root, &folder, name)?);
    let rel = rel_path(Path::new(root), &full);
    write_card(app, root, &full, &card_markdown(&card, &[]))?;
    let (_, fresh) = read_card_file(root, &rel)?;
    parse_card(&rel, &fresh).ok_or_else(|| "写入后内容不再是有效的项目卡".into())
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
pub struct ProjectPatch {
    pub name: Option<String>,
    pub goal: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    pub start: Option<String>,
    pub due: Option<String>,
    pub tags: Option<Vec<String>>,
    /// 关联仓库目录：非空时目录必须存在；置空即解绑
    pub repo: Option<String>,
}

/// 逐字段补丁（frontmatter + H1 + 首段）；状态流转合法时追加记录行
pub fn patch_card(app: &App, root: &str, path: &str, patch: ProjectPatch) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let card = parse_card(path, &content).ok_or_else(|| format!("不是有效的项目卡：{path}"))?;
    let extra = props_of(&content);
    let (body, _) = apply_patch(&card, &patch, &extra)?;
    write_and_reload(app, root, &full, path, &body)
}

/// 删除项目卡 = 移除 md（前端走既有 trash_path；源删则删由索引管线自然成立）。这里只做存在性校验
pub fn card_exists(app: &App, root: &str, path: &str) -> Res<ProjectCard> {
    get_card(app, root, path)
}

/// 文档节追加一行 wiki 链接（「关联当前笔记」/ 文档区选择）
pub fn add_doc(app: &App, root: &str, path: &str, doc: &str) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let card = parse_card(path, &content).ok_or_else(|| format!("不是有效的项目卡：{path}"))?;
    let doc = doc.trim();
    if doc.is_empty() {
        return Err("文档路径不能为空".into());
    }
    if card.docs.iter().any(|d| d == doc) {
        return Err(format!("已关联的文档：{doc}"));
    }
    let mut body = content;
    append_to_section(&mut body, SEC_DOCS, &format!("- [[{doc}]]"));
    write_and_reload(app, root, &full, path, &body)
}

pub fn remove_doc(app: &App, root: &str, path: &str, doc: &str) -> Res<ProjectCard> {
    let (full, mut content) = read_card_file(root, path)?;
    remove_in_section(&mut content, SEC_DOCS, doc.trim())?;
    write_and_reload(app, root, &full, path, &content)
}

/// 记录节追加（决策添加 / 派活终态 / 周报落盘共用；状态流转在 patch 内写）
pub fn append_record(app: &App, root: &str, path: &str, text: &str) -> Res<()> {
    let (full, mut content) = read_card_file(root, path)?;
    if parse_card(path, &content).is_none() {
        return Err(format!("不是有效的项目卡：{path}"));
    }
    append_to_section(&mut content, SEC_RECORDS, &format!("- {} {}", today_iso(), text.trim()));
    write_card(app, root, &full, &content)
}

// ---------- 任务（勾选行）操作 ----------

/// 定位任务行：行号优先（该行已不是勾选行 / 行号陈旧时整节按文本兜底），返回 (行下标, 解析结果)
fn locate_task(content: &str, line: i64, text: &str) -> Option<(usize, TodoLine)> {
    let lines: Vec<&str> = content.lines().collect();
    let in_section = |i: usize| section_range(&lines, SEC_TASKS).is_some_and(|(s, e)| i >= s && i < e);
    if line >= 0 {
        if let Some(raw) = lines.get(line as usize) {
            if in_section(line as usize) {
                if let Some(mut l) = parse_line(raw) {
                    l.line = line;
                    return Some((line as usize, l));
                }
            }
        }
    }
    let (s, e) = section_range(&lines, SEC_TASKS)?;
    (s..e).find_map(|i| parse_line(lines[i]).filter(|l| l.text == text).map(|mut l| (l.line = i as i64, (i, l)).1))
}

/// 看板加任务：`## 任务` 节尾追加勾选行；parent_text 非空 = 挂到该父行之后缩进一层（一层封顶）
pub fn task_add(app: &App, root: &str, path: &str, title: &str, due: &str, important: bool, urgent: bool, parent_text: &str) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let title = title.trim();
    if title.is_empty() {
        return Err("任务内容不能为空".into());
    }
    if !date_ok(due) {
        return Err(format!("非法日期：{due}（应为 YYYY-MM-DD）"));
    }
    let mut body = content;
    let indent = if parent_text.trim().is_empty() {
        String::new()
    } else {
        // 父行必须真实存在且自身不嵌套（一层封顶）
        let (_idx, parent) = locate_task(&body, -1, parent_text.trim()).ok_or_else(|| format!("父任务不存在：{parent_text}"))?;
        if parent.line >= 0 {
            let lines: Vec<&str> = body.lines().collect();
            let raw = lines.get(parent.line as usize).copied().unwrap_or("");
            if raw.starts_with(' ') || raw.starts_with('\t') {
                return Err("子任务只能挂在根任务下（一层封顶）".into());
            }
        }
        "  ".to_string()
    };
    let line = format!("{indent}{}", todo_line(&TodoLine {
        text: title.to_string(),
        due: due.trim().to_string(),
        important,
        urgent,
        ..Default::default()
    }));
    append_to_section(&mut body, SEC_TASKS, &line);
    let card = write_and_reload(app, root, &full, path, &body)?;
    // 发射点（T-57 工作流联动沿旧约）：task.created 事件登记 + 实时推送
    fire_task_event(app, root, path, title, "todo", "created");
    Ok(card)
}

/// 任务事件发射点（created / updated）：事件入库（工作流触发面）+ dispatch_and_launch 实时推送
fn fire_task_event(app: &App, root: &str, path: &str, title: &str, status: &str, event: &str) {
    let key = format!("{path}::{title}");
    let _ = app.db().with(root, |c| {
        crate::automation::record_event(
            c,
            root,
            if event == "created" { crate::automation::EVT_TASK_CREATED } else { crate::automation::EVT_TASK_UPDATED },
            "projects",
            serde_json::json!({ "project": path, "title": title, "status": status }),
            &key,
        )
    });
    crate::automation::dispatch_and_launch(app, root, crate::automation::EVT_TASK_UPDATED, &key);
}

/// 看板唯一状态通道（拖拽 / 状态菜单 / 行内勾选回 todo）：合法流转校验 + 整行改写落盘
pub fn task_set_state(app: &App, root: &str, path: &str, line: i64, text: &str, to: &str) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let (idx, l) = locate_task(&content, line, text).ok_or_else(|| "任务不存在或已删除".to_string())?;
    let from = task_state(&l);
    if from != to && !can_transition_task(from, to) {
        return Err(format!("不允许的状态变更：{from} → {to}"));
    }
    let mut nl = l.clone();
    apply_task_state(&mut nl, to);
    if to == "done" {
        nl.done_at = today_iso();
    }
    let indent = if l.line >= 0 && content.lines().nth(l.line as usize).is_some_and(|raw| raw.starts_with(' ') || raw.starts_with('\t')) {
        "  "
    } else {
        ""
    };
    let mut body = content;
    splice(&mut body, idx, Some(&format!("{indent}{}", todo_line(&nl))));
    let card = write_and_reload(app, root, &full, path, &body)?;
    // 发射点：task.updated（状态写点，payload 带 from/to 与旧约同型）
    fire_task_event(app, root, path, text, to, "updated");
    Ok(card)
}

/// 编辑任务行（标题 / 截止 / 四象限）；状态与完成日保留行上的
pub fn task_edit(app: &App, root: &str, path: &str, line: i64, old_text: &str, title: &str, due: &str, important: bool, urgent: bool) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let title = title.trim();
    if title.is_empty() {
        return Err("任务内容不能为空".into());
    }
    if !date_ok(due) {
        return Err(format!("非法日期：{due}（应为 YYYY-MM-DD）"));
    }
    let (idx, l) = locate_task(&content, line, old_text).ok_or_else(|| "任务不存在或已删除".to_string())?;
    let mut nl = l.clone();
    nl.text = title.to_string();
    nl.due = due.trim().to_string();
    nl.important = important;
    nl.urgent = urgent;
    let indent = if l.line >= 0 && content.lines().nth(l.line as usize).is_some_and(|raw| raw.starts_with(' ') || raw.starts_with('\t')) {
        "  "
    } else {
        ""
    };
    let mut body = content;
    splice(&mut body, idx, Some(&format!("{indent}{}", todo_line(&nl))));
    write_and_reload(app, root, &full, path, &body)
}

/// 看板列内排序：行移到 before 行之前（before_line < 0 = 节尾）。跨节拒绝不存在——md 只有一节
pub fn task_move(app: &App, root: &str, path: &str, line: i64, text: &str, before_line: i64) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let (idx, l) = locate_task(&content, line, text).ok_or_else(|| "任务不存在或已删除".to_string())?;
    let lines: Vec<&str> = content.lines().collect();
    let (s, e) = section_range(&lines, SEC_TASKS).ok_or("没有「任务」节")?;
    let target = if before_line < 0 {
        e
    } else {
        if before_line == l.line {
            return Ok(parse_card(path, &content).ok_or_else(|| "不是有效的项目卡".to_string())?);
        }
        (s..e).find(|&i| i == before_line as usize).ok_or_else(|| "排序目标不在任务节内".to_string())?
    };
    let ends_nl = content.ends_with('\n');
    let mut ls: Vec<String> = lines.iter().map(|l| (*l).to_string()).collect();
    let moved = ls.remove(idx);
    let at = if target > idx { target - 1 } else { target };
    ls.insert(at.min(ls.len()), moved);
    let mut out = ls.join("\n");
    if ends_nl {
        out.push('\n');
    }
    write_and_reload(app, root, &full, path, &out)
}

pub fn task_delete(app: &App, root: &str, path: &str, line: i64, text: &str) -> Res<ProjectCard> {
    let (full, content) = read_card_file(root, path)?;
    let (idx, _) = locate_task(&content, line, text).ok_or_else(|| "任务不存在或已删除".to_string())?;
    let mut body = content;
    splice(&mut body, idx, None);
    write_and_reload(app, root, &full, path, &body)
}

/// AI 写盘闸门（AC5）：DiffView 确认后的 `## 任务` 节文本原样落节（逐块接受语义由前端 DiffView 处理）
pub fn tasks_write(app: &App, root: &str, path: &str, body: &str) -> Res<ProjectCard> {
    let (full, mut content) = read_card_file(root, path)?;
    if parse_card(path, &content).is_none() {
        return Err(format!("不是有效的项目卡：{path}"));
    }
    replace_section(&mut content, SEC_TASKS, body)?;
    write_and_reload(app, root, &full, path, &content)
}

/// 在途派活状态回填缓存列（不进 md——瞬态，PRD §3.2 可接受损失；按 (路径, 文本) 重连）
pub fn agent_status_set(conn: &Connection, path: &str, text: &str, status: &str) -> Res<()> {
    conn.execute(
        "UPDATE todos SET agent_status = ?3 WHERE note_path = ?1 AND text = ?2 AND source = 'note'",
        params![path, text, status],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------- AI 进度总结（周报）落盘：确认后的正文原子写 + 索引 + 文档节关联 + 记录行 ----------

/// 总结落盘：写到库内文档夹、`## 文档` 节追加链接、记录节追加归档行。`folder` 由命令层从设置取
pub fn save_summary(app: &App, root: &str, config: &crate::settings::AppSettings, path: &str, folder: &str, content: &str) -> Res<String> {
    let content = content.trim();
    if content.is_empty() {
        return Err("总结内容为空，未落盘".into());
    }
    let card = get_card(app, root, path)?;
    let folder = if folder.trim().is_empty() { &config.pages_folder } else { folder.trim() };
    let rel = format!("{folder}/{} 进度总结.md", title_for(&card.name));
    let full = crate::vault::unique_path(safe_join(Path::new(root), &rel)?);
    let rel = rel_path(Path::new(root), &full);
    app.mark_self_write(&full);
    crate::notes::write_atomic(&full, content.as_bytes())?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    add_doc(app, root, path, &rel)?;
    append_record(app, root, path, &format!("进度总结归档：{rel}"))?;
    Ok(rel)
}

// ---------- 存量五表迁移导出（AC6：失败保留旧表只读可重试，不静默丢） ----------

/// 升级首启一次性导出：五表（V13 projects/tasks/project_docs/project_activity + task_deps 弃）
/// 有项目数据时逐项目写卡；全部成功后事务内 DROP 五表。任一写卡失败 → 原样返回 Err（旧表保留，
/// 重启后自动重试）。重试幂等：同名文件且含迁移标记 = 上次已写的半成品，覆盖重写。
/// 返回 Ok(true) = 本次执行了导出；Ok(false) = 无五表（新库 / 已迁移）
pub fn migrate_legacy(app: &App, root: &str, config: &crate::settings::AppSettings) -> Result<bool, String> {
    let has_projects: bool = app
        .db()
        .with_read(root, |c| -> rusqlite::Result<bool> {
            let n: i64 = c
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok(n == 5)
        })
        .map_err(|e| e.to_string())?;
    if !has_projects {
        return Ok(false);
    }
    // 一次性读全（卡片生成不占连接）；闭包整体回 rusqlite::Result，边界统一转 String
    let (projects, tasks, docs, decisions): (
        Vec<(String, String, String, String, String, String, String, String, String, i64)>,
        Vec<(String, String, String, String, String, String)>,
        Vec<(String, String)>,
        Vec<(String, i64, String)>,
    ) = app
        .db()
        .with_read(root, |c| -> rusqlite::Result<_> {
            let projects = {
                let mut stmt = c.prepare(
                    "SELECT id, name, goal, description, status, priority, start_date, due_date, repo_path, created_at \
                     FROM projects WHERE vault_root = ?1 ORDER BY created_at",
                )?;
                let rows = stmt.query_map([root], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, String>(8)?, r.get::<_, i64>(9)?))
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            }?;
            let tasks = {
                let mut stmt = c.prepare(
                    "SELECT project_id, title, notes, status, due_date, parent_id FROM tasks WHERE vault_root = ?1 ORDER BY rowid",
                )?;
                let rows = stmt.query_map([root], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, String>(5)?))
                })?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            }?;
            let docs = {
                let mut stmt = c.prepare("SELECT project_id, doc_path FROM project_docs WHERE vault_root = ?1 ORDER BY rowid")?;
                let rows = stmt.query_map([root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            }?;
            let decisions = {
                let mut stmt = c
                    .prepare("SELECT project_id, created_at, payload FROM project_activity WHERE vault_root = ?1 AND kind = 'decision' ORDER BY created_at")?;
                let rows = stmt.query_map([root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            }?;
            Ok((projects, tasks, docs, decisions))
        })
        .map_err(|e| format!("读取旧项目表失败：{e}"))?;

    if projects.is_empty() {
        // 空五表：直接清掉，无导出必要
        app.db().with(root, |c| drop_legacy_tables(c)).map_err(|e| format!("旧项目表清理失败：{e}"))?;
        return Ok(true);
    }
    let folder = crate::settings::sanitize_projects_folder(&config.projects_folder);
    let today = today_iso();
    for (id, name, goal, description, status, priority, start, due, repo, created_at) in &projects {
        let mut card = ProjectCard {
            path: String::new(),
            name: name.clone(),
            status: status.clone(),
            priority: priority.clone(),
            start: start.clone(),
            due: due.clone(),
            tags: Vec::new(),
            repo: repo.clone(),
            goal: {
                let mut g = goal.trim().to_string();
                if !description.trim().is_empty() {
                    if !g.is_empty() {
                        g.push('\n');
                    }
                    g.push_str(description.trim());
                }
                g
            },
            docs: docs.iter().filter(|(p, _)| p == id).map(|(_, d)| d.clone()).collect(),
            records: Vec::new(),
            tasks: Vec::new(),
        };
        // 日期行：活动秒 → 本地 ISO（导入里程碑只到日粒度，PRD 可接受损失口径）
        let day = |secs: i64| {
            chrono::DateTime::from_timestamp(secs, 0)
                .map(|d| d.with_timezone(&chrono::Local).date_naive().format("%Y-%m-%d").to_string())
                .unwrap_or_else(|| today.clone())
        };
        card.records.push(format!("{} {}（{} 条任务）", day(*created_at), MIGRATION_MARKER, tasks.iter().filter(|(p, ..)| p == id).count()));
        for (pid, at, payload) in &decisions {
            if pid != id {
                continue;
            }
            let text = serde_json::from_str::<serde_json::Value>(payload)
                .ok()
                .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_string))
                .unwrap_or_default();
            if !text.is_empty() {
                card.records.push(format!("{} 决策：{}", day(*at), text));
            }
        }
        // 任务按创建行序导出；备注并入行文本（md 行内无处安放，不丢内容）；层级按缩进跟随
        for (_p, title, notes, st, due_t, par) in tasks.iter().filter(|(p, ..)| p == id) {
            let mut text = title.clone();
            if !notes.trim().is_empty() {
                text.push_str(&format!("（备注：{}）", notes.trim()));
            }
            card.tasks.push(CardTask {
                line: 0,
                text,
                state: st.clone(),
                due: due_t.clone(),
                important: false,
                urgent: false,
                done_at: String::new(),
                nested: !par.is_empty(),
                agent_status: String::new(),
            });
        }
        let base = card_base(root, &folder, name).map_err(|e| format!("项目「{name}」卡片路径不可用：{e}"))?;
        let body = card_markdown(&card, &[]);
        // 重试幂等：上次半成品（同名 + 迁移标记）覆盖重写；用户同名卡不动，走 unique_path 后缀
        let ours = base.is_file()
            && std::fs::read_to_string(&base)
                .map(|c| c.contains(MIGRATION_MARKER) && c.lines().any(|l| l.starts_with("# ") && l[2..].trim() == name.trim()))
                .unwrap_or(false);
        let full = if ours { base } else { crate::vault::unique_path(base) };
        write_card(app, root, &full, &body).map_err(|e| format!("项目「{name}」导出失败：{e}（旧数据已保留，重启后自动重试）"))?;
    }
    app.db().with(root, |c| drop_legacy_tables(c)).map_err(|e| format!("旧项目表清理失败：{e}"))?;
    Ok(true)
}

/// 五表收缩（PRD §6：0 张项目专表）。只在导出全部成功后调用。
/// 事务包裹（RvW7 P2-④）：五表要么全删要么全留，杜绝中途失败留半删残表
fn drop_legacy_tables(conn: &Connection) -> Res<()> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        "DROP TABLE IF EXISTS projects;
         DROP TABLE IF EXISTS tasks;
         DROP TABLE IF EXISTS task_deps;
         DROP TABLE IF EXISTS project_docs;
         DROP TABLE IF EXISTS project_activity;",
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn project_create(
    handle: tauri::AppHandle,
    root: String,
    name: String,
    goal: String,
    priority: String,
    template: Option<Vec<String>>,
) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let config = app.handle().and_then(|h| crate::settings::load(h).ok()).unwrap_or_default();
        create_card(app, &root, &config, &name, &goal, &priority, template.as_deref().unwrap_or(&[]))
    })
    .await
}

#[tauri::command]
pub async fn project_list(handle: tauri::AppHandle, root: String) -> Result<Vec<ProjectCard>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let config = app.handle().and_then(|h| crate::settings::load(h).ok()).unwrap_or_default();
        let folder = crate::settings::sanitize_projects_folder(&config.projects_folder);
        app.db().with_read(&root, |c| list_cards(c, &folder))
    })
    .await
}

#[tauri::command]
pub async fn project_get(handle: tauri::AppHandle, root: String, path: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| get_card(app, &root, &path)).await
}

#[tauri::command]
pub async fn project_patch(handle: tauri::AppHandle, root: String, path: String, patch: ProjectPatch) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| patch_card(app, &root, &path, patch)).await
}

#[tauri::command]
pub async fn project_add_doc(handle: tauri::AppHandle, root: String, path: String, doc: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| add_doc(app, &root, &path, &doc)).await
}

#[tauri::command]
pub async fn project_remove_doc(handle: tauri::AppHandle, root: String, path: String, doc: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| remove_doc(app, &root, &path, &doc)).await
}

#[tauri::command]
pub async fn project_add_record(handle: tauri::AppHandle, root: String, path: String, text: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| append_record(app, &root, &path, &text)).await
}

#[tauri::command]
pub async fn project_save_summary(
    handle: tauri::AppHandle,
    root: String,
    path: String,
    content: String,
    folder: Option<String>,
) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| {
        let config = app.handle().and_then(|h| crate::settings::load(h).ok()).unwrap_or_default();
        save_summary(app, &root, &config, &path, folder.as_deref().unwrap_or(""), &content)
    })
    .await
}

#[tauri::command]
pub async fn project_task_add(
    handle: tauri::AppHandle,
    root: String,
    path: String,
    title: String,
    due: String,
    important: bool,
    urgent: bool,
    parent_text: String,
) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| task_add(app, &root, &path, &title, &due, important, urgent, &parent_text)).await
}

#[tauri::command]
pub async fn project_task_set_state(handle: tauri::AppHandle, root: String, path: String, line: i64, text: String, to: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    // 事件发射点在 task_set_state 核内（与工作流节点同路），这里只做授权
    state::blocking(handle, move |app| task_set_state(app, &root, &path, line, &text, &to)).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn project_task_edit(
    handle: tauri::AppHandle,
    root: String,
    path: String,
    line: i64,
    text: String,
    title: String,
    due: String,
    important: bool,
    urgent: bool,
) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| task_edit(app, &root, &path, line, &text, &title, &due, important, urgent)).await
}

#[tauri::command]
pub async fn project_task_move(handle: tauri::AppHandle, root: String, path: String, line: i64, text: String, before_line: i64) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| task_move(app, &root, &path, line, &text, before_line)).await
}

#[tauri::command]
pub async fn project_task_delete(handle: tauri::AppHandle, root: String, path: String, line: i64, text: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| task_delete(app, &root, &path, line, &text)).await
}

#[tauri::command]
pub async fn project_tasks_write(handle: tauri::AppHandle, root: String, path: String, body: String) -> Result<ProjectCard, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| tasks_write(app, &root, &path, &body)).await
}

#[tauri::command]
pub async fn project_agent_status(handle: tauri::AppHandle, root: String, path: String, text: String, status: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| app.db().with(&root, |c| agent_status_set(c, &path, &text, &status))).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> App {
        App::new()
    }

    fn config() -> crate::settings::AppSettings {
        crate::settings::AppSettings::default()
    }

    /// 旧库造数：五表随迁移已在（V13 建表），直接插行
    fn seed_legacy_project(app: &App, root: &str, id: &str, name: &str, status: &str, priority: &str) {
        app.db()
            .with(root, |c| -> Res<()> {
                c.execute(
                    "INSERT INTO projects (id, vault_root, name, goal, description, status, priority, start_date, due_date, repo_path, created_at, updated_at) \
                     VALUES (?2, ?1, ?3, '旧目标', '旧描述', ?4, ?5, '2026-01-01', '2026-02-02', '', 1767000000, 1767000000)",
                    params![root, id, name, status, priority],
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            })
            .unwrap();
    }

    /// 卡片解析：frontmatter 字段 / 三节 / 勾选行标记（含 @doing/@取消 新标记）逐项
    #[test]
    fn parses_card_fields_sections_and_task_markers() {
        let md = "---\ntype: project\nstatus: active\npriority: high\nstart: 2026-12-01\ndue: 2026-12-31\ntags: [工作, 重点]\nrepo: D:/repo\n---\n\n# 发射项目\n\n把检索打通。\n\n## 文档\n\n- [[pages/方案]]\n\n## 任务\n\n- [ ] 写冒烟 @2026-12-20 @重要\n  - [ ] 补用例 @doing\n- [x] 建仓 @done:2026-12-10\n- [x] 弃案 @取消\n\n## 记录\n\n- 2026-12-17 项目创建\n- 2026-12-17 决策：先做索引\n";
        let c = parse_card("projects/发射项目.md", md).expect("type: project 应识别");
        assert_eq!(c.name, "发射项目");
        assert_eq!((c.status.as_str(), c.priority.as_str(), c.start.as_str(), c.due.as_str()), ("active", "high", "2026-12-01", "2026-12-31"));
        assert_eq!(c.tags, vec!["工作", "重点"]);
        assert_eq!(c.repo, "D:/repo");
        assert_eq!(c.goal, "把检索打通。");
        assert_eq!(c.docs, vec!["pages/方案"]);
        assert_eq!(c.records, vec!["2026-12-17 项目创建", "2026-12-17 决策：先做索引"], "记录行剥 `- ` 前缀");
        assert_eq!(c.tasks.len(), 4);
        assert_eq!((c.tasks[0].text.as_str(), c.tasks[0].state.as_str(), c.tasks[0].due.as_str(), c.tasks[0].important), ("写冒烟", "todo", "2026-12-20", true));
        assert_eq!((c.tasks[1].state.as_str(), c.tasks[1].nested), ("doing", true), "缩进一层 = 嵌套；@doing = 进行中");
        assert_eq!(c.tasks[2].state, "done");
        assert_eq!(c.tasks[3].state, "cancelled");
        assert_eq!(c.done_count(), 2);
        // 非 project frontmatter / 无 frontmatter 不识别（PRD 静默降级）
        assert!(parse_card("p.md", "---\ntype: note\n---\n\n# x").is_none());
        assert!(parse_card("p.md", "# 随手记\n").is_none());
    }

    /// 序列化往返：card_markdown 产出的内容 parse 回来逐字段相等（重建等价的解析基座）
    #[test]
    fn markdown_roundtrips() {
        let card = ProjectCard {
            path: String::new(),
            name: "往返".into(),
            status: "paused".into(),
            priority: "low".into(),
            start: "2026-01-02".into(),
            due: String::new(),
            tags: vec!["甲".into(), "乙".into()],
            repo: String::new(),
            goal: "目标一段".into(),
            docs: vec!["pages/a".into()],
            records: vec!["2026-12-17 项目创建".into()],
            tasks: vec![
                CardTask { line: 0, text: "甲".into(), state: "todo".into(), due: "2026-02-03".into(), important: true, urgent: false, done_at: String::new(), nested: false, agent_status: String::new() },
                CardTask { line: 0, text: "乙".into(), state: "doing".into(), ..Default::default() },
                CardTask { line: 0, text: "丙".into(), state: "cancelled".into(), nested: true, ..Default::default() },
            ],
        };
        let md = card_markdown(&card, &[]);
        let back = parse_card("projects/往返.md", &md).unwrap();
        assert_eq!(back.name, "往返");
        assert_eq!((back.status.as_str(), back.priority.as_str(), back.start.as_str(), back.due.is_empty()), ("paused", "low", "2026-01-02", true));
        assert_eq!(back.tags, card.tags);
        assert_eq!(back.goal, "目标一段");
        assert_eq!(back.docs, vec!["pages/a"]);
        assert_eq!(back.records, vec!["2026-12-17 项目创建"], "记录行剥 `- ` 前缀");
        assert_eq!(back.tasks.len(), 3);
        assert_eq!((back.tasks[0].state.as_str(), back.tasks[0].due.as_str(), back.tasks[0].important), ("todo", "2026-02-03", true));
        assert_eq!(back.tasks[1].state, "doing");
        assert_eq!((back.tasks[2].state.as_str(), back.tasks[2].nested), ("cancelled", true));
    }

    /// 状态机：任务合法/非法流转（PRD §4 新图）
    #[test]
    fn task_state_machine() {
        assert!(can_transition_task("todo", "doing"));
        assert!(can_transition_task("doing", "done"));
        assert!(can_transition_task("todo", "cancelled"), "任意未完成 → cancelled");
        assert!(can_transition_task("done", "todo"), "勾回未完成");
        assert!(can_transition_task("cancelled", "done"));
        assert!(!can_transition_task("done", "cancelled"), "完成态不可再取消");
        assert!(!can_transition_task("todo", "done"), "必须经过 doing");
        // 项目状态机不变
        assert!(can_transition_project("planning", "active"));
        assert!(!can_transition_project("archived", "planning"));
    }

    /// 看板操作全链（真盘）：建卡 → 加任务/子任务 → 状态流转 → 排序 → 编辑 → 删除，
    /// 每步断言盘上 md 行与重读投影一致（AC3 的 Rust 侧落盘语义）
    #[test]
    fn board_ops_rewrite_card_file() {
        let dir = crate::util::test_dir("proj-t162-board");
        let root = dir.to_string_lossy().into_owned();
        let app = app();
        let cfg = config();
        let card = create_card(&app, &root, &cfg, "看板项目", "目标一句话", "medium", &["任务一".into()]).unwrap();
        assert!(dir.join("projects/看板项目.md").is_file(), "卡落在 projects_folder");
        let raw = std::fs::read_to_string(dir.join("projects/看板项目.md")).unwrap();
        assert!(raw.contains("# 看板项目") && raw.contains("- [ ] 任务一") && raw.contains("- 2026"), "创建写 H1/任务/记录行：{raw}");

        // 加任务与子任务
        let c = task_add(&app, &root, &card.path, "写代码", "2026-12-20", true, false, "").unwrap();
        let c = task_add(&app, &root, &card.path, "补用例", "", false, true, "写代码").unwrap();
        let child = c.tasks.iter().find(|t| t.text == "补用例").unwrap();
        assert!(child.nested, "子任务缩进一层");
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("  - [ ] 补用例 @紧急"), "盘上有缩进行：{raw}");

        // 状态流转：todo → doing → done；非法 todo→done 拒绝
        let parent = c.tasks.iter().find(|t| t.text == "写代码").unwrap();
        let c = task_set_state(&app, &root, &card.path, parent.line, "写代码", "doing").unwrap();
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("- [ ] 写代码 @doing"), "doing 标记落盘：{raw}");
        assert!(task_set_state(&app, &root, &card.path, parent.line, "写代码", "done").is_ok());
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("- [x] 写代码") && raw.contains("@done:"), "完成写完成日：{raw}");
        assert!(task_add(&app, &root, &card.path, "跳步", "", false, false, "").is_ok());
        let c2 = get_card(&app, &root, &card.path).unwrap();
        let jump = c2.tasks.iter().find(|t| t.text == "跳步").unwrap();
        assert!(task_set_state(&app, &root, &card.path, jump.line, "跳步", "done").is_err(), "todo→done 非法");
        // 取消（任意未完成 → cancelled）与勾回
        let c3 = task_set_state(&app, &root, &card.path, jump.line, "跳步", "cancelled").unwrap();
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("跳步 @取消"), "取消标记落盘：{raw}");
        let jt = c3.tasks.iter().find(|t| t.text == "跳步").unwrap();
        let c4 = task_set_state(&app, &root, &card.path, jt.line, "跳步", "todo").unwrap();
        assert_eq!(c4.tasks.iter().find(|t| t.text == "跳步").unwrap().state, "todo", "勾回清 @取消");

        // 列内排序：把「任务一」移到「补用例」之前
        let c5 = get_card(&app, &root, &card.path).unwrap();
        let t1 = c5.tasks.iter().find(|t| t.text == "任务一").unwrap();
        let child = c5.tasks.iter().find(|t| t.text == "补用例").unwrap();
        let c6 = task_move(&app, &root, &card.path, t1.line, "任务一", child.line).unwrap();
        let order: Vec<&str> = c6.tasks.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(order, vec!["写代码", "任务一", "补用例", "跳步"], "行序 = 移动结果：{order:?}");

        // 编辑与删除
        let t1 = c6.tasks.iter().find(|t| t.text == "任务一").unwrap();
        let c7 = task_edit(&app, &root, &card.path, t1.line, "任务一", "任务一改", "2026-12-25", false, false).unwrap();
        assert_eq!(c7.tasks.iter().find(|t| t.text == "任务一改").unwrap().due, "2026-12-25");
        let c8 = task_delete(&app, &root, &card.path, t1.line, "任务一改").unwrap();
        assert!(!c8.tasks.iter().any(|t| t.text == "任务一改"));
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(!raw.contains("任务一改"), "删除落盘：{raw}");

        // 文档节与记录节
        let c9 = add_doc(&app, &root, &card.path, "pages/方案").unwrap();
        assert_eq!(c9.docs, vec!["pages/方案"]);
        assert!(add_doc(&app, &root, &card.path, "pages/方案").is_err(), "重复关联拒绝");
        let c10 = remove_doc(&app, &root, &card.path, "pages/方案").unwrap();
        assert!(c10.docs.is_empty());
        append_record(&app, &root, &card.path, "决策：改用增量").unwrap();
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("决策：改用增量"));

        // frontmatter 补丁：planning→done 非法（未激活不能完结）；流转合法 + 记录行追加
        assert!(patch_card(&app, &root, &card.path, ProjectPatch { status: Some("done".into()), ..Default::default() }).is_err(), "planning→done 非法");
        let c11 = patch_card(&app, &root, &card.path, ProjectPatch { status: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(c11.status, "active");
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("状态：planning → active"), "状态流转记记录行：{raw}");
    }

    /// AC1 重建等价：建项目（含任务/文档/记录/状态）→ 删 `.nova/` → 重开（迁移 + 重索引）→
    /// 字段/任务标题/完成态/截止/嵌套/文档链接断言逐一相等
    #[test]
    fn rebuild_from_md_after_nova_wipe_is_equivalent() {
        let dir = crate::util::test_dir("proj-t162-ac1-rebuild");
        let root = dir.to_string_lossy().into_owned();
        let app = app();
        let cfg = config();
        let card = create_card(&app, &root, &cfg, "重建项目", "删库不丢", "high", &["首任务".into()]).unwrap();
        let c = task_add(&app, &root, &card.path, "写正文", "2026-12-30", true, true, "").unwrap();
        let c = task_add(&app, &root, &card.path, "校对", "", false, false, "写正文").unwrap();
        let parent = c.tasks.iter().find(|t| t.text == "写正文").unwrap();
        let c = task_set_state(&app, &root, &card.path, parent.line, "写正文", "doing").unwrap();
        let c = add_doc(&app, &root, &card.path, "pages/规格").unwrap();
        append_record(&app, &root, &card.path, "决策：先写正文").unwrap();
        let c = patch_card(&app, &root, &card.path, ProjectPatch {
            status: Some("active".into()),
            due: Some("2026-12-31".into()),
            tags: Some(vec!["重点".into()]),
            repo: Some(dir.to_string_lossy().into_owned()),
            ..Default::default()
        }).unwrap();
        // agent_status 是瞬态缓存，重建后允许丢（PRD §3.2）；其余逐一相等
        let before = get_card(&app, &root, &card.path).unwrap();
        assert_eq!(before.status, "active");
        // 先关掉本 App 的库连接（Windows：打开中的 index.db 删不掉），再删 .nova
        app.db().close_vault(&root);
        std::fs::remove_dir_all(dir.join(".nova")).unwrap();
        // 重开：库重引导（迁移跑在新库上）+ 卡片重索引（todos / notes 投影重建）
        app.db().with(&root, |_: &Connection| Ok::<(), String>(())).unwrap();
        crate::index::index_paths(&app, &root, &[card.path.clone()]).unwrap();
        let after = get_card(&app, &root, &card.path).unwrap();
        let strip = |mut c: ProjectCard| {
            for t in &mut c.tasks {
                t.agent_status = String::new();
            }
            c
        };
        assert_eq!(strip(after.clone()), strip(before), "重建后逐字段相等：{after:?}");
        // 投影也回来了：清单能列出它，todos 有它的行
        let list = app.db().with_read(&root, |c| list_cards(c, "projects")).unwrap();
        assert!(list.iter().any(|x| x.path == card.path && x.name == "重建项目"));
        let todo_rows: i64 = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT COUNT(*) FROM todos WHERE note_path = ?1", [&card.path], |r| r.get(0)))
            .unwrap();
        assert_eq!(todo_rows, 3, "勾选行投影重建：{todo_rows}");
    }

    /// AC6 迁移导出：存量五表 → 卡片 md（字段逐一）；成功后五表删除；失败保留旧表可重试
    #[test]
    fn legacy_export_and_failure_retry() {
        use crate::settings::AppSettings;
        let dir = crate::util::test_dir("proj-t162-ac6-migrate");
        let root = dir.to_string_lossy().into_owned();
        let app = app();
        // 造旧库：五表 + 一条项目（含任务/文档/决策）
        seed_legacy_project(&app, &root, "pj-1", "旧项目", "active", "high");
        app.db()
            .with(&root, |c| -> Res<()> {
                c.execute(
                    "INSERT INTO tasks (id, vault_root, project_id, title, notes, status, due_date, parent_id, created_at, updated_at) \
                     VALUES ('tk-1', ?1, 'pj-1', '旧任务', '', 'doing', '2026-01-15', '', 0, 0)",
                    [root.as_str()],
                ).map_err(|e| e.to_string())?;
                c.execute(
                    "INSERT INTO tasks (id, vault_root, project_id, title, notes, status, due_date, parent_id, created_at, updated_at) \
                     VALUES ('tk-2', ?1, 'pj-1', '子任务', '带备注', 'done', '', 'tk-1', 0, 0)",
                    [root.as_str()],
                ).map_err(|e| e.to_string())?;
                c.execute("INSERT INTO project_docs (project_id, doc_path, vault_root) VALUES ('pj-1', 'pages/旧文档', ?1)", [root.as_str()]).map_err(|e| e.to_string())?;
                c.execute(
                    "INSERT INTO project_activity (id, vault_root, project_id, kind, payload, created_at) \
                     VALUES ('pa-1', ?1, 'pj-1', 'decision', '{\"text\":\"旧决策\"}', 1767000000)",
                    [root.as_str()],
                ).map_err(|e| e.to_string())?;
                Ok(())
            })
            .unwrap();
        let cfg = AppSettings::default();
        let did = migrate_legacy(&app, &root, &cfg).unwrap();
        assert!(did, "执行了导出");
        let raw = std::fs::read_to_string(dir.join("projects/旧项目.md")).unwrap();
        assert!(raw.contains("# 旧项目") && raw.contains("status: active") && raw.contains("priority: high"), "frontmatter 导出：{raw}");
        assert!(raw.contains("旧目标") && raw.contains("旧描述"), "目标+描述进正文：{raw}");
        assert!(raw.contains("- [ ] 旧任务 @doing @2026-01-15"), "任务状态/截止导出：{raw}");
        assert!(raw.contains("  - [x] 子任务（备注：带备注）"), "嵌套与备注导出：{raw}");
        assert!(raw.contains("- [[pages/旧文档]]"), "文档链接导出：{raw}");
        assert!(raw.contains("旧决策"), "决策导出：{raw}");
        // 五表已删
        let left: i64 = app
            .db()
            .with_read(&root, |c| {
                c.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert_eq!(left, 0, "导出成功后五表删除：{left}");
        // 再次迁移 = 无事可做
        assert!(!migrate_legacy(&app, &root, &cfg).unwrap());

        // 失败重试：projects_folder 位置被同名文件挡住 → 写卡失败 → 旧表保留
        let dir2 = crate::util::test_dir("proj-t162-ac6-fail");
        let root2 = dir2.to_string_lossy().into_owned();
        let app2 = App::new();
        seed_legacy_project(&app2, &root2, "pj-1", "挡路项目", "planning", "medium");
        std::fs::create_dir(dir2.join("projects")).unwrap();
        // 目录里放一个与目标卡同名的目录（unique_path 会绕开文件，但放同名文件覆盖不了——
        // 用只读属性太 Windows 特化；这里挡法 = 卡路径存在且不是我们的半成品：预放用户卡）
        std::fs::write(dir2.join("projects/挡路项目.md"), "# 挡路项目\n\n用户自己的卡\n").unwrap();
        // 半成品判据不命中 → unique_path 出 -2，导出仍成功（用户卡不被覆盖——不静默丢的另一半）
        assert!(migrate_legacy(&app2, &root2, &cfg).unwrap());
        assert!(dir2.join("projects/挡路项目 2.md").is_file(), "撞名走后缀，用户卡原样");
        assert_eq!(std::fs::read_to_string(dir2.join("projects/挡路项目.md")).unwrap(), "# 挡路项目\n\n用户自己的卡\n", "用户卡未被覆盖");
        let left2: i64 = app2
            .db()
            .with_read(&root2, |c| {
                c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='projects'", [], |r| r.get(0))
            })
            .unwrap();
        assert_eq!(left2, 0);
    }

    /// AC6 硬失败断言（RvW7 P2-③）：导出目标不可写（projects 路径被同名文件挡住建不了目录）
    /// → Err 带「导出失败/重试」归因，五表原样保留可重试
    #[test]
    fn legacy_export_hard_failure_keeps_tables() {
        use crate::settings::AppSettings;
        let dir = crate::util::test_dir("proj-t162-ac6-hardfail");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        seed_legacy_project(&app, &root, "pj-1", "硬失败", "active", "high");
        std::fs::write(dir.join("projects"), "占位：同名文件挡住目录创建").unwrap();
        let err = migrate_legacy(&app, &root, &AppSettings::default()).unwrap_err();
        assert!(err.contains("导出失败") && err.contains("重试"), "硬失败归因：{err}");
        let left: i64 = app
            .db()
            .with_read(&root, |c| {
                c.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert_eq!(left, 5, "硬失败五表原样保留：{left}");
    }

    /// 半成品重试幂等：上次导出中断留下的同名卡（含迁移标记）→ 覆盖重写而不是再开后缀
    #[test]
    fn migration_retry_overwrites_own_partial_output() {

        let dir = crate::util::test_dir("proj-t162-ac6-retry");
        let root = dir.to_string_lossy().into_owned();
        let app = app();
        let cfg = config();
        std::fs::create_dir_all(dir.join("projects")).unwrap();
        std::fs::write(
            dir.join("projects/半成品.md"),
            "---\ntype: project\nstatus: planning\n---\n\n# 半成品\n\n\n## 文档\n\n\n## 任务\n\n\n## 记录\n\n- 2026-12-17 从旧版项目数据迁移（0 条任务）\n",
        )
        .unwrap();
        seed_legacy_project(&app, &root, "pj-1", "半成品", "active", "low");
        assert!(migrate_legacy(&app, &root, &cfg).unwrap());
        let raw = std::fs::read_to_string(dir.join("projects/半成品.md")).unwrap();
        // 半成品被覆盖成导出内容（seed 的固定目标），且没另开后缀
        assert!(raw.contains("旧目标") && raw.contains("status: active") && !dir.join("projects/半成品 2.md").exists(), "半成品覆盖重写：{raw}");
    }

    /// 看板 AI 闸门写面：tasks_write 只动「任务」节，其余内容原样保留（AC5 的写回语义）
    #[test]
    fn tasks_write_replaces_only_task_section() {
        let dir = crate::util::test_dir("proj-t162-gate");
        let root = dir.to_string_lossy().into_owned();
        let app = app();
        let cfg = config();
        let card = create_card(&app, &root, &cfg, "闸门项目", "守门", "medium", &["旧任务".into()]).unwrap();
        let body = "- [ ] 拆出来的甲\n- [ ] 拆出来的乙 @2026-12-21";
        let c = tasks_write(&app, &root, &card.path, body).unwrap();
        let texts: Vec<&str> = c.tasks.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(texts, vec!["拆出来的甲", "拆出来的乙"]);
        let raw = std::fs::read_to_string(dir.join(&card.path)).unwrap();
        assert!(raw.contains("守门") && raw.contains("## 记录"), "其余节原样：{raw}");
        assert!(!raw.contains("旧任务"), "旧节内容被替换：{raw}");
    }
}
