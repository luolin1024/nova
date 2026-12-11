# nova-mcp —— Nova Knowledge MCP Server

桌面端不运行时，让 Claude Code 等任何 MCP 客户端直连一个 Nova 知识库。
同仓第二 bin（`Cargo.toml` 的 `[[bin]] name = "nova-mcp"`），stdio JSON-RPC，复用 `app_lib`
的 db / search / projects / notes / index / ai 核心（不初始化 Tauri 运行时；`state::App`
未附加句柄，与单元测试同一形态）。

## 快速开始（Claude Code）

```bash
claude mcp add nova --scope local -- D:\path\to\nova-mcp.exe --vault D:\Notes
# 项目级（写 .mcp.json 进仓库）把 --scope local 换成 --scope project
```

`.mcp.json` 片段形态：

```json
{
  "mcpServers": {
    "nova": {
      "command": "D:\\path\\to\\nova-mcp.exe",
      "args": ["--vault", "D:\\Notes"],
      "env": { "NOVA_HOME": "C:\\Users\\me\\.nova-home" }
    }
  }
}
```

## 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--vault <路径>` | 必填。要服务的知识库根目录 |
| `--readonly` | 只读模式（默认行为，可显式声明） |
| `--allow-write` | 额外暴露 save_knowledge / create_knowledge；启动时做一次全量同步索引（缺 `.nova` 索引库时自动建立） |
| `-h` / `--help` | 帮助 |

环境变量 `NOVA_HOME`：Nova 配置目录（`settings.json` / `models` / `logs`）。
不设则 `list_knowledge_bases` 与向量检索不可用（全文检索照常）。
落盘日志在 `$NOVA_HOME/logs/`：每条工具调用只记工具名、参数摘要（查询词与正文零留痕；path/project_id 原样记录）、耗时、结果大小。

## 工具清单

只读（默认 7 个）：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `search_knowledge` | `query`（必填），`limit?` ≤50 默认 20 | FTS5 全文检索命中：路径 / 标题 / 命中处摘要 / 评分（正分，越高越相关） |
| `retrieve_context` | `query`（必填），`max_chunks?` ≤50 默认 8 | 切片级混合检索（FTS + 向量 RRF 融合 + 标题加权，与桌面端 AI 检索同管线）；`vector:false` + `degraded_note` 标注降级 |
| `get_document` | `path`（必填） | 全文 + hash + 标签 + frontmatter 属性 + 反链计数 |
| `find_related` | `path`（必填） | 正向双链（含悬空）+ 反向链接 + 同标签笔记 |
| `list_knowledge_bases` | 无 | `settings.json` 的 `recent_vaults` / `last_vault` 原形状 |
| `list_projects` | 无 | V13 projects 表全部项目（只读） |
| `get_project_context` | `project_id`（必填） | 项目字段 + 任务 + 关联文档 + 最近 20 条活动 |

写类（仅 `--allow-write`，2 个）：

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `save_knowledge` | `path`、`content`、`expected_hash?` | 覆盖保存：旧内容先落「自动」快照 → `write_atomic` → 同步索引；带 `expected_hash` 做冲突检测（外部改过则不写盘返回冲突） |
| `create_knowledge` | `path`、`content` | 仅新建：路径已存在直接拒绝（绝不静默覆盖）；落盘即索引 |

## 权限模型

- **默认只读是硬约束**：只读模式下 `Db` 以 strict 方式打开——写一律拒绝，读连接不经写引导
  （不建目录、不迁移、不备份；索引库缺失或版本旧时启动即退出并提示先用桌面端打开）。
  写类工具根本不进 `tools/list`，调用按未知工具返回 `-32601`。
- `--allow-write` 走与桌面端保存完全相同的既有写路径（`notes::save` / `save_strict`：
  冲突判定 → 覆盖前快照 → 原子写 → 同步索引），不旁路任何一层。
- 索引库版本旧时不代替桌面端做升级：只读拒绝并提示；写模式会正常迁移（与桌面端打开同一行为）。

## 错误码约定

- `-32601` METHOD_NOT_FOUND：未知工具；只读模式调用写类工具。
- `-32602` INVALID_PARAMS：缺必填参数、参数类型不对。
- 工具执行失败（文件不存在、读取失败等）走 MCP 工具级错误：`isError:true` + 文本消息，不占协议错误。

## SDK 决策

协议面用官方 Rust SDK **rmcp 3.12.1**（`features = ["server", "transport-io"]`）。
按任务书要求先实测：2026-12-06 在隔离 `CARGO_TARGET_DIR` 下 `cargo add rmcp` 拉取、编译、
stdio 真连握手一次通过，未启用「crates.io 不可达则手写 stdio 帧」的备选路线。

## 复用与取舍说明

- `db` / `search` / `projects` / `notes` / `index` / `ai`（store / local / provider）直接复用
  `app_lib`：这些核心函数只吃 `&App` / `&Connection`，不依赖 Tauri 运行时。
- 为此把上述模块从 `mod` 改 `pub`（最小复用面，其余模块仍 app 私有）；`search::find` 拆出
  `find_with_limit` 并给 `SearchHit` 加 `score`（`-bm25`，正分）；`db::Db` 加 `new_strict()`；
  `state::App` 加 `new_strict()`。桌面端行为零变化。
- 同仓 bin 必然链接整个 app_lib（含 Tauri，仅编译期；运行期零 Tauri 调用）。独立小 crate
  方案会复制检索 / 写路径实现，违背单实现原则，弃。

## 验收锚点

- 单测：`src/nova-mcp.rs` `#[cfg(test)]`（参数解析 / 工具清单闸门 / schema / 真库分派含错误码 / 日志摘要零正文）。
- 真连冒烟脚本：`verify/nova-mcp-smoke.mjs`（合成 20 篇库 → 写模式全工具 → 只读模式闸门 → 证据落
  `verify/run-review/nova-mcp/smoke-evidence.log`）。
- Claude Code 真连：`claude mcp add` 注册后 `-p` 会话真实调用 `search_knowledge` 命中合成内容。
