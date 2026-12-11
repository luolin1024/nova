# Playwright 全链路 E2E 套件（HANDOFF §0r，负责人点名交付）

`@playwright/test` + `chromium.connectOverCDP` 驱动真实 WebView2 QA 实例（不下载 playwright 浏览器）。
复用既有 CDP 套件的环境约定：每场景独立 `NOVA_HOME` / `WEBVIEW2_USER_DATA_FOLDER` / `NOVA_CDP_PORT`（94xx 段）；
只杀本套件 spawn 的 pid（`pids.json` 登记 + `teardown.ts` 兜底）；UI 驱动沿用 w4/skills/anthropic 脚本的 evaluate 形状。

## 运行前置
1. `RUSTC_WRAPPER=sccache CARGO_TARGET_DIR="D:/navo-target-qa" cargo build`（QA exe 隔离构建，增量已预热；sccache 跨隔离目录复用编译产物，dev target 不带保 incremental）
2. `cd app && pnpm dev`（vite 1420，debug exe 的 devUrl）
3. 场景 4 需环境变量 `ANTHROPIC_AUTH_TOKEN`（真网关 key，经本地一次性 http 端点递入页面写钥匙串，任何日志/截图/报告零明文）

```bash
cd app && node node_modules/playwright/cli.js test --config ../verify/e2e/playwright.config.ts
```

报告：`verify/run-review/e2e/report/index.html`（`show-trace` 看 `artifacts/*/trace.zip`）。
`verify/e2e/node_modules` 是指向 `app/node_modules` 的目录联接（gitignored，spec 文件从 verify/ 解析不到依赖）。

## 场景脊柱（每场景独立可重跑；2026-12-06 全绿基线 8/8，约 2.1 分钟）

| 场景 | 端口 | 时长 | 覆盖 |
|---|---|---|---|
| s1 首启 | 9401 | ~8s | 全新 NOVA_HOME → 遥测同意 → 首启三选一 → 载入示例库 → 状态栏索引就绪 → 38 篇进索引（IPC 核对） |
| s2 编辑核心 | 9402 | ~9s | 新建笔记 → 中文段落 → `[[` 双链补全 Enter 选中 → Ctrl+S → 节点 fs 直读内容+哈希 → 改名（引用方双链重写+哈希不变）→ 删除进 .trash → 设置·回收站还原 |
| s3 搜索与图谱 | 9403 | ~8s | 全局搜索命中中文词 → `<mark>` 命中高亮 → 打开命中笔记 → 全局图谱统计 N 篇>0 → 局部图 canvas 就绪 |
| s4 AI 真网关 | 9404 | ~45-55s | anthropic 协议 glm-5.3-flash 真流式对话（回复含 [n]）→ 引用 chip 回跳 → 划线 write 通道一轮 |
| s5 research | 9405 | ~9s | 假搜索端点（Tavily 形状）→ `/knowledge-research` 直发 → 拆解确认 → 检索 → 报告预览 → Diff 确认落盘 → 文件含 [n] 与 `[[双链]]` → pill 跳转 |
| s6 skills `/` | 9406 | ~9s | `/` 补全面板 → 过滤 → Enter 选中 → SKILL.md 注入 + {{query}}/{{citations}} 替换 + @引用 chip → 一轮失效 → 触发词再注入 |
| s7 版本与恢复 | 9407 | ~10s | 多次大改保存自动快照（「自动」徽标）→ 版本对话框列表 → DiffView 版本对比 → 恢复最早版 → 编辑器与磁盘一致 |
| s8 重启恢复 | 9409/9410 | ~16s | 对话落库 + research 在途 → 强杀 → 重启 → 恢复上次文档（last_doc）→ 历史对话重建（ai_messages）→ 清扫 failed(interrupted) → 重新执行拉起 |

## 与既有 CDP 套件的覆盖映射（E2E 不重复看护的面）

| 面 | 既有套件 | E2E 是否重复 |
|---|---|---|
| research 异常恢复（强杀清扫/重新执行全断言、V12 bak 迁移） | w4-check s1/s4、w1-check F | s8 只走主链一遍，细粒度断言归 w4/w1 |
| 云同步 push 中强杀、双设备逐字节一致 | w4-check s3（真 server） | 不重复（E2E 不起 server） |
| AI 流式中强杀无半截落库 | w4-check s2 | 不重复 |
| skills 五源优先级/遮蔽标注/目录即装/未知 /nope 文案/research 触发词路由 | skills-slash-check | s6 只覆盖面板交互与注入主干 |
| research 编排细则（越界 [n] 剔除计数/单实例冲突/取消冻结/反链解析） | w1-check | s5 只覆盖全流程主链 |
| 划线协议变体细节（thinking 跳过/max_tokens） | anthropic-check + Rust 单测 | s4 真网关走通即算 |
| MCP/插件/账号/权益/WebDAV | ent-check、plugin-sandbox、n3b 等 | E2E 不涉及 |

## 已知边界
- s4 每次全新 NOVA_HOME 会重新下载内置向量模型（约 24MB，`$NOVA_HOME/models/`）。
- 中文搜索高亮的 mark 粒度跟随 FTS 分词（如「武夷山」→「武夷」），断言按「词元 ⊆ 查询词」校验。
- 遥测同意弹窗在真首启出现，各场景统一 `dismissConsent` 处理。
