# nova 项目规则（负责人 2026-12-03 裁定，对所有 Agent 生效）
1. **产品定位**:本产品对标 Notion / Obsidian,按正式产品的标准要求每一处改动,不是 demo。
2. **不留尾巴**:改动必须收口——不遗留无效内容、不留死代码、不随便添加 TODO。确需延后的事项只能登记到 `TASKS.md`,并说明缘由。
3. **上手极简**：白痴型上手——3 秒看懂怎么用；用户想做的任何一个动作，2 秒内直达实现。每个新交互设计都要过这条。
4. **交付纪律**:每批改动走 implementer → 独立 reviewer 验收 → 主 Agent 提交;测试基线(见 `技术架构.md` §7)不得回退。门禁按改动面分级(2026-12-09 裁定):前端-only 批(无 `.rs` 变更)免跑 cargo 全量,tsc + node --test + 相关 Playwright spec 即可;Rust 批迭代期可跑 `cargo test --test unit <过滤>`,批次收官跑一次全量。安装包(electron-builder,NSIS zh-CN)只在里程碑交付时重打;发布契约 = electron-updater 产 `latest.yml`;readability/turndown 须 vendor 进 `out/main/vendor/`,打包必核;迭代期验证用 devUrl + 常驻 QA exe(`D:/navo-target-qa`)。
5. **仓库纪律**：多会话不得直接并行写主 checkout；经隔离模式（独立副本执行、主 Agent 合并收口）的并行开发允许（2026-12-07 负责人批准放宽）；构建产物/运行时数据进 .gitignore，不入库。
6. **产物落位纪律**（2026-12-09 裁定）：构建/隔离产物只允许两类位置——常驻缓存（`app/src-tauri/target`、`D:/navo-target-qa`/`-qa-mcp`/`-mcp`，铁律保留）与带日期后缀的临时目录（`navo-target-<用途>-<MMDD>`、`verify/run-<用途>`）；临时目录批次收官即清，reviewer 验收 checklist 必含「隔离目录已清」。探针/调试脚本归档 `verify/archive/`，禁止落盘根、仓库根。隔离构建统一带 `RUSTC_WRAPPER=sccache`（跨 target 目录复用编译；dev target 不带，保 incremental）。
7. **子代理并行纪律**（2026-12-10 负责人裁定）：凡可并行的非耦合工作一律拆多 subagent 并行执行，不许串行排队。主 Agent 负责切片（文件面不相交，或隔离 worktree 经主 Agent 合并收口）、合并与终验；串行仅用于真依赖。大批次拆两段以上交付，段间 IRC 检查点向主 Agent 回传，防预算截断丢上下文。
8. **TASKS.md 台账纪律**(2026-12-10 负责人裁定):每批开工前先与仓库根 `TASKS.md` 核对——事项已登记则复用并核状态,未登记则先登记再开工;任务完成后当即回写状态(待办/进行中/已办/已丢弃)。`TASKS.md` 是全仓待办唯一台账。
9. **产品硬规则**(2026-12-11 负责人裁定,本节为权威口径):(1) 知识管理能力与本地模型 / BYOK AI 永久免费,不与订阅绑定;云端不可用时本地能力必须 100% 可用。(2) Markdown 是用户资产的唯一事实来源;SQLite 索引(库内 `.nova/`)可随时删除重建。(3) AI 写盘必须经 Diff 预览 + 用户确认;任何写入不得绕过 Rust 后端的授权(`authorize_root`)。(4) 遥测默认关闭、opt-in、查询词/文件名/正文零采集。(5) 取消项不得复活:导入、导出为 Markdown、导出整库、整库备份(ADR-039/040)。
