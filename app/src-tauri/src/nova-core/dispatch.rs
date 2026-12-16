//! nova-core 的分发面：方法名 → lib 命令实现（1:1 映射，REBUILD-PLAN §2「命令面 1:1」）。
//!
//! 协议（newline-delimited JSON over stdio）：
//!   请求 `{"id":1,"method":"get_settings","params":{}}`
//!   响应 `{"id":1,"ok":true,"result":...}` / `{"id":1,"ok":false,"err":{"code":...,"message":"..."}}`
//!   事件 `{"event":"vault-index-done","payload":{...}}`
//!
//! 语义合同（与 Tauri 命令逐项对齐：同函数、同参数名、同返回形状、同授权面）：
//!   ① 列表类新增 `{limit, offset}` 分页参数（协议铁律「无全量端点」）：lib 照旧返回全量，
//!      dispatch 层裁剪——缺省 200 / 上限 1000，登记清单见各 handler 注释与切片报告；
//!   ② `get_tree` = 单层目录 listing（`{root, dir?}`，铁律的树游标），整树不再全量下发；
//!      `get_graph` = 全图 top-N 度数聚合（`{root, max_nodes?}`，缺省 200 与容量合同同口径）；
//!   ③ 流式命令（`ai_stream` / `ai_relay`）的事件走 stdout 通知行（event 名 `ai-stream` / `ai-relay`），
//!      payload 顶层带 `stream_key`（请求参数原样回带）——壳据此路由到同键的在途请求，
//!      并发双流互不串行（缺口①收口；桌面壳 protocol.ts 按同键路由，无 FIFO 兜底）
//!   ④ 依赖 Tauri 壳的命令（对话框 / 窗口 / 资源目录）注册为 SHELL_BOUND，返回 -32001 明确错误码。
//!
//! 「未纳入面」清单已清零（2026-12-10 阶段 3 段二）：全量 Tauri 命令面 1:1 进本表——
//! automation / orchestrator / versions / attachments / mcp 客户端 / skills 管理 / account /
//! cloud_sync / share / webdav / plugin / telemetry / crash / ai_index / 本地模型下载；
//! `__` 前缀 = 壳内部命令（__grant_open 授权凭据 / __asset_serve / __plugin_serve / __bootstrap）。
//! 授权面与 Tauri 一致：root 必须命中 B4 名单（设置历史装载，open_vault 成功后追加），
//! 未授权 → 业务错误；账号域命令不携带 root，不在 B4 范围（同 Tauri 原命令注释）。
//!
//! 协议补充：err.data = 结构化业务错误载荷（账号域等 Result<_, AccountError> 的 E 序列化），
//! 壳原样 reject（Tauri 语义）；业务日志级 ERROR 仍走 message。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use base64::Engine as _;
use rusqlite::params;
use serde_json::{Value, json};

use app_lib::state::App;
use app_lib::{
    account, agent_gateway, agent_task, ai, attachments, automation, bots, cloud_sync, feishu, hub,
    graph, mcp, messaging, notes, orchestrator, picgo, plugin, projects, search, settings, share,
    skills,
    telemetry, todo, vault, versions, watch, webdav,
};

// ---- 错误码（JSON-RPC 保留段 + 业务段） ----
pub const PARSE_ERROR: i32 = -32700;
pub const INVALID_REQUEST: i32 = -32600;
pub const METHOD_NOT_FOUND: i32 = -32601;
pub const INVALID_PARAMS: i32 = -32602;
pub const INTERNAL_ERROR: i32 = -32603;
/// lib 业务错误（同 Tauri 命令 Err(String) 的透传）
pub const BUSINESS: i32 = -32000;
/// 依赖 Tauri 壳（原生对话框 / 窗口 / 资源目录），sidecar 不支持
pub const SHELL_BOUND: i32 = -32001;

/// 混合检索缺省带回条数（与 ai::DEFAULT_HITS 同口径）
const DEFAULT_HITS: usize = 8;
/// 分页缺省与上限（协议铁律「无全量端点」）
const DEFAULT_PAGE: usize = 200;
const MAX_PAGE: usize = 1000;
/// 全图 top-N 档位与上限（与 lib graph 模块同源：top-200 与容量合同 §3 同口径）
const DEFAULT_GRAPH_NODES: usize = graph::GRAPH_NODES_DEFAULT;
const MAX_GRAPH_NODES: usize = graph::GRAPH_NODES_MAX;
/// Webhook 请求体上限（字节；与桌面壳 automationWebhook.ts 的 HTTP 层同值，双层各守一道）
const WEBHOOK_BODY_MAX: usize = 1_000_000;

#[derive(Debug)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    /// 结构化业务错误载荷（账号域 AccountError 等带 code 对象的 Err）：err.data 原样上抛
    /// 给 renderer（Tauri invoke reject 收到的就是序列化后的 E）。None = 纯 Err(String) 透传
    pub data: Option<Value>,
}

impl RpcError {
    fn business(message: impl Into<String>) -> Self {
        Self {
            code: BUSINESS,
            message: message.into(),
            data: None,
        }
    }
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: INVALID_PARAMS,
            message: message.into(),
            data: None,
        }
    }
}

impl From<&str> for RpcError {
    fn from(message: &str) -> Self {
        Self::business(message.to_string())
    }
}

impl From<account::AccountError> for RpcError {
    fn from(e: account::AccountError) -> Self {
        let data = serde_json::to_value(&e).ok();
        RpcError {
            code: BUSINESS,
            message: e.message.clone(),
            data,
        }
    }
}

impl From<String> for RpcError {
    fn from(message: String) -> Self {
        Self::business(message)
    }
}

static HUB: LazyLock<std::sync::Arc<app_lib::mcp::Hub>> =
    LazyLock::new(|| std::sync::Arc::new(app_lib::mcp::Hub::new()));

/// 分发签名：App + 配置目录 + 参数。纯函数指针，无捕获
type Handler = fn(&App, &Path, &Value) -> Result<Value, RpcError>;

static TABLE: LazyLock<HashMap<&'static str, Handler>> = LazyLock::new(build_table);

/// 一行输入 → 至多一行响应（stdout 写由调用方收口，单测直接拿返回值断言）
pub fn handle_line(app: &App, home: &Path, line: &str) -> Option<Value> {
    let request: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            return Some(error_response(
                Value::Null,
                RpcError {
                    code: PARSE_ERROR,
                    message: format!("请求行不是合法 JSON：{e}"),
                    data: None,
                },
            ));
        }
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return Some(error_response(
            id,
            RpcError {
                code: INVALID_REQUEST,
                message: "请求缺少 method 字段".into(),
                data: None,
            },
        ));
    };
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let Some(&handler) = TABLE.get(method) else {
        return Some(error_response(
            id,
            RpcError {
                code: METHOD_NOT_FOUND,
                message: format!(
                    "未纳入 nova-core 本切片命令面：{method}（缺口清单见 dispatch.rs 头注与切片报告）"
                ),
                data: None,
            },
        ));
    };
    let response = match handler(app, home, &params) {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(e) => error_response(id, e),
    };
    Some(response)
}

fn error_response(id: Value, e: RpcError) -> Value {
    match e.data {
        Some(data) => {
            json!({ "id": id, "ok": false, "err": { "code": e.code, "message": e.message, "data": data } })
        }
        None => json!({ "id": id, "ok": false, "err": { "code": e.code, "message": e.message } }),
    }
}

// ---- 参数与结果助手 ----

fn to_plain<T: serde::Serialize>(v: T) -> Result<Value, RpcError> {
    serde_json::to_value(v).map_err(|e| RpcError {
        code: INTERNAL_ERROR,
        message: format!("结果序列化失败：{e}"),
        data: None,
    })
}

/// Res<T>（= Result<T, String>）→ 协议结果；Err 透传为业务码（同 Tauri 命令的 Err(String)）
fn to_value<T: serde::Serialize>(r: app_lib::util::Res<T>) -> Result<Value, RpcError> {
    to_plain(r?)
}

fn param_str(p: &Value, key: &str) -> Result<String, RpcError> {
    p.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| RpcError::invalid(format!("缺少参数 {key}（字符串）")))
}

fn param_i64(p: &Value, key: &str) -> Result<i64, RpcError> {
    p.get(key)
        .and_then(Value::as_i64)
        .ok_or_else(|| RpcError::invalid(format!("缺少参数 {key}（整数）")))
}

fn param_u64(p: &Value, key: &str) -> Result<u64, RpcError> {
    p.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| RpcError::invalid(format!("缺少参数 {key}（非负整数）")))
}

fn param_opt_str(p: &Value, key: &str) -> Option<String> {
    p.get(key).and_then(Value::as_str).map(str::to_string)
}

fn param_opt_usize(p: &Value, key: &str) -> Option<usize> {
    p.get(key).and_then(Value::as_u64).map(|n| n as usize)
}

fn param_opt_u64(p: &Value, key: &str) -> Option<u64> {
    p.get(key).and_then(Value::as_u64)
}

fn from_param<T: serde::de::DeserializeOwned>(p: &Value, key: &str) -> Result<T, RpcError> {
    serde_json::from_value(p.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| RpcError::invalid(format!("参数 {key} 形状不对：{e}")))
}
/// Result<T, AccountError> → 协议结果：Err 序列化进 err.data（Tauri reject 收到结构化对象，
/// 前端按 e.code 分支），message 同步走纯文本通道（toast / 日志）
fn to_acct<T: serde::Serialize>(r: Result<T, account::AccountError>) -> Result<Value, RpcError> {
    match r {
        Ok(v) => to_plain(v),
        Err(e) => Err(RpcError {
            code: BUSINESS,
            message: e.message.clone(),
            data: to_plain(e).ok(),
        }),
    }
}

/// 字节 → base64（__asset_serve / __plugin_serve 的载荷通道；shell 循环回源解码）
fn b64_of(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// B4 授权（与 Tauri 命令的 authorize_root 同一判定：只认已授权名单）
fn authorize(app: &App, root: &str) -> Result<(), RpcError> {
    app.authorize(root).map_err(RpcError::business)
}

/// 分页裁剪：`{limit, offset}`（lib 照旧全量，dispatch 截片）。登记面：list_notes /
/// trash_list / get_tags / get_tag_notes(notes) / ai_conversations / todo_list /
/// project_list / task_list
fn page_of(p: &Value) -> (usize, usize) {
    let limit = param_opt_usize(p, "limit")
        .unwrap_or(DEFAULT_PAGE)
        .clamp(1, MAX_PAGE);
    let offset = param_opt_usize(p, "offset").unwrap_or(0);
    (limit, offset)
}

fn trim_page<T>(items: Vec<T>, page: (usize, usize)) -> Vec<T> {
    let (limit, offset) = page;
    items.into_iter().skip(offset).take(limit).collect()
}

// ---- 设置 ----

/// get_settings → settings::get_settings（load_dir 同管线：同 read_file / 迁移）
fn get_settings(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(settings::load_dir(home))
}

/// set_settings → settings::set_settings（set_dir 同管线：sanitize / 历史保留 / MCP 段保留）
fn set_settings(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let incoming: settings::AppSettings = from_param(p, "settings")?;
    let saved = to_value(settings::set_dir(home, incoming));
    // 消息通道对账（T-107）：启停/增删通道随整对象保存生效（增删/凭据走 msg_channel_* 命令也走同一对账）
    messaging::sync_channels(app, home);
    saved
}

/// ai_index → ai::ai_index_dir（后台向量化；进度经 ai-index-progress 事件桥出）
fn ai_index(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(ai::ai_index_dir(app, home, &root))
}
// ---- 知识库 ----

/// open_vault → vault::open_vault（authorize_open + open）。
/// watch / last_vault 登记在 open 成功后补上（open 内部的句柄分支在 sidecar 不触发）；
/// 索引后台任务已在 open 内派发，监听晚半拍只影响 .nova 内部写入（skip_dir 已豁免）
fn open_vault(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    app.authorize_open(&root).map_err(RpcError::business)?;
    let result = to_value(vault::open(app, &root))?;
    if let Err(e) = settings::remember_vault_dir(home, &root) {
        tracing::warn!("settings: {e}");
    }
    watch::switch(app, &root);
    Ok(result)
}

/// sync_vault → vault::sync_vault
fn sync_vault(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(vault::sync(app, &root))
}

/// list_notes → notes::list_notes_page；分页 {limit, offset} 下沉 SQL（铁律：lib 不再全量物化）。
/// 裁剪口径保留为兼容：page_of 同参（limit 缺省 200、钳 1..=MAX_PAGE），结果与旧 trim_page 逐条一致
fn list_notes(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (limit, offset) = page_of(p);
    Ok(to_plain(notes::list_notes_page(
        app.db(),
        &root,
        limit as u64,
        offset as u64,
    )?)?)
}

/// get_tree → vault::get_tree；单层目录游标 {root, dir?}（铁律：整树不再全量下发）
fn get_tree(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let dir = param_opt_str(p, "dir").unwrap_or_default();
    let visible = settings::load_dir(home).visible_types;
    to_value(vault::children(&root, &dir, &visible))
}

/// create_note → vault::create_note（create_with：文件夹解析用 NOVA_HOME 设置，同句柄分支）
fn create_note(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let kind = param_str(p, "kind")?;
    let journal_date = param_opt_str(p, "journal_date");
    let config = settings::load_dir(home);
    to_value(vault::create_with(
        app,
        &root,
        &kind,
        journal_date.as_deref(),
        &config,
    ))
}

/// journal_dates → vault::journal_dates（folder 从 NOVA_HOME 设置解析，同句柄分支缺省）
fn journal_dates(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let year = param_i64(p, "year")? as i32;
    let month = param_u64(p, "month")? as u32;
    let folder = settings::load_dir(home).journal_folder;
    to_value(vault::list_journal_dates(&root, &folder, year, month))
}

/// create_dir → vault::create_dir
fn create_dir(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let dir = param_str(p, "dir")?;
    let name = param_str(p, "name")?;
    to_value(vault::create_subdir(&root, &dir, &name))
}

/// rename_path → vault::rename_path
fn rename_path(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    let new_path = param_str(p, "new_path")?;
    to_value(vault::rename(app, &root, &path, &new_path))
}

/// trash_path → vault::trash_path
fn trash_path(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    to_value(vault::trash(app, &root, &path))
}

/// delete_permanent_path → vault::delete_permanent_path
fn delete_permanent_path(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    to_value(vault::delete_permanent(app, &root, &path))
}

/// read_visible_file → vault::read_visible_file（visible 清单从 NOVA_HOME 设置解析）
fn read_visible_file(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    let visible = settings::load_dir(home).visible_types;
    to_value(vault::read_visible(&root, &path, &visible))
}

/// trash_list → vault::trash_list；分页 {limit, offset}（铁律）
fn trash_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let items = vault::list_trash(&root)?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// trash_restore → vault::trash_restore
fn trash_restore(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    to_value(vault::restore_trash(app, &root, &path))
}

/// trash_purge → vault::trash_purge
fn trash_purge(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    to_value(vault::purge_trash(app, &root, &path))
}

/// trash_clear → vault::trash_clear
fn trash_clear(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(vault::clear_trash(app, &root))
}

// ---- 笔记读写 ----

/// read_note → notes::read_note（read_capped：max_bytes 截回传不动磁盘；扩展名白名单同源）
fn read_note(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    let max_bytes = param_opt_u64(p, "max_bytes");
    to_value(notes::read_capped(&root, &path, max_bytes))
}

/// note_exists → notes::note_exists（任务回写孤儿判定的确定性存在直判）
fn note_exists(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(notes::note_exists(&root, &param_str(p, "path")?))
}

/// save_note → notes::save_note（save_strict：expected_hash 必填，空串 = 新建语义；doc.saved 事件经桥）
fn save_note(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    let content = param_str(p, "content")?;
    let expected_hash = param_str(p, "expected_hash")?;
    to_value(notes::save_strict(
        app,
        &root,
        &path,
        &content,
        &expected_hash,
    ))
}

// ---- 检索与图谱 ----

/// search → search::find_filtered；{limit?}（铁律：缺省 20 与 find 同口径，钳 1..=50 沿 find_with_limit）。
/// {excl?: string[]} = `-排除词`（SRCH-KW-01，FTS NOT；缺省/形状不对按空 = 不过滤，保持旧客户端兼容）
fn search(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let query = param_str(p, "query")?;
    let limit = param_opt_usize(p, "limit").unwrap_or(20).clamp(1, 50);
    let excl: Vec<String> = p
        .get("excl")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    to_value(search::find_filtered(app, &root, &query, &excl, limit))
}

/// get_note_info → search::get_note_info
fn get_note_info(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    to_value(search::note_info(app, &root, &path))
}

/// get_tags → search::get_tags；分页 {limit, offset}（铁律）
fn get_tags(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let items = search::tags(app, &root)?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// get_tag_notes → search::get_tag_notes；notes 数组分页 {limit, offset}（铁律）
fn get_tag_notes(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let tag = param_str(p, "tag")?;
    let (limit, offset) = page_of(p);
    let mut value = to_value(search::tag_notes(app, &root, &tag))?;
    if let Some(list) = value.get_mut("notes").and_then(Value::as_array_mut) {
        *list = list[offset.min(list.len())..]
            .iter()
            .take(limit)
            .cloned()
            .collect();
    }
    Ok(value)
}

/// get_graph → graph::top_graph；{max_nodes?}（铁律：全图 top-N 度数聚合——度数/排序/截断
/// 下推 lib 的 SQL，只物化保留节点与子图边，不再全量物化后内存裁剪）
fn get_graph(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let max_nodes = param_opt_usize(p, "max_nodes")
        .unwrap_or(DEFAULT_GRAPH_NODES)
        .clamp(1, MAX_GRAPH_NODES);
    to_value(graph::top_graph(app, &root, max_nodes))
}

/// get_local_graph → graph::get_local_graph（depth/max 缺省与 Tauri 同值：2 跳 / 24 邻居）
fn get_local_graph(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let path = param_str(p, "path")?;
    let depth = param_opt_usize(p, "depth").unwrap_or(graph::DEFAULT_DEPTH);
    let max = param_opt_usize(p, "max").unwrap_or(graph::DEFAULT_MAX);
    to_value(
        app.db()
            .with_read(&root, |c| graph::local_graph(c, &path, depth, max)),
    )
}

// ---- AI（配置读写 / 写作流 / Pi 通道对话面） ----

/// ai_status → ai_status（status_dir）
fn ai_status(app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let _ = app;
    to_value(ai::status_dir(home))
}

/// ai_set_config → ai_set_config（apply_config_dir：钥匙串三态同管线）
fn ai_set_config(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let _ = app;
    let config: ai::AiConfig = from_param(p, "config")?;
    to_value(ai::apply_config_dir(home, &config))
}

/// ai_list_models → ai_list_models（list_models_dir：草稿直测不落盘的同语义）
fn ai_list_models(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let _ = app;
    to_value(ai::list_models_dir(
        home,
        param_opt_str(p, "connection_id").as_deref(),
        param_opt_str(p, "base_url").as_deref(),
        param_opt_str(p, "chat_model").as_deref(),
        from_param(p, "api_protocol").ok(),
        param_opt_str(p, "api_key").as_deref(),
    ))
}

/// ai_stream → ai_stream_authed（stream_dir）：写作流（write）事件 → stdout 通知行 `ai-stream`，
/// payload 带 `stream_key`（缺口①：并发流路由键）。conversation_id / cite_context / skill_id /
/// cite_titles 沿原命令忽略（协议形状保持 1:1）
fn ai_stream(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let kind = param_str(p, "kind")?;
    let messages: Vec<ai::provider::Message> = from_param(p, "messages")?;
    let stream_key = param_opt_u64(p, "stream_key").unwrap_or(0);
    to_value(ai::stream_dir(app, home, &kind, &messages, &|event| {
        if let Some(payload) = stream_payload(&event, stream_key) {
            crate::notify("ai-stream", payload);
        }
    }))
}

/// ai_cancel → ai_cancel（ai_cancel_stream：打断在途写作流）
fn ai_cancel(app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    app.ai_cancel_stream();
    to_plain(())
}

/// ai_retrieve → ai_retrieve_authed（retrieve_dir：向量按配置降级）
fn ai_retrieve(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let query = param_str(p, "query")?;
    let k = param_opt_usize(p, "k").unwrap_or(DEFAULT_HITS);
    to_value(ai::retrieve_dir(app, home, &root, &query, k))
}

/// recommend_location（W4Rec）：AI 推荐存放位置（本地向量检索 → 目录聚合 → 两条理由；不出网、只读）
fn recommend_location(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let title = param_opt_str(p, "title");
    let content_hint = param_opt_str(p, "content_hint");
    let exclude = param_opt_str(p, "exclude");
    to_value(ai::recommend::recommend_location_dir(
        app,
        home,
        &root,
        title.as_deref(),
        content_hint.as_deref(),
        exclude.as_deref(),
    ))
}

/// ai_conversations → ai_conversations_authed；分页 {limit, offset}（铁律）
fn ai_conversations(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let items = app
        .db()
        .with_read(&root, |c| ai::conversation_list(c, &root))?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// ai_messages → ai_messages_authed
fn ai_messages(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    to_value(
        app.db()
            .with_read(&root, |c| ai::conversation_history(c, conversation_id)),
    )
}

/// ai_chat_prepare → ai_chat_prepare_authed（chat_prepare_dir：检索 + 技能模板 + 内置工具；
/// MCP 工具摘要经 HUB 全局单例带入，P5 授权过滤与壳同管线）
fn ai_chat_prepare(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let question = param_str(p, "question")?;
    let cite_context = param_opt_str(p, "cite_context");
    let skill_id = param_opt_str(p, "skill_id");
    let skill_params: Option<std::collections::HashMap<String, String>> =
        param_opt(p, "skill_params").unwrap_or(None);
    let cite_titles: Vec<String> = from_param(p, "cite_titles").unwrap_or_default();
    to_value(ai::chat_prepare_dir(
        app,
        home,
        &root,
        &question,
        cite_context.as_deref(),
        skill_id.as_deref(),
        skill_params.as_ref(),
        &cite_titles,
        Some(HUB.as_ref()),
    ))
}

/// ai_relay → ai_relay（relay_dir）：Pi 通道的 HTTP 中继，流事件 → stdout 通知行 `ai-relay`，
/// payload 带 `stream_key`（与 ai-stream 同一缺口①路由合同）
fn ai_relay(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let _ = app;
    let profile = param_str(p, "profile")?;
    let path = param_str(p, "path")?;
    let body = param_str(p, "body")?;
    let stream_key = param_u64(p, "stream_key")?;
    to_value(ai::relay::relay_dir(
        home,
        &profile,
        &path,
        &body,
        stream_key,
        |event| {
            if let Some(payload) = stream_payload(&event, stream_key) {
                crate::notify("ai-relay", payload);
            }
        },
    ))
}

/// 流事件通知的 payload：事件对象顶层并入 `stream_key`（并发流路由键，缺口①）。
/// 序列化失败 = 无通知行（与原 `if let Ok(...)` 语义一致；tagged enum 实际不会失败）
fn stream_payload<T: serde::Serialize>(event: &T, stream_key: u64) -> Option<Value> {
    let mut payload = serde_json::to_value(event).ok()?;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("stream_key".into(), json!(stream_key));
    }
    Some(payload)
}

/// ai_relay_cancel → ai_relay_cancel（relay_cancel_dir）
fn ai_relay_cancel(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let _ = app;
    let stream_key = param_u64(p, "stream_key")?;
    to_plain(ai::relay::relay_cancel_dir(stream_key))
}

/// ai_chat_save → ai_chat_save_authed（chat_save_dir：Pi 通道一轮问答落库）
fn ai_chat_save(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let save: ai::ChatSave = from_param(p, "save")?;
    authorize(app, &save.root)?;
    to_value(ai::chat_save_dir(app, save))
}

/// ai_delete_conversation → ai_delete_conversation_authed
fn ai_delete_conversation(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    to_value(
        app.db()
            .with(&root, |c| ai::conversation_remove(c, conversation_id)),
    )
}

/// ai_fork_conversation → ai_fork_conversation_authed
fn ai_fork_conversation(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    to_value(
        app.db()
            .with(&root, |c| ai::conversation_fork(c, conversation_id)),
    )
}

/// ai_compact_conversation → ai_compact_conversation_authed
fn ai_compact_conversation(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let summary = param_str(p, "summary")?;
    to_value(app.db().with(&root, |c| {
        ai::conversation_compact_save(c, conversation_id, &summary).map(|_| ())
    }))
}

/// ai_rename_conversation → ai_rename_conversation_authed
fn ai_rename_conversation(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let title = param_str(p, "title")?;
    to_value(app.db().with(&root, |c| {
        ai::conversation_rename(c, conversation_id, &title)
    }))
}

/// ai_conversation_runtime → ai_conversation_runtime_authed（T-114：会话级运行时，None = 跟随默认）
fn ai_conversation_runtime(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let runtime = param_opt_str(p, "runtime");
    to_value(app.db().with(&root, |c| {
        ai::conversation_set_runtime(c, conversation_id, runtime.as_deref())
    }))
}

/// ai_conversation_agent_session（T-119）：会话的外部 agent 恢复锚读写。agent_session_id 在场 =
/// 回写后返回现值；缺省 = 只读查询。首轮新会话（spawn 时 id 未落）由前端在 aiChatSave 建会话后补写
fn ai_conversation_agent_session(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let anchor = param_opt_str(p, "agent_session_id");
    // bin crate（nova-core.rs 为根）没有 db 模块：本文件域函数一律走 app_lib:: 前缀
    to_value(app.db().with(&root, |c| {
        if let Some(sid) = anchor.as_deref() {
            app_lib::db::conversation_set_agent_session(c, conversation_id, Some(sid))?;
        }
        app_lib::db::conversation_agent_session(c, conversation_id)
    }))
}

/// ai_delete_message → ai_delete_message_authed（SQL 与原命令逐字同：id + 会话双条件防跨会话误删）
fn ai_delete_message(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let message_id = param_i64(p, "message_id")?;
    to_value(app.db().with(&root, |c| {
        c.execute(
            "DELETE FROM ai_messages WHERE id = ?1 AND conversation_id = ?2",
            params![message_id, conversation_id],
        )
        .map_err(|e| e.to_string())
        .map(|_| ())
    }))
}

// ---- 任务清单 ----

/// todo_list → todo_list；分页 {limit, offset}（铁律）
fn todo_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let items = todo::list(app, &root)?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// todo_create → create_bound（T-151：新建一律绑定来源文档落盘 md——缺省当日日志，
/// note_path 指定目标文档；任务清单手动 / AI 会话同一条路，md 唯一事实源）
fn todo_create(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let text = param_str(p, "text")?;
    let due = param_str(p, "due")?;
    let target = p.get("note_path").and_then(Value::as_str).map(str::to_string);
    let config = settings::load_dir(home);
    to_value(todo::create_bound(app, &root, &text, &due, target.as_deref(), &config))
}

/// todo_set_state → todo_set_state（T-142：源缺失删行在后端核，勾选即删、不报错）
fn todo_set_state(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_i64(p, "id")?;
    let done = p
        .get("done")
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::invalid("缺少参数 done（布尔）"))?;
    to_value(todo::set_state(app, &root, id, done))
}

/// todo_delete → todo_delete
fn todo_delete(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_i64(p, "id")?;
    to_value(todo::delete(app, &root, id))
}

/// todo_edit → todo::edit（T-130③：落库项的文本 / 到期 / 重复 / 提醒时刻 / 四象限标记；
/// 笔记行不认，随 .md 维护）。四象限拖拽与编辑卡保存都走这里（UIUX R3-1/2）
fn todo_edit(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_i64(p, "id")?;
    let text = param_str(p, "text")?;
    let due = p.get("due").and_then(Value::as_str).unwrap_or("");
    let recurrence = p.get("recurrence").and_then(Value::as_str).unwrap_or("");
    let remind = p.get("remind").and_then(Value::as_str).unwrap_or("");
    let important = p.get("important").and_then(Value::as_bool).unwrap_or(false);
    let urgent = p.get("urgent").and_then(Value::as_bool).unwrap_or(false);
    to_value(todo::edit(app, &root, id, &text, due, recurrence, remind, important, urgent))
}

// ---- Bots（T-52 最小版）----

/// bots_list → bots::list（登记表 ∪ bots/*/SOUL.md）
fn bots_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(bots::list(&root))
}

/// bot_create → bots::create（SOUL.md 模板落盘 + 登记；同名已存在即拒绝）
fn bot_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(bots::create(
        &root,
        &param_str(p, "name")?,
        &param_str(p, "persona")?,
    ))
}

/// bot_config → bots::set_config（激活 / 频率 / 常驻会话绑定；None = 保持原值）
fn bot_config(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(bots::set_config(
        &root,
        &param_str(p, "name")?,
        p.get("active").and_then(Value::as_bool),
        param_opt_str(p, "frequency"),
        p.get("conversation_id").and_then(Value::as_i64),
    ))
}

// ---- Projects 读面 ----

/// project_list → project_list；分页 {limit, offset}（铁律）
fn project_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let items = app
        .db()
        .with_read(&root, |c| projects::list_projects(c, &root))?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// project_get → project_get
fn project_get(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with_read(&root, |c| projects::get_project(c, &id)))
}

/// task_list → task_list；过滤参数（project_id/status/due_from/due_to）+ 分页 {limit, offset}（铁律）
fn task_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let project_id = param_opt_str(p, "project_id");
    let status = param_opt_str(p, "status");
    let due_from = param_opt_str(p, "due_from");
    let due_to = param_opt_str(p, "due_to");
    let items = app.db().with_read(&root, |c| {
        projects::list_tasks(c, &root, project_id, status, due_from, due_to)
    })?;
    Ok(to_plain(trim_page(items, page_of(p)))?)
}

/// task_get → task_get
fn task_get(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with_read(&root, |c| projects::get_task(c, &id)))
}

/// project_list_docs → project_list_docs
fn project_list_docs(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with_read(&root, |c| projects::list_docs(c, &id)))
}

/// project_list_activity → project_list_activity（limit/offset 沿原命令语义：limit 钳 1..=200）
fn project_list_activity(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    let limit = param_opt_usize(p, "limit").unwrap_or(20).max(1).min(200);
    let offset = param_opt_usize(p, "offset").unwrap_or(0);
    to_value(
        app.db()
            .with_read(&root, |c| projects::activity_page(c, &id, limit, offset)),
    )
}

/// task_list_deps → task_list_deps
fn task_list_deps(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with_read(&root, |c| projects::list_deps(c, &id)))
}
/// recreate_note → vault::recreate（删除笔记的恢复面：按 trash 记录重建）
fn recreate_note(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(vault::recreate(app, &root, &param_str(p, "target")?))
}

/// ai_tool_execute → HUB.execute（Pi 工具桥的 Rust 端：P5 授权网关与写类逐次确认都在本调用内）
fn ai_tool_execute(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let server = param_str(p, "server")?;
    let tool = param_str(p, "tool")?;
    let arguments = p.get("arguments").cloned().unwrap_or(Value::Null);
    to_value(HUB.execute(None, &server, &tool, &arguments))
}

// ---- 历史版本 ----

/// create_version → versions::create（覆盖写盘前快照同管线）
fn create_version(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(
        versions::create(
            app.db(),
            &root,
            &param_str(p, "path")?,
            &param_str(p, "kind")?,
        )
        .map(|_| ()),
    )
}

/// list_versions → versions::list
fn list_versions(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(versions::list(app.db(), &root, &param_str(p, "path")?))
}

/// read_version → versions::read
fn read_version(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(versions::read(
        app.db(),
        &root,
        &param_str(p, "path")?,
        param_i64(p, "id")?,
    ))
}

/// restore_version → versions::restore（恢复前自动快照同管线）
fn restore_version(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(versions::restore(app, &root, &param_str(p, "path")?, param_i64(p, "id")?).map(|_| ()))
}

// ---- 附件（ADR-058 图片管线） ----

/// save_attachment → attachments::save（image_dir 从 NOVA_HOME 设置解析，同句柄分支）
fn save_attachment(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let dir = settings::load_dir(home).image_dir;
    to_value(attachments::save(
        app,
        &root,
        &dir,
        &param_str(p, "name")?,
        &param_str(p, "data")?,
    ))
}

/// attachment_ref_count → attachments::ref_count
fn attachment_ref_count(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(attachments::ref_count(
        app,
        &root,
        &param_str(p, "path")?,
        &param_str(p, "exclude")?,
    ))
}

// ---- 遥测（18 §12：WebView 只组装事件，发送与校验在 Rust） ----

/// telemetry_set_enabled → telemetry_set_enabled（同意开关 + install_id 同步，无 root）
fn telemetry_set_enabled(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    telemetry::telemetry_set_enabled(param_bool(p, "enabled")?, param_opt_str(p, "install_id"));
    to_plain(())
}

/// telemetry_crash_pending → 待确认崩溃队列（国内口径 T-124）：[{ts,kind,code}]，无则空数组
fn telemetry_crash_pending(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let items: Vec<serde_json::Value> = telemetry::crash_pending_read(home)
        .into_iter()
        .map(|(kind, code)| serde_json::json!({ "kind": kind, "code": code }))
        .collect();
    to_value(Ok(items))
}

/// telemetry_crash_resolve → 确认结果落盘：send=true 逐条上报（门禁照旧）后清空，false 只清空
fn telemetry_crash_resolve(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let sent = telemetry::crash_pending_resolve(home, param_bool(p, "send")?);
    to_value(Ok(serde_json::json!({ "sent": sent })))
}

/// telemetry_send → telemetry_send（全程丢弃式失败：表外事件/字段/端点不发，同 Tauri）
fn telemetry_send(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    telemetry::telemetry_send(
        param_str(p, "install_id")?,
        param_str(p, "ts")?,
        param_str(p, "event")?,
        from_param::<serde_json::Map<String, Value>>(p, "payload")?,
    );
    to_plain(())
}
fn param_bool(p: &Value, key: &str) -> Result<bool, RpcError> {
    p.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::invalid(format!("缺少参数 {key}（布尔）")))
}
// ---- AI Research（W1：任务表六态状态机 + 检索/抓取工具） ----

/// research_list → research::list
fn research_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(app.db().with_read(&root, |c| ai::research::list(c, &root)))
}

/// research_create → research::create
fn research_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (question, provider) = (param_str(p, "question")?, param_str(p, "provider")?);
    to_value(app.db().with(&root, |c| {
        ai::research::create(c, &root, &question, &provider)
    }))
}

/// research_patch → research::patch（六态状态机流转校验同源）
fn research_patch(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, task_patch) = (param_str(p, "id")?, from_param(p, "task_patch")?);
    to_value(
        app.db()
            .with(&root, |c| ai::research::patch(c, &id, task_patch)),
    )
}

/// research_cancel → research::cancel
fn research_cancel(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with(&root, |c| ai::research::cancel(c, &id)))
}

/// research_sweep → research::sweep（启动清扫同管线：超时任务清扫）
fn research_sweep(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(app.db().with(&root, ai::research::sweep))
}

/// research_save_report → research::save_report（报告落盘：root 授权 + safe_join + 原子写 + 索引）
fn research_save_report(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let folder = settings::load_dir(home).pages_folder;
    to_value(ai::research::save_report(
        app,
        &root,
        &param_str(p, "id")?,
        &folder,
        &param_str(p, "content")?,
    ))
}

/// research_search → research::chain_search（Key 在 relay 的 search_target 里从钥匙串取出，
/// 只留在 Rust；链内每级失败/跳过记进 notices，全链失败才终局）
fn research_search(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let dir = home.to_path_buf();
    let research = ai::GlobalAi::load(&dir).research;
    let max = param_opt_usize(p, "max")
        .unwrap_or(research.max_sources)
        .clamp(1, 20);
    let query = param_str(p, "query")?;
    to_plain(ai::research::chain_search(&research, |engine| {
        ai::research::engine_attempt(&dir, engine, &research, &query, max)
    }))
}
/// research_fetch → ai::relay::fetch_public_text（SSRF 闸门在 relay；正文 ≤16KB 同口径）
fn research_fetch(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let doc = ai::relay::fetch_public_text(&param_str(p, "url")?, &|| false)?;
    to_plain(
        doc.text
            .chars()
            .take(ai::research::SOURCE_BODY_LIMIT)
            .collect::<String>(),
    )
}

/// research_set_config → research::apply_config_dir（配置段 + 两把 Key 三态语义）
fn research_set_config(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(ai::research::apply_config_dir(
        home,
        &from_param::<ai::research::ResearchConfigPatch>(p, "patch")?,
    ))
}

/// research_test_connection → research::engine_attempt（对指定引擎真发一次 1 条结果搜索）
fn research_test_connection(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let dir = home.to_path_buf();
    let research = ai::GlobalAi::load(&dir).research;
    let hits = ai::research::engine_attempt(
        &dir,
        &param_str(p, "engine")?,
        &research,
        "knowledge base",
        1,
    )?;
    to_plain(hits.len())
}

fn param_opt<T: serde::de::DeserializeOwned>(p: &Value, key: &str) -> Result<Option<T>, RpcError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|e| RpcError::invalid(format!("参数 {key} 形状不对：{e}"))),
    }
}

// ---- Projects/Tasks 写面 ----

/// project_create → projects::create_project
fn project_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (name, goal, priority) = (
        param_str(p, "name")?,
        param_str(p, "goal")?,
        param_str(p, "priority")?,
    );
    to_value(app.db().with(&root, |c| {
        projects::create_project(c, &root, &name, &goal, &priority)
    }))
}

/// project_patch → projects::patch_project
fn project_patch(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, patch) = (param_str(p, "id")?, from_param(p, "patch")?);
    to_value(
        app.db()
            .with(&root, |c| projects::patch_project(c, &root, &id, patch)),
    )
}

/// project_delete → projects::delete_project
fn project_delete(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(
        app.db()
            .with(&root, |c| projects::delete_project(c, &root, &id)),
    )
}

/// project_add_decision → projects::add_decision
fn project_add_decision(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, text) = (param_str(p, "id")?, param_str(p, "text")?);
    to_value(
        app.db()
            .with(&root, |c| projects::add_decision(c, &root, &id, &text)),
    )
}

/// task_create → projects::create_task
fn task_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (project_id, title, notes, priority, due_date, parent_id) = (
        param_str(p, "project_id")?,
        param_str(p, "title")?,
        param_str(p, "notes")?,
        param_str(p, "priority")?,
        param_str(p, "due_date")?,
        param_str(p, "parent_id")?,
    );
    to_value(app.db().with(&root, |c| {
        projects::create_task(
            c,
            &root,
            &project_id,
            &title,
            &notes,
            &priority,
            &due_date,
            &parent_id,
        )
    }))
}

/// task_patch → projects::patch_task + 发射点收尾（EVT_TASK_UPDATED 登记与推送）
fn task_patch(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, patch) = (param_str(p, "id")?, from_param(p, "patch")?);
    let task = app
        .db()
        .with(&root, |c| projects::patch_task(c, &root, &id, patch))?;
    automation::dispatch_and_launch(app, &root, automation::EVT_TASK_UPDATED, &task.id);
    to_plain(task)
}

/// task_delete → projects::delete_task
fn task_delete(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(
        app.db()
            .with(&root, |c| projects::delete_task(c, &root, &id)),
    )
}

/// task_move_status → projects::move_task_status
fn task_move_status(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, to) = (param_str(p, "id")?, param_str(p, "to")?);
    let task = app
        .db()
        .with(&root, |c| projects::move_task_status(c, &root, &id, &to))?;
    // 发射点收尾（T-57 工作流联动）：状态变更事件登记工作流 + 实时推送（与 task_patch 同型）
    automation::dispatch_and_launch(app, &root, automation::EVT_TASK_UPDATED, &task.id);
    to_plain(task)
}

/// task_reorder → projects::reorder_task
fn task_reorder(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, before_id) = (param_str(p, "id")?, param_str(p, "before_id")?);
    to_value(
        app.db()
            .with(&root, |c| projects::reorder_task(c, &root, &id, &before_id)),
    )
}

/// task_add_dep → projects::add_dep
fn task_add_dep(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, depends_on) = (param_str(p, "id")?, param_str(p, "depends_on")?);
    to_value(
        app.db()
            .with(&root, |c| projects::add_dep(c, &root, &id, &depends_on)),
    )
}

/// task_remove_dep → projects::remove_dep
fn task_remove_dep(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, depends_on) = (param_str(p, "id")?, param_str(p, "depends_on")?);
    to_value(
        app.db()
            .with(&root, |c| projects::remove_dep(c, &id, &depends_on)),
    )
}

/// project_link_doc → projects::link_doc（事件语义同原命令：research → research_completed）
fn project_link_doc(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, doc_path) = (param_str(p, "id")?, param_str(p, "doc_path")?);
    let (research, _) = app.db().with(&root, |c| {
        projects::link_doc(c, Path::new(&root), &root, &id, &doc_path)
    })?;
    to_plain(if research {
        "research_completed".to_string()
    } else {
        "doc_changed".to_string()
    })
}

/// project_unlink_doc → projects::unlink_doc
fn project_unlink_doc(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, doc_path) = (param_str(p, "id")?, param_str(p, "doc_path")?);
    to_value(app.db().with(&root, |c| {
        projects::unlink_doc(c, &root, &id, &doc_path).map(|_| ())
    }))
}

/// project_save_summary → projects::save_summary（summary 落盘；folder 从 NOVA_HOME 设置解析）
fn project_save_summary(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let folder = settings::load_dir(home).pages_folder;
    to_value(projects::save_summary(
        app,
        &root,
        &param_str(p, "id")?,
        &folder,
        &param_str(p, "content")?,
    ))
}

// ---- Work OS Orchestrator（V14 三表 + 七段状态机） ----

/// run_create → orchestrator::create_run（context_refs 预置引用原样并入）
fn run_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let goal = param_str(p, "goal")?;
    let refs: Vec<orchestrator::ContextRef> = param_opt(p, "context_refs")?.unwrap_or_default();
    let view = app
        .db()
        .with(&root, |c| -> app_lib::util::Res<orchestrator::RunView> {
            let view = orchestrator::create_run(
                c,
                &root,
                &param_opt_str(p, "project_id").unwrap_or_default(),
                &param_opt_str(p, "task_id").unwrap_or_default(),
                &goal,
                &param_opt_str(p, "runtime").unwrap_or_else(|| "pi".into()),
            )?;
            if !refs.is_empty() {
                let refs = serde_json::to_string(&refs).map_err(|e| e.to_string())?;
                c.execute(
                    "UPDATE agent_runs SET context_refs_json = ?2, updated_at = ?3 WHERE id = ?1",
                    params![view.id, refs, app_lib::util::now_secs()],
                )
                .map_err(str_err)?;
            }
            Ok(view)
        })?;
    to_plain(view)
}

fn str_err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// run_get → orchestrator::get_run
fn run_get(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(app.db().with_read(&root, |c| orchestrator::get_run(c, &id)))
}

/// run_list → orchestrator::list_runs
fn run_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (project_id, task_id) = (param_opt(p, "project_id")?, param_opt(p, "task_id")?);
    to_value(app.db().with_read(&root, |c| {
        orchestrator::list_runs(c, &root, project_id, task_id)
    }))
}

/// run_plan → orchestrator::plan_run（AiRt 双形态 Plan 生成）
fn run_plan(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(orchestrator::plan_run(app, &root, &param_str(p, "id")?))
}

/// run_approve_plan → orchestrator::approve_plan
fn run_approve_plan(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, edited_plan) = (param_str(p, "id")?, param_opt_str(p, "edited_plan"));
    to_value(app.db().with(&root, |c| {
        orchestrator::approve_plan(c, &root, &id, edited_plan.as_deref())
    }))
}

/// run_cancel → orchestrator::cancel_run
fn run_cancel(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(
        app.db()
            .with(&root, |c| orchestrator::cancel_run(c, &root, &id)),
    )
}

/// run_patch_steps → orchestrator::patch_run + 发射点收尾（run.state_changed）
fn run_patch_steps(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    let patch = from_param(p, "patch")?;
    let view = app
        .db()
        .with(&root, |c| orchestrator::patch_run(c, &root, &id, patch))?;
    automation::dispatch_and_launch(app, &root, automation::EVT_RUN_STATE_CHANGED, &id);
    to_plain(view)
}

/// run_execute → orchestrator::execute_dir（runtime 分派 + 发射点收尾，同原命令体）
fn run_execute(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(orchestrator::execute_dir(app, &root, &param_str(p, "id")?))
}

/// run_deliver → orchestrator::deliver_dir（runtime 分派落盘；folder 从 NOVA_HOME 设置解析）
fn run_deliver(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let folder = settings::load_dir(home).pages_folder;
    to_value(orchestrator::deliver_dir(
        app,
        &root,
        &param_str(p, "id")?,
        &folder,
        &param_str(p, "title")?,
        &param_str(p, "content")?,
    ))
}

/// run_submit_review → orchestrator::submit_review
fn run_submit_review(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, review) = (
        param_str(p, "id")?,
        p.get("review").cloned().unwrap_or(Value::Null),
    );
    to_value(app.db().with(&root, |c| {
        orchestrator::submit_review(c, &root, &id, review)
    }))
}

/// run_confirm_memory → orchestrator::confirm_memory（经验提炼落盘）
fn run_confirm_memory(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let folder = settings::load_dir(home).pages_folder;
    to_value(orchestrator::confirm_memory(
        app,
        &root,
        &param_str(p, "id")?,
        &folder,
        from_param(p, "memories")?,
    ))
}

/// run_sweep → orchestrator::sweep_runs（启动清扫同管线）
fn run_sweep(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(app.db().with(&root, |c| orchestrator::sweep_runs(c, &root)))
}

/// artifact_list → orchestrator::list_artifacts
fn artifact_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (run_id, task_id) = (param_opt(p, "run_id")?, param_opt(p, "task_id")?);
    to_value(app.db().with_read(&root, |c| {
        orchestrator::list_artifacts(c, &root, run_id, task_id)
    }))
}

/// memory_list → orchestrator::list_memories
fn memory_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let run_id = param_opt(p, "run_id")?;
    to_value(
        app.db()
            .with_read(&root, |c| orchestrator::list_memories(c, &root, run_id)),
    )
}

/// home_overview → orchestrator::home_snapshot
fn home_overview(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(
        app.db()
            .with_read(&root, |c| orchestrator::home_snapshot(c, &root)),
    )
}

// ---- Agent 任务（T-76：内存登记 + claude/codex CLI 无状态会话，事件走通知行；T-54 坞消费 spawn 事件） ----

/// agent_spawn → agent_task::spawn（登记 running 立即返回；执行线程的步骤/终态走
/// `agent-task` 通知行。runtime 缺省 claude；timeout_secs 缺省 600 秒看门狗；
/// origin 缺省 task，T-114 对话级轮次传 chat=事件只进 transcript 不建运行卡）
fn agent_spawn(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let task = param_str(p, "task")?;
    let runtime = param_opt_str(p, "runtime").unwrap_or_else(|| "claude".into());
    let timeout = param_opt_u64(p, "timeout_secs").unwrap_or(agent_task::RUN_TIMEOUT_SECS);
    let origin = param_opt_str(p, "origin").unwrap_or_else(|| "task".into());
    // T-119：对话级轮次带 conversation_id——外部运行时据此读/写 ai_conversations.agent_session_id 恢复锚
    let conversation_id = p.get("conversation_id").and_then(Value::as_i64);
    to_value(agent_task::spawn(
        app, &root, &task, &runtime, timeout, &origin, conversation_id,
    ))
}

/// agent_scan（T-114）：并发探测本机 agent CLI（`--version`，1.5s 超时），结果落 settings。
/// 首扫（此前没有扫描结果）默认全启用，系统 pi 在场则默认运行时 = pi；重扫保留既有启停。
/// 不触仓库，免 root/authorize（同 agent_detect）
fn agent_scan(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let found = agent_gateway::scan_agents();
    let mut s = settings::load_dir(home);
    let first = s.agents_found.is_empty();
    s.agents_found = found;
    if first {
        s.agents_enabled = s.agents_found.iter().map(|a| a.id.clone()).collect();
        if s.agents_found.iter().any(|a| a.id == "pi") {
            s.agent_default_runtime = Some("pi".into());
        }
    }
    let s = s.sanitize();
    settings::set_dir(home, s.clone()).map_err(RpcError::invalid)?;
    Ok(
        json!({ "found": s.agents_found, "enabled": s.agents_enabled, "default": s.agent_default_runtime }),
    )
}

/// agent_status → agent_task::status（未知 id 回 null，前端按缺省态渲染）
fn agent_status(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_plain(agent_task::status(&param_str(p, "id")?))
}

/// agent_kill → agent_task::kill（杀子进程；终态由执行线程统一收口）
fn agent_kill(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_plain(agent_task::kill(&param_str(p, "id")?))
}

/// agent_save_result → agent_task::save_result（产物确认门落盘；folder 从 NOVA_HOME 设置解析）
fn agent_save_result(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let folder = settings::load_dir(home).pages_folder;
    to_value(agent_task::save_result(
        app,
        &root,
        &folder,
        &param_str(p, "title")?,
        &param_str(p, "content")?,
    ))
}

/// agent_detect → 网关 CLI 可用性探测（T-56：派活卡据此把未安装的适配器置灰并提示；
/// 不触仓库，免 root/authorize）
fn agent_detect(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let runtime = param_opt_str(p, "runtime").unwrap_or_else(|| "claude".into());
    let (ok, message) = match agent_gateway::gateway_of(&runtime) {
        Err(e) => (false, e),
        Ok(g) => g
            .detect()
            .map_or_else(|e| (false, e), |()| (true, String::new())),
    };
    to_value(Ok(
        json!({ "runtime": runtime, "ok": ok, "message": message }),
    ))
}

// ---- Automation（V16 四表 + 四发射点 + 工作流运行时） ----

/// workflow_create → automation::create_workflow
fn workflow_create(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (name, definition) = (
        param_str(p, "name")?,
        p.get("definition").cloned().unwrap_or(Value::Null),
    );
    to_value(app.db().with(&root, |c| {
        automation::create_workflow(c, &root, &name, definition)
    }))
}

/// workflow_get → automation::get_workflow
fn workflow_get(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = param_str(p, "id")?;
    to_value(
        app.db()
            .with_read(&root, |c| automation::get_workflow(c, &id)),
    )
}

/// workflow_list → automation::list_workflows（先顺手迁掉 T-61 旧技能编排定义；失败只记日志重试）
fn workflow_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let _ = automation::migrate_legacy_workflows(app, &root);
    to_value(
        app.db()
            .with_read(&root, |c| automation::list_workflows(c, &root)),
    )
}

/// workflow_delete → automation::delete_workflow（定义 + 全部运行与节点日志同删）
fn workflow_delete(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    let id = param_str(p, "id")?;
    authorize(app, &root)?;
    to_value(
        app.db()
            .with(&root, |c| automation::delete_workflow(c, &root, &id))
            .map(|_| true),
    )
}

/// workflow_patch → automation::patch_workflow
fn workflow_patch(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (id, patch) = (param_str(p, "id")?, from_param(p, "patch")?);
    to_value(
        app.db()
            .with(&root, |c| automation::patch_workflow(c, &id, patch)),
    )
}

/// workflow_run → automation::start_manual_run + set_run_state + execute_run
/// （AiRt::Dir(NOVA_HOME)：sidecar 形态与 Tauri 的 ai::current(app) 同一回落）
fn workflow_run(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let rt = ai::AiRt::Dir(home.to_path_buf());
    let id = param_str(p, "id")?;
    let run = app
        .db()
        .with(&root, |c| automation::start_manual_run(c, &root, &id))?;
    app.db().with(&root, |c| {
        automation::set_run_state(c, &root, &run.id, "running")
    })?;
    to_value(automation::execute_run(app, Some(&rt), &root, &run.id))
}

/// workflow_run_resume → automation::resume_run（自首个未完成节点续跑）
fn workflow_run_resume(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let rt = ai::AiRt::Dir(home.to_path_buf());
    to_value(automation::resume_run(
        app,
        Some(&rt),
        &root,
        &param_str(p, "run_id")?,
    ))
}

/// workflow_run_cancel → automation::cancel_run
fn workflow_run_cancel(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let run_id = param_str(p, "run_id")?;
    to_value(
        app.db()
            .with(&root, |c| automation::cancel_run(c, &root, &run_id)),
    )
}

/// workflow_run_approve → automation::approve_run（审批后收尾或重跑）
fn workflow_run_approve(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let rt = ai::AiRt::Dir(home.to_path_buf());
    to_value(automation::approve_run(
        app,
        Some(&rt),
        &root,
        &param_str(p, "run_id")?,
        param_bool(p, "approved")?,
    ))
}

/// workflow_runs → automation::list_runs
fn workflow_runs(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(
        app.db()
            .with_read(&root, |c| automation::list_runs(c, &root)),
    )
}

/// workflow_node_logs → automation::list_node_logs
fn workflow_node_logs(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let run_id = param_str(p, "run_id")?;
    to_value(
        app.db()
            .with_read(&root, |c| automation::list_node_logs(c, &run_id)),
    )
}

/// __workflow_script_complete → automation::complete_script（桌面壳脚本沙箱回传：utilityProcess
/// 跑完 / 超时杀进程后带 id 送回；`__` 前缀 = 壳内部命令，renderer 永不可达）
fn workflow_script_complete(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let id = param_str(p, "id")?;
    let ok = param_bool(p, "ok")?;
    let output = p.get("output").cloned().unwrap_or(Value::Null);
    let error = p
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    Ok(json!({ "resolved": automation::complete_script(&id, ok, output, &error) }))
}

/// automation_catchup_run → automation::catchup_run（提示卡 [补跑一次]：摘待决 + 补一条 schedule 运行）
fn automation_catchup_run(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let workflow_id = param_str(p, "workflow_id")?;
    to_value(automation::catchup_run(app, &root, &workflow_id))
}

/// automation_catchup_skip → automation::catchup_skip（提示卡 [跳过]：摘待决 + 锚点前移）
fn automation_catchup_skip(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let workflow_id = param_str(p, "workflow_id")?;
    to_value(
        app.db()
            .with(&root, |c| automation::catchup_skip(c, &root, &workflow_id))
            .map(|_| true),
    )
}

/// automation_catchup_pending → automation::catchup_pending（视图挂载恢复提示卡：待决任务 + 名称）
fn automation_catchup_pending(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(app.db().with_read(&root, |c| automation::catchup_pending(c, &root)))
}

/// automation_agent_complete → automation::complete_agent_pi（渲染层 pi 工具轮回传；id 对不上 = 静默丢弃）
fn automation_agent_complete(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let id = param_str(p, "id")?;
    let ok = param_bool(p, "ok")?;
    let output = p.get("output").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let error = p.get("error").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    Ok(json!({ "resolved": automation::complete_agent_pi(&id, ok, output, &error) }))
}

/// workflow_sweep → automation::sweep_runs（启动清扫同管线）
fn workflow_sweep(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(app.db().with(&root, |c| automation::sweep_runs(c, &root)))
}

/// automation_events → automation::list_events（触发历史）
fn automation_events(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(
        app.db()
            .with_read(&root, |c| automation::list_events(c, &root, 100)),
    )
}

/// automation_webhook → automation::webhook_trigger（T-58 Webhook 外部事件源；桌面壳 loopback
/// HTTP 面 automationWebhook.ts 收 POST 后走这里。token 比对在 Rust；载荷限长双层各守一道）
fn automation_webhook(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let token = param_str(p, "token")?;
    let body = p.get("body").cloned().unwrap_or(Value::Null);
    if body.to_string().len() > WEBHOOK_BODY_MAX {
        return Err(RpcError::business(format!(
            "请求体超过上限（{WEBHOOK_BODY_MAX} 字节）"
        )));
    }
    // 壳契约（automationWebhook.ts）= {started:[run_id...]} 对象 → 202；null = token 不命中 → 401。
    // T-98②：lib 返回裸 Vec<String>，曾直接序列化成数组导致壳判形失败回 503——这里统一包一层
    match automation::webhook_trigger(app, &root, &token, body)? {
        None => Ok(Value::Null),
        Some(runs) => Ok(json!({ "started": runs })),
    }
}

/// automation_event_replay → automation::replay_event（T-58：触发历史一条事件以相同载荷再触发一次）
fn automation_event_replay(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(automation::replay_event(
        app,
        &root,
        &param_str(p, "event_id")?,
    ))
}

// ---- Skills 本地技能（N3b：文件夹导入、启停、删除；清单变化经 skills-changed 通知行） ----

/// skills_list → skills::load_all_sources（全源清单；root 只用于库级目录发现，不属 B4 授权面——
/// 同 Tauri 原命令无 authorize 口径）
fn skills_list(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let skills = skills::skills_dir_at(home)?;
    let state = skills::load_state_dir(home);
    to_plain(skills::load_all_sources(
        &skills,
        param_opt_str(p, "root").as_deref(),
        home,
        &state.enabled,
    ))
}

/// skills_install → skills::install_dir（装上即可选；成功广播 skills-changed）
fn skills_install(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let view = skills::install_dir(Path::new(&param_str(p, "path")?), home)?;
    crate::notify("skills-changed", json!({}));
    to_plain(view)
}

/// skills_set_enabled → skills::set_enabled_dir
fn skills_set_enabled(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    skills::set_enabled_dir(home, &param_str(p, "id")?, param_bool(p, "enabled")?)?;
    crate::notify("skills-changed", json!({}));
    to_plain(())
}

/// skills_uninstall → skills::uninstall_dir（内置不可卸载同校验）
fn skills_uninstall(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    skills::uninstall_dir(home, &param_str(p, "id")?)?;
    crate::notify("skills-changed", json!({}));
    to_plain(())
}

/// skills_sync_vault → skills::sync_vault_dir（T-61 跨库技能同步：全局已启用用户技能 → 库
/// .nova/skills/ 副本，切库按库加载；新同步非空时广播 skills-changed）
fn skills_sync_vault(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let synced = skills::sync_vault_dir(home, &root)?;
    if !synced.is_empty() {
        crate::notify("skills-changed", json!({}));
    }
    to_plain(synced)
}

// ---- Skills copy-on-edit（T-110：内置只读模板 → 库级 .nova/skills 用户副本，编辑落副本）----

/// skills_edit_copy → skills::edit_copy_dir（已有副本直接返回；写库面，B4 授权同 sync_vault）
fn skills_edit_copy(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let copy = skills::edit_copy_dir(skills::pkg_src(), home, &root, &param_str(p, "id")?)?;
    crate::notify("skills-changed", json!({}));
    to_plain(copy.to_string_lossy().into_owned())
}

/// skills_files → skills::files_dir（副本内文件清单）
fn skills_files(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(skills::files_dir(&root, &param_str(p, "id")?))
}

/// skills_read_file → skills::read_file_dir（副本内一个文件的 UTF-8 正文）
fn skills_read_file(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(skills::read_file_dir(
        &root,
        &param_str(p, "id")?,
        &param_str(p, "rel")?,
    ))
}

/// skills_write_file → skills::write_file_dir（SKILL.md 校验失败整笔不落盘；首次写前快照在 Rust）。
/// 写 SKILL.md 会改清单展示（name/description），照 skills_install 口径广播 skills-changed
fn skills_write_file(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let rel = param_str(p, "rel")?;
    skills::write_file_dir(&root, &param_str(p, "id")?, &rel, &param_str(p, "content")?)?;
    if rel == "SKILL.md" {
        crate::notify("skills-changed", json!({}));
    }
    to_plain(())
}

/// skills_new → skills::new_dir（模板骨架落 <库>/.nova/skills/<新id>，返回新 id）
fn skills_new(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let id = skills::new_dir(
        &root,
        &param_str(p, "name")?,
        &param_opt_str(p, "description").unwrap_or_default(),
    )?;
    crate::notify("skills-changed", json!({}));
    to_plain(id)
}

/// skills_discard_copy → skills::discard_copy_dir（删库级副本，load 随即回落内置/原版）
fn skills_discard_copy(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    skills::discard_copy_dir(&root, &param_str(p, "id")?)?;
    crate::notify("skills-changed", json!({}));
    to_plain(())
}

/// skills_newer_version → skills::newer_version_dir（行尾「有新版」徽标的唯一依据）
fn skills_newer_version(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(skills::newer_version_dir(
        skills::pkg_src(),
        &root,
        &param_str(p, "id")?,
    ))
}

// ---- Skills 外部商店（T-129：Claude/Agents/Codex 技能目录扫描 + 一键导入；非库内面，无 authorize）----

/// skills_scan_external → skills::scan_external_dir（扫描源在用户主目录，不在 $NOVA_HOME）
fn skills_scan_external(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(skills::scan_external_dir(&skills::user_home()?))
}

/// skills_import → skills::import_paths（单导/全导同命令；成功广播 skills-changed）
fn skills_import(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let paths = from_param::<Vec<String>>(p, "paths")?;
    let skills = skills::skills_dir_at(home)?;
    let mut state = skills::load_state_dir(home);
    let out = skills::import_paths(&paths, &skills, &mut state);
    skills::save_state_dir(home, &state)?;
    if !out.imported.is_empty() {
        crate::notify("skills-changed", json!({}));
    }
    to_plain(out)
}


// ---- 插件系统 v0（ADR-052：清单校验/安装卸载 + 按插件 id 隔离的设置存储） ----

/// plugin_list → plugin::list_dir
fn plugin_list(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::list_dir(home))
}

/// plugin_install → plugin::install_from_dir / install_from_zip（目录或 zip，装后默认停用）
fn plugin_install(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let plugins = home.join("plugins");
    let src = PathBuf::from(param_str(p, "path")?);
    let (id, m) = if src.is_dir() {
        plugin::install_from_dir(&src, &plugins)?
    } else if src
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("zip"))
        .unwrap_or(false)
    {
        plugin::install_from_zip(&src, &plugins)?
    } else {
        return Err("请选择插件目录或 .zip 文件".into());
    };
    // 病类 D：默认停用态落盘失败 → 重启后启用态回弹，error 留痕（docs/error-handling.md）
    if let Err(e) = plugin::set_enabled(home, &id, false) {
        tracing::error!("插件 {id} 默认停用态落盘失败：{e}");
    }
    to_plain(m)
}

/// plugin_uninstall → plugin::uninstall（官方插件不可卸载同校验）
fn plugin_uninstall(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::uninstall(home, &param_str(p, "id")?).map(|_| ()))
}

/// plugin_set_enabled → plugin::set_enabled
fn plugin_set_enabled(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::set_enabled(
        home,
        &param_str(p, "id")?,
        param_bool(p, "enabled")?,
    ))
}

/// plugin_storage_get/set → plugin::storage_get / storage_set（settings.storage 权限域）
fn plugin_storage_get(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::storage_get(
        home,
        &param_str(p, "id")?,
        &param_str(p, "key")?,
    ))
}

fn plugin_storage_set(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::storage_set(
        home,
        &param_str(p, "id")?,
        &param_str(p, "key")?,
        p.get("value").cloned().unwrap_or(Value::Null),
    ))
}

/// plugin_data_get/set → plugin::extra_get / extra_set（插件透传数据）
fn plugin_data_get(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::extra_get(home, &param_str(p, "id")?))
}

fn plugin_data_set(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::extra_set(
        home,
        &param_str(p, "id")?,
        p.get("extra").cloned().unwrap_or(Value::Null),
    ))
}

/// plugin_market_list → plugin::market_list（GitHub 索引仅展示 + 跳转，本期不做在线装）
fn plugin_market_list(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::market_list())
}

/// plugin_available_list → plugin::available_list（T-121 ④d：随包可安装清单，装后消失）
fn plugin_available_list(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::available_list(home))
}

/// plugin_install_from_resources → plugin::install_from_resources（复用 install_from_dir 校验链）
fn plugin_install_from_resources(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let (id, m) = plugin::install_from_resources(&param_str(p, "id")?, home)?;
    to_value(Ok(serde_json::json!({ "id": id, "name": m.name, "version": m.version, "entry": m.entry, "permissions": m.permissions })))
}

/// plugin_open_repo → plugin::open_repo（https://github.com 白名单校验 + 原生浏览器）
fn plugin_open_repo(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(plugin::open_repo(&param_str(p, "url")?))
}

/// __plugin_serve → plugin::respond（壳 loopback 回源；status/content_type/csp/body_b64）
fn plugin_serve(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let plugins = home.join("plugins");
    let resp = plugin::respond(&plugins, &param_str(p, "path")?, |id| {
        plugin::manifest_of(&plugins, id)
    });
    Ok(
        json!({ "status": resp.status, "content_type": resp.content_type, "csp": resp.csp, "body": b64_of(&resp.body) }),
    )
}

// ---- WebDAV 受控网络桥 ----

/// webdav_exec → webdav::exec（宿主代执行网络 I/O，插件不直接持网络栈）
fn webdav_exec(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(webdav::exec(from_param(p, "config")?, from_param(p, "op")?))
}

// ---- 沙箱插件受控网络桥（T-121 ④c，ADR-062）：宿主代执行，插件零直连 ----

/// hub_exec → hub::exec（信息中心 https 抓取；URL 校验 + 10MiB/30s 帽在宿主）
fn hub_exec(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    to_value(hub::exec(&param_str(p, "url")?))
}

/// picgo_exec → picgo::exec（PicGo 本机回环探活/上传；host 强校验 127.0.0.1 在宿主）
fn picgo_exec(_app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let config: serde_json::Value = from_param(p, "config")?;
    let server = config.get("server").and_then(|v| v.as_str()).unwrap_or("");
    let op: picgo::PicgoOp = from_param(p, "op")?;
    to_value(picgo::exec(server, op))
}

// ---- 账号（W3a / ADR-049）：全部 HTTP 在 Rust 侧执行；不携带 root，不在 B4 范围 ----

/// account_register → account::do_register
fn account_register(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_register(
        &account::transport(),
        &base,
        &param_str(p, "email")?,
        &param_str(p, "password")?,
    ))
}

/// account_login → account::do_login（device_id 首次生成后持久化到配置目录 account.json）
fn account_login(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    let device = account::device_id(home).map_err(|e| account::AccountError::new("KEYRING", e))?;
    to_acct(account::do_login(
        &account::transport(),
        &base,
        &param_str(p, "email")?,
        &param_str(p, "password")?,
        &device,
    ))
}

/// account_logout → account::do_logout（尽力通知服务器吊销，失败不阻塞本地登出）
fn account_logout(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_acct(Ok(account::do_logout(
        &account::transport(),
        &account::api_base_dir(home)?,
    )))
}

/// account_refresh → account::refresh_and_persist（无令牌或失效 → NEED_RELOGIN）
fn account_refresh(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(
        account::refresh_and_persist(&account::transport(), &base)
            .map(|_| account::logged_in_state()),
    )
}

/// account_devices → account::do_devices
fn account_devices(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_acct(account::do_devices(
        &account::transport(),
        &account::api_base_dir(home)?,
    ))
}

/// account_unbind → account::do_unbind（返回解绑后的设备列表，省一次往返）
fn account_unbind(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_unbind(
        &account::transport(),
        &base,
        param_str(p, "device_id")?.trim(),
    ))
}

/// account_delete_account → account::do_delete_account（7 天冷静期）
fn account_delete_account(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_acct(account::do_delete_account(
        &account::transport(),
        &account::api_base_dir(home)?,
    ))
}

/// account_cancel_delete → account::do_cancel_delete
fn account_cancel_delete(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_acct(account::do_cancel_delete(
        &account::transport(),
        &account::api_base_dir(home)?,
    ))
}

/// account_get_state → account::get_state（内存会话投影，无网络）
fn account_get_state(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(account::get_state())
}

/// account_entitlements → account::do_entitlements（未登录短路 NEED_RELOGIN 不发请求）
fn account_entitlements(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_acct(account::do_entitlements(
        &account::transport(),
        &account::api_base_dir(home)?,
    ))
}

/// account_unbind_request → account::do_unbind_request（免登录解绑验证码请求，409 死锁出口）
fn account_unbind_request(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_unbind_request(
        &account::transport(),
        &base,
        &param_str(p, "email")?,
        &param_str(p, "device_id")?,
    ))
}

/// account_unbind_confirm → account::do_unbind_confirm
fn account_unbind_confirm(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_unbind_confirm(
        &account::transport(),
        &base,
        &param_str(p, "email")?,
        &param_str(p, "device_id")?,
        &param_str(p, "code")?,
    ))
}

/// account_recover_request → account::do_recover_request（找回令牌邮件）
fn account_recover_request(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_recover_request(
        &account::transport(),
        &base,
        &param_str(p, "email")?,
    ))
}

/// account_recover_confirm → account::do_recover_confirm（令牌 + 新密码；服务端吊销全部 refresh）
fn account_recover_confirm(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_recover_confirm(
        &account::transport(),
        &base,
        &param_str(p, "token")?,
        &param_str(p, "new_password")?,
    ))
}

/// account_verify_email → account::do_verify_email（生产态注册验证路径）
fn account_verify_email(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let base = account::api_base_dir(home)?;
    to_acct(account::do_verify_email(
        &account::transport(),
        &base,
        &param_str(p, "token")?,
    ))
}

// ---- 官方云同步（W3c / ADR-050）：HTTP 全在 Rust 侧；命令过 B4 授权 + 登录门 ----

/// cloud_sync_push → cloud_sync::do_push（Idempotency-Key 头原样）
fn cloud_sync_push(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    let revisions: Vec<cloud_sync::PushRevision> = from_param(p, "revisions")?;
    to_acct(cloud_sync::do_push(
        &account::transport(),
        &base,
        &param_str(p, "idempotency_key")?,
        &revisions,
    ))
}

/// cloud_sync_pull → cloud_sync::do_pull（cursor 游标原样）
fn cloud_sync_pull(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    to_acct(cloud_sync::do_pull(
        &account::transport(),
        &base,
        param_opt_str(p, "cursor").as_deref(),
    ))
}

/// cloud_sync_state → cloud_sync::do_state
fn cloud_sync_state(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    to_acct(cloud_sync::do_state(
        &account::transport(),
        &account::api_base_dir(home)?,
    ))
}

/// cloud_blob_put → cloud_sync::do_blob_put
fn cloud_blob_put(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    to_acct(cloud_sync::do_blob_put(
        &account::transport(),
        &base,
        &param_str(p, "blob_id")?,
        &param_str(p, "content")?,
    ))
}

/// cloud_blob_get → cloud_sync::do_blob_get（正文直接回）
fn cloud_blob_get(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    to_acct(cloud_sync::do_blob_get(
        &account::transport(),
        &account::api_base_dir(home)?,
        &param_str(p, "blob_id")?,
    ))
}

/// cloud_list_files → cloud_sync::list_files（T-121 非 md 同步清单；root 过 B4）
fn cloud_list_files(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(cloud_sync::list_files(&root))
}

/// cloud_file_hash → cloud_sync::file_hash（T-121 非 md blake3 直读；root 过 B4）
fn cloud_file_hash(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(cloud_sync::file_hash(&root, &param_str(p, "path")?))
}

/// cloud_blob_put_file → cloud_sync::do_blob_put_file（T-121 非 md 直读上传；登录门+B4 同文本路径）
fn cloud_blob_put_file(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    to_acct(cloud_sync::do_blob_put_file(
        &account::transport(),
        &account::api_base_dir(home)?,
        &root,
        &param_str(p, "path")?,
        &param_str(p, "blob_id")?,
    ))
}

/// cloud_blob_get_to_file → cloud_sync::do_blob_get_to_file（T-121 字节直落目标文件）
fn cloud_blob_get_to_file(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    to_acct(cloud_sync::do_blob_get_to_file(
        &account::transport(),
        &account::api_base_dir(home)?,
        &root,
        &param_str(p, "blob_id")?,
        &param_str(p, "path")?,
    ))
}

/// cloud_ledger_get → cloud_sync::read_ledger（账本缺失 None；损坏留档 .bak 后按缺失重建）
fn cloud_ledger_get(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(cloud_sync::read_ledger(&root))
}

/// cloud_ledger_set → cloud_sync::write_ledger（原子写 `<root>/.nova/cloud-sync.json`）
fn cloud_ledger_set(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    to_value(cloud_sync::write_ledger(
        &root,
        &p.get("value").cloned().unwrap_or(Value::Null),
    ))
}

// ---- 分享链接（W4 / ADR-051）----

/// share_create → share::do_create（登录门与 cloud_sync 同一 require_login）
fn share_create(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    to_acct(share::do_create(
        &account::transport(),
        &base,
        &param_str(p, "path")?,
    ))
}

/// share_status → share::do_status
fn share_status(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    to_acct(share::do_status(
        &account::transport(),
        &base,
        &param_str(p, "path")?,
    ))
}

/// share_revoke → share::do_revoke
fn share_revoke(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    cloud_sync::require_login()?;
    let base = account::api_base_dir(home)?;
    to_acct(share::do_revoke(
        &account::transport(),
        &base,
        &param_str(p, "share_id")?,
    ))
}

// ---- MCP 客户端核心（N3a：Server 管理、权限与写确认；Hub = sidecar 进程全局单例） ----

/// mcp_list_servers → Hub::snapshot（持久化配置 + 运行态合并）
fn mcp_list_servers(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let settings = mcp::load_settings_dir(home)?;
    to_plain(HUB.snapshot(&settings.servers))
}

/// mcp_save_server → 配置落盘 + 运行态收敛（先断旧连接，enabled 再重连）
fn mcp_save_server(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let server = from_param::<mcp::McpServerConfig>(p, "server")?.sanitize();
    server.validate()?;
    let mut settings = mcp::load_settings_dir(home)?;
    settings.upsert(server.clone());
    mcp::save_settings_dir(home, &settings)?;
    reconcile(home, &server);
    to_plain(HUB.snapshot(&settings.servers))
}

fn reconcile(home: &Path, server: &mcp::McpServerConfig) {
    HUB.remove(None, &server.name);
    if server.enabled {
        if let Err(e) = HUB.connect(None, Some(home), server.clone()) {
            tracing::warn!("mcp connect {}: {e}", server.name);
        }
    }
}

/// mcp_remove_server → 配置移除 + 连接终止
fn mcp_remove_server(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let name = param_str(p, "name")?;
    let mut settings = mcp::load_settings_dir(home)?;
    settings.remove(&name);
    mcp::save_settings_dir(home, &settings)?;
    HUB.remove(None, &name);
    to_plain(HUB.snapshot(&settings.servers))
}

/// mcp_set_enabled → 开关落盘 + reconcile
fn mcp_set_enabled(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let name = param_str(p, "name")?;
    let mut settings = mcp::load_settings_dir(home)?;
    let cfg = settings
        .servers
        .iter_mut()
        .find(|s| s.name == name)
        .ok_or_else(|| RpcError::business(format!("Server「{name}」不存在")))?;
    cfg.enabled = param_bool(p, "enabled")?;
    let cfg = cfg.clone();
    mcp::save_settings_dir(home, &settings)?;
    reconcile(home, &cfg);
    to_plain(HUB.snapshot(&settings.servers))
}

/// mcp_connect → 失败/降级后的一键重连（停用的 Server 拒连，同原命令文案）
fn mcp_connect(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let name = param_str(p, "name")?;
    let settings = mcp::load_settings_dir(home)?;
    let cfg = settings
        .servers
        .iter()
        .find(|s| s.name == name)
        .ok_or_else(|| RpcError::business(format!("Server「{name}」不存在")))?;
    if !cfg.enabled {
        return Err(RpcError::business(format!(
            "Server「{name}」已停用：先启用再连接"
        )));
    }
    let cfg = cfg.clone();
    reconcile(home, &cfg);
    to_plain(HUB.snapshot(&settings.servers))
}

// ---- MCP 外部配置商店（T-129：~/.claude.json + ~/.codex/config.toml 扫描 + 导入；无 authorize）----

/// mcp_scan_external → mcp::scan_external_dir（扫描源在用户主目录）
fn mcp_scan_external(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(mcp::scan_external_dir(&skills::user_home()?))
}

/// mcp_import_external → mcp::import_into_settings（凭据 Rust 端直读落盘）+ 运行态收敛
fn mcp_import_external(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let (source, name) = (param_str(p, "source")?, param_str(p, "name")?);
    let mut settings = mcp::load_settings_dir(home)?;
    let cfg = mcp::import_into_settings(&skills::user_home()?, &mut settings, &source, &name)?;
    mcp::save_settings_dir(home, &settings)?;
    reconcile(home, &cfg);
    to_plain(HUB.snapshot(&settings.servers))
}

/// mcp_set_tool_grant → 授权表落盘 + 运行连接即时生效
fn mcp_set_tool_grant(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let (server, tool, grant) = (
        param_str(p, "server")?,
        param_str(p, "tool")?,
        param_str(p, "grant")?,
    );
    if !matches!(grant.as_str(), "read" | "write" | "deny") {
        return Err(RpcError::business("授权只能是 read / write / deny"));
    }
    let mut settings = mcp::load_settings_dir(home)?;
    let cfg = settings
        .servers
        .iter_mut()
        .find(|s| s.name == server)
        .ok_or_else(|| RpcError::business(format!("Server「{server}」不存在")))?;
    cfg.allowed_tools.insert(tool.clone(), grant.clone());
    let allowed = cfg.allowed_tools.clone();
    mcp::save_settings_dir(home, &settings)?;
    HUB.update_grants(&server, allowed);
    to_plain(())
}

/// mcp_confirm → Hub::resolve_confirm（写确认弹窗应答；deny_forever 授权 deny 并落盘）
fn mcp_confirm(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let approved = HUB.resolve_confirm(
        Some(home),
        param_i64(p, "request_id")?,
        param_bool(p, "approved")?,
        param_bool(p, "deny_forever")?,
    );
    to_plain(approved)
}

/// mcp_status → Hub::ready_summary（AI 面板徽标）
fn mcp_status(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(HUB.ready_summary())
}

// ---- 内置本地向量模型（ADR-048：状态 + 一键下载；进度经 ai-model-download 通知行） ----

/// ai_local_model_status → 模型与分词器就位判定 + 总体量
fn ai_local_model_status(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let models = home.join("models");
    to_plain(ai::LocalModelStatus {
        downloaded: ai::local::downloaded(&models),
        total_bytes: ai::local::total_bytes(),
    })
}

/// ai_local_model_download → local::download（落盘前逐块校验 SHA256；进度通知行同事件名）
fn ai_local_model_download(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let models = home.join("models");
    let emit = |state: &str, received: u64, total: u64, message: Option<String>| {
        crate::notify(
            "ai-model-download",
            json!({ "state": state, "received": received, "total": total, "message": message }),
        );
    };
    match ai::local::download(&models, &|received, total| {
        emit("downloading", received, total, None)
    }) {
        Ok(()) => {
            emit(
                "done",
                ai::local::total_bytes(),
                ai::local::total_bytes(),
                None,
            );
            to_plain(ai::LocalModelStatus {
                downloaded: true,
                total_bytes: ai::local::total_bytes(),
            })
        }
        Err(message) => {
            emit("error", 0, ai::local::total_bytes(), Some(message.clone()));
            Err(RpcError::business(message))
        }
    }
}

/// ai_local_model_delete → local::delete（T-129②：删两文件；不存在即幂等成功），返回删后状态
fn ai_local_model_delete(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    let models = home.join("models");
    ai::local::delete(&models).map_err(|e| RpcError::business(e))?;
    to_plain(ai::LocalModelStatus {
        downloaded: ai::local::downloaded(&models),
        total_bytes: ai::local::total_bytes(),
    })
}

// ---- 壳内部命令（`__` 前缀：Electron main 专用，不经 renderer invoke 面） ----

/// __grant_open：壳在原生对话框选库后登记一次性 open 凭据（Tauri 的 set_picked_root 对等，
/// 与 load_sample_library 的自造路径同级信任；renderer 直调在 ipcMain 拦截，不进 sidecar）
fn grant_open(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    app.set_picked(&param_str(p, "root")?);
    to_plain(())
}

/// __asset_serve：nova-asset.localhost loopback 的字节回源（attachments::asset_path 同一
/// 白名单/canonicalize 校验；载荷 base64，404 判定由壳按业务错落）
fn asset_serve(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (file, mime) = attachments::asset_path(&root, &param_str(p, "path")?)
        .ok_or_else(|| RpcError::business("资源不存在或不在白名单内"))?;
    let bytes =
        std::fs::read(&file).map_err(|e| RpcError::business(format!("无法读取资源：{e}")))?;
    Ok(json!({ "mime": mime, "content": b64_of(&bytes) }))
}

/// __bootstrap：sidecar 一次性装配（官方插件/内置技能补齐 + MCP autostart + 运行时 DLL 登记）。
/// resources = extraResources 的 resources 目录（official-plugins/ skills/ sample-library/），
/// ort = nova-ort-link 目录（onnxruntime.dll；存在才登记，dev 无资源不炸）
fn bootstrap(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    if let Some(resources) = param_opt_str(p, "resources").map(PathBuf::from) {
        plugin::ensure_official_dir(&resources.join("official-plugins"), home);
        plugin::set_available_src(resources.join("plugins-available"));
        skills::autostart_dir(Some(&resources.join("skills")), home);
        skills::set_pkg_src(resources.join("skills"));
        let dll = resources
            .parent()
            .map(|r| r.join("nova-ort-link").join("onnxruntime.dll"));
        if let Some(dll) = dll.filter(|d| d.is_file()) {
            ai::local::set_dll_path(dll);
        }
    } else {
        skills::autostart_dir(None, home);
    }
    mcp::autostart_dir(home, std::sync::Arc::clone(&HUB));
    // 反馈收口（T-106）：outbox 补送装配——先拉一次历史队列，之后每 10 分钟定时拉
    feishu::start_background(home.to_path_buf());
    // 消息通道（T-107 A1）：已启用且有凭据的通道起长连接线程（无凭据 = 零网络等待）
    messaging::sync_channels(app, home);
    to_plain(())
}

// ---------- 消息通道（T-107 A1）：列表 / 增改 / 删除 / 测试 / 开关 / 入站面 / 回复 ----------

/// 通道视图投影（永不回显凭据明文；configured 只报有无，status 由运行线程登记）
fn channel_views(home: &Path) -> Vec<Value> {
    settings::load_dir(home)
        .channels
        .iter()
        .map(|c| {
            let configured = messaging::creds_get(&c.id).is_some_and(|cr| cr.complete_for(&c.kind));
            json!({
                "id": c.id,
                "kind": c.kind,
                "kind_label": messaging::kind_label(&c.kind),
                "name": c.name,
                "enabled": c.enabled,
                "created_at": c.created_at,
                "last_active_at": c.last_active_at,
                "configured": configured,
                "status": messaging::status_of(&c.id, c.enabled, configured),
            })
        })
        .collect()
}

fn msg_channels(_app: &App, home: &Path, _p: &Value) -> Result<Value, RpcError> {
    to_plain(json!({ "channels": channel_views(home) }))
}

/// 新增/更新通道档案；credentials 在场且完整才写钥匙串（缺省 = 保留已存凭据，UI 不回显明文）。
/// 新条目 id 由这里补位（ch{n}），落盘经 sanitize 再对账连接线程
fn msg_channel_upsert(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let mut channel: settings::ChannelConfig = from_param(p, "channel")?;
    let creds: Option<messaging::Creds> = match p.get("credentials") {
        Some(v) if !v.is_null() => Some(
            serde_json::from_value(v.clone())
                .map_err(|e| RpcError::invalid(format!("参数 credentials 形状不对：{e}")))?,
        ),
        _ => None,
    };
    if !messaging::CHANNEL_KINDS.contains(&channel.kind.as_str()) {
        return Err(RpcError::invalid(format!(
            "未支持的消息渠道：{0}（支持：飞书 / QQ / 企业微信）",
            channel.kind
        )));
    }
    if let Some(c) = &creds {
        // 按渠道口径校验（wecom 三件 / 其余两件），缺什么说什么
        let miss = c.missing_for(&channel.kind);
        if !miss.is_empty() {
            return Err(RpcError::invalid(format!("凭据要填完整：缺{miss}")));
        }
    }
    let mut list = settings::load_dir(home).channels;
    if let Some(existing) = list.iter_mut().find(|c| c.id == channel.id) {
        channel.created_at = existing.created_at;
        channel.last_active_at = existing.last_active_at;
        *existing = channel.clone();
    } else {
        channel.created_at = app_lib::util::now_secs();
        if channel.id.trim().is_empty() {
            let mut n = list.len() + 1;
            while list.iter().any(|c| c.id == format!("ch{n}")) {
                n += 1;
            }
            channel.id = format!("ch{n}");
        }
        channel.id = channel.id.trim().to_string();
        list.push(channel.clone());
    }
    let saved = settings::save_channels_dir(home, list)?;
    let Some(entry) = saved.iter().find(|c| c.id == channel.id) else {
        return Err(RpcError::business(
            "通道保存后校验未通过（渠道类型或 id 不合法）",
        ));
    };
    let id = entry.id.clone();
    if let Some(c) = creds {
        messaging::creds_set(&id, &c)?;
    }
    // 配置可能变了（凭据/启停/渠道）：重启该通道连接线程并对账
    messaging::restart_channel(&id);
    messaging::sync_channels(app, home);
    to_plain(json!({ "channels": channel_views(home) }))
}

/// 删除通道：停连接线程、随档清钥匙串、移出设置
fn msg_channel_delete(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let id = param_str(p, "id")?;
    let mut list = settings::load_dir(home).channels;
    if !list.iter().any(|c| c.id == id) {
        return Err(RpcError::business("该消息通道不存在"));
    }
    list.retain(|c| c.id != id);
    settings::save_channels_dir(home, list)?;
    messaging::restart_channel(&id);
    messaging::creds_clear(&id);
    to_plain(json!({ "channels": channel_views(home) }))
}

/// 测试连接：一次轻量凭据校验往返（不建长连接）；结果按 {ok, message} 返回给界面
fn msg_channel_test(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let id = param_str(p, "id")?;
    let kind = settings::load_dir(home)
        .channels
        .iter()
        .find(|c| c.id == id)
        .map(|c| c.kind.clone())
        .ok_or_else(|| RpcError::business("该消息通道不存在"))?;
    let creds = messaging::creds_get(&id)
        .ok_or_else(|| RpcError::business("该通道还没有配置凭据，先保存凭据再测试"))?;
    let (ok, message) = match messaging::transport_of(&kind).and_then(|t| t.detect(&creds)) {
        Ok(()) => (true, "连接成功".to_string()),
        Err(e) => {
            // 上游原始错误（hint 数组/完整 URL/调试信息）不进 toast：给人话首因，细节落日志备查
            tracing::warn!("msg_channel_test {kind}/{id} 失败：{e}");
            let first = e
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("连接失败")
                .chars()
                .take(120)
                .collect::<String>();
            (false, format!("连接失败：{first}"))
        }
    };
    to_plain(json!({ "ok": ok, "message": message }))
}

/// 启停通道：立即对账连接线程（停用 = 线程退出；启用 = 起新线程，无凭据则零网络等待）
fn msg_channel_toggle(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let id = param_str(p, "id")?;
    let enabled = p
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::invalid("缺少参数 enabled（布尔）"))?;
    let mut list = settings::load_dir(home).channels;
    let Some(entry) = list.iter_mut().find(|c| c.id == id) else {
        return Err(RpcError::business("该消息通道不存在"));
    };
    entry.enabled = enabled;
    settings::save_channels_dir(home, list)?;
    if !enabled {
        messaging::restart_channel(&id);
    }
    messaging::sync_channels(app, home);
    to_plain(json!({ "channels": channel_views(home) }))
}

/// 入站会话列表（插件视图）：分页 `{limit, offset}`（协议铁律）
fn msg_inbound_list(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let (limit, offset) = page_of(p);
    let items = app
        .db()
        .with(&root, |conn| messaging::inbound_list(conn, limit, offset))?;
    to_plain(trim_page(items, (limit, offset)))
}

/// 入站认领：多窗口同库都收到 msg-inbound 时先认领者跑 AI 环，其余跳过
fn msg_inbound_claim(app: &App, _home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let event_id = param_str(p, "event_id")?;
    to_plain(json!({ "claimed": messaging::claim(&root, &event_id) }))
}

/// 回复发回渠道（AI 环收尾调用）：载荷只有回复文本本身（零采集红线）。
/// 回答产出后按库级开关做 md 归档（T-163）：失败即报错回前端（toast 归档文案），水位不动下轮补写
fn msg_reply(app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    let root = param_str(p, "root")?;
    authorize(app, &root)?;
    let channel_id = param_str(p, "channel_id")?;
    let conversation_id = param_i64(p, "conversation_id")?;
    let text = param_str(p, "text")?;
    messaging::send_reply(app, home, &root, &channel_id, conversation_id, &text)?;
    if let Err(e) = messaging::archive_turn(app, home, &root, &channel_id, conversation_id) {
        return Err(RpcError::business(format!("消息归档失败：{e}，下轮自动补写")));
    }
    to_plain(json!({ "sent": true }))
}

/// feedback_submit → feishu::submit（无 root：反馈不落库面，只进 $NOVA_HOME outbox）
fn feedback_submit(_app: &App, home: &Path, p: &Value) -> Result<Value, RpcError> {
    // 桌面壳 serializeRequest 把 camelCase 参数键统一下划线（contactName → contact_name），
    // 这里的键必须是蛇形——键名写错时选填字段静默丢失（2026-12-14 Wave C 功能测试实证）
    let content = param_str(p, "content")?;
    let name = param_opt_str(p, "contact_name");
    let email = param_opt_str(p, "contact_email");
    to_value(feishu::submit(
        home,
        &content,
        name.as_deref(),
        email.as_deref(),
    ))
}

/// pick_folder / check_update / log_crash / load_sample_library / skills_pick_folder /
/// plugin_pick_folder / plugin_pick_zip：原生对话框 / 更新器 / 示例库资源 / crash 落盘
/// 都长在 Electron 壳上（native.ts 原生命令表拦截，不经 sidecar）——sidecar 收到即明确报错
fn shell_bound(_app: &App, _home: &Path, _p: &Value) -> Result<Value, RpcError> {
    Err(RpcError {
        code: SHELL_BOUND,
        message: "此命令依赖 Tauri 壳（原生对话框 / 窗口 / 资源目录），nova-core sidecar 不支持"
            .into(),
        data: None,
    })
}

/// 方法表：键 = Tauri 命令名（invoke(cmd,args) → {"method":cmd,"params":args}）
fn build_table() -> HashMap<&'static str, Handler> {
    let mut t: HashMap<&'static str, Handler> = HashMap::new();
    let mut put = |name: &'static str, handler: Handler| {
        t.insert(name, handler);
    };
    // _authed 别名：前端 invoke 原名直达（桌面壳 METHOD_ALIASES 临时表已删，2026-12-09 集成切片）
    put("ai_stream_authed", ai_stream);
    put("ai_retrieve_authed", ai_retrieve);
    put("ai_conversations_authed", ai_conversations);
    put("ai_messages_authed", ai_messages);
    put("ai_chat_prepare_authed", ai_chat_prepare);
    put("ai_chat_save_authed", ai_chat_save);
    put("ai_delete_conversation_authed", ai_delete_conversation);
    put("ai_fork_conversation_authed", ai_fork_conversation);
    put("ai_compact_conversation_authed", ai_compact_conversation);
    put("ai_rename_conversation_authed", ai_rename_conversation);
    put("ai_conversation_runtime_authed", ai_conversation_runtime);
    put("ai_conversation_agent_session", ai_conversation_agent_session);
    put("ai_delete_message_authed", ai_delete_message);
    put("ai_search_notes_authed", search);
    put("ai_index_authed", ai_index);
    put("ai_create_todo_authed", todo_create);
    // 设置
    put("get_settings", get_settings);
    put("set_settings", set_settings);
    // 知识库
    put("open_vault", open_vault);
    put("sync_vault", sync_vault);
    put("list_notes", list_notes);
    put("get_tree", get_tree);
    put("create_note", create_note);
    put("journal_dates", journal_dates);
    put("create_dir", create_dir);
    put("rename_path", rename_path);
    put("trash_path", trash_path);
    put("delete_permanent_path", delete_permanent_path);
    put("read_visible_file", read_visible_file);
    put("trash_list", trash_list);
    put("trash_restore", trash_restore);
    put("trash_purge", trash_purge);
    put("trash_clear", trash_clear);
    // 笔记读写
    put("read_note", read_note);
    put("note_exists", note_exists);
    put("save_note", save_note);
    // 检索与图谱
    put("search", search);
    put("get_note_info", get_note_info);
    put("get_tags", get_tags);
    put("get_tag_notes", get_tag_notes);
    put("get_graph", get_graph);
    put("get_local_graph", get_local_graph);
    // AI
    put("ai_status", ai_status);
    put("ai_set_config", ai_set_config);
    put("ai_list_models", ai_list_models);
    put("ai_stream", ai_stream);
    put("ai_cancel", ai_cancel);
    put("ai_retrieve", ai_retrieve);
    put("recommend_location", recommend_location);
    put("ai_conversations", ai_conversations);
    put("ai_messages", ai_messages);
    put("ai_chat_prepare", ai_chat_prepare);
    put("ai_relay", ai_relay);
    put("ai_relay_cancel", ai_relay_cancel);
    put("ai_chat_save", ai_chat_save);
    put("ai_delete_conversation", ai_delete_conversation);
    put("ai_fork_conversation", ai_fork_conversation);
    put("ai_compact_conversation", ai_compact_conversation);
    put("ai_rename_conversation", ai_rename_conversation);
    put("ai_delete_message", ai_delete_message);
    // 任务清单
    put("todo_list", todo_list);
    put("todo_create", todo_create);
    put("todo_set_state", todo_set_state);
    put("todo_edit", todo_edit);
    put("todo_delete", todo_delete);
    // 反馈收口（T-106：无 root，凭据内置，载荷零采集）
    put("feedback_submit", feedback_submit);
    // 消息通道（T-107 A1）
    put("msg_channels", msg_channels);
    put("msg_channel_upsert", msg_channel_upsert);
    put("msg_channel_delete", msg_channel_delete);
    put("msg_channel_test", msg_channel_test);
    put("msg_channel_toggle", msg_channel_toggle);
    put("msg_inbound_list", msg_inbound_list);
    put("msg_inbound_claim", msg_inbound_claim);
    put("msg_reply", msg_reply);
    // Projects 读面
    put("project_list", project_list);
    put("project_get", project_get);
    put("task_list", task_list);
    put("task_get", task_get);
    put("project_list_docs", project_list_docs);
    put("project_list_activity", project_list_activity);
    put("task_list_deps", task_list_deps);
    // Projects/Tasks 写面
    put("project_create", project_create);
    put("project_patch", project_patch);
    put("project_delete", project_delete);
    put("project_add_decision", project_add_decision);
    put("task_create", task_create);
    put("task_patch", task_patch);
    put("task_delete", task_delete);
    put("task_move_status", task_move_status);
    put("task_reorder", task_reorder);
    put("task_add_dep", task_add_dep);
    put("task_remove_dep", task_remove_dep);
    put("project_link_doc", project_link_doc);
    put("project_unlink_doc", project_unlink_doc);
    put("project_save_summary", project_save_summary);
    // Bots（T-52 最小版）
    put("bots_list", bots_list);
    put("bot_create", bot_create);
    put("bot_config", bot_config);
    // Orchestrator
    put("run_create", run_create);
    put("run_get", run_get);
    put("run_list", run_list);
    put("run_plan", run_plan);
    put("run_approve_plan", run_approve_plan);
    put("run_cancel", run_cancel);
    put("run_patch_steps", run_patch_steps);
    put("run_execute", run_execute);
    put("run_deliver", run_deliver);
    put("run_submit_review", run_submit_review);
    put("run_confirm_memory", run_confirm_memory);
    put("run_sweep", run_sweep);
    put("artifact_list", artifact_list);
    put("memory_list", memory_list);
    put("home_overview", home_overview);
    // Agent 任务（T-76）
    put("agent_spawn", agent_spawn);
    put("agent_status", agent_status);
    put("agent_detect", agent_detect);
    put("agent_scan", agent_scan);
    put("agent_kill", agent_kill);
    put("agent_save_result", agent_save_result);
    // Automation
    put("workflow_create", workflow_create);
    put("workflow_get", workflow_get);
    put("workflow_list", workflow_list);
    put("workflow_patch", workflow_patch);
    put("workflow_run", workflow_run);
    put("workflow_run_resume", workflow_run_resume);
    put("workflow_run_cancel", workflow_run_cancel);
    put("workflow_run_approve", workflow_run_approve);
    put("workflow_runs", workflow_runs);
    put("workflow_node_logs", workflow_node_logs);
    put("workflow_sweep", workflow_sweep);
    put("workflow_delete", workflow_delete);
    put("automation_events", automation_events);
    put("automation_webhook", automation_webhook);
    put("automation_event_replay", automation_event_replay);
    put("automation_catchup_run", automation_catchup_run);
    put("automation_catchup_skip", automation_catchup_skip);
    put("automation_catchup_pending", automation_catchup_pending);
    put("automation_agent_complete", automation_agent_complete);
    // 历史版本 / 附件 / recreate_note
    put("create_version", create_version);
    put("list_versions", list_versions);
    put("read_version", read_version);
    put("restore_version", restore_version);
    put("save_attachment", save_attachment);
    put("attachment_ref_count", attachment_ref_count);
    put("recreate_note", recreate_note);
    // 遥测（发送与校验在 Rust）
    put("telemetry_set_enabled", telemetry_set_enabled);
    put("telemetry_crash_pending", telemetry_crash_pending);
    put("telemetry_crash_resolve", telemetry_crash_resolve);
    put("telemetry_send", telemetry_send);
    // AI Research
    put("research_list", research_list);
    put("research_create", research_create);
    put("research_patch", research_patch);
    put("research_cancel", research_cancel);
    put("research_sweep", research_sweep);
    put("research_save_report", research_save_report);
    put("research_search", research_search);
    put("research_fetch", research_fetch);
    put("research_set_config", research_set_config);
    put("research_test_connection", research_test_connection);
    // Skills / 插件 / WebDAV
    put("skills_list", skills_list);
    put("skills_install", skills_install);
    put("skills_set_enabled", skills_set_enabled);
    put("skills_uninstall", skills_uninstall);
    put("skills_sync_vault", skills_sync_vault);
    put("skills_edit_copy", skills_edit_copy);
    put("skills_files", skills_files);
    put("skills_read_file", skills_read_file);
    put("skills_write_file", skills_write_file);
    put("skills_new", skills_new);
    put("skills_discard_copy", skills_discard_copy);
    put("skills_newer_version", skills_newer_version);
    put("skills_scan_external", skills_scan_external);
    put("skills_import", skills_import);
    put("plugin_list", plugin_list);
    put("plugin_install", plugin_install);
    put("plugin_uninstall", plugin_uninstall);
    put("plugin_set_enabled", plugin_set_enabled);
    put("plugin_storage_get", plugin_storage_get);
    put("plugin_storage_set", plugin_storage_set);
    put("plugin_data_get", plugin_data_get);
    put("plugin_data_set", plugin_data_set);
    put("plugin_market_list", plugin_market_list);
    put("plugin_open_repo", plugin_open_repo);
    put("webdav_exec", webdav_exec);
    put("hub_exec", hub_exec);
    put("picgo_exec", picgo_exec);
    // MCP 客户端（Hub = sidecar 全局单例）
    put("mcp_list_servers", mcp_list_servers);
    put("mcp_save_server", mcp_save_server);
    put("mcp_remove_server", mcp_remove_server);
    put("mcp_set_enabled", mcp_set_enabled);
    put("mcp_connect", mcp_connect);
    put("mcp_set_tool_grant", mcp_set_tool_grant);
    put("mcp_confirm", mcp_confirm);
    put("mcp_status", mcp_status);
    put("mcp_scan_external", mcp_scan_external);
    put("mcp_import_external", mcp_import_external);
    put("ai_tool_execute", ai_tool_execute);
    // 账号 / 云同步 / 分享
    put("account_register", account_register);
    put("account_login", account_login);
    put("account_logout", account_logout);
    put("account_refresh", account_refresh);
    put("account_devices", account_devices);
    put("account_unbind", account_unbind);
    put("account_delete_account", account_delete_account);
    put("account_cancel_delete", account_cancel_delete);
    put("account_get_state", account_get_state);
    put("account_entitlements", account_entitlements);
    put("account_unbind_request", account_unbind_request);
    put("account_unbind_confirm", account_unbind_confirm);
    put("account_recover_request", account_recover_request);
    put("account_recover_confirm", account_recover_confirm);
    put("account_verify_email", account_verify_email);
    put("cloud_sync_push", cloud_sync_push);
    put("cloud_sync_pull", cloud_sync_pull);
    put("cloud_sync_state", cloud_sync_state);
    put("cloud_blob_put", cloud_blob_put);
    put("cloud_blob_get", cloud_blob_get);
    put("cloud_ledger_get", cloud_ledger_get);
    put("cloud_ledger_set", cloud_ledger_set);
    put("share_create", share_create);
    put("share_status", share_status);
    put("share_revoke", share_revoke);
    // 内置本地向量模型（真实现，不再壳依赖）
    put("ai_local_model_status", ai_local_model_status);
    put("ai_local_model_download", ai_local_model_download);
    put("ai_local_model_delete", ai_local_model_delete);
    // 技能编排工作流（T-61：定义/执行/历史，库内 .nova/workflows/）
    // 壳依赖（明确错误码）
    put("pick_folder", shell_bound);
    put("check_update", shell_bound);
    put("log_crash", shell_bound);
    put("load_sample_library", shell_bound);
    put("skills_pick_folder", shell_bound);
    put("plugin_pick_folder", shell_bound);
    put("plugin_pick_zip", shell_bound);
    // 壳内部命令（__ 前缀：Electron main 专用）
    put("__workflow_script_complete", workflow_script_complete);
    put("__grant_open", grant_open);
    put("__asset_serve", asset_serve);
    put("__plugin_serve", plugin_serve);
    put("plugin_available_list", plugin_available_list);
    put("plugin_install_from_resources", plugin_install_from_resources);
    put("cloud_list_files", cloud_list_files);
    put("cloud_file_hash", cloud_file_hash);
    put("cloud_blob_put_file", cloud_blob_put_file);
    put("cloud_blob_get_to_file", cloud_blob_get_to_file);
    put("__bootstrap", bootstrap);
    t
}

#[cfg(test)]
mod tests {
    use super::*;
    use app_lib::index;
    use std::path::PathBuf;

    /// 测试库根（nova-mcp 同口径：util::test_dir 是 lib 的 #[cfg(test)] 项，bin 看不到）
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join("nova-core-rig").join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test dir");
        dir
    }

    /// 已索引小库：三篇笔记（双链 / 标签 / frontmatter）+ 一个子目录一篇笔记（树游标用）
    fn build_vault(dir: &Path) -> App {
        for (rel, body) in [
            (
                "a.md",
                "# 甲\n\n增量索引应当在文件变化后只更新变化的文件。 [[乙]] #x/y\n",
            ),
            ("b.md", "# 乙\n\n乙的正文，讲语义检索与混合排序。 #x/y\n"),
            (
                "c.md",
                "---\ntags: [甲组]\nstatus: draft\n---\n\nfrontmatter 属性可检索\n",
            ),
            ("sub/n.md", "# 深层\n\n子目录里的笔记\n"),
        ] {
            if let Some(parent) = dir.join(rel).parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(dir.join(rel), body).unwrap();
        }
        let root = dir.to_string_lossy().into_owned();
        let app = App::new();
        app.grant(&root);
        index::run(&app, &root, &index::scan(dir), &[], None).unwrap();
        app
    }

    fn root_of(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    fn call(app: &App, home: &Path, method: &str, params: Value) -> Value {
        handle_line(
            app,
            home,
            &serde_json::to_string(&json!({ "id": 7, "method": method, "params": params }))
                .unwrap(),
        )
        .unwrap()
    }

    fn err_code(response: &Value) -> i32 {
        response["err"]["code"].as_i64().unwrap_or(0) as i32
    }

    #[test]
    fn malformed_line_yields_parse_error_with_null_id() {
        let dir = temp_dir("proto-parse");
        let app = build_vault(&dir);
        let home = temp_dir("proto-parse-home");
        let response = handle_line(&app, &home, "not json").unwrap();
        assert_eq!(response["id"], Value::Null);
        assert_eq!(err_code(&response), PARSE_ERROR);
        let response = handle_line(&app, &home, "{\"id\":1}").unwrap();
        assert_eq!(err_code(&response), INVALID_REQUEST);
    }

    #[test]
    fn unknown_method_yields_method_not_found() {
        let dir = temp_dir("proto-unknown");
        let app = build_vault(&dir);
        let home = temp_dir("proto-unknown-home");
        let response = call(&app, &home, "nope", json!({}));
        assert_eq!(err_code(&response), METHOD_NOT_FOUND);
    }

    #[test]
    fn shell_bound_commands_report_explicit_code() {
        let dir = temp_dir("proto-shell");
        let app = build_vault(&dir);
        let home = temp_dir("proto-shell-home");
        let response = call(&app, &home, "pick_folder", json!({}));
        assert_eq!(err_code(&response), SHELL_BOUND);
        let response = call(&app, &home, "check_update", json!({}));
        assert_eq!(err_code(&response), SHELL_BOUND);
    }

    // ---------- 消息通道（T-107 A1）：命令面 ----------

    /// 钥匙串是跨测试进程全局的：通道 id 带 pid 防并行测试互踩（delete 的随档清会误伤别的用例）
    fn uniq(prefix: &str) -> String {
        format!("{prefix}-{}", std::process::id())
    }

    fn seed_channel(home: &Path, id: &str, kind: &str, enabled: bool) {
        let response = call(
            &App::new(),
            home,
            "msg_channel_upsert",
            json!({
                "channel": { "id": id, "kind": kind, "name": "测试通道", "enabled": enabled },
                "credentials": { "app_id": "cli_x", "app_secret": "sec" },
            }),
        );
        assert!(response["ok"].as_bool().unwrap(), "upsert 失败：{response}");
    }

    /// msg_* 测试都碰系统钥匙串：Windows 凭据管理器并发写读有竞争（实测并行下
    /// set 后立刻 get 偶发读空），互斥串行化钥匙串面，测试其余部分照常并行
    fn msg_tests_lock() -> std::sync::MutexGuard<'static, ()> {
        use std::sync::Mutex;
        static KEYRING_LOCK: Mutex<()> = Mutex::new(());
        match KEYRING_LOCK.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    #[test]
    fn msg_channel_surface_lists_without_leaking_credentials() {
        let _g = msg_tests_lock();
        let home = temp_dir("msg-cmd-home");
        let chf = uniq("chf");
        seed_channel(&home, &chf, "feishu", true);
        let app = App::new();
        let response = call(&app, &home, "msg_channels", json!({}));
        let channel = &response["result"]["channels"][0];
        assert_eq!(channel["id"], chf);
        assert_eq!(channel["kind_label"], "飞书机器人");
        assert_eq!(channel["configured"], true);
        let raw = serde_json::to_string(&response).unwrap();
        assert!(
            !raw.contains("cli_x") && !raw.contains("sec"),
            "凭据明文不得出现在任何回包里"
        );
    }

    #[test]
    fn msg_channel_upsert_rejects_bad_input_and_keeps_credentials_on_update() {
        let _g = msg_tests_lock();
        let home = temp_dir("msg-cmd-bad");
        let chf = uniq("chf");
        seed_channel(&home, &chf, "feishu", true);
        let app = App::new();
        // 不完整凭据 = 拒绝（保留旧凭据语义不受影响）
        let response = call(
            &app,
            &home,
            "msg_channel_upsert",
            json!({
                "channel": { "id": "ch2", "kind": "qq", "name": "x", "enabled": false },
                "credentials": { "app_id": "a", "app_secret": "" },
            }),
        );
        assert_eq!(err_code(&response), INVALID_PARAMS);
        // 未知渠道 = 拒绝
        let response = call(
            &app,
            &home,
            "msg_channel_upsert",
            json!({
                "channel": { "id": "ch3", "kind": "hack", "name": "x", "enabled": false },
            }),
        );
        assert_eq!(err_code(&response), INVALID_PARAMS);
        // 更新（无 credentials 参数）= 保留已存凭据
        let response = call(
            &app,
            &home,
            "msg_channel_upsert",
            json!({
                "channel": { "id": chf, "kind": "feishu", "name": "改名", "enabled": false },
            }),
        );
        assert_eq!(response["result"]["channels"][0]["name"], "改名");
        assert_eq!(
            response["result"]["channels"][0]["configured"], true,
            "凭据保留"
        );
        assert_eq!(response["result"]["channels"][0]["status"], "已停用");
    }

    #[test]
    fn msg_channel_delete_clears_keychain_and_stops() {
        let _g = msg_tests_lock();
        let home = temp_dir("msg-cmd-del");
        let chf = uniq("chf");
        seed_channel(&home, &chf, "feishu", false);
        let app = App::new();
        assert!(
            call(&app, &home, "msg_channel_delete", json!({ "id": chf }))["ok"]
                .as_bool()
                .unwrap()
        );
        assert!(
            call(&app, &home, "msg_channels", json!({}))["result"]["channels"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let response = call(&app, &home, "msg_channel_delete", json!({ "id": "ghost" }));
        assert_eq!(err_code(&response), BUSINESS);
    }

    #[test]
    fn msg_channel_test_reports_missing_credentials_and_detect_errors() {
        let _g = msg_tests_lock();
        let home = temp_dir("msg-cmd-test");
        let app = App::new();
        let chf = uniq("chf");
        seed_channel(&home, &chf, "feishu", true);
        // 无本地假端点：凭据校验必然失败，但命令面返回结构化 {ok,message}（不炸、不挂）
        let response = call(&app, &home, "msg_channel_test", json!({ "id": chf }));
        let ok = response["result"]["ok"].as_bool();
        let message = response["result"]["message"]
            .as_str()
            .unwrap_or("")
            .to_string();
        assert!(ok.is_some(), "test 永远返回 ok/message 形状：{response}");
        assert!(!message.is_empty());
        let response = call(&app, &home, "msg_channel_test", json!({ "id": "ghost" }));
        assert_eq!(err_code(&response), BUSINESS);
    }

    #[test]
    fn msg_inbound_surface_requires_authorization_and_lists_and_claims() {
        let dir = temp_dir("msg-cmd-inbound");
        let app = build_vault(&dir);
        let home = temp_dir("msg-cmd-inbound-home");
        let root = root_of(&dir);
        // 未授权 root 拒绝（B4）
        let response = call(
            &app,
            &home,
            "msg_inbound_list",
            json!({ "root": "D:/elsewhere" }),
        );
        assert_eq!(err_code(&response), BUSINESS);
        let response = call(
            &app,
            &home,
            "msg_reply",
            json!({ "root": "D:/elsewhere", "channel_id": "x", "conversation_id": 1, "text": "hi" }),
        );
        assert_eq!(err_code(&response), BUSINESS);
        // 已授权但无数据 = 空清单
        let response = call(
            &app,
            &home,
            "msg_inbound_list",
            json!({ "root": root, "limit": 10, "offset": 0 }),
        );
        assert!(response["result"].as_array().unwrap().is_empty());
        // 认领：首次 true、重复 false、新事件 id 再 true（终审 B1：同会话第二条要能认领）；未授权 root 拒绝
        let response = call(
            &app,
            &home,
            "msg_inbound_claim",
            json!({ "root": root, "event_id": "evt-42" }),
        );
        assert_eq!(response["result"]["claimed"], true);
        let response = call(
            &app,
            &home,
            "msg_inbound_claim",
            json!({ "root": root, "event_id": "evt-42" }),
        );
        assert_eq!(response["result"]["claimed"], false);
        let response = call(
            &app,
            &home,
            "msg_inbound_claim",
            json!({ "root": root, "event_id": "evt-43" }),
        );
        assert_eq!(response["result"]["claimed"], true, "同会话第二条消息要能重新认领");
        let response = call(
            &app,
            &home,
            "msg_inbound_claim",
            json!({ "root": "D:/elsewhere", "event_id": "evt-42" }),
        );
        assert_eq!(err_code(&response), BUSINESS);
    }

    #[test]
    fn msg_reply_reports_missing_conversation_mapping() {
        let dir = temp_dir("msg-cmd-reply");
        let app = build_vault(&dir);
        let home = temp_dir("msg-cmd-reply-home");
        let response = call(
            &app,
            &home,
            "msg_reply",
            json!({ "root": root_of(&dir), "channel_id": "no-such", "conversation_id": 999, "text": "hi" }),
        );
        assert_eq!(
            err_code(&response),
            BUSINESS,
            "未入库的会话回复明确报错：{response}"
        );
    }

    #[test]
    fn unauthorized_root_is_a_business_error() {
        let dir = temp_dir("proto-auth");
        let app = build_vault(&dir);
        let home = temp_dir("proto-auth-home");
        let response = call(
            &app,
            &home,
            "search",
            json!({ "root": "D:/not-granted", "query": "x" }),
        );
        assert_eq!(err_code(&response), BUSINESS);
        assert!(
            response["err"]["message"]
                .as_str()
                .unwrap()
                .contains("未授权")
        );
    }

    #[test]
    fn page_defaults_clamp_and_offset() {
        assert_eq!(page_of(&json!({})), (DEFAULT_PAGE, 0));
        assert_eq!(page_of(&json!({ "limit": 0 })), (1, 0));
        assert_eq!(page_of(&json!({ "limit": 99999 })), (MAX_PAGE, 0));
        assert_eq!(page_of(&json!({ "limit": 2, "offset": 3 })), (2, 3));
        let items: Vec<i32> = (0..5).collect();
        assert_eq!(trim_page(items.clone(), (2, 1)), vec![1, 2]);
        assert_eq!(trim_page(items.clone(), (10, 4)), vec![4]);
        assert!(trim_page(items, (10, 9)).is_empty());
    }

    #[test]
    fn list_notes_get_tags_paginate() {
        let dir = temp_dir("page-notes");
        let app = build_vault(&dir);
        let home = temp_dir("page-notes-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "list_notes",
            json!({ "root": root, "limit": 2 }),
        );
        assert_eq!(response["result"].as_array().unwrap().len(), 2);
        let response = call(
            &app,
            &home,
            "list_notes",
            json!({ "root": root, "limit": 2, "offset": 2 }),
        );
        assert_eq!(response["result"].as_array().unwrap().len(), 2);
        let response = call(
            &app,
            &home,
            "list_notes",
            json!({ "root": root, "limit": 2, "offset": 99 }),
        );
        assert_eq!(response["result"].as_array().unwrap().len(), 0);
        let response = call(&app, &home, "get_tags", json!({ "root": root, "limit": 1 }));
        assert_eq!(response["result"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn search_finds_and_get_local_graph_returns_subgraph() {
        let dir = temp_dir("search-hits");
        let app = build_vault(&dir);
        let home = temp_dir("search-hits-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "search",
            json!({ "root": root, "query": "语义检索" }),
        );
        let hits = response["result"].as_array().unwrap();
        assert!(!hits.is_empty(), "应命中 b.md（语义检索）");
        let response = call(
            &app,
            &home,
            "get_local_graph",
            json!({ "root": root, "path": "a.md" }),
        );
        let sub = response["result"].as_object().unwrap();
        assert!(sub.get("nodes").is_some(), "已索引的笔记返回子图");
    }

    /// T-110 copy-on-edit 分发契约：copy 幂等（副本改动不被覆盖）/ 路径穿越拒绝 / SKILL.md 校验
    /// 不落盘 / 弃用副本回落内置 / 有新版判定 / 未授权 root 拒绝
    #[test]
    fn skills_copy_on_edit_dispatch_flow() {
        let dir = temp_dir("skills-edit-dispatch");
        let app = build_vault(&dir);
        let home = temp_dir("skills-edit-dispatch-home");
        let root = root_of(&dir);
        // 已装技能（skills/，1.0.0）+ 随包目录（2.0.0）：源取已装副本
        let skills = home.join("skills");
        let put_skill = |base: &Path, id: &str, version: &str| {
            let d = base.join(id);
            std::fs::create_dir_all(d.join("prompts")).unwrap();
            std::fs::write(d.join("SKILL.md"), format!("---\nname: {id}\ndescription: 测试技能\ntriggers:\n  - 测\n---\n\n【{id}】提示词 {{{{query}}}}")).unwrap();
            std::fs::write(d.join("prompts/main.md"), "hi {{query}}").unwrap();
            std::fs::write(
                d.join("manifest.json"),
                json!({ "schemaVersion": "1.0", "id": id, "name": id, "version": version, "entry": { "type": "prompt", "file": "prompts/main.md" } }).to_string(),
            )
            .unwrap();
        };
        put_skill(&skills, "demo", "1.0.0");
        let pkg = temp_dir("skills-edit-dispatch-pkg");
        put_skill(&pkg, "demo", "2.0.0");
        skills::set_pkg_src(pkg);

        // 未授权 root 拒绝
        let denied = call(
            &app,
            &home,
            "skills_edit_copy",
            json!({ "root": "D:/not-granted", "id": "demo" }),
        );
        assert_eq!(err_code(&denied), BUSINESS);
        assert!(
            denied["err"]["message"]
                .as_str()
                .unwrap()
                .contains("未授权")
        );

        // copy → 幂等：改副本再 copy 不覆盖；清单三文件
        let first = call(
            &app,
            &home,
            "skills_edit_copy",
            json!({ "root": root, "id": "demo" }),
        );
        assert!(
            first["result"].as_str().unwrap().contains(".nova"),
            "返回副本目录路径：{}",
            first["result"]
        );
        let copy = dir.join(".nova").join("skills").join("demo");
        std::fs::write(copy.join("SKILL.md"), "---\nname: 用户改版\n---\n").unwrap();
        let again = call(
            &app,
            &home,
            "skills_edit_copy",
            json!({ "root": root, "id": "demo" }),
        );
        assert_eq!(again["result"], first["result"], "已有副本直接返回同一路径");
        let re_read = call(
            &app,
            &home,
            "skills_read_file",
            json!({ "root": root, "id": "demo", "rel": "SKILL.md" }),
        );
        assert!(
            re_read["result"].as_str().unwrap().contains("用户改版"),
            "副本改动未被覆盖"
        );
        let files = call(
            &app,
            &home,
            "skills_files",
            json!({ "root": root, "id": "demo" }),
        )["result"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        assert_eq!(files, ["SKILL.md", "manifest.json", "prompts/main.md"]);

        // 路径穿越拒绝（业务错误）；SKILL.md 缺 name 校验失败不落盘
        let escape = call(
            &app,
            &home,
            "skills_write_file",
            json!({ "root": root, "id": "demo", "rel": "../evil.md", "content": "x" }),
        );
        assert_eq!(err_code(&escape), BUSINESS);
        let bad = call(
            &app,
            &home,
            "skills_write_file",
            json!({ "root": root, "id": "demo", "rel": "SKILL.md", "content": "没有 frontmatter" }),
        );
        assert!(bad["err"]["message"].as_str().unwrap().contains("校验失败"));
        let re_read = call(
            &app,
            &home,
            "skills_read_file",
            json!({ "root": root, "id": "demo", "rel": "SKILL.md" }),
        );
        assert!(
            re_read["result"].as_str().unwrap().contains("用户改版"),
            "副本改动未被覆盖"
        );

        // 弃用副本：回落 skills/ 已装（生效者不再来自 vault_nova）；重删幂等成功
        assert_eq!(
            call(
                &app,
                &home,
                "skills_discard_copy",
                json!({ "root": root, "id": "demo" })
            )["result"],
            Value::Null
        );
        assert_eq!(
            call(
                &app,
                &home,
                "skills_discard_copy",
                json!({ "root": root, "id": "demo" })
            )["result"],
            Value::Null
        );
        let list = call(&app, &home, "skills_list", json!({ "root": root }))["result"]
            .as_object()
            .unwrap()
            .clone();
        let rows = list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["id"] == "demo")
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 1, "副本删干净，只剩已装：{:?}", rows);
        assert_eq!(rows[0]["origin"], "installed");

        // 有新版：包 2.0.0 > 已装 1.0.0，但无副本 = false；copy 后 = true
        assert_eq!(
            call(
                &app,
                &home,
                "skills_newer_version",
                json!({ "root": root, "id": "demo" })
            )["result"],
            false
        );
        call(
            &app,
            &home,
            "skills_edit_copy",
            json!({ "root": root, "id": "demo" }),
        );
        assert_eq!(
            call(
                &app,
                &home,
                "skills_newer_version",
                json!({ "root": root, "id": "demo" })
            )["result"],
            true
        );
        call(
            &app,
            &home,
            "skills_discard_copy",
            json!({ "root": root, "id": "demo" }),
        );

        // 新建技能：骨架即装载（vault_nova 源、enabled），重名自动后缀
        let made = call(
            &app,
            &home,
            "skills_new",
            json!({ "root": root, "name": "周报助手", "description": "每周汇总" }),
        );
        let new_id = made["result"].as_str().unwrap().to_string();
        let list = call(&app, &home, "skills_list", json!({ "root": root }))["result"]
            .as_object()
            .unwrap()
            .clone();
        let row = list["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == new_id.as_str())
            .unwrap();
        assert_eq!(
            (
                row["origin"].as_str().unwrap(),
                row["enabled"].as_bool().unwrap()
            ),
            ("vault_nova", true)
        );
        let re_create = call(
            &app,
            &home,
            "skills_new",
            json!({ "root": root, "name": "周报助手", "description": "" }),
        );
        let second = re_create["result"].as_str().unwrap();
        assert_ne!(second, new_id, "撞名后缀化不报错");
    }

    /// T-98② Webhook 分发契约：命中 = {started:[...]} 对象（壳据此 202），token 不命中 = null（壳 401）
    #[test]
    fn automation_webhook_returns_started_object_contract() {
        let dir = temp_dir("auto-webhook-dispatch");
        let app = build_vault(&dir);
        let home = temp_dir("auto-webhook-dispatch-home");
        let root = root_of(&dir);
        let def = json!({
            "trigger": { "type": "webhook" },
            "nodes": [ { "id": "n1", "type": "webhook_trigger" } ]
        });
        let wf = app
            .db()
            .with(&root, |c| {
                automation::create_workflow(c, &root, "契约工作流", def)
            })
            .unwrap();
        let raw: String = app
            .db()
            .with_read(&root, |c| {
                c.query_row(
                    "SELECT definition_json FROM workflows WHERE id = ?1",
                    [&wf.id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        let token = serde_json::from_str::<automation::WorkflowDef>(&raw)
            .unwrap()
            .trigger
            .token;
        assert!(!token.is_empty(), "保存时自动生成 token");

        let miss = call(
            &app,
            &home,
            "automation_webhook",
            json!({ "root": root, "token": "wrong", "body": {} }),
        );
        assert_eq!(miss["result"], Value::Null, "token 不命中 = null（壳 401）");
        let hit = call(
            &app,
            &home,
            "automation_webhook",
            json!({ "root": root, "token": token, "body": { "a": 1 } }),
        );
        let r = &hit["result"];
        assert!(
            r.is_object(),
            "命中必须是 {{started:[...]}} 对象，不能是裸数组（T-98②）"
        );
        assert_eq!(r["started"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn get_tree_lists_one_level_at_a_time() {
        let dir = temp_dir("tree-lazy");
        let app = build_vault(&dir);
        let home = temp_dir("tree-lazy-home");
        let root = root_of(&dir);
        let response = call(&app, &home, "get_tree", json!({ "root": root }));
        let nodes = response["result"].as_array().unwrap();
        let sub = nodes
            .iter()
            .find(|n| n["name"] == "sub")
            .expect("根层应含 sub 目录");
        assert_eq!(sub["kind"], "dir");
        assert!(sub["children"].is_null(), "单层语义：目录不再递归展开");
        let response = call(
            &app,
            &home,
            "get_tree",
            json!({ "root": root, "dir": "sub" }),
        );
        let nodes = response["result"].as_array().unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["path"], "sub/n.md");
        assert_eq!(nodes[0]["kind"], "file");
    }

    #[test]
    fn note_save_read_conflict_roundtrip() {
        let dir = temp_dir("note-roundtrip");
        let app = build_vault(&dir);
        let home = temp_dir("note-roundtrip-home");
        let root = root_of(&dir);
        // 空哈希 = 新建语义
        let response = call(
            &app,
            &home,
            "save_note",
            json!({ "root": root, "path": "d.md", "content": "# 丁\n", "expected_hash": "" }),
        );
        assert!(
            response["ok"].as_bool().unwrap(),
            "新建应成功：{:?}",
            response["err"]
        );
        let response = call(
            &app,
            &home,
            "read_note",
            json!({ "root": root, "path": "d.md" }),
        );
        assert_eq!(response["result"]["content"], "# 丁\n");
        let hash = response["result"]["hash"].as_str().unwrap().to_string();
        // 正确哈希覆盖
        let response = call(
            &app,
            &home,
            "save_note",
            json!({ "root": root, "path": "d.md", "content": "# 丁二\n", "expected_hash": hash }),
        );
        assert_eq!(response["result"]["conflict"], false);
        // 错误哈希 = 冲突
        let response = call(
            &app,
            &home,
            "save_note",
            json!({ "root": root, "path": "d.md", "content": "# 丁三\n", "expected_hash": "stale" }),
        );
        assert_eq!(response["result"]["conflict"], true);
    }

    #[test]
    fn create_note_uses_configured_folders() {
        let dir = temp_dir("create-note");
        let app = build_vault(&dir);
        let home = temp_dir("create-note-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "create_note",
            json!({ "root": root, "kind": "page" }),
        );
        let path = response["result"]["path"].as_str().unwrap();
        assert!(path.starts_with("pages/"), "缺省 pages 文件夹：{path}");
        let response = call(
            &app,
            &home,
            "journal_dates",
            json!({ "root": root, "year": 2026, "month": 12 }),
        );
        assert!(response["ok"].as_bool().unwrap());
    }

    #[test]
    fn todo_roundtrip() {
        let dir = temp_dir("todo-rig");
        let app = build_vault(&dir);
        let home = temp_dir("todo-rig-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "todo_create",
            json!({ "root": root, "text": "写冒烟", "due": "", "source": "manual" }),
        );
        let id = response["result"]["id"].as_i64().unwrap();
        let response = call(
            &app,
            &home,
            "todo_set_state",
            json!({ "root": root, "id": id, "done": true }),
        );
        assert!(response["ok"].as_bool().unwrap());
        let response = call(
            &app,
            &home,
            "todo_list",
            json!({ "root": root, "limit": 50 }),
        );
        let done = response["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"].as_i64() == Some(id))
            .unwrap();
        assert_eq!(done["done"], true);
        call(
            &app,
            &home,
            "todo_delete",
            json!({ "root": root, "id": id }),
        );
        let response = call(
            &app,
            &home,
            "todo_list",
            json!({ "root": root, "limit": 50 }),
        );
        assert!(
            response["result"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| t["id"].as_i64() != Some(id))
        );
    }

    /// UIUX R3-1/2 回归（W4Fix5）：todo_edit 必须在命令面（漏注册 = 编辑卡保存与四象限拖拽
    /// 全断，toast「未纳入本切片命令面」）；编辑后 todo_list 原样带回（round-trip 落库）
    #[test]
    fn todo_edit_registered_and_roundtrip() {
        let dir = temp_dir("todo-edit-rig");
        let app = build_vault(&dir);
        let home = temp_dir("todo-edit-rig-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "todo_create",
            json!({ "root": root, "text": "原文本", "due": "", "source": "manual" }),
        );
        let id = response["result"]["id"].as_i64().unwrap();
        let response = call(
            &app,
            &home,
            "todo_edit",
            json!({ "root": root, "id": id, "text": "改过的文本", "due": "2026-12-20",
                    "recurrence": "weekly:1", "important": true, "urgent": false }),
        );
        assert!(response["ok"].as_bool().unwrap(), "todo_edit 应在命令面：{:?}", response["err"]);
        let response = call(&app, &home, "todo_list", json!({ "root": root, "limit": 50 }));
        let row = response["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"].as_i64() == Some(id))
            .expect("编辑目标仍在清单");
        assert_eq!(row["text"], "改过的文本", "文本落库");
        assert_eq!(row["due"], "2026-12-20", "到期落库");
        assert_eq!(row["recurrence"], "weekly:1", "重复规则落库");
        assert_eq!(row["important"], true, "重要落库");
        assert_eq!(row["urgent"], false, "紧急落库");
    }

    /// UIUX R3-4 回归（W4Fix5）：命令面全链——新建笔记 → 保存含 `- [ ]` 的正文 → todo_list
    /// 必须出现 source='note' 行（增量保存与全量扫描同一提取函数；此前实证「保存后 0 行」
    /// 疑点在运行侧二进制，本锁把命令面链钉死在 HEAD）
    #[test]
    fn note_save_with_checkboxes_lands_todos() {
        let dir = temp_dir("todo-note-rig");
        let app = build_vault(&dir);
        let home = temp_dir("todo-note-rig-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "create_note",
            json!({ "root": root, "kind": "page" }),
        );
        let path = response["result"]["path"].as_str().unwrap().to_string();
        // 前端同流程：先读回建好的文件拿 hash，再带着基线哈希保存（save_strict 冲突检测）
        let response = call(&app, &home, "read_note", json!({ "root": root, "path": path }));
        let hash = response["result"]["hash"].as_str().unwrap().to_string();
        let response = call(
            &app,
            &home,
            "save_note",
            json!({ "root": root, "path": path, "content": "# 清单\n\n- [ ] 买牛奶 @2026-12-20\n- [x] 已办\n", "expected_hash": hash }),
        );
        assert!(response["ok"].as_bool().unwrap(), "保存应成功：{:?}", response["err"]);
        let response = call(&app, &home, "todo_list", json!({ "root": root, "limit": 50 }));
        let rows: Vec<&Value> = response["result"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["source"] == "note" && t["note_path"] == path.as_str())
            .collect();
        assert_eq!(rows.len(), 2, "增量保存的勾选行应落库：{:?}", response["result"]);
        assert!(rows.iter().any(|t| t["text"] == "买牛奶" && t["due"] == "2026-12-20" && t["done"] == false));
        assert!(rows.iter().any(|t| t["done"] == true));
    }

    #[test]
    fn settings_roundtrip_through_temp_home() {
        let dir = temp_dir("settings-rig");
        let app = build_vault(&dir);
        let home = temp_dir("settings-rig-home");
        let response = call(
            &app,
            &home,
            "set_settings",
            json!({ "settings": { "theme": "dark" } }),
        );
        assert!(
            response["ok"].as_bool().unwrap(),
            "保存应成功：{:?}",
            response["err"]
        );
        assert_eq!(response["result"]["theme"], "dark");
        let response = call(&app, &home, "get_settings", json!({}));
        assert_eq!(response["result"]["theme"], "dark");
        assert!(home.join("settings.json").exists());
    }

    #[test]
    fn projects_lists_and_open_vault() {
        let dir = temp_dir("lists-rig");
        let app = build_vault(&dir);
        let home = temp_dir("lists-rig-home");
        let root = root_of(&dir);
        for method in [
            "project_list",
            "task_list",
            "ai_conversations",
            "trash_list",
        ] {
            let response = call(&app, &home, method, json!({ "root": root, "limit": 10 }));
            assert!(
                response["ok"].as_bool().unwrap(),
                "{method} 应成功：{:?}",
                response["err"]
            );
            assert!(
                response["result"].as_array().is_some(),
                "{method} 返回数组形状"
            );
        }
        // open_vault：历史名单授权 → 打开成功（indexing 后台任务在测试进程内跑完无妨）
        let response = call(&app, &home, "open_vault", json!({ "root": root }));
        assert!(
            response["ok"].as_bool().unwrap(),
            "open_vault 应成功：{:?}",
            response["err"]
        );
        assert!(
            response["result"]["notes"].as_u64().unwrap() >= 3,
            "open 回传摘要带清单计数"
        );
    }

    #[test]
    fn stream_payload_injects_stream_key_for_concurrent_routing() {
        let payload = stream_payload(&json!({ "type": "delta", "text": "x" }), 42).unwrap();
        assert_eq!(payload["stream_key"], 42);
        assert_eq!(payload["type"], "delta");
    }

    #[test]
    fn authed_aliases_resolve_to_the_same_handlers() {
        let dir = temp_dir("alias-rig");
        let app = build_vault(&dir);
        let home = temp_dir("alias-rig-home");
        let root = root_of(&dir);
        // 别名合同：同参数调 base 与 alias，接受/拒绝分类完全一致（ok + 业务码）——
        // 证明别名路由进同一 handler；写类方法两次调用落库 id 不同，不比全量响应
        let shape = |r: &Value| json!({ "ok": r["ok"], "code": r["err"]["code"] });
        let cases: &[(&str, &str, Value)] = &[
            (
                "ai_stream",
                "ai_stream_authed",
                json!({ "root": root, "kind": "write", "messages": [{ "role": "user", "content": "x" }], "stream_key": 7 }),
            ),
            (
                "search",
                "ai_search_notes_authed",
                json!({ "root": root, "query": "语义检索" }),
            ),
            (
                "ai_retrieve",
                "ai_retrieve_authed",
                json!({ "root": root, "query": "语义检索" }),
            ),
            (
                "ai_conversations",
                "ai_conversations_authed",
                json!({ "root": root }),
            ),
            (
                "ai_messages",
                "ai_messages_authed",
                json!({ "root": root, "conversation_id": -1 }),
            ),
            (
                "ai_chat_prepare",
                "ai_chat_prepare_authed",
                json!({ "root": root, "question": "问" }),
            ),
            (
                "ai_chat_save",
                "ai_chat_save_authed",
                json!({ "root": root, "question": "问", "answer": "答", "hits": [] }),
            ),
            (
                "ai_delete_conversation",
                "ai_delete_conversation_authed",
                json!({ "root": root, "conversation_id": -1 }),
            ),
            (
                "ai_fork_conversation",
                "ai_fork_conversation_authed",
                json!({ "root": root, "conversation_id": -1 }),
            ),
            (
                "ai_compact_conversation",
                "ai_compact_conversation_authed",
                json!({ "root": root, "conversation_id": -1 }),
            ),
            (
                "ai_rename_conversation",
                "ai_rename_conversation_authed",
                json!({ "root": root, "conversation_id": -1, "title": "改名" }),
            ),
            (
                "ai_delete_message",
                "ai_delete_message_authed",
                json!({ "root": root, "conversation_id": -1, "message_id": -1 }),
            ),
            (
                "todo_create",
                "ai_create_todo_authed",
                json!({ "root": root, "text": "别名建待办", "due": "", "source": "ai" }),
            ),
        ];
        for (base, alias, params) in cases {
            let via_base = call(&app, &home, base, params.clone());
            let via_alias = call(&app, &home, alias, params.clone());
            assert_eq!(
                shape(&via_base),
                shape(&via_alias),
                "{alias} 与 {base} 分类不一致：{:?} vs {:?}",
                via_base["err"],
                via_alias["err"]
            );
            // 纯读面再比全量响应（同参同果）
            if matches!(
                *base,
                "search" | "ai_conversations" | "ai_messages" | "ai_retrieve"
            ) {
                assert_eq!(via_base, via_alias, "{alias} 读面应与 {base} 同果");
            }
        }
        // 待办别名真建一条（写面功能探针）
        let response = call(
            &app,
            &home,
            "ai_create_todo_authed",
            json!({ "root": root, "text": "别名建待办", "due": "", "source": "ai" }),
        );
        assert!(response["ok"].as_bool().unwrap(), "{:?}", response["err"]);
        let id = response["result"]["id"].as_i64().unwrap();
        let response = call(&app, &home, "todo_list", json!({ "root": root }));
        assert!(
            response["result"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["id"].as_i64() == Some(id))
        );
    }

    /// T-142 缺陷 B 回归：ai_create_todo_authed 的 note_path 参数经 dispatch 参数解析直通 DB——
    /// 丢参即红（此前单测只测 todo::create_bound 直调与无 note_path 的别名建待办，参数解析层没盖住）
    #[test]
    fn todo_create_note_path_survives_dispatch_to_db() {
        let dir = temp_dir("todo-note-path-rig");
        let app = build_vault(&dir);
        let home = temp_dir("todo-note-path-rig-home");
        let root = root_of(&dir);
        let response = call(
            &app,
            &home,
            "ai_create_todo_authed",
            json!({ "root": root, "text": "绑定待办己", "due": "", "source": "ai", "note_path": "pages/指定文档.md" }),
        );
        assert!(response["ok"].as_bool().unwrap(), "{:?}", response["err"]);
        let response = call(&app, &home, "todo_list", json!({ "root": root }));
        let row = response["result"]
            .as_array()
            .unwrap()
            .into_iter()
            .find(|t| t["text"] == "绑定待办己")
            .unwrap()
            .clone();
        assert_eq!(row["note_path"], "pages/指定文档.md", "note_path 丢参即红：绑定指定文档");
        assert_eq!(row["source"], "note", "绑定来源文档 = note 行（源删则任务删由此成立）");
    }

    #[test]
    fn relay_rejects_non_allowlisted_path_without_network() {
        let dir = temp_dir("relay-rig");
        let app = build_vault(&dir);
        let home = temp_dir("relay-rig-home");
        let response = call(
            &app,
            &home,
            "ai_relay",
            json!({ "profile": "default", "path": "file:///C:/windows", "body": "{}", "stream_key": 1 }),
        );
        assert_eq!(err_code(&response), BUSINESS, "中继路径闸门拒绝，不触网");
    }

    #[test]
    fn ai_conversations_messages_roundtrip() {
        let dir = temp_dir("ai-chat-rig");
        let app = build_vault(&dir);
        let home = temp_dir("ai-chat-rig-home");
        let root = root_of(&dir);
        let conversation_id = app
            .db()
            .with(&root, |c| ai::conversation_new(c, &root, "冒烟会话", None))
            .unwrap();
        let response = call(
            &app,
            &home,
            "ai_messages",
            json!({ "root": root, "conversation_id": conversation_id }),
        );
        assert!(response["ok"].as_bool().unwrap());
        assert_eq!(response["result"].as_array().unwrap().len(), 0);
        let response = call(
            &app,
            &home,
            "ai_rename_conversation",
            json!({ "root": root, "conversation_id": conversation_id, "title": "改名" }),
        );
        assert!(response["ok"].as_bool().unwrap());
        let response = call(
            &app,
            &home,
            "ai_delete_conversation",
            json!({ "root": root, "conversation_id": conversation_id }),
        );
        assert!(response["ok"].as_bool().unwrap());
    }
    /// B4 回归锁（sidecar 面，state.rs 同名锁的注册表半边）：凡解析 root 参数的 handler
    /// 必须校验授权；`__grant_open` 例外——它解析 root 是为了登记授权凭据本体（set_picked，
    /// 仅壳可调，桌面壳在 ipcMain 拦截 renderer 直调）。
    #[test]
    fn every_root_param_handler_authorizes() {
        let src = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/nova-core/dispatch.rs"),
        )
        .unwrap();
        for seg in src.split("\nfn ") {
            let name = seg.lines().next().unwrap_or("");
            if !seg.contains("param_str(p, \"root\")") && !seg.contains("&save.root") {
                continue;
            }
            assert!(
                seg.contains("authorize(app")
                    || seg.contains("authorize_open(&root)")
                    || seg.contains("set_picked"),
                "handler 解析了 root 但未校验授权：{name}"
            );
        }
    }

    #[test]
    fn ai_authed_aliases_are_registered() {
        // ai/mod.rs 的 13 个带 root 命令全部经本表 `_authed` 原名直达（壳零翻译合同）
        for cmd in [
            "ai_index_authed",
            "ai_retrieve_authed",
            "ai_stream_authed",
            "ai_conversations_authed",
            "ai_messages_authed",
            "ai_delete_conversation_authed",
            "ai_fork_conversation_authed",
            "ai_compact_conversation_authed",
            "ai_rename_conversation_authed",
            "ai_delete_message_authed",
            "ai_chat_prepare_authed",
            "ai_chat_save_authed",
            "ai_search_notes_authed",
            "ai_create_todo_authed",
        ] {
            assert!(
                src_of_table()
                    .iter()
                    .any(|l| l.contains(&format!("put(\"{cmd}\""))),
                "缺注册：{cmd}"
            );
        }
    }

    #[test]
    fn account_recovery_commands_are_registered() {
        // T-86 免登录解绑/找回/邮箱验证五个免登录命令全部入表（壳零翻译合同）
        for (cmd, params) in [
            (
                "account_unbind_request",
                json!({ "email": "a@b.c", "device_id": "d" }),
            ),
            (
                "account_unbind_confirm",
                json!({ "email": "a@b.c", "device_id": "d", "code": "654321" }),
            ),
            ("account_recover_request", json!({ "email": "a@b.c" })),
            (
                "account_recover_confirm",
                json!({ "token": "t", "new_password": "pw123456" }),
            ),
            ("account_verify_email", json!({ "token": "t" })),
        ] {
            let app = App::new();
            let home = temp_dir("acct-reg-home");
            let response = call(&app, &home, cmd, params);
            assert_ne!(err_code(&response), METHOD_NOT_FOUND, "缺注册：{cmd}");
        }
    }

    fn src_of_table() -> Vec<String> {
        let src = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/nova-core/dispatch.rs"),
        )
        .unwrap();
        src.lines()
            .skip_while(|l| !l.contains("fn build_table"))
            .take_while(|l| l.trim() != "t")
            .map(str::to_string)
            .collect()
    }

    // ---------- T-130① 补跑待决：线上契约（AC10b 实证缺口） ----------

    /// AC10b 回归锁（线上形状）：automation_catchup_pending 必须回 `{workflow_id, name}` 对象数组——
    /// 元组会序列化成数组，前端 `{x.workflow_id, x.name}` 取值全 undefined，卡片任务名渲染为空
    /// （截图实证「」在应用关闭期间到期）。扫描登记 → 线上查询 → 跳过清除，同一命令面全链。
    #[test]
    fn catchup_pending_wire_returns_named_objects() {
        let dir = temp_dir("proto-catchup-wire");
        let root = root_of(&dir);
        let app = build_vault(&dir);
        let home = temp_dir("proto-catchup-wire-home");
        let wf = app
            .db()
            .with(&root, |c| -> Result<String, String> {
                let id = app_lib::automation::create_workflow(c, &root, "重启巡检", serde_json::json!({
                    "trigger": { "type": "schedule", "schedule": "1m" },
                    "nodes": [
                        { "id": "s1", "type": "schedule_trigger", "next": "a1" },
                        { "id": "a1", "type": "agent_execute", "params": { "goal": "巡检", "runtime": "pi-sdk" }, "next": "" }
                    ]
                }))
                .unwrap()
                .id;
                // T0 真触发过（锚点=该 schedule 运行 created_at，75s 前已到期=应用关闭期间错过）
                c.execute(
                    "INSERT INTO workflow_runs (id, vault_root, workflow_id, trigger_kind, event_id, state, created_at, updated_at)
                     VALUES ('wrun-t0', ?1, ?2, 'schedule', '', 'completed', ?3, ?3)",
                    rusqlite::params![root, id, app_lib::util::now_secs() - 75],
                )
                .map_err(|e| e.to_string())?;
                Ok(id)
            })
            .unwrap();
        // 重启场景（App::new 即新进程语义）：启动扫描发现关闭期间到期 → 待决登记
        app_lib::automation::catchup_scan(&app, &root);

        let response = call(&app, &home, "automation_catchup_pending", json!({ "root": root }));
        assert_eq!(response["ok"], true, "{response}");
        let item = response["result"][0].clone();
        assert_eq!(item["workflow_id"], wf.as_str(), "{response}");
        assert_eq!(item["name"], "重启巡检", "{response}");

        let skip = call(&app, &home, "automation_catchup_skip", json!({ "root": root, "workflow_id": wf }));
        assert_eq!(skip["ok"], true, "{skip}");
        let cleared = call(&app, &home, "automation_catchup_pending", json!({ "root": root }));
        assert_eq!(cleared["result"], json!([]), "{cleared}");
    }
}
