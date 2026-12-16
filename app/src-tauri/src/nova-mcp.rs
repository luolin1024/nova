//! nova-mcp —— Nova Knowledge MCP Server（任务书第九部分 M1 裁剪；架构决策见
//! `docs/architecture/target-architecture.md` §MCP Server）。
//!
//! stdio MCP server：桌面端不运行时，Claude Code 等 MCP 客户端经本进程访问一个知识库。
//! 复用 app_lib 的 db / search / projects / notes / index / ai——这些核心函数不依赖 Tauri
//! 运行时（`App::new_strict()` 未附加句柄即单元测试形态，事件静默丢弃），本 bin 全程不碰
//! Tauri API。协议面用官方 rmcp SDK（2026-12-06 实测 crates.io 可达、可编译、真连握手通过；
//! 手写 stdio 帧方案弃用）。
//!
//! 权限：默认只读（[`db::Db::new_strict`]：写被拒、读不经写引导——不建目录、不迁移、不备份）；
//! `--allow-write` 才暴露 save_knowledge / create_knowledge（写经 `notes::save` 的既有路径：
//! 冲突检测 → 覆盖前快照 → write_atomic → 同步索引），并在启动时做一次全量同步索引。
//! 日志：tracing 落 `$NOVA_HOME/logs/`（工具名 / 参数摘要 / 耗时 / 结果大小，零正文零查询词）。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use app_lib::index;
use app_lib::projects;
use app_lib::search;
use app_lib::state::App;
use app_lib::util::{stem_of, Res};
use app_lib::versions;
use app_lib::{ai, db, logging, notes};

use rmcp::model::{
    CallToolRequestParams, CallToolResult, ContentBlock, ErrorCode, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer, ServiceExt};
use rmcp::transport::stdio;
use rmcp::{ErrorData as McpError, ServerHandler};
use serde_json::{json, Value};

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// 单工具返回条数的上限钳制（防 token 爆炸）
const MAX_LIMIT: usize = 50;
const DEFAULT_LIMIT: usize = 20;
/// 混合检索默认带回的切片数（与桌面端 DEFAULT_HITS 同口径）
const DEFAULT_CHUNKS: usize = 8;
/// 项目上下文带的活动条数
const ACTIVITY_LIMIT: usize = 20;

const USAGE: &str = r#"用法：nova-mcp --vault <知识库路径> [选项]

选项：
  --vault <路径>   必填。要服务的知识库根目录
  --readonly       只读模式（默认行为，可显式声明）
  --allow-write    额外暴露 save_knowledge / create_knowledge 写类工具；
                   启动时会做一次全量同步索引（缺 .nova 索引库时自动建立）
  -h, --help       显示本帮助

环境变量：
  NOVA_HOME        Nova 配置目录（settings.json / models / logs）。
                   不设则 list_knowledge_bases 与向量检索不可用（全文检索照常）。

Claude Code 注册示例：
  claude mcp add nova -- D:\path\to\nova-mcp.exe --vault D:\Notes
"#;

struct Args {
    vault: PathBuf,
    allow_write: bool,
    help: bool,
}

/// 手写参数解析（三个开关不值得引 clap）：`--vault` 只认后面紧跟的值
fn parse_args(argv: &[String]) -> Result<Args, String> {
    let mut out = Args { vault: PathBuf::new(), allow_write: false, help: false };
    let mut iter = argv.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--vault" => {
                let value = iter.next().ok_or("参数 --vault 需要一个路径值")?;
                out.vault = PathBuf::from(value);
            }
            "--readonly" => {} // 默认即只读；显式声明用于表达意图
            "--allow-write" => out.allow_write = true,
            "-h" | "--help" => out.help = true,
            other => return Err(format!("未知参数：{other}\n\n{USAGE}")),
        }
    }
    if !out.help && out.vault.as_os_str().is_empty() {
        return Err(format!("缺少必填参数 --vault <知识库路径>\n\n{USAGE}"));
    }
    Ok(out)
}

/// Nova 配置目录：只认 `NOVA_HOME`（桌面端未运行时拿不到 Tauri 配置目录，见 NOVA-MCP.md）
fn home() -> Option<PathBuf> {
    std::env::var_os("NOVA_HOME")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

/// 序列化工具结果：所有工具统一走「JSON 文本」这一个出口
fn ok_json(value: Value) -> Result<CallToolResult, McpError> {
    let text = serde_json::to_string_pretty(&value).map_err(|e| McpError::internal_error(e.to_string(), None))?;
    Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
}

/// 业务失败（文件不存在、库读不出来等）：工具级错误，调用方能看到消息
fn tool_err(message: impl std::fmt::Display) -> Result<CallToolResult, McpError> {
    Ok(CallToolResult::error(vec![ContentBlock::text(message.to_string())]))
}

/// 请求形状不对（缺参数 / 类型不对）：协议级 -32602
fn invalid(message: impl Into<String>) -> McpError {
    McpError::invalid_params(message.into(), None)
}

fn required_str(args: &Value, key: &str) -> Result<String, McpError> {
    match args.get(key) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        Some(Value::String(_)) => Err(invalid(format!("参数 {key} 不能为空"))),
        Some(other) => Err(invalid(format!("参数 {key} 应为 string，收到 {other}"))),
        None => Err(invalid(format!("缺少必填参数 {key}（string）"))),
    }
}

fn optional_str(args: &Value, key: &str) -> Result<Option<String>, McpError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(other) => Err(invalid(format!("参数 {key} 应为 string，收到 {other}"))),
    }
}

fn optional_uint(args: &Value, key: &str, default: usize) -> Result<usize, McpError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(n)) => {
            let value = n.as_u64().ok_or_else(|| invalid(format!("参数 {key} 应为正整数，收到 {n}")))?;
            Ok(value.clamp(1, MAX_LIMIT as u64) as usize)
        }
        Some(other) => Err(invalid(format!("参数 {key} 应为 integer，收到 {other}"))),
    }
}

/// 路由前的参数校验（-32602 在协议层返回；工具内的同名校验此时必然通过，仅为独立可读保留）
fn validate_args(name: &str, args: &Value) -> Result<(), McpError> {
    let (required, optional): (&[&str], &[&str]) = match name {
        "search_knowledge" => (&["query"], &["limit"]),
        "retrieve_context" => (&["query"], &["max_chunks"]),
        "get_document" | "find_related" => (&["path"], &[]),
        "get_project_context" => (&["path"], &[]),
        "save_knowledge" => (&["path", "content"], &[]),
        "create_knowledge" => (&["path", "content"], &[]),
        _ => (&[], &[]),
    };
    for key in required {
        required_str(args, key)?;
    }
    for key in optional {
        optional_uint(args, key, 1)?;
    }
    Ok(())
}

fn tool_def(name: &str, description: &str, schema: Value) -> Tool {
    let mut tool = Tool::default();
    tool.name = name.to_string().into();
    tool.description = Some(description.to_string().into());
    tool.input_schema = Arc::new(serde_json::from_value(schema).expect("内置 schema 必须合法"));
    tool
}

/// 工具清单。写类工具只在 `--allow-write` 时进清单（清单里没有 = 客户端无从调用）。
fn tool_defs(allow_write: bool) -> Vec<Tool> {
    let mut tools = vec![
        tool_def(
            "search_knowledge",
            "全文检索知识库笔记（jieba 分词 + FTS5，bm25 排序）。返回路径、标题、命中处摘要与相关度评分（正分，越高越相关）。",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "检索词（中文/英文均可）" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": "返回条数上限，默认 20" }
                },
                "required": ["query"]
            }),
        ),
        tool_def(
            "retrieve_context",
            "切片级混合检索（全文 FTS + 向量语义，RRF 融合 + 标题加权），适合引用原文片段。无可用向量模型时自动降级为全文检索并在结果中标注。",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "检索词" },
                    "max_chunks": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": "返回切片数上限，默认 8" }
                },
                "required": ["query"]
            }),
        ),
        tool_def(
            "get_document",
            "读取一篇笔记的全文与元数据（标题、标签、frontmatter 属性、反链计数）。path 为库内相对路径（如 pages/笔记.md）。",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "库内相对路径，'/' 分隔" }
                },
                "required": ["path"]
            }),
        ),
        tool_def(
            "find_related",
            "一篇笔记的关联面：正向双链（含悬空目标）、反向链接、同标签笔记。",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "库内相对路径" }
                },
                "required": ["path"]
            }),
        ),
        tool_def(
            "list_knowledge_bases",
            "列出 Nova 最近打开的知识库（读本机 NOVA_HOME/settings.json，只给路径，不读库内容）。",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "list_projects",
            "列出当前绑定知识库的全部项目（projects_folder 下的项目卡 md，只读）。",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "get_project_context",
            "项目概览：项目卡字段、全部任务、关联文档与记录节，给 Agent 快速理解一个项目。",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "项目卡的库内相对路径（list_projects 返回的 path）" }
                },
                "required": ["path"]
            }),
        ),
    ];
    if allow_write {
        tools.push(tool_def(
            "save_knowledge",
            "覆盖保存一篇笔记：先对旧内容落一条「自动」快照，再原子写盘并同步索引。expected_hash 传读取时拿到的 hash 可做冲突检测（文件被外部改过则不写盘并返回冲突）。",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "库内相对路径，仅 .md" },
                    "content": { "type": "string", "description": "完整的新正文（覆盖写）" },
                    "expected_hash": { "type": "string", "description": "可选。读取时返回的 hash；缺省 = 不做冲突检测直接覆盖" }
                },
                "required": ["path", "content"]
            }),
        ));
        tools.push(tool_def(
            "create_knowledge",
            "新建一篇笔记（目录不存在会自动建）；路径已存在时拒绝，绝不静默覆盖。",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "库内相对路径，仅 .md" },
                    "content": { "type": "string", "description": "初始正文" }
                },
                "required": ["path", "content"]
            }),
        ));
    }
    tools
}

struct NovaMcp {
    app: App,
    /// 库根字符串（连接池 / SQL 的 vault_root 键）
    root: String,
    /// 库根路径（扫描用）
    dir: PathBuf,
    allow_write: bool,
    home: Option<PathBuf>,
}

impl NovaMcp {
    /// 参数摘要进日志：只记参数名、字符串长度与枚举值，零正文零查询词；path/project_id 为
    /// 非敏感定位信息原样记录（logging.rs 红线的边界：查询词与正文才是敏感面）
    fn args_digest(name: &str, args: &Value) -> String {
        let mut parts: Vec<String> = Vec::new();
        for key in ["query", "path", "content", "project_id", "expected_hash", "limit", "max_chunks"] {
            match args.get(key) {
                Some(Value::String(s)) => {
                    if key == "path" || key == "project_id" {
                        parts.push(format!("{key}={s}"));
                    } else {
                        parts.push(format!("{key}({}chars)", s.chars().count()));
                    }
                }
                Some(Value::Number(n)) => parts.push(format!("{key}={n}")),
                _ => {}
            }
        }
        if parts.is_empty() {
            parts.push("无参数".into());
        }
        format!("{name}({})", parts.join(", "))
    }

    /// 工具分派（同步、可测）：rmcp 的 async 外壳只包这一层
    fn dispatch(&self, name: &str, args: &Value) -> Result<CallToolResult, McpError> {
        let started = Instant::now();
        let outcome = self.route(name, args);
        let result_bytes = outcome.as_ref().ok().map_or(0, |r| serde_json::to_string(r).map_or(0, |s| s.len()));
        let elapsed = started.elapsed().as_millis() as u64;
        match &outcome {
            Ok(_) => tracing::info!(tool = name, elapsed_ms = elapsed, result_bytes, "mcp call ok: {}", Self::args_digest(name, args)),
            Err(e) => tracing::warn!(tool = name, elapsed_ms = elapsed, code = e.code.0, "mcp call failed: {}", Self::args_digest(name, args)),
        }
        outcome
    }

    fn route(&self, name: &str, args: &Value) -> Result<CallToolResult, McpError> {
        // 未知工具与只读门禁先于参数校验（-32601 优先于 -32602）
        if !matches!(
            name,
            "search_knowledge"
                | "retrieve_context"
                | "get_document"
                | "find_related"
                | "list_knowledge_bases"
                | "list_projects"
                | "get_project_context"
                | "save_knowledge"
                | "create_knowledge"
        ) {
            return Err(McpError::new(ErrorCode::METHOD_NOT_FOUND, format!("未知工具：{name}"), None));
        }
        if matches!(name, "save_knowledge" | "create_knowledge") && !self.allow_write {
            return Err(McpError::new(
                ErrorCode::METHOD_NOT_FOUND,
                format!("工具 {name} 未启用：nova-mcp 以只读模式运行，需以 --allow-write 启动"),
                None,
            ));
        }
        validate_args(name, args)?;
        let result: Result<Value, String> = match name {
            "search_knowledge" => self.search_knowledge(args),
            "retrieve_context" => self.retrieve_context(args),
            "get_document" => self.get_document(args),
            "find_related" => self.find_related(args),
            "list_knowledge_bases" => self.list_knowledge_bases(),
            "list_projects" => self.list_projects(),
            "get_project_context" => self.get_project_context(args),
            "save_knowledge" => self.save_knowledge(args),
            "create_knowledge" => self.create_knowledge(args),
            _ => unreachable!("上方 matches! 已挡住未知工具"),
        };
        match result {
            Ok(value) => ok_json(value),
            Err(message) => tool_err(message),
        }
    }

    fn search_knowledge(&self, args: &Value) -> Res<Value> {
        let query = required_str(args, "query").map_err(|e| e.message.to_string())?;
        let limit = optional_uint(args, "limit", DEFAULT_LIMIT).map_err(|e| e.message.to_string())?;
        let hits = search::find_with_limit(&self.app, &self.root, &query, limit)?;
        Ok(json!({
            "count": hits.len(),
            "hits": hits.iter().map(|h| json!({
                "path": h.path, "title": h.title, "snippet": h.snippet, "score": h.score
            })).collect::<Vec<_>>(),
        }))
    }

    /// 混合检索（与桌面端 ai_retrieve 同一条管线：sync_stale → 查询向量 → RRF 融合）。
    /// 向量来源：配置的远端模型 → 内置本地模型 → 无（降级全文单路并标注，与 PRD 口径一致）。
    fn retrieve_context(&self, args: &Value) -> Res<Value> {
        let query = required_str(args, "query").map_err(|e| e.message.to_string())?;
        let limit = optional_uint(args, "max_chunks", DEFAULT_CHUNKS).map_err(|e| e.message.to_string())?;
        // 写模式先把正文变过的笔记补切片（与桌面端同管线）；只读模式不写库，用既有切片
        if self.allow_write {
            self.app.db().with(&self.root, |c| {
                let tx = c.unchecked_transaction().map_err(|e| e.to_string())?;
                ai::store::sync_stale(&tx, &|text| self.app.tokenizer().tokenize(text)).map_err(|e| e.to_string())?;
                tx.commit().map_err(|e| e.to_string())
            })?;
        }
        let terms = self.app.tokenizer().query_terms(&query);
        let match_query = terms.join(" OR ");
        let mut degraded: Option<String> = None;
        let mut vector: Option<Vec<f32>> = None;
        let model: String;
        match self.embed_source() {
            EmbedSource::Remote(name) => match self.remote_query_vector(&name, &query) {
                Ok(v) => {
                    vector = Some(v);
                    model = name;
                }
                Err(message) => {
                    degraded = Some(format!("远端向量模型不可用（{message}），已降级为全文检索"));
                    model = String::new();
                }
            },
            EmbedSource::Local(dir) => match ai::local::embed(&dir, &[query.clone()]) {
                Ok(mut vectors) => {
                    vector = Some(vectors.pop().unwrap_or_default());
                    model = ai::local::MODEL_ID.to_string();
                }
                Err(message) => {
                    degraded = Some(format!("内置向量模型不可用（{message}），已降级为全文检索"));
                    model = String::new();
                }
            },
            EmbedSource::None => {
                degraded = Some(
                    "无可用向量模型，已降级为全文检索（在 Nova 设置里配置向量模型或下载内置模型后可获得语义检索）".into(),
                );
                model = String::new();
            }
        }
        let chunks = self
            .app
            .db()
            .with_read(&self.root, |c| ai::store::hybrid_search(c, &model, &match_query, vector.as_deref(), &terms, limit))
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "vector": vector.is_some(),
            "degraded_note": degraded,
            "count": chunks.len(),
            "chunks": chunks.iter().map(|h| json!({
                "path": h.doc_path,
                "title": h.title,
                "heading": if h.heading_path.is_empty() { Value::Null } else { json!(h.heading_path) },
                "text": h.text,
                "score": h.score,
            })).collect::<Vec<_>>(),
        }))
    }

    fn get_document(&self, args: &Value) -> Res<Value> {
        let path = required_str(args, "path").map_err(|e| e.message.to_string())?;
        let read = notes::read(&self.root, &path)?;
        let info = search::note_info(&self.app, &self.root, &path)?;
        Ok(json!({
            "path": path,
            "title": stem_of(&path),
            "content": read.content,
            "hash": read.hash,
            "size": read.size,
            "mtime": read.mtime,
            "tags": info.tags,
            "props": info.props.iter().map(|(k, v)| json!({ "key": k, "value": v })).collect::<Vec<_>>(),
            "backlinks_count": info.backlinks.len(),
            "forward_links_count": info.forward.len(),
        }))
    }

    fn find_related(&self, args: &Value) -> Res<Value> {
        let path = required_str(args, "path").map_err(|e| e.message.to_string())?;
        let info = search::note_info(&self.app, &self.root, &path)?;
        let same_tag: Vec<Value> = info
            .tags
            .iter()
            .filter_map(|tag| search::tag_notes(&self.app, &self.root, tag).ok())
            .map(|tagged| {
                json!({
                    "tag": tagged.tag,
                    "notes": tagged.notes.iter().filter(|n| n.path != path).map(|n| json!({
                        "path": n.path, "title": n.title,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        Ok(json!({
            "path": path,
            "forward": info.forward.iter().map(|n| json!({
                "path": n.path, "title": n.title, "dangling": n.dangling,
            })).collect::<Vec<_>>(),
            "backlinks": info.backlinks.iter().map(|n| json!({
                "path": n.path, "title": n.title,
            })).collect::<Vec<_>>(),
            "same_tag": same_tag,
        }))
    }

    /// 最近知识库清单：settings.json 的 recent_vaults / last_vault 原形状（只读一个文件）
    fn list_knowledge_bases(&self) -> Res<Value> {
        let Some(home) = &self.home else {
            return Ok(json!({
                "vaults": [],
                "last": Value::Null,
                "note": "未设置 NOVA_HOME：读不到 Nova 的 settings.json",
            }));
        };
        let raw = match std::fs::read(home.join("settings.json")) {
            Ok(raw) => raw,
            // 从没打开过 Nova（无 settings.json）：空清单即可，不是错误
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({ "vaults": [], "last": Value::Null, "note": "NOVA_HOME 下还没有 settings.json（先用桌面端打开过知识库才会有）" }));
            }
            Err(e) => return Err(format!("无法读取 settings.json：{e}")),
        };
        let settings: Value = serde_json::from_slice(&raw).map_err(|e| format!("settings.json 不是合法 JSON：{e}"))?;
        Ok(json!({
            "vaults": settings.get("recent_vaults").cloned().unwrap_or(json!([])),
            "last": settings.get("last_vault").cloned().unwrap_or(Value::Null),
        }))
    }

    fn list_projects(&self) -> Res<Value> {
        let folder = self
            .home
            .as_ref()
            .map(|h| app_lib::settings::sanitize_projects_folder(&app_lib::settings::load_dir(h).projects_folder))
            .unwrap_or_else(|| "projects".into());
        let list = self.app.db().with_read(&self.root, |c| projects::list_cards(c, &folder))?;
        Ok(json!({ "count": list.len(), "projects": list }))
    }

    fn get_project_context(&self, args: &Value) -> Res<Value> {
        let path = required_str(args, "path").map_err(|e| e.message.to_string())?;
        let card = projects::get_card(&self.app, &self.root, &path).map_err(|e| e)?;
        Ok(json!({
            "project": {
                "path": card.path, "name": card.name, "status": card.status, "priority": card.priority,
                "start": card.start, "due": card.due, "tags": card.tags, "goal": card.goal,
            },
            "tasks": card.tasks,
            "docs": card.docs,
            "records": card.records,
        }))
    }

    fn save_knowledge(&self, args: &Value) -> Res<Value> {
        let path = required_str(args, "path").map_err(|e| e.message.to_string())?;
        let content = required_str(args, "content").map_err(|e| e.message.to_string())?;
        let expected = optional_str(args, "expected_hash").map_err(|e| e.message.to_string())?;
        let saved = notes::save(&self.app, &self.root, &path, &content, expected.as_deref(), Some(versions::AUTO_KIND))?;
        Ok(serde_json::to_value(saved).map_err(|e| e.to_string())?)
    }

    fn create_knowledge(&self, args: &Value) -> Res<Value> {
        let path = required_str(args, "path").map_err(|e| e.message.to_string())?;
        let content = required_str(args, "content").map_err(|e| e.message.to_string())?;
        // 空哈希 = create_only 语义：目标已存在直接报错（notes::save_strict）
        let saved = notes::save_strict(&self.app, &self.root, &path, &content, "")?;
        Ok(serde_json::to_value(saved).map_err(|e| e.to_string())?)
    }

    /// 向量来源（与桌面端 embed_source 同口径，配置目录换成本进程的 NOVA_HOME）
    fn embed_source(&self) -> EmbedSource {
        let Some(home) = &self.home else {
            return EmbedSource::None;
        };
        let config = ai::Config::load(home);
        if !config.embed_model.trim().is_empty() {
            return EmbedSource::Remote(config.embed_model.clone());
        }
        let models = home.join("models");
        if ai::local::downloaded(&models) {
            return EmbedSource::Local(models);
        }
        EmbedSource::None
    }

    fn remote_query_vector(&self, model: &str, query: &str) -> Result<Vec<f32>, String> {
        let home = self.home.as_deref().ok_or("未设置 NOVA_HOME")?;
        // 向量与对话可分属不同连接：远端向量走活跃向量条目所在连接
        let provider = ai::embed_remote_provider(home).ok_or("活跃向量条目缺少可用的连接")?;
        let mut vectors = provider.embed(model, &[query.to_string()]).map_err(|e| e.message())?;
        vectors.pop().ok_or_else(|| "向量服务没有返回结果".to_string())
    }
}

/// 检索的向量来源：远端配置的向量模型、内置本地推理，或没有
enum EmbedSource {
    Remote(String),
    Local(PathBuf),
    None,
}

impl ServerHandler for NovaMcp {
    fn get_info(&self) -> ServerConfig {
        let mut info = ServerConfig::default();
        info.server_info = rmcp::model::Implementation::new("nova-mcp", VERSION);
        info.capabilities = ServerCapabilities::builder().enable_tools().build();
        info.instructions = Some(
            match self.allow_write {
                true => "Nova 知识库服务器（读写模式）。search_knowledge / retrieve_context 检索，get_document / find_related 读细节，save_knowledge / create_knowledge 写。",
                false => "Nova 知识库服务器（只读）。search_knowledge / retrieve_context 检索，get_document / find_related 读细节，list_projects / get_project_context 看项目。",
            }
            .to_string(),
        );
        info
    }

    fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<ListToolsResult, McpError>> + Send + '_ {
        let mut out = ListToolsResult::default();
        out.tools = tool_defs(self.allow_write);
        std::future::ready(Ok(out))
    }

    fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> impl Future<Output = Result<rmcp::model::CallToolResponse, McpError>> + Send + '_ {
        let args = Value::Object(request.arguments.unwrap_or_default());
        let name = request.name.to_string();
        std::future::ready(self.dispatch(&name, &args).map(rmcp::model::CallToolResponse::from))
    }
}

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&argv) {
        Ok(args) => args,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(2);
        }
    };
    if args.help {
        println!("{USAGE}");
        return Ok(());
    }
    let home = home();
    if let Some(dir) = &home {
        logging::init(dir);
    }
    let root = args.vault.to_string_lossy().into_owned();
    let app = if args.allow_write { App::new() } else { App::new_strict() };

    // 只读：先验库（缺库 / 版本旧立即退出并说明，不让客户端连上后才逐个工具失败）；
    // 读写：做一次全量同步索引（桌面端打开知识库时做的事，写模式独立进程也要自己跟盘）
    if args.allow_write {
        let plan = index::plan(app.db(), &root)?;
        let changed = plan.changed.len();
        let stale = plan.stale.len();
        index::run(&app, &root, &plan.changed, &plan.stale, None)?;
        tracing::info!("nova-mcp 启动同步完成：索引 {changed} 篇，清理 {stale} 条失联路径");
    } else if let Err(message) = db::open_read_only_strict(&root) {
        eprintln!("{message}");
        std::process::exit(2);
    }

    let server = NovaMcp { app, root, dir: args.vault.clone(), allow_write: args.allow_write, home };
    tracing::info!(vault = %server.root, allow_write = server.allow_write, "nova-mcp 启动");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async move {
        let service = server.serve(stdio()).await?;
        service.waiting().await?;
        Ok::<(), rmcp::RmcpError>(())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// 测试库根：`$TEMP/nova-mcp-rig/<name>`，每次先清空（与 app_lib::util::test_dir 同口径；
    /// 那个函数是 lib 的 #[cfg(test)] 项，bin 这边看不到）
    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join("nova-mcp-rig").join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    /// 建一个已索引的小库：三篇笔记（双链 / 标签 / frontmatter 属性）+ 一张项目卡（直落盘再重索引）
    fn build_vault(dir: &Path) -> App {
        let notes_body = [
            ("a.md", "# 甲\n\n增量索引应当在文件变化后只更新变化的文件。 [[乙]] #x/y\n"),
            ("b.md", "# 乙\n\n乙的正文，讲语义检索与混合排序。 #x/y\n"),
            ("c.md", "---\ntags: [甲组]\nstatus: draft\n---\n\nfrontmatter 属性可检索\n"),
            ("projects/示例项目.md", "---\ntype: project\nstatus: planning\npriority: high\n---\n\n# 示例项目\n\n把检索打通\n\n## 文档\n\n\n## 任务\n\n- [ ] 写冒烟脚本\n\n## 记录\n\n"),
        ];
        for (rel, body) in notes_body {
            if let Some(parent) = dir.join(rel).parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(dir.join(rel), body).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        index::run(&app, &root, &index::scan(dir), &[], None).unwrap();
        app.db()
            .with(&root, |c| ai::store::sync_stale(c, &|t| app.tokenizer().tokenize(t)))
            .unwrap();
        app
    }

    fn write_handler(dir: &Path) -> NovaMcp {
        NovaMcp {
            app: build_vault(dir),
            root: dir.to_string_lossy().into_owned(),
            dir: dir.to_path_buf(),
            allow_write: true,
            home: None,
        }
    }

    fn readonly_handler(dir: &Path) -> NovaMcp {
        NovaMcp { app: App::new_strict(), root: dir.to_string_lossy().into_owned(), dir: dir.to_path_buf(), allow_write: false, home: Some(std::env::temp_dir()) }
    }

    // ---------- 参数解析与工具清单 ----------

    #[test]
    fn args_are_parsed_strictly() {
        let vault = |v: &str| vec!["--vault".into(), v.into()];
        assert!(parse_args(&vault("D:/v")).unwrap().vault == PathBuf::from("D:/v"));
        assert!(!parse_args(&vault("D:/v")).unwrap().allow_write);
        assert!(parse_args(&["--vault".into(), "D:/v".into(), "--allow-write".into()]).unwrap().allow_write);
        // --readonly 是默认行为的显式声明
        assert!(parse_args(&["--vault".into(), "D:/v".into(), "--readonly".into()]).is_ok());
        assert!(parse_args(&["--bogus".into()]).is_err());
        assert!(parse_args(&["--vault".into()]).is_err(), "--vault 缺值");
        assert!(parse_args(&[]).is_err(), "缺 --vault");
        assert!(parse_args(&["--help".into()]).unwrap().help);
    }

    #[test]
    fn write_tools_are_only_listed_with_allow_write() {
        let readonly = tool_defs(false).iter().map(|t| t.name.to_string()).collect::<Vec<_>>();
        let writable = tool_defs(true).iter().map(|t| t.name.to_string()).collect::<Vec<_>>();
        assert_eq!(readonly.len(), 7);
        assert_eq!(writable.len(), 9);
        for write_tool in ["save_knowledge", "create_knowledge"] {
            assert!(!readonly.contains(&write_tool.into()), "只读清单不含 {write_tool}");
            assert!(writable.contains(&write_tool.into()));
        }
        // 参数 schema：必填字段钉死
        let schema_of = |name: &str| -> Value {
            let tool = writable.iter().zip(tool_defs(true)).find(|(n, _)| n.as_str() == name).unwrap().1.clone();
            Value::Object((*tool.input_schema).clone())
        };
        let search = schema_of("search_knowledge");
        assert_eq!(search["properties"]["query"]["type"], "string");
        assert_eq!(search["required"][0], "query");
        let save = schema_of("save_knowledge");
        assert_eq!(save["required"], json!(["path", "content"]));
        let project = schema_of("get_project_context");
        assert_eq!(project["required"][0], "path");
        // 无参工具
        assert_eq!(schema_of("list_projects")["properties"], json!({}));
    }

    #[test]
    fn server_info_reflects_the_mode() {
        let dir = temp_root("mcp-info");
        let ro = readonly_handler(&dir);
        assert!(ro.get_info().instructions.as_deref().unwrap().contains("只读"));
        assert!(tool_defs(ro.allow_write).len() == 7);
    }

    // ---------- 真库分派：检索 / 文档 / 关联 / 项目 / 写路径 / 错误码 ----------

    #[test]
    fn dispatch_on_a_real_vault_covers_read_tools_and_error_codes() {
        let dir = temp_root("mcp-dispatch");
        let handler = write_handler(&dir);

        // search_knowledge：FTS 命中 + 评分
        let out = handler.dispatch("search_knowledge", &json!({ "query": "增量索引", "limit": 5 })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["count"], 1);
        assert_eq!(value["hits"][0]["path"], "a.md");
        assert!(value["hits"][0]["score"].as_f64().unwrap() > 0.0);

        // get_document：全文 + 标签 + 属性 + 反链计数
        let out = handler.dispatch("get_document", &json!({ "path": "c.md" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert!(value["content"].as_str().unwrap().contains("frontmatter 属性可检索"));
        assert_eq!(value["tags"], json!(["甲组"]));
        assert_eq!(value["props"][0]["key"], "status");
        assert_eq!(value["hash"].as_str().unwrap().len(), 64, "blake3");

        // find_related：双链 + 反链 + 同标签（排除自己）
        let out = handler.dispatch("find_related", &json!({ "path": "a.md" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["forward"][0]["path"], "b.md");
        let out = handler.dispatch("find_related", &json!({ "path": "b.md" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["backlinks"][0]["path"], "a.md");
        assert_eq!(value["same_tag"][0]["tag"], "x/y");
        let names = value["same_tag"][0]["notes"].as_array().unwrap();
        assert!(names.iter().all(|n| n["path"] != "b.md"), "同标签排除自己");

        // retrieve_context：无 NOVA_HOME → 无向量，降级全文并标注
        let out = handler.dispatch("retrieve_context", &json!({ "query": "混合排序" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["vector"], false);
        assert!(value["degraded_note"].as_str().unwrap().contains("降级"), "{}", value["degraded_note"]);
        assert_eq!(value["count"], 1);
        assert_eq!(value["chunks"][0]["path"], "b.md");

        // 只读实例同管线可用（切片已在建库时备好，strict 跳过 sync_stale 不写库）
        let ro = readonly_handler(&dir);
        let out = ro.dispatch("retrieve_context", &json!({ "query": "语义检索" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["chunks"][0]["path"], "b.md");

        // 项目两件（T-162 项目卡：count 含卡路径与名字；context 按 path 取全量）
        let out = handler.dispatch("list_projects", &json!({})).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["count"], 1);
        let project_path = value["projects"][0]["path"].as_str().unwrap().to_string();
        assert_eq!(value["projects"][0]["name"], "示例项目");
        let out = handler.dispatch("get_project_context", &json!({ "path": project_path })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["tasks"][0]["text"], "写冒烟脚本");
        assert_eq!(value["docs"], json!([]));

        // create_knowledge：新建 + 立即可检索；已存在路径拒绝
        let out = handler
            .dispatch("create_knowledge", &json!({ "path": "notes/新笔记.md", "content": "# 新\n\n量子跃迁的检索词\n" }))
            .unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert!(!value["conflict"].as_bool().unwrap());
        let out = handler.dispatch("search_knowledge", &json!({ "query": "量子跃迁" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["hits"][0]["path"], "notes/新笔记.md", "写后索引立即可检索");
        let out = handler
            .dispatch("create_knowledge", &json!({ "path": "notes/新笔记.md", "content": "# 覆盖" }))
            .unwrap();
        assert_eq!(out.is_error, Some(true), "create_only 语义：已存在路径按工具级错误拒绝");
        assert!(out.content[0].as_text().unwrap().text.contains("已存在"));

        // save_knowledge：expected_hash 冲突检测
        let out = handler.dispatch("get_document", &json!({ "path": "b.md" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        let hash = value["hash"].as_str().unwrap().to_string();
        std::fs::write(dir.join("b.md"), "# 乙\n\n外部改动过的正文\n").unwrap();
        let out = handler
            .dispatch("save_knowledge", &json!({ "path": "b.md", "content": "# 乙\n\n新正文\n", "expected_hash": hash }))
            .unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["conflict"], true, "外部改动被 expected_hash 拦下");
        assert!(value["current"].as_str().unwrap().contains("外部改动"));
        // 无 expected_hash：覆盖写成功，旧内容留了「自动」快照
        let out = handler.dispatch("save_knowledge", &json!({ "path": "b.md", "content": "# 乙\n\n覆盖后的正文\n" })).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["conflict"], false);
        assert_eq!(std::fs::read_to_string(dir.join("b.md")).unwrap(), "# 乙\n\n覆盖后的正文\n");
        let snapshots: i64 = handler
            .app
            .db()
            .with_read(&handler.root, |c| c.query_row("SELECT COUNT(*) FROM versions", [], |r| r.get(0)))
            .unwrap();
        assert!(snapshots >= 1, "覆盖前落了自动快照：{snapshots}");

        // 错误码：未知工具 -32601；缺参数 -32602；业务失败走 isError
        let err = handler.dispatch("nope", &json!({})).unwrap_err();
        assert_eq!(err.code.0, -32601);
        let err = handler.dispatch("search_knowledge", &json!({})).unwrap_err();
        assert_eq!(err.code.0, -32602, "{}", err.message);
        let err = handler.dispatch("search_knowledge", &json!({ "query": "q", "limit": "many" })).unwrap_err();
        assert_eq!(err.code.0, -32602, "类型不对也是 -32602：{}", err.message);
        let err = ro.dispatch("save_knowledge", &json!({ "path": "x.md", "content": "y" })).unwrap_err();
        assert_eq!(err.code.0, -32601, "只读模式写类工具按未知工具处理：{}", err.message);
        let out = ro.dispatch("get_document", &json!({ "path": "没有.md" })).unwrap();
        assert_eq!(out.is_error, Some(true), "文件不存在 = 工具级错误");
        assert!(out.content[0].as_text().unwrap().text.contains("无法读取文件"));
    }

    /// list_knowledge_bases：有 NOVA_HOME 读 settings.json 原形状，没有则给说明
    #[test]
    fn knowledge_base_list_reads_settings() {
        let dir = temp_root("mcp-kb");
        let handler = write_handler(&dir);
        let out = handler.dispatch("list_knowledge_bases", &json!({})).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["vaults"], json!([]));
        assert!(value["note"].as_str().unwrap().contains("NOVA_HOME"));

        let home = temp_root("mcp-kb-home");
        std::fs::write(
            home.join("settings.json"),
            r#"{ "recent_vaults": ["D:\\Notes", "C:\\Other"], "last_vault": "C:\\Other" }"#,
        )
        .unwrap();
        let with_home = NovaMcp { home: Some(home), ..write_handler(&dir) };
        let out = with_home.dispatch("list_knowledge_bases", &json!({})).unwrap();
        let value: Value = serde_json::from_str(&out.content[0].as_text().unwrap().text.as_str()).unwrap();
        assert_eq!(value["vaults"], json!(["D:\\Notes", "C:\\Other"]));
        assert_eq!(value["last"], "C:\\Other");
    }

    /// 参数摘要：查询词只记长度不记内容（logging.rs 红线），路径原样
    #[test]
    fn args_digest_never_carries_query_text() {
        let digest = NovaMcp::args_digest("search_knowledge", &json!({ "query": "机密查询词", "limit": 3 }));
        assert!(!digest.contains("机密"), "{digest}");
        assert!(digest.contains("query(5chars)") && digest.contains("limit=3"), "{digest}");
        let digest = NovaMcp::args_digest("get_document", &json!({ "path": "pages/a.md" }));
        assert!(digest.contains("path=pages/a.md"), "{digest}");
        let digest = NovaMcp::args_digest("list_projects", &json!({}));
        assert!(digest.contains("无参数"), "{digest}");
    }
}
