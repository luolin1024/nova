# UIUX 独立检查 — T-112 主页仪表盘 + T-106 反馈对话框（UiuxHome 2026-12-14）

审查方式：真桌面链路实测。dev 实例 = `home-vite`（app/ vite :1420）+ `home-electron`（electron-vite dev `--remoteDebuggingPort 9333`，NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe 真 sidecar，preload shim `__TAURI_INTERNALS__`），Playwright 经 CDP 附着 Electron 窗口操作真实 UI（真实库 110 篇笔记）；1024 窄幅用浏览器模式补拍。测毕 dev 进程树已清（:1420/:9333 无监听、QA electron/sidecar 已杀；残留 nova-core pid5252 = 用户自装 Nova D:\Application\nova，非本次实例，未动）。

结论：**0 打回，9 PASS，4 建议**。两界面均达标（视觉高级、路径短、反馈清晰），建议项均为打磨级，不阻塞交付。

## 主页仪表盘（HomeView + homeWidgets）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 1 | 整页层级与对齐 | **PASS** | 页头（标题+副题+编辑钮同行基线对齐）→ 7 卡 2 列栅格 gap-4 均一，进行中卡跨双列，items-start 无拉伸错位；max-w-measure 居中，1024 窄幅不破版（u8） |
| 2 | 卡片视觉一致性 | **PASS** | 7 卡同为 `rounded-md/border-line/bg-panel/p-3.5`，行按钮与 ghost 按钮同词汇（border-line→hover accent 过渡一致），阴影克制仅 popover 用 shadow-overlay，无杂色 |
| 3 | 标题/副题/空态文案 | **PASS** | 卡题小号 faint 统一；空态文案都给下一步动作（AI 卡「点『新会话』开始第一条」、进行中卡指路「到项目里选一个任务点『运行』」），无干巴巴的「暂无数据」 |
| 4 | 编辑卡片 popover | **PASS** | 显隐 checkbox 即点即生效（r3：取消快速跳转→卡即时消失、余卡顺序保持）；首/末行越界箭头禁用置灰；点外/Esc 收起；与按钮锚定不飘 |
| 5 | 连击+周热力数据语义 | **PASS** | 真库自洽：热力 5/7 亮格（12-08~11、13），连击=1（今日未写不打断、从昨天起算），与 streakOf 语义一致（r8 DOM 核对） |
| 6 | 连击热力对比度 | **建议** | 未写日的格子 `bg-paper-deep+border-line` 过淡，近隐形：demo 库 0 连击时整排几乎不可见（u8），读起来像渲染残缺。建议未写格提一档对比（如 bg-line/40） |
| 7 | 卡内动作可发现性 | **PASS** | 行按钮 hover 亮边框反馈明确（r4）；新会话/写今天的日志/快速跳转三钮文案即动作，2 秒直达，符合「上手极简」 |
| 8 | 日期格式统一性 | **建议** | 同屏三种：AI 会话 `2026/12/14 10:23:12`（toLocaleString）、今日日志/最近笔记 `2026-12-14`。建议统一为 `YYYY-MM-DD`（时间保留至会话行） |
| 9 | 空库引导卡 | **PASS**（代码审阅，未实测） | 测法受限：真库非空、浏览器演示回退演示库也非空，两链路都到不了该分支，且不允许动用户真库。markup 与卡片词汇一致（rounded-md/border-line/p-8 居中），主行动「新建第一篇笔记」accent 描边醒目，副题一行说清价值。该项留待空库场景回归时补实测 |

截图：r1-home-full / r2-popover / r3-popover-hidden / r4-row-hover / r8-streak-zoom / u8-home-1024

## 反馈对话框（FeedbackDialog）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 10 | 入口 | **PASS** | 窗口 chrome 右上标准位（icon+tooltip「反馈」），不占内容区，符合桌面惯例 |
| 11 | 输入引导/空态禁用 | **PASS** | 打开即聚焦输入框（实测 focus 命中 textarea，打字直达）；placeholder「遇到了什么问题，或想改进什么（必填）」标明必填；空输入提交钮 45% 置灰禁用，一眼可辨（r5） |
| 12 | 提交→成功反馈 | **PASS** | 真 sidecar 链路实测：提交→对话框关→底部深色 toast「已提交，感谢反馈；离线时会先入队，联网后自动补送」——成功确认+离线语义一句话讲清（r7）；Esc 关闭实测通过 |
| 13 | 关闭方式显性化 | **建议** | 无显式 ✕，仅 Esc/点外（FloatCard 全应用惯例一致）。小卡可接受；若后续统一给浮层加 ✕ 顺带覆盖 |

截图：r5-feedback-empty / r6-feedback-typed / r7-feedback-after-submit

## 顶栏导航洁度（T-105 残影）

**PASS** — 真机 nav 实测项：知识库 / AI助手 / 定时任务 / 任务清单 / 全局图谱 / 项目 / 信息中心 / 主页 / 极兔(插件) / 设置。无「学习」残影；grep 全仓仅 pluginRegistry 白名单测试注释提及（T-105 移除记录），无死代码。

## 备注

- ↑↓ 箭头命中区偏小（text-caption+px-1）——桌面鼠标场景可接受，属同一打磨档，并入 #4 不单列。
- 测试脚本：uiux-real.mjs（真机主链）、uiux-home.mjs / uiux-feedback.mjs / uiux-diag.mjs（浏览器回退与 shim 探路的辅助链，其截图 u*/为佐证）。脚本按仓库纪律留本目录，批次收官随目录清理。
