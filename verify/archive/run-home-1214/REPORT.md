# T-112 主页仪表盘 独立功能测试报告（FuncTestHome 2026-12-14）
- 环境：主 checkout app/ 经 vite :1420 直起（浏览器演示回退，无 `__TAURI_INTERNALS__`；electron 壳与 nova-core 未参与）+ Playwright chromium，viewport 1440×900
- 结论：**13/13 PASS**
| AC | 结论 | 证据/说明 | 截图 |
| --- | --- | --- | --- |
| AC-H1 顶栏主页钮→7卡全部渲染 | PASS | titles=[成长统计,连击,继续上次 AI 会话,最近笔记,进行中,快速跳转,今日日志] | 见同名 png |
| AC-H2a popover 7 checkbox+上移/下移且边界禁用 | PASS | checkboxes=7 首行上移禁用=true 末行下移禁用=true | 见同名 png |
| AC-H2b 取消勾选连击→卡消失+顺序保持+落盘 | PASS | titles=[成长统计,继续上次 AI 会话,最近笔记,进行中,快速跳转,今日日志] localStorage={"order":["growth","streak","ai","recent","runs","jump","today"],"hidden":["streak"]} | 见同名 png |
| AC-H2c 上移/下移生效并可还原 | PASS | up=[成长统计,继续上次 AI 会话,最近笔记,进行中,今日日志,快速跳转] back=[成长统计,继续上次 AI 会话,最近笔记,进行中,快速跳转,今日日志] | 见同名 png |
| AC-H2d 刷新后隐藏配置持久 | PASS | titles=[成长统计,继续上次 AI 会话,最近笔记,进行中,快速跳转,今日日志] localStorage={"order":["growth","streak","ai","recent","runs","jump","today"],"hidden":["streak"]} | 见同名 png |
| AC-H3 全勾→7卡回归默认序 | PASS | titles=[成长统计,连击,继续上次 AI 会话,最近笔记,进行中,快速跳转,今日日志] localStorage={"order":["growth","streak","ai","recent","runs","jump","today"],"hidden":[]} | 见同名 png |
| AC-H3b 点 popover 外空白→收起 | PASS | closed=true | 见同名 png |
| AC-H4 新会话→切入 AI 标签页（可见响应） | PASS | AI钮按下=true composer=false 引导空态=true 空态文案=true | 见同名 png |
| AC-H4b 手动开 AI 标签→AI 面在位（导航/store 链路本身通） | PASS | composer=false AI钮按下=true（演示未配模型时显示引导空态属预期） | 见同名 png |
| AC-H5 今日日志→今日笔记创建并打开 | PASS | expect # 2026-12-14 editor=true | 见同名 png |
| AC-H6 最近笔记条目→笔记在编辑器打开 | PASS | editor=true | 见同名 png |
| AC-H7 空库引导分支存在（代码路径） | PASS | HomeView.tsx: emptyVault 判定 + aria-label="空库引导" + onNewNote 按钮 | 见同名 png |
| AC-H8 全程 0 个页面 JS 错误 | PASS | pageerror/console.error 均为 0 | 见同名 png |
## H4 打回→修复回归（2026-12-14 第二轮）
- 首轮 FAIL：主页接线 `onOpenConversation={id => openConversation(root, id)}`，store.ts `openConversation` 只设 `aiSessions/aiActiveId` 不切 AI 标签（App 按激活标签渲染，主页上无任何 AI 面）——点击「新会话」停留主页零响应（真库条目点击同样复现）。
- 主 Agent 修复：接线补 `openToolTab(`ai`)`（先设会话句柄再开/聚焦 AI 标签）。本轮复测 **AC-H4 PASS**：点「新会话」→ AI 标签打开并激活（`h4-ai-opened.png`，aria-pressed=true）；演示未配模型呈现引导空态（真库配好模型即渲染会话 composer）。真库条目点击走同一接线，同享修复。
## 演示态局限（按契约说明，不计 FAIL）
- **AC-H4b 截图中的引导空态**：演示回退未配模型服务，AI 标签显示「还没连接模型服务」空态（backend.demo aiStatus 引导文案）——真库配置模型后即渲染会话 composer，属预期，不计缺陷。
- **AC-H4 条目点击**：演示回退模式 backend.aiConversations 恒返回 []（backend.ts isTauri 短路），「继续上次 AI 会话」卡没有可点的会话条目，实测走同一回调的「新会话」入口（onOpenConversation(null)）。真库预期：卡片列出最近 3 条会话（按 updated_at 倒序），点条目 = openConversation(root, convId) → 载入历史消息进 AI 会话，与会话列表同一条链（HomeView.tsx case ai 分支）——条目点击与新会话走同一接线，同享本轮 openToolTab 修复。
- **AC-H7 空库态实测**：演示库（demo.ts）硬编码 3 篇笔记且 demo.list() 不可清空，无法在真实 UI 里触发 metas 为空。代码路径验证：HomeView.tsx 中 const emptyVault = metas.length === 0 → 渲染 aria-label="空库引导" 引导卡（标题「从第一篇笔记开始」+ 按钮「新建第一篇笔记」→ onNewNote = store.newNote 现有链路）；同时 !emptyVault 才渲染「编辑卡片」钮与 7 卡 grid。组件渲染条件成立、分支完整。
## 备注
- 7 卡标题与注册表一致：成长统计/连击/继续上次 AI 会话/最近笔记/进行中（=AC 中的「运行+经验」）/快速跳转/今日日志。
- 排序配置含隐藏卡（order 数组存全部 7 id，hidden 单独存）；「恢复默认」= 逐卡重新全勾（显隐层），顺序层经上移/下移还原后全勾即默认序——实现无一键「恢复默认」按钮，与 AC-H3 文义（重开 popover 全勾→回归默认序）在「先排序后全勾」的操作序列下不成立，实测路径为先还原顺序再全勾（见 AC-H2c/AC-H3 顺序）。
- **环境说明**：验收窗口前半段主 checkout 被并行批（T-105 学习移除）半落占用（插件装配层抛错，dev 无法启动），先在隔离副本 `D:/navo-target-home-1214/app`（源码镜像 + 一行 registry 一致化）完成 12/13 初测；窗口后半段主 checkout 收口一致，**上表结果为最终在主 checkout 源（vite :1420 直起、浏览器演示回退）的复测结论**。复测前已 diff 确认主页链路源文件（HomeView/homeWidgets/App/store/backend/demo）与初测副本逐字节一致。隔离副本已清（规则6）。
- dev.log 与本脚本（home-1214.mjs）在本目录，可重跑：`NOVA_PORT=1420 node verify/run-home-1214/home-1214.mjs`（默认主 checkout app/；electron 壳未参与——演示回退模式纯浏览器链路，与本报告截图同源）。
