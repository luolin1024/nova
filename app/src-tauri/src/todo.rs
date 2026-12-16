//! 任务清单（PRD `docs/prd/2026-12-08-工作模式重构-PRD.md` §0.6 / V19 / T-142 契约 v2 / T-151）：
//! 库内待办聚合。md 勾选行是唯一事实源（硬规则 9.2：.nova/index.db 随时可删重建，任务零丢失）。
//! 每个任务 = 某篇 md 里的勾选行 `- [ ] 文本 @2026-12-20 @daily @重要 @紧急`——行尾元数据
//! （截止 / 重复规则 / 四象限旗标）由 [`parse_line`] 剥取、[`todo_line`] 组装，随行落盘。
//! 新建（任务清单手动 / AI 会话同一条路，[`create_bound`]）物理追加进当日日志或指定文档，
//! 重索引后即 source='note' 行；勾选（[`set_state`]）/ 编辑（[`edit`]）/ 删除（[`delete`]）
//! 都回写来源 md 行再重索引，杜绝仅改 SQLite（普通勾选另保前端 saveNote 哈希链快路径）。
//! 源删则任务删：外部删除（watcher stale / 幽灵对账）经 index::remove 汇到 [`forget`]，
//! 回写时发现来源缺失同样删行。存量 manual/ai 孤行（仅 SQLite）由 [`converge`] 一次性补绑
//! 当日日志落盘（list 首访触发、幂等）。所有写盘经 `mark_self_write` 登记防 watcher 回环。

use std::path::{Path, PathBuf};

use chrono::{Datelike, NaiveDate, Weekday};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::state::{self, App};
use crate::util::Res;

pub const SOURCE_AI: &str = "ai";
pub const SOURCE_MANUAL: &str = "manual";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TodoItem {
    pub id: i64,
    /// 来源文档的库内相对路径；存量未收敛行（仅 SQLite）为空串
    pub note_path: String,
    /// 来源文档里的行号（0 起）；存量未收敛行为 -1
    pub line: i64,
    pub text: String,
    pub done: bool,
    /// `note`（绑定来源文档的行；T-151 起新建任务一律落盘绑定）/ `manual` / `ai`（存量未收敛行）
    pub source: String,
    /// 截止日 yyyy-mm-dd；无为空串（md 行尾 `@yyyy-mm-dd`）
    pub due: String,
    /// 重复规则（V30）：'' 不重复 / `daily` / `weekdays` / `weekly:1,3` / `custom:N`
    /// （md 行尾 `@规则` 元数据，随行落盘）
    pub recurrence: String,
    /// 四象限「重要」标记（md 行尾 `@重要`）
    pub important: bool,
    /// 四象限「紧急」标记（md 行尾 `@紧急`）
    pub urgent: bool,
    /// 提醒时刻 HH:MM（md 行尾 `@HH:MM`，T-153）；空 = 缺省 09:00
    pub remind: String,
    /// 完成日 yyyy-mm-dd（md 行尾 `@done:yyyy-mm-dd`，T-152：勾选写入、取消摘除）
    pub done_at: String,
}

/// 勾选行的看板状态（PRD 2026-12-16 项目重设计 §4）：todo（`- [ ]`）↔ doing（`- [ ] @doing`）
/// → done（`- [x]`）；未完成任意态 → cancelled（`- [x] @取消`）；cancelled → done 可改；
/// 勾回未完成 = 回 todo 并清 `@doing/@取消`。
pub fn task_state(l: &TodoLine) -> &'static str {
    if l.done {
        if l.cancelled { "cancelled" } else { "done" }
    } else if l.doing {
        "doing"
    } else {
        "todo"
    }
}

/// 任务状态合法流转（同上口径；UI 只画合法按钮，Rust 命令层再次校验）
pub fn can_transition_task(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("todo", "doing")
            | ("doing", "todo")
            | ("doing", "done")
            | ("todo", "cancelled")
            | ("doing", "cancelled")
            | ("cancelled", "done")
            | ("cancelled", "todo")
            | ("done", "todo")
            | ("done", "doing")
    )
}

/// 状态落到行的三个标记位（写盘方向）：done/cancelled 置 `[x]` 与 `@取消`，doing 置 `@doing`，
/// 回到未完成（todo）时三者全清
pub fn apply_task_state(l: &mut TodoLine, to: &str) {
    l.done = matches!(to, "done" | "cancelled");
    l.cancelled = to == "cancelled";
    l.doing = to == "doing";
    if !l.done {
        l.done_at.clear();
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Rule {
    Daily,
    Weekdays,
    /// 下标 0=周一 … 6=周日
    Weekly([bool; 7]),
    Custom(i64),
}

/// 重复规则语法解析：`daily` 每天；`weekdays` 工作日（周一~五）；`weekly:1,3` 每周选星期
/// （ISO：1=周一…7=周日，逗号分隔）；`custom:N` 每 N 天（N≥1）。空串 = 不重复 = None；
/// 未知串 None（edit 拒收、推进跳过）
fn parse_rule(s: &str) -> Option<Rule> {
    match s {
        "daily" => return Some(Rule::Daily),
        "weekdays" => return Some(Rule::Weekdays),
        _ => {}
    }
    if let Some(rest) = s.strip_prefix("weekly:") {
        let mut days = [false; 7];
        for p in rest.split(',') {
            let n: usize = p.trim().parse().ok()?;
            if !(1..=7).contains(&n) {
                return None;
            }
            days[n - 1] = true;
        }
        return Some(Rule::Weekly(days));
    }
    if let Some(rest) = s.strip_prefix("custom:") {
        let n: i64 = rest.trim().parse().ok()?;
        return (n >= 1).then_some(Rule::Custom(n));
    }
    None
}

/// 严格 ISO 日期形状（YYYY-MM-DD，补零）：chrono 的 %Y-%m-%d 容忍非补零串，库内 due 只收规范形状
/// （与 [`extract`] 的行尾 @日期 同一口径）
fn is_iso_date(s: &str) -> bool {
    s.len() == 10
        && s.as_bytes()[4] == b'-'
        && s.as_bytes()[7] == b'-'
        && s.bytes().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

/// 严格 HH:MM 形状（提醒时刻，T-153）：两位补零，时 00-23 / 分 00-59（`@9:00` 不收、留在文本里）
fn is_hm(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && (0..5).all(|i| i == 2 || b[i].is_ascii_digit())
        && (b[0] - b'0') * 10 + (b[1] - b'0') <= 23
        && (b[3] - b'0') * 10 + (b[4] - b'0') <= 59
}

/// 下一期到期日（完成时推进用）。基点 = max(due, today)（ISO 字典序即日序）：逾期的从今天起算，
/// 下一期不落回过去（到期过滤）；未逾期（含 due==today 完成）从 due 严格后推。
/// 空规则 / 规则非法 / due 非规范日期 → None（调用方保持原 due）
fn next_due(rule: &str, due: &str, today: &str) -> Option<String> {
    let rule = parse_rule(rule)?;
    if !is_iso_date(due) || !is_iso_date(today) {
        return None;
    }
    let base = if due >= today { due } else { today };
    let d0 = NaiveDate::parse_from_str(base, "%Y-%m-%d").ok()?;
    if let Rule::Custom(n) = rule {
        return d0.checked_add_signed(chrono::Duration::days(n)).map(|d| d.format("%Y-%m-%d").to_string());
    }
    let mut d = d0;
    loop {
        d = d.succ_opt()?;
        let hit = match rule {
            Rule::Daily => true,
            Rule::Weekdays => !matches!(d.weekday(), Weekday::Sat | Weekday::Sun),
            Rule::Weekly(days) => days[d.weekday().num_days_from_monday() as usize],
            Rule::Custom(_) => unreachable!(),
        };
        if hit {
            return Some(d.format("%Y-%m-%d").to_string());
        }
    }
}

fn today_iso() -> String {
    chrono::Local::now().date_naive().format("%Y-%m-%d").to_string()
}

/// md 勾选行的解析结果：行号 / 文本 / 完成态 / 截止 / 重复规则 / 提醒时刻 / 重要 / 紧急 / 完成日。
/// 行尾元数据（T-151/T-152/T-153 落盘契约）：`@yyyy-mm-dd`（截止）、`@daily`/`@weekdays`/
/// `@weekly:1,3`/`@custom:N`（重复）、`@HH:MM`（提醒时刻）、`@重要` / `@紧急`（四象限旗标）、
/// `@done:yyyy-mm-dd`（完成日：勾选写入、取消摘除）；`@doing`（进行中）/`@取消`（已取消）为
/// T-162 项目看板新增标记——任务清单视图不区分（done 列已覆盖）。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TodoLine {
    pub line: i64,
    pub text: String,
    pub done: bool,
    pub due: String,
    pub rule: String,
    pub remind: String,
    pub important: bool,
    pub urgent: bool,
    pub done_at: String,
    /// 进行中（行尾 `@doing`）
    pub doing: bool,
    /// 已取消（行尾 `@取消`，`- [x] @取消`）
    pub cancelled: bool,
}

/// 单行解析：`- [ ] 文本 @2026-12-20 @daily @09:00 @重要 @紧急 @done:2026-12-16`（`*`/`+` 同形）。
/// 行尾 `@` 元数据 token 从右往左逐个剥取，遇到不认识的即停——邮箱 `a@x.com`、随想提及等
/// 原样保留在文本里。
pub(crate) fn parse_line(raw: &str) -> Option<TodoLine> {
    let t = raw.trim_start();
    let rest = t.strip_prefix("- [").or_else(|| t.strip_prefix("* [")).or_else(|| t.strip_prefix("+ ["))?;
    let (mark, text) = rest.split_once(']')?;
    let done = match mark {
        "x" | "X" => true,
        " " => false,
        _ => return None,
    };
    let mut l = TodoLine { text: text.trim().to_string(), done, ..Default::default() };
    if l.text.is_empty() {
        return None;
    }
    loop {
        let Some(sp) = l.text.rfind(' ') else { break };
        let Some(inner) = l.text[sp + 1..].strip_prefix('@') else { break };
        if l.due.is_empty() && is_iso_date(inner) {
            l.due = inner.to_string();
        } else if l.rule.is_empty() && parse_rule(inner).is_some() {
            l.rule = inner.to_string();
        } else if inner == "重要" && !l.important {
            l.important = true;
        } else if inner == "紧急" && !l.urgent {
            l.urgent = true;
        } else if let Some(rest) = inner.strip_prefix("done:") && l.done_at.is_empty() && is_iso_date(rest) {
            l.done_at = rest.to_string();
        } else if l.remind.is_empty() && is_hm(inner) {
            l.remind = inner.to_string();
        } else if inner == "doing" && !l.doing {
            l.doing = true;
        } else if inner == "取消" && !l.cancelled {
            l.cancelled = true;
        } else {
            break;
        }
        l.text.truncate(sp);
    }
    Some(l)
}

/// 从屏蔽非正文后的 markdown 里提取勾选行（[`parse_line`] 逐行）。代码块 / 行内代码已在
/// 屏蔽层替换成空白，不会识别。
pub fn extract(masked: &str) -> Vec<TodoLine> {
    masked
        .lines()
        .enumerate()
        .filter_map(|(i, raw)| parse_line(raw).map(|mut l| (l.line = i as i64, l).1))
        .collect()
}

/// 勾选行组装（写盘方向，[`parse_line`] 的逆）：`- [ ] 文本 @2026-12-20 @daily @09:00 @重要 @紧急 @done:…`
pub(crate) fn todo_line(l: &TodoLine) -> String {
    let mut s = format!("- [{}] {}", if l.done { "x" } else { " " }, l.text);
    if l.doing {
        s.push_str(" @doing");
    }
    if l.cancelled {
        s.push_str(" @取消");
    }
    if !l.due.is_empty() {
        s.push_str(&format!(" @{}", l.due));
    }
    if !l.rule.is_empty() {
        s.push_str(&format!(" @{}", l.rule));
    }
    if !l.remind.is_empty() {
        s.push_str(&format!(" @{}", l.remind));
    }
    if l.important {
        s.push_str(" @重要");
    }
    if l.urgent {
        s.push_str(" @紧急");
    }
    if !l.done_at.is_empty() {
        s.push_str(&format!(" @done:{}", l.done_at));
    }
    s
}

/// 索引器助手：整行重写某笔记的待办（todos 是 md 的投影，删 index.db 可重建，T-151 AC4）。
/// 返回影响行数（删 + 增）：调用方据此在提交后发 todos-changed（T-142 缺陷 A，UI 保鲜事件）
pub fn rewrite_note(conn: &Connection, note_path: &str, items: &[TodoLine]) -> rusqlite::Result<usize> {
    // 在途 agent_status 缓存（T-162）按 (note_path, 文本) 随行重挂：投影整行重写不清掉它
    let mut statuses: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT text, agent_status FROM todos WHERE note_path=?1 AND source='note' AND agent_status != ''")?;
        let rows = stmt.query_map([note_path], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut touched = conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path])?;
    for l in items {
        let agent_status = statuses.iter().position(|(t, _)| *t == l.text).map(|i| statuses.remove(i).1).unwrap_or_default();
        touched += conn.execute(
            "INSERT INTO todos (note_path, line, text, done, source, due, recurrence, remind, important, urgent, done_at, agent_status) \
             VALUES (?1, ?2, ?3, ?4, 'note', ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![note_path, l.line, l.text, l.done as i64, l.due, l.rule, l.remind, l.important as i64, l.urgent as i64, l.done_at, agent_status],

        )?;
    }
    Ok(touched)
}

/// 删除一个笔记（或目录前缀下所有笔记）的全部待办行：源删则任务删（T-142）。应用内删除
/// （trash / permanent，明确意图）随主人清理不变；外部删除（watcher stale / 幽灵对账）
/// 经 index::remove / remove_tree 汇到同一条路；存量悬空行由 V31 迁移一次性收敛。
/// 返回删掉的行数（0 = 该路径没有 note 待办）：调用方据此在提交后发 todos-changed（缺陷 A）
pub fn forget(conn: &Connection, note_path: &str, is_dir: bool) -> rusqlite::Result<usize> {
    if !is_dir {
        return conn.execute("DELETE FROM todos WHERE note_path=?1 AND source='note'", [note_path]);
    }
    let prefix = format!("{note_path}/");
    conn.execute("DELETE FROM todos WHERE source='note' AND substr(note_path, 1, length(?1)) = ?1", [&prefix])
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TodoItem> {
    Ok(TodoItem {
        id: r.get(0)?,
        note_path: r.get(1)?,
        line: r.get(2)?,
        text: r.get(3)?,
        done: r.get::<_, i64>(4)? != 0,
        source: r.get(5)?,
        due: r.get(6)?,
        recurrence: r.get(7)?,
        remind: r.get(8)?,
        important: r.get::<_, i64>(9)? != 0,
        urgent: r.get::<_, i64>(10)? != 0,
        done_at: r.get(11)?,
    })
}

/// 全库待办清单（任务清单模式）：未完成在前、旧者先办；同状态内按录入顺序。
/// 先跑 [`converge`]（存量孤行一次性收敛；幂等、失败不阻塞）
pub fn list(app: &App, root: &str) -> Res<Vec<TodoItem>> {
    let _ = converge(app, root);
    app.db().with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, note_path, line, text, done, source, due, recurrence, remind, important, urgent, done_at FROM todos \
             ORDER BY done ASC, id ASC",
        )?;
        stmt.query_map([], row)?.collect()
    })
}

/// 存量孤行一次性收敛（T-151，list 首访触发）：manual/ai 孤行（仅 SQLite、无 md 落点）补绑
/// 当日日志——`- [ ]` 行物理追加落盘（截止/重复/旗标/完成态编码进行里），行回填 note_path/line
/// 并转 note 行（md 唯一事实源自此成立，删 index.db 重建不丢）。幂等：已绑定行不再命中；
/// 写盘失败不阻塞清单（孤行原样保留，下次 list 重试；写盘与回填之间崩溃会留下重复行，
/// 窗口极窄、手动可清）。ponytail: 收敛挂 list 而非启动钩子——零新增 wiring，各库首访即收敛。
fn converge(app: &App, root: &str) -> Res<()> {
    let orphans: Vec<(i64, String, bool, String, String, bool, bool)> = app.db().with_read(root, |c| {
        let mut stmt = c.prepare(
            "SELECT id, text, done, due, recurrence, important, urgent FROM todos \
             WHERE note_path='' AND text != '' AND (source='manual' OR source='ai') ORDER BY id",
        )?;
        stmt.query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0, r.get(3)?, r.get(4)?, r.get::<_, i64>(5)? != 0, r.get::<_, i64>(6)? != 0))
        })?
        .collect()
    })?;
    if orphans.is_empty() {
        return Ok(());
    }
    let config = app.handle().and_then(|h| crate::settings::load(h).ok()).unwrap_or_default();
    let rel = format!("{}/{}.md", config.journal_folder, today_iso());
    let full = ensure_note_file(app, Path::new(root), &rel)?;
    let mut t = crate::notes::read_text(&full)?;
    if !t.content.is_empty() && !t.content.ends_with('\n') {
        t.content.push('\n');
    }
    let mut at = t.content.lines().count() as i64;
    let mut binds = Vec::with_capacity(orphans.len());
    for (id, text, done, due, rule, imp, urg) in &orphans {
        t.content.push_str(&todo_line(&TodoLine {
            text: text.clone(),
            done: *done,
            due: due.clone(),
            rule: rule.clone(),
            important: *imp,
            urgent: *urg,
            ..Default::default()
        }));
        t.content.push('\n');
        binds.push((*id, at));
        at += 1;
    }
    write_file(app, &full, &t)?;
    // 行回填必须在重索引之前：rewrite_note 只认 source='note'（绑定后的行），先绑才不会被
    // 重扫描当成孤行漏掉
    app.db().with(root, |c| -> rusqlite::Result<()> {
        for (id, line) in &binds {
            c.execute("UPDATE todos SET note_path=?2, line=?3, source='note' WHERE id=?1 AND note_path=''", params![id, rel, line])?;
        }
        Ok(())
    })?;
    crate::index::index_paths(app, root, &[rel])?;
    // 索引耗时可能吃满 1s 自写窗口（T-151 合并门禁实测 1.3s）：尾部续登记盖住 watcher 事件到达
    app.mark_self_write(&full);
    tracing::info!("todo 孤行收敛：{} 行 → 日志落盘", orphans.len());
    Ok(())
}

/// 确保目标笔记文件在盘上：不存在则按笔记创建惯例落 `# 标题` 头（vault::create 同款），
/// 登记自写盘防 watcher 回环。返回全路径。
fn ensure_note_file(app: &App, root_dir: &Path, rel: &str) -> Res<PathBuf> {
    let full = crate::util::safe_join(root_dir, rel)?;
    if !full.exists() {
        let title = crate::index::title_of(rel, "");
        app.mark_self_write(&full);
        crate::notes::write_atomic(&full, &crate::notes::encode(crate::notes::Style::default(), &format!("# {title}\n\n")))?;
    }
    Ok(full)
}

/// 自写盘登记 → 原子写（BOM/CRLF 保真）。防 watcher 回环靠登记（watch.rs is_self_write 同款
/// 判定）；重索引由调用方随后走 [`crate::index::index_paths`]（converge 须先回填行再索引）
fn write_file(app: &App, full: &Path, t: &crate::notes::Text) -> Res<()> {
    app.mark_self_write(full);
    crate::notes::write_atomic(full, &crate::notes::encode(t.style, &t.content))
}

/// 在来源内容里定位任务行：优先按行号（0 起），该行已不是勾选行（外部改动 / 行号陈旧）
/// 时整文件按同文本勾选行兜底。返回 (行下标, 解析结果)；文件里已无该任务 → None。
fn locate(content: &str, line_no: i64, text: &str) -> Option<(usize, TodoLine)> {
    if line_no >= 0 {
        if let Some(raw) = content.lines().nth(line_no as usize) {
            if let Some(mut l) = parse_line(raw) {
                l.line = line_no;
                return Some((line_no as usize, l));
            }
        }
    }
    content.lines().enumerate().find_map(|(i, raw)| {
        parse_line(raw).filter(|l| l.text == text).map(|mut l| (l.line = i as i64, (i, l)).1)
    })
}

/// 就地增删改一行（LF 归一内容，[`crate::notes::Text`] 口径）：Some = 替换，None = 删除
fn splice_line(content: &mut String, idx: usize, line: Option<&str>) {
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

/// 新建任务（T-142 契约 v2 + T-151：任务清单手动 / AI 会话同一条路）→ 物理追加 `- [ ]`
/// 进来源文档并绑定它（重索引后即 note 行，源删则任务删由此自然成立）。`target` 缺省 / 空 =
/// 当日日志（`{journal_folder}/{today}.md`，无则按笔记创建惯例创建）；指定文档 = 绑定该路径
/// （无目录成分落 pages/，缺 .md 后缀补齐，不存在则创建）。返回重索引后清单里的该行。
pub fn create_bound(app: &App, root: &str, text: &str, due: &str, target: Option<&str>, config: &crate::settings::AppSettings) -> Res<TodoItem> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let due = due.trim();
    let root_dir = Path::new(root);
    let rel = match target.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => {
            let mut p = t.replace('\\', "/");
            if !p.to_ascii_lowercase().ends_with(".md") {
                p.push_str(".md");
            }
            if !p.contains('/') {
                p = format!("{}/{p}", config.pages_folder);
            }
            p
        }
        None => format!("{}/{}.md", config.journal_folder, today_iso()),
    };
    let full = ensure_note_file(app, root_dir, &rel)?;
    // 追加任务行（行尾元数据同 [`todo_line`] 口径），按读到的风格写回（BOM/CRLF 保真）
    let mut t = crate::notes::read_text(&full)?;
    let line = todo_line(&TodoLine { text: text.to_string(), due: due.to_string(), ..Default::default() });
    if !t.content.is_empty() && !t.content.ends_with('\n') {
        t.content.push('\n');
    }
    t.content.push_str(&line);
    t.content.push('\n');
    write_file(app, &full, &t)?;
    crate::index::index_paths(app, root, &[rel.clone()])?;
    let found = list(app, root)?
        .into_iter()
        .find(|x| x.source == "note" && x.note_path == rel && x.text == text);
    // 尾部续登记：list 前的索引耗时可能吃满 1s 自写窗口，盖住 watcher 事件到达
    app.mark_self_write(&full);
    found.ok_or_else(|| "任务已写入来源文档但索引未捕获".to_string())
}

/// 勾选切换（T-151：绑定行回写来源 md——翻转勾选标记，完成时按行上的重复规则推进 due，
/// 取消勾选不动 due；未绑定存量行仅改库）。源删则任务删：来源不在盘上（外部删除 / 路径空
/// 或非法）或文件里已无该行 → 删行，不报错（前端即时消失、不打扰）
pub fn set_state(app: &App, root: &str, id: i64, done: bool) -> Res<()> {
    let row: Option<(String, String, i64, String, String, String)> = app.db().with_read(root, |c| {
        c.query_row("SELECT source, note_path, line, text, recurrence, due FROM todos WHERE id=?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })
        .optional()
    })?;
    let Some((source, note_path, line, text, recurrence, due)) = row else {
        return Err("任务不存在".into());
    };
    // 未绑定行（T-151 存量收敛失败兜底）：manual/ai 仅更新落库状态（完成推进 due 同既有语义）；
    // 空路径 note 行（陈旧/损坏）源必失 → 删行
    if note_path.is_empty() {
        if source == SOURCE_AI || source == SOURCE_MANUAL {
            let next = if done { next_due(&recurrence, &due, &today_iso()).unwrap_or_else(|| due.clone()) } else { due };
            return app
                .db()
                .with(root, |c| c.execute("UPDATE todos SET done=?2, due=?3 WHERE id=?1", params![id, done as i64, next]))
                .map(|_| ());
        }
        return app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1 AND source='note'", [id])).map(|_| ());
    }
    // 绑定行：回写来源 md（翻转 + 完成推进）。safe_join 过非法形状（绝对路径 / .. 逃逸 /
    // 点开头条），不在盘上 → 源删则任务删，删行不报错
    let Some(full) = crate::util::safe_join(Path::new(root), &note_path).ok().filter(|p| p.is_file()) else {
        return app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1", [id])).map(|_| ());
    };
    let mut t = crate::notes::read_text(&full)?;
    let Some((idx, l)) = locate(&t.content, line, &text) else {
        return app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1", [id])).map(|_| ());
    };
    // 完成时推进下一期（以 md 行上的规则/截止为准）；取消勾选不动 due。
    // T-152：完成即记完成日（行尾 @done:yyyy-mm-dd），取消勾选摘除；
    // T-162：勾选/勾回统一走 apply_task_state（勾回未完成 = 清 @doing/@取消 回 todo）
    let mut nl = l.clone();
    apply_task_state(&mut nl, if done { "done" } else { "todo" });
    nl.due = if done { next_due(&l.rule, &l.due, &today_iso()).unwrap_or_else(|| l.due.clone()) } else { l.due.clone() };
    if done {
        nl.done_at = today_iso();
    }
    splice_line(&mut t.content, idx, Some(&todo_line(&nl)));
    write_file(app, &full, &t)?;
    crate::index::index_paths(app, root, &[note_path])?;
    // 索引耗时可能吃满 1s 自写窗口（T-151 合并门禁实测 1.3s）：尾部续登记盖住 watcher 事件到达
    app.mark_self_write(&full);
    Ok(())
}

/// 编辑任务（T-130③ 字段 / T-151 落盘：改文本 / 到期 / 重复 / 提醒时刻 / 四象限旗标）。绑定行
/// 整行回写来源 md 再重索引（完成态与完成日保留行上的）；未绑定存量行仅改库。recurrence /
/// remind 语法校验：未知串拒收（防止静默死规则，写前校验不落盘）
pub fn edit(app: &App, root: &str, id: i64, text: &str, due: &str, recurrence: &str, remind: &str, important: bool, urgent: bool) -> Res<()> {
    let text = text.trim();
    if text.is_empty() {
        return Err("任务内容不能为空".into());
    }
    let due = due.trim();
    let recurrence = recurrence.trim();
    if !recurrence.is_empty() && parse_rule(recurrence).is_none() {
        return Err(format!("重复规则不合法：{recurrence}"));
    }
    let remind = remind.trim();
    if !remind.is_empty() && !is_hm(remind) {
        return Err(format!("提醒时刻不合法：{remind}（两位 HH:MM）"));
    }
    let row: Option<(String, i64, String)> = app.db().with_read(root, |c| {
        c.query_row("SELECT note_path, line, text FROM todos WHERE id=?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
    })?;
    let Some((note_path, line, old_text)) = row else {
        return Err("任务不存在".into());
    };
    if note_path.is_empty() {
        // 未绑定行（存量收敛失败兜底）：仅改库（既有语义）
        let n = app.db().with(root, |c| {
            c.execute(
                "UPDATE todos SET text=?2, due=?3, recurrence=?4, remind=?5, important=?6, urgent=?7 \
                 WHERE id=?1 AND (source='ai' OR source='manual')",
                params![id, text, due, recurrence, remind, important as i64, urgent as i64],
            )
        })?;
        if n == 0 {
            return Err("任务不存在或不可编辑".into());
        }
        return Ok(());
    }
    // 绑定行：整行回写来源 md，重索引后清单跟上
    let full = crate::util::safe_join(Path::new(root), &note_path)?;
    let mut t = crate::notes::read_text(&full)?;
    let Some((idx, l)) = locate(&t.content, line, &old_text) else {
        return Err("这篇笔记的勾选行已被改动，请在笔记里直接编辑".into());
    };
    let mut nl = l.clone();
    nl.text = text.to_string();
    nl.due = due.to_string();
    nl.rule = recurrence.to_string();
    nl.remind = remind.to_string();
    nl.important = important;
    nl.urgent = urgent;
    splice_line(&mut t.content, idx, Some(&todo_line(&nl)));
    write_file(app, &full, &t)?;
    crate::index::index_paths(app, root, &[note_path])?;
    // 索引耗时可能吃满 1s 自写窗口（T-151 合并门禁实测 1.3s）：尾部续登记盖住 watcher 事件到达
    app.mark_self_write(&full);
    Ok(())
}

/// 删除任务（任务清单行内操作）。绑定行 = 从来源 md 删行（重索引后清单同步消失）；来源不在
/// 盘上或文件里已无该行 → 直接删行（源删则任务删）；未绑定存量行仅删库
pub fn delete(app: &App, root: &str, id: i64) -> Res<()> {
    let row: Option<(String, i64, String)> = app.db().with_read(root, |c| {
        c.query_row("SELECT note_path, line, text FROM todos WHERE id=?1", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
    })?;
    let Some((note_path, line, text)) = row else {
        return Err("任务不存在".into());
    };
    if note_path.is_empty() {
        let n = app.db()
            .with(root, |c| c.execute("DELETE FROM todos WHERE id=?1 AND (source='ai' OR source='manual')", [id]))?;
        if n == 0 {
            return Err("任务不存在或不来自独立录入".into());
        }
        return Ok(());
    }
    let Some(full) = crate::util::safe_join(Path::new(root), &note_path).ok().filter(|p| p.is_file()) else {
        return app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1", [id])).map(|_| ());
    };
    let mut t = crate::notes::read_text(&full)?;
    let Some((idx, _)) = locate(&t.content, line, &text) else {
        return app.db().with(root, |c| c.execute("DELETE FROM todos WHERE id=?1", [id])).map(|_| ());
    };
    splice_line(&mut t.content, idx, None);
    write_file(app, &full, &t)?;
    crate::index::index_paths(app, root, &[note_path])?;
    // 索引耗时可能吃满 1s 自写窗口（T-151 合并门禁实测 1.3s）：尾部续登记盖住 watcher 事件到达
    app.mark_self_write(&full);
    Ok(())
}

#[tauri::command]
pub async fn todo_list(handle: tauri::AppHandle, root: String) -> Result<Vec<TodoItem>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| list(app, &root)).await
}

#[tauri::command]
pub async fn todo_create(handle: tauri::AppHandle, root: String, text: String, due: String, note_path: Option<String>) -> Result<TodoItem, String> {
    state::authorize_root(&handle, &root)?;
    let config = crate::settings::load(&handle).unwrap_or_default();
    // T-151：任务清单新建与 AI 会话创建同一条路——一律绑定来源文档落盘 md（缺省当日日志）
    state::blocking(handle, move |app| create_bound(app, &root, &text, &due, note_path.as_deref(), &config)).await
}

#[tauri::command]
pub async fn todo_set_state(handle: tauri::AppHandle, root: String, id: i64, done: bool) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| set_state(app, &root, id, done)).await
}

#[tauri::command]
pub async fn todo_delete(handle: tauri::AppHandle, root: String, id: i64) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| delete(app, &root, id)).await
}

#[tauri::command]
pub async fn todo_edit(
    handle: tauri::AppHandle,
    root: String,
    id: i64,
    text: String,
    due: String,
    recurrence: String,
    remind: String,
    important: bool,
    urgent: bool,
) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| edit(app, &root, id, &text, &due, &recurrence, &remind, important, urgent)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_checkboxes_with_metadata_and_boundaries() {
        // extract 吃的是 mask_non_prose 之后的正文（代码块屏蔽见下一个用例）
        let items = extract("- [ ] 甲任务\n* [x] 乙任务\n+ [ ] 丙任务\n普通列表 - 不是任务\n- [ ]\n- [ ] 带截止 @2026-12-09\n正文 - [ ] 不在行首不算\n- [ ]  邮箱里 a@2026.com 不误剥\n- [X] 大写也完成\n");
        assert_eq!(items.len(), 6, "空文本行不收、非行首不收：{items:?}");
        assert_eq!(items[0].text, "甲任务");
        assert!(!items[0].done);
        assert!(items[1].done, "x 标记 = 完成");
        assert_eq!(
            items[3],
            TodoLine { line: 5, text: "带截止".into(), done: false, due: "2026-12-09".into(), ..Default::default() },
            "行尾 @日期 剥成截止"
        );
        assert!(items.iter().any(|l| l.text.contains("a@2026.com")), "邮箱误剥保护：{items:?}");
        assert!(items[5].done, "大写 X 也算完成");
    }

    /// T-151 落盘契约：行尾元数据（截止 / 重复 / 四象旗标）剥取与组装互逆；未知 @token 即停
    #[test]
    fn line_metadata_roundtrip() {
        let l = &extract("- [ ] 写周报 @2026-12-20 @daily @重要 @紧急")[0];
        assert_eq!((l.text.as_str(), l.due.as_str(), l.rule.as_str(), l.important, l.urgent), ("写周报", "2026-12-20", "daily", true, true));
        // 顺序无关
        let l = &extract("- [ ] 换序 @紧急 @weekly:1,3 @2026-12-21")[0];
        assert_eq!((l.text.as_str(), l.due.as_str(), l.rule.as_str(), l.urgent, l.important), ("换序", "2026-12-21", "weekly:1,3", true, false));
        // 尾部 @日期 照常剥出（既有行尾约定，同旧 extract 的 rfind 口径）；未知 @token 挡住
        // 更左侧的剥取（提及保留在文本里，邮箱 a@x.com 同理不误剥）
        let l = &extract("- [ ] 提及 @某人 @2026-12-21")[0];
        assert_eq!((l.text.as_str(), l.due.as_str()), ("提及 @某人", "2026-12-21"), "未知 token 挡住更左侧剥取");
        let l = &extract("- [ ] 邮箱 a@2026.com")[0];
        assert_eq!(l.text, "邮箱 a@2026.com", "无空格 @ 不算元数据 token");
        // 组装是解析的逆
        assert_eq!(
            todo_line(&TodoLine { text: "买牛奶".into(), due: "2026-12-20".into(), rule: "daily".into(), important: true, ..Default::default() }),
            "- [ ] 买牛奶 @2026-12-20 @daily @重要"
        );
        assert_eq!(todo_line(&TodoLine { text: "办结".into(), done: true, urgent: true, ..Default::default() }), "- [x] 办结 @紧急");
    }

    /// T-152/T-153 行语法：`@done:yyyy-mm-dd` 完成日与 `@HH:MM` 提醒时刻的剥取（乱序同口径）；
    /// 非法形状（@9:00 非两位、@25:00 越界、@done:非日期）不收、留在文本里
    #[test]
    fn todo_done_and_remind_metadata() {
        let l = &extract("- [ ] 交周报 @2026-12-20 @09:30")[0];
        assert_eq!((l.text.as_str(), l.due.as_str(), l.remind.as_str()), ("交周报", "2026-12-20", "09:30"));
        let l = &extract("- [x] 结了 @done:2026-12-15 @紧急")[0];
        assert_eq!((l.text.as_str(), l.done_at.as_str(), l.urgent), ("结了", "2026-12-15", true));
        let l = &extract("- [ ] 换序 @done:2026-12-15 @12:00 @重要")[0];
        assert_eq!((l.done_at.as_str(), l.remind.as_str(), l.important), ("2026-12-15", "12:00", true));
        // 非法形状不收：留在文本里（与邮箱/提及保护同一机制）
        let l = &extract("- [ ] 脏词 @9:00 @25:00 @done:明天")[0];
        assert_eq!((l.remind.as_str(), l.done_at.as_str()), ("", ""));
        assert!(l.text.contains("@9:00"), "非两位时刻留在文本：{}", l.text);
        assert!(l.text.contains("@done:明天"), "非日期完成标记留在文本：{}", l.text);
    }

    #[test]
    fn extraction_masks_code_via_indexer_path() {
        // 与索引器同一入口：mask_non_prose 后代码里的勾选行不可见
        let masked = crate::index::mask_non_prose("正文\n```\n- [ ] 代码内任务\n```\n\n- [ ] 真任务\n");
        let items = extract(&masked);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "真任务");
    }

    fn seed_full(
        app: &App,
        root: &str,
        source: &str,
        text: &str,
        due: &str,
        rule: &str,
        imp: bool,
        urg: bool,
        note_path: &str,
        line: i64,
    ) -> i64 {
        app.db()
            .with(root, |c| -> rusqlite::Result<i64> {
                c.execute(
                    "INSERT INTO todos (note_path, line, text, done, source, due, recurrence, important, urgent) \
                     VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8)",
                    params![note_path, line, text, source, due, rule, imp as i64, urg as i64],
                )?;
                Ok(c.last_insert_rowid())
            })
            .unwrap()
    }

    fn seed(app: &App, root: &str, note_path: &str, line: i64, source: &str) -> i64 {
        seed_full(app, root, source, "任务", "", "", false, false, note_path, line)
    }

    fn journal_rel() -> String {
        format!("journal/{}.md", today_iso())
    }

    /// T-142 契约 v2 + T-151 AC1：新建（任务清单手动 / AI 会话同一条路）物理追加 `- [ ]`
    /// 进当日日志并绑定（note 行）；指定文档绑定指定文档（裸标题落 pages/、缺 .md 补齐、
    /// 不存在则按笔记创建惯例创建）；默认行不带重复/旗标元数据
    #[test]
    fn create_lands_journal_line_and_binds() {
        let dir = crate::util::test_dir("todo-t151-create");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();

        // 默认：当日日志文件出现 `- [ ]` 行，任务绑定该日志
        let t = create_bound(&app, &root, "买牛奶", "2026-12-20", None, &config).unwrap();
        let journal = journal_rel();
        let content = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(content.contains("- [ ] 买牛奶 @2026-12-20"), "日志有任务行：{content}");
        assert_eq!((t.source.as_str(), t.note_path.as_str()), ("note", journal.as_str()), "任务绑定当日日志");
        assert_eq!(t.due, "2026-12-20", "@日期 剥成截止");
        assert_eq!((t.recurrence.as_str(), t.important, t.urgent), ("", false, false), "默认：不重复 / 不标旗");

        // 再建一条（日志已在）：追加不重建
        let t2 = create_bound(&app, &root, "写周报", "", None, &config).unwrap();
        assert_eq!(t2.note_path, journal, "第二条同样落当日日志");
        let content = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(content.contains("- [ ] 买牛奶") && content.contains("- [ ] 写周报"), "两条都在日志里：{content}");

        // 指定文档：存在即追加绑定
        std::fs::create_dir_all(dir.join("项目")).unwrap();
        std::fs::write(dir.join("项目/计划.md"), "# 计划\n\n").unwrap();
        let t3 = create_bound(&app, &root, "评审", "", Some("项目/计划.md"), &config).unwrap();
        assert_eq!(t3.note_path, "项目/计划.md", "绑定指定文档");
        assert!(std::fs::read_to_string(dir.join("项目/计划.md")).unwrap().contains("- [ ] 评审"));

        // 指定文档不存在：裸标题落 pages/，带目录路径原样落（均按笔记创建惯例补 `# 标题` 头）
        let t4 = create_bound(&app, &root, "新文档任务", "", Some("会议纪要"), &config).unwrap();
        assert_eq!(t4.note_path, "pages/会议纪要.md", "裸标题落 pages/");
        assert!(dir.join("pages/会议纪要.md").exists(), "不存在则创建");
        let t5 = create_bound(&app, &root, "带路径任务", "", Some("notes/子/目标"), &config).unwrap();
        assert_eq!(t5.note_path, "notes/子/目标.md", "带目录路径原样落");
        assert!(dir.join("notes/子/目标.md").exists());

        // 空 text 拒收
        assert!(create_bound(&app, &root, "  ", "", None, &config).is_err());
    }

    /// T-151 AC2/AC3：编辑（文本/到期/重复/四象限）与勾选完成都回写来源 md 行（杜绝仅改
    /// SQLite）；完成按行上重复规则推进 due（远期 due 使推进与时钟无关）；取消勾选不动 due
    #[test]
    fn edit_and_toggle_rewrite_journal_line() {
        let dir = crate::util::test_dir("todo-t151-rewrite");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();
        let journal = journal_rel();
        let line_of = || {
            std::fs::read_to_string(dir.join(&journal))
                .unwrap()
                .lines()
                .find(|l| l.contains("牛奶"))
                .unwrap()
                .to_string()
        };

        let t = create_bound(&app, &root, "买牛奶", "2026-12-20", None, &config).unwrap();
        assert_eq!(line_of(), "- [ ] 买牛奶 @2026-12-20");

        // AC2：编辑四字段 → md 行同步（含旗标编码）
        edit(&app, &root, t.id, "订牛奶", "2999-12-25", "daily", "", true, false).unwrap();
        assert_eq!(line_of(), "- [ ] 订牛奶 @2999-12-25 @daily @重要", "编辑回写 md 行");
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        assert_eq!(
            (row.text.as_str(), row.due.as_str(), row.recurrence.as_str(), row.important, row.urgent),
            ("订牛奶", "2999-12-25", "daily", true, false)
        );

        // AC3：勾选完成 → md 行翻转 + 推进 due 落行（T-152：并记完成日 @done:今天）
        set_state(&app, &root, t.id, true).unwrap();
        assert_eq!(line_of(), format!("- [x] 订牛奶 @2999-12-26 @daily @重要 @done:{}", today_iso()), "完成翻转 + 推进 due + 记完成日");
        let row = list(&app, &root).unwrap().into_iter().find(|x| x.id == t.id).unwrap();
        assert!(row.done && row.due == "2999-12-26");

        // 取消勾选：行翻回未完成，due 不动（AC3 推进后的 2999-12-26），完成标记摘除
        set_state(&app, &root, t.id, false).unwrap();
        assert_eq!(line_of(), "- [ ] 订牛奶 @2999-12-26 @daily @重要");
    }

    /// T-152/T-153 回写链：提醒时刻随编辑写回行尾（@HH:MM）；勾选完成 = [x] + @done:今天
    /// （取消勾选摘除完成标记）；非法提醒时刻写前拒收不落盘
    #[test]
    fn todo_done_marker_and_remind_rewrite() {
        let dir = crate::util::test_dir("todo-t152-done");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();
        let journal = journal_rel();
        let line_of = || {
            std::fs::read_to_string(dir.join(&journal))
                .unwrap()
                .lines()
                .find(|l| l.contains("交周报"))
                .unwrap()
                .to_string()
        };

        let t = create_bound(&app, &root, "交周报", "2026-12-20", None, &config).unwrap();
        edit(&app, &root, t.id, "交周报", "2026-12-20", "", "09:30", false, false).unwrap();
        assert_eq!(line_of(), "- [ ] 交周报 @2026-12-20 @09:30", "提醒时刻写回行");

        set_state(&app, &root, t.id, true).unwrap();
        assert_eq!(line_of(), format!("- [x] 交周报 @2026-12-20 @09:30 @done:{}", today_iso()), "完成即记完成日");
        set_state(&app, &root, t.id, false).unwrap();
        assert_eq!(line_of(), "- [ ] 交周报 @2026-12-20 @09:30", "取消勾选摘除完成标记");

        let before = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(edit(&app, &root, t.id, "交周报", "2026-12-20", "", "9:00", false, false).is_err(), "非两位时刻拒收");
        assert_eq!(std::fs::read_to_string(dir.join(&journal)).unwrap(), before, "拒收不落盘");
    }

    /// T-151：删除绑定任务 = 从来源 md 删行（重索引后清单同步消失）
    #[test]
    fn delete_removes_journal_line() {
        let dir = crate::util::test_dir("todo-t151-delete");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();
        let t = create_bound(&app, &root, "删我", "", None, &config).unwrap();
        delete(&app, &root, t.id).unwrap();
        let content = std::fs::read_to_string(dir.join(journal_rel())).unwrap();
        assert!(!content.contains("删我"), "来源 md 行已删：{content}");
        assert!(!list(&app, &root).unwrap().iter().any(|x| x.id == t.id));
        assert!(delete(&app, &root, 999_999).is_err(), "不存在的 id 报错");
    }

    /// T-151 AC4（硬规则 9.2 验收）：md 唯一事实源——清掉 todos 行（等效删 index.db 重建）
    /// 后从 md 重扫描，任务零丢失：文本 / 完成态 / 截止 / 重复 / 四象旗标全部还原
    #[test]
    fn rebuild_from_md_loses_nothing() {
        let dir = crate::util::test_dir("todo-t151-rebuild");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();

        let t1 = create_bound(&app, &root, "买牛奶", "2026-12-20", None, &config).unwrap();
        edit(&app, &root, t1.id, "买牛奶", "2026-12-20", "daily", "07:30", true, false).unwrap();
        let t2 = create_bound(&app, &root, "写周报", "", None, &config).unwrap();
        set_state(&app, &root, t2.id, true).unwrap();

        // 等效删库重建：todos 行全清 → 只凭 md 重扫描
        app.db().with(&root, |c| c.execute("DELETE FROM todos", [])).unwrap();
        let journal = journal_rel();
        crate::index::index_paths(&app, &root, &[journal.clone()]).unwrap();
        let rows = list(&app, &root).unwrap();
        assert_eq!(rows.len(), 2, "任务零丢失：{rows:?}");
        let m = |text: &str| rows.iter().find(|r| r.text == text).unwrap();
        let m1 = m("买牛奶");
        assert_eq!(
            (m1.done, m1.due.as_str(), m1.recurrence.as_str(), m1.remind.as_str(), m1.important, m1.urgent, m1.source.as_str(), m1.note_path.as_str()),
            (false, "2026-12-20", "daily", "07:30", true, false, "note", journal.as_str())
        );
        assert!(m("写周报").done, "完成态从 md 行还原");
    }

    /// T-151 AC5：存量 manual/ai 孤行（仅 SQLite）一次性收敛——补绑当日日志落盘（截止/重复/
    /// 旗标/完成态编码进行里），行转 note 并回填行号；list 幂等，不重复追加
    #[test]
    fn orphan_rows_converge_into_journal() {
        let dir = crate::util::test_dir("todo-t151-converge");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        seed_full(&app, &root, "manual", "孤行甲", "2026-12-20", "daily", true, false, "", -1);
        seed_full(&app, &root, "ai", "孤行乙", "", "", false, true, "", -1);
        let done = seed_full(&app, &root, "ai", "已办孤行", "", "", false, false, "", -1);
        app.db().with(&root, |c| c.execute("UPDATE todos SET done=1 WHERE id=?1", [done])).unwrap();

        let rows = list(&app, &root).unwrap(); // list 触发收敛
        let journal = journal_rel();
        let content = std::fs::read_to_string(dir.join(&journal)).unwrap();
        assert!(content.contains("- [ ] 孤行甲 @2026-12-20 @daily @重要"), "孤行落盘带元数据：{content}");
        assert!(content.contains("- [ ] 孤行乙 @紧急"), "旗标编码：{content}");
        assert!(content.contains("- [x] 已办孤行"), "完成态保留：{content}");
        let m = |text: &str| rows.iter().find(|r| r.text == text).unwrap();
        assert_eq!((m("孤行甲").source.as_str(), m("孤行甲").note_path.as_str()), ("note", journal.as_str()), "行转 note 并绑定日志");
        assert!(m("孤行乙").line >= 0, "行号回填");

        // 幂等：再 list 不追加
        let again = list(&app, &root).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(&journal)).unwrap(), content, "收敛幂等");
        assert_eq!(again.len(), rows.len());
    }

    /// T-151 AC6：防 watcher 回环——每条落盘通道（建/改/勾/删）写前登记自写盘，
    /// 监听器据此压制（watch.rs is_self_write 同款判定；登记 1s 窗口内断言）
    #[test]
    fn every_write_path_registers_self_write() {
        let dir = crate::util::test_dir("todo-t151-self-write");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();
        // 与落盘链路同口径取路径（safe_join 组件归一；Path 哈希按原始字节，分隔符不同查不到）
        let full = crate::util::safe_join(&dir, &journal_rel()).unwrap();

        // 预热索引库（迁移建库 >1s 会吃掉 1s 自写窗口）：窗口断言只应在写路径本身上（毫秒级）
        let _ = list(&app, &root);
        let t = create_bound(&app, &root, "回环探针", "", None, &config).unwrap();
        assert!(app.is_self_write(&full), "新建落盘登记");
        edit(&app, &root, t.id, "回环探针二", "", "", "", false, false).unwrap();
        assert!(app.is_self_write(&full), "编辑落盘登记");
        set_state(&app, &root, t.id, true).unwrap();
        assert!(app.is_self_write(&full), "勾选落盘登记");
        delete(&app, &root, t.id).unwrap();
        assert!(app.is_self_write(&full), "删除落盘登记");
    }

    /// T-142 回归（源删则任务删）：来源不在盘上（外部删除 / 空路径 / 非法路径）set_state 删行
    /// 且 Ok（前端即时消失、不打扰）；在盘的绑定行由后端翻转 md（T-151 统一回写，不再拒绝）
    #[test]
    fn source_missing_deletes_row() {
        let dir = crate::util::test_dir("todo-t151-source-gone");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();

        // 外部删除：盘上无文件 → 勾选即删行
        let gone = seed(&app, &root, "没了.md", 1, "note");
        set_state(&app, &root, gone, true).unwrap();
        assert!(!list(&app, &root).unwrap().iter().any(|t| t.id == gone), "源删则任务删");

        // 空路径 note 行（陈旧/损坏）删行；非法路径（.. 逃逸）删行
        let stale = seed(&app, &root, "", 0, "note");
        set_state(&app, &root, stale, false).unwrap();
        let bad = seed(&app, &root, "../逃逸.md", 2, "note");
        set_state(&app, &root, bad, true).unwrap();
        let rows = list(&app, &root).unwrap();
        assert!(!rows.iter().any(|t| t.id == stale || t.id == bad), "空/非法路径删行");

        // 来源在盘上的绑定行：勾选翻转 md 行（T-151 起统一回写，不再拒绝）
        std::fs::write(dir.join("活着.md"), "# 活着\n\n- [ ] 现存任务\n").unwrap();
        let live = seed(&app, &root, "活着.md", 2, "note");
        set_state(&app, &root, live, true).unwrap();
        let content = std::fs::read_to_string(dir.join("活着.md")).unwrap();
        assert!(content.contains("- [x] 现存任务"), "在盘来源行翻转：{content}");
    }

    /// 未绑定存量行（收敛失败兜底通道）的既有语义：仅改库（完成按规则推进 due），
    /// 随后的收敛保留完成态落盘
    #[test]
    fn unbound_fallback_updates_db_and_converges_state() {
        let dir = crate::util::test_dir("todo-t151-fallback");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let t = seed_full(&app, &root, "manual", "每日站会", "2020-01-01", "daily", false, false, "", -1);

        // 未绑定：edit 仅改库（规则校验同口径），set_state 完成推进 due（不落任何 md）
        edit(&app, &root, t, "每日站会", "2020-01-01", "daily", "", false, false).unwrap();
        set_state(&app, &root, t, true).unwrap();
        let today = today_iso();
        let (done, due, note_path): (i64, String, String) = app
            .db()
            .with_read(&root, |c| {
                c.query_row("SELECT done, due, note_path FROM todos WHERE id=?1", [t], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
            })
            .unwrap();
        let expected = next_due("daily", "2020-01-01", &today).unwrap();
        assert_eq!((done, due.as_str(), note_path.as_str()), (1, expected.as_str(), ""), "未绑定行仅改库且推进 due");

        // 收敛：完成态保留着落 md
        let rows = list(&app, &root).unwrap();
        let content = std::fs::read_to_string(dir.join(journal_rel())).unwrap();
        assert!(content.contains("- [x] 每日站会"), "完成态随收敛落盘：{content}");
        assert!(rows.iter().any(|r| r.done && r.note_path == journal_rel()), "清单里完成态在");
    }

    /// T-130③/T-151 编辑路由与校验：绑定行编辑回写 md（未知规则拒收，写前校验不落盘）；
    /// 未绑定行仅改库（不动 md）；空文本 / 不存在的 id 拒收
    #[test]
    fn edit_routing_and_validation() {
        let dir = crate::util::test_dir("todo-t151-edit-routing");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let config = crate::settings::AppSettings::default();

        // 绑定行：未知规则 / 空文本 / 不存在的 id 拒收，且 md 原样（写前校验）
        let t = create_bound(&app, &root, "校验探针", "", None, &config).unwrap();
        let before = std::fs::read_to_string(dir.join(journal_rel())).unwrap();
        let err = edit(&app, &root, t.id, "试图改", "", "everyday", "", false, false).unwrap_err();
        assert!(err.contains("重复规则不合法"), "未知规则拒收：{err}");
        assert!(edit(&app, &root, t.id, "   ", "", "", "", false, false).is_err(), "空文本拒收");
        assert!(edit(&app, &root, 999_999, "x", "", "", "", false, false).is_err(), "不存在的 id");
        assert_eq!(std::fs::read_to_string(dir.join(journal_rel())).unwrap(), before, "拒收不落盘");

        // 未绑定 manual：edit 仅改库（不动 md）
        let manual = seed(&app, &root, "", -1, "manual");
        edit(&app, &root, manual, "改过的任务", "2026-12-25", "custom:2", "", false, true).unwrap();
        let row: (String, String, String, i64, i64) = app
            .db()
            .with_read(&root, |c| {
                c.query_row("SELECT text, due, recurrence, important, urgent FROM todos WHERE id=?1", [manual], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
            })
            .unwrap();
        assert_eq!(row, ("改过的任务".into(), "2026-12-25".into(), "custom:2".into(), 0, 1), "未绑定行仅改库");
        assert_eq!(std::fs::read_to_string(dir.join(journal_rel())).unwrap(), before, "未绑定编辑不落 md");
    }

    /// W4Fix5 回归（UIUX R3-4）：编辑器增量保存（notes::save → index::index_paths → upsert →
    /// rewrite_note，与全量扫描同一提取函数）含 `- [ ]` 的笔记后，todos 必须有 source='note' 行；
    /// 首建（INSERT）与再存（UPDATE）两个分支都要落库
    #[test]
    fn incremental_save_lands_note_todos() {
        let dir = crate::util::test_dir("todo-incremental-save");
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        let save = |content: &str| crate::notes::save(&app, &root, "笔记.md", content, None, None).unwrap();
        save("# 笔记\n\n- [ ] 买牛奶 @2026-12-20\n- [x] 已办\n");
        let rows = list(&app, &root).unwrap();
        assert_eq!(rows.len(), 2, "首次保存（INSERT 分支）勾选行落库：{rows:?}");
        assert!(rows.iter().any(|t| t.source == "note" && t.note_path == "笔记.md" && t.text == "买牛奶" && t.due == "2026-12-20" && !t.done));
        assert!(rows.iter().any(|t| t.done));

        save("# 笔记\n\n- [ ] 买牛奶 @2026-12-20\n- [x] 已办\n- [ ] 新增任务\n");
        let rows = list(&app, &root).unwrap();
        assert_eq!(rows.len(), 3, "再存（UPDATE 分支）整行重写：{rows:?}");
        assert!(rows.iter().any(|t| t.text == "新增任务"), "增量补进的勾选行在清单");
    }

    /// T-130③ 重复推进纯规则 + 到期过滤：逾期 due 一律从 today 之后的下一个匹配日推
    /// （不落回过去）；未逾期从 due 严格后推；空/非法规则与非法日期 = None
    #[test]
    fn next_due_rules_filter_past_due() {
        // 到期过滤：逾期任务的下一期不落回过去（2026-12-16 = 周三）
        assert_eq!(next_due("daily", "2020-01-01", "2026-12-16"), Some("2026-12-17".into()));
        // 未逾期：从 due 严格后推；due == today 完成 → 明天
        assert_eq!(next_due("daily", "2026-12-20", "2026-12-16"), Some("2026-12-21".into()));
        assert_eq!(next_due("daily", "2026-12-16", "2026-12-16"), Some("2026-12-17".into()));
        // 工作日：周五完成 → 跳过周末到下周一
        assert_eq!(next_due("weekdays", "2026-12-18", "2026-12-16"), Some("2026-12-21".into()));
        // 每周选星期（周一/周三）：周三完成 → 下一个命中是下周一；仅周三 → 下周三
        assert_eq!(next_due("weekly:1,3", "2026-12-16", "2026-12-16"), Some("2026-12-21".into()));
        assert_eq!(next_due("weekly:3", "2026-12-16", "2026-12-16"), Some("2026-12-23".into()));
        // 自定义间隔 N 天（同样从 max(due, today) 起）
        assert_eq!(next_due("custom:3", "2026-12-16", "2026-12-16"), Some("2026-12-19".into()));
        assert_eq!(next_due("custom:3", "2020-01-01", "2026-12-16"), Some("2026-12-19".into()));
        // 空规则 / 非法规则 / 非法日期
        assert_eq!(next_due("", "2026-12-16", "2026-12-16"), None);
        assert_eq!(next_due("nonsense", "2026-12-16", "2026-12-16"), None);
        assert_eq!(next_due("weekly:0", "2026-12-16", "2026-12-16"), None, "星期越界");
        assert_eq!(next_due("weekly:", "2026-12-16", "2026-12-16"), None, "空星期集");
        assert_eq!(next_due("custom:0", "2026-12-16", "2026-12-16"), None, "间隔须 ≥1");
        assert_eq!(next_due("daily", "2026-1-1", "2026-12-16"), None, "非 ISO 形状");
    }
}
