//! T-25 IPC 契约生成（ts-rs v12）：带 `derive(TS)` 的高频 IPC 载荷 → `app/src/lib/generated/*.ts`。
//! 前端 `backend.ts` 抽样 re-export（ChunkHit / TrashEntry / NoteMeta）验证消费链路，其余类型
//! 待与手写 interface 对齐后逐步替换。重新生成：`cd app/src-tauri && cargo test --test ts_contract`
//! i64/u64 统一映射 `number`：协议载荷走 serde_json，JSON number 即 JS number，bigint 映射不适用。

use app_lib::ai::store::{ChunkHit, Hit};
use app_lib::graph::GraphData;
use app_lib::index::NoteMeta;
use app_lib::mcp::{McpCandidate, McpScan};
use app_lib::notes::{ReadResult, SaveResult};
use app_lib::search::{NoteInfo, SearchHit, TagCount};
use app_lib::settings::{AccountSettings, AiProfile, AppSettings, TabLayout};
use app_lib::skills::{SkillCandidate, SkillsImported, SkillsScan};
use app_lib::vault::{TrashEntry, VisibleFile};
use app_lib::versions::VersionInfo;
use ts_rs::{Config, TS};

#[test]
fn export_ipc_contracts() {
    let cfg = Config::new()
        .with_large_int("number")
        .with_out_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/lib/generated"));

    // export_all 连依赖一起导出：AppSettings 带出 AccountSettings/AiProfile/TabLayout/McpSettings/
    // McpServerConfig；NoteInfo 带出 NoteRef；GraphData 带出 GraphNode/GraphEdge。
    AppSettings::export_all(&cfg).unwrap();
    AccountSettings::export_all(&cfg).unwrap();
    AiProfile::export_all(&cfg).unwrap();
    TabLayout::export_all(&cfg).unwrap();
    Hit::export_all(&cfg).unwrap();
    ChunkHit::export_all(&cfg).unwrap();
    VisibleFile::export_all(&cfg).unwrap();
    TrashEntry::export_all(&cfg).unwrap();
    NoteMeta::export_all(&cfg).unwrap();
    SearchHit::export_all(&cfg).unwrap();
    TagCount::export_all(&cfg).unwrap();
    NoteInfo::export_all(&cfg).unwrap();
    ReadResult::export_all(&cfg).unwrap();
    SaveResult::export_all(&cfg).unwrap();
    VersionInfo::export_all(&cfg).unwrap();
    GraphData::export_all(&cfg).unwrap();
    // T-129 商店契约：外部技能 / 外部 MCP 配置的候选与导入结果
    SkillCandidate::export_all(&cfg).unwrap();
    SkillsScan::export_all(&cfg).unwrap();
    SkillsImported::export_all(&cfg).unwrap();
    McpCandidate::export_all(&cfg).unwrap();
    McpScan::export_all(&cfg).unwrap();
}
