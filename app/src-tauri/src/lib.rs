//! Nova Rust 核心 lib（Electron 壳退役 Tauri 后，本 crate = 纯 headless 核心）：
//! `db` 索引库、`index` 扫描与索引、`watch` 文件监听、`vault` 知识库操作、`notes` 读写盘、
//! `search` / `graph` 查询、`versions` 历史版本、`settings` 设置、`state` 共享状态、`util` 工具。
//!
//! 壳（Electron desktop/）经 `nova-core` bin（stdio JSON-RPC）与 `nova-mcp` bin（MCP server）
//! 复用本 lib；`#[tauri::command]` 包装仍在各模块（tauri 只是类型/宏依赖，wry 特性保留在
//! `AppHandle` 等裸类型的默认泛型上），Tauri 壳入口已随 REBUILD-PLAN v2 阶段 3 退役
//! （git 历史归档）。命令面全量经 dispatch.rs（nova-core bin）下发。
//!
//! 模块可见性：bin 侧（dispatch.rs / nova-mcp.rs）可复用的域全量 pub——headless 复用是
//! 阶段 3 的第一公民形态，不再是「最小复用面」。

pub mod agent_gateway;
pub mod agent_task;
pub mod account;
pub mod ai;
pub mod attachments;
pub mod automation;
pub mod bots;
pub mod cloud_sync;
pub mod db;
pub mod feishu;
pub mod graph;
pub mod hub;
pub mod index;
pub mod logging;
pub mod mcp;
pub mod messaging;
pub mod notes;
pub mod orchestrator;
pub mod picgo;
pub mod plugin;
pub mod projects;
pub mod search;
pub mod settings;
pub mod share;
pub mod skills;
pub mod state;
pub mod telemetry;
pub mod todo;
pub mod util;
pub mod vault;
pub mod versions;
pub mod watch;
pub mod webdav;
