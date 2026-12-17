//! Nova Rust 核心 lib（headless 核心）：
//! `db` 索引库、`index` 扫描与索引、`watch` 文件监听、`vault` 知识库操作、`notes` 读写盘、
//! `search` / `graph` 查询、`versions` 历史版本、`settings` 设置、`state` 共享状态、`util` 工具。
//!
//! 桌面壳（Electron desktop/）经 `nova-core` bin（stdio JSON-RPC）与 `nova-mcp` bin（MCP
//! server）复用本 lib；命令面全量经 dispatch.rs（nova-core bin）下发，各模块只保留
//! dispatch 调用的内层实现。
//!
//! 模块可见性：bin 侧（dispatch.rs / nova-mcp.rs）可复用的域全量 pub。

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
