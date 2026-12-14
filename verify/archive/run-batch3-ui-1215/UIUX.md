# 批3 UIUX 独立检查报告（规则 11）

- 日期：2026-12-15 · 检查人：UiuxBatch3（独立 UIUX 检查 subagent，与实现方分离）
- 被检面：official.messaging（消息通道）/ official.hub（信息中心壳）/ HomeView 编辑卡片 popover / FeedbackDialog
- 仓库 HEAD：`9bff3fc`（1215批3A2 五渠道收口）；dist 于该 HEAD 重建（`cd desktop && NOVA_CORE_EXE=… pnpm run build`）
- 驱动：Playwright _electron 真壳 + `app/src-tauri/target/debug/nova-core.exe`（12-15 03:37 构建，含 msg 命令面）
- 判定标准：负责人 2026-12-11 UIUX 裁定（看起来高级：视觉层级/对齐/间距/克制用色；用起来流畅：交互路径短/状态反馈清晰/无卡顿死区）+ 利他文案口径（docs/review/2026-12-14-利他文案清单-COPY.md）
- 产物：本目录 17 张截图 + `run.log`（13 项断言全过）+ `uiux-check.mjs`（可复跑）

## 总结论

**有条件通过：3 个打回项（均为交互反馈/文案层，无布局返工），其余全部达标。**

13 项真实操作断言全过（消息通道 6 + 信息中心 4 + 主页 1 + 反馈浮层 1 + 开库 1），全程 0 JS 错误（pageerror/console error 均为 0，探针+正式跑双确认）。

## 达标项（实测证据）

### 消息通道视图（A1-A6）
- **五渠道表单切换流畅无跳动**：feishu 2 字段 / qq 2 / wecom 3 / mp 2 / wxpersonal 2（桥地址+Token 可选），切换即换字段与说明卡，flex-wrap 重排无闪烁（m1/m2/m3）
- **仅发送徽标克制**：amber-soft 底 + caption 字号，出现在说明卡头与通道卡内，不抢层级（m2/m5）
- **凭据安全**：Secret 字段全部 `type=password` + `autocomplete=new-password`；「更换凭据」内联表单空值不回显已存明文，配「已存凭据不回显；必填项都填新值才会覆盖」口径（A5, m6）
- **必填校验利他**：空凭据保存 → toast「凭据要填完整：还缺 App ID、App Secret」，按渠道点名缺什么（A3, m4）
- **状态卡层级清晰**：状态点（色语义）+ 名称 + 渠道章 + 仅发送徽标 + 状态文案 + 四操作钮（停用/测试连接/更换凭据/删除）；wecom 状态文案「仅发送：回复可送达；收消息需公网回调服务器，本应用不引入第三方公网服务」一句讲清能力边界（A4, m5）
- **测试连接反馈明确**：假 corpid → toast「连接检查未通过：企业微信 token 未签发：invalid corpid」（核心原因正确，见打回项 3 的排版问题）
- **删除两步确认**：删除 → 「确认删除？」按钮就地变色（danger 边），确认后卡片消失 + 「通道已删除，凭据随档清除」（A6, m7）
- **双空态利他**：「还没有消息通道。添加一个渠道，把机器人凭据填进来…」「还没有入站会话。在聊天软件里给机器人发一条消息…」均给下一步动作（A1）

### 信息中心壳（B1-B4）
- **页签选中态清晰**：RSS/GitHub 下划线 accent + `aria-selected` 正确切换，分签过滤隔离（GitHub 源不串台 RSS 签）（B2/B4, h1/h2）
- **分签空态利他**：RSS「贴上订阅地址，新文章会自动收进知识库——不用再逐个网站翻更新」；GitHub「填 owner/repo，Release 与 Issue 有新动静就送进知识库，不用盯着仓库页刷新」（h1/h2）
- **添加源三校验**：空地址按页签提示；RSS 拦非 https；重复提示「该订阅源已在列表里」（B3）
- **拉取按钮随源禁用/启用**，拉取完成有 toast 汇总（新增 X 条 / 失败源点名）

### HomeView 编辑卡片 popover（C1）
- ↑↓ 按钮 **28×28px 命中区** + title tooltip（「上移「成长统计」」）——T-113① 达标
- 显隐 checkbox 即时联动卡片（关→卡消失，开→卡回来），popover 点外关闭（c1/c2/c3）

### FeedbackDialog（D1）
- **✕ 显式可达**（24×24px，hover 反色）——T-113② 达标
- **超长提示友好**：≥1800 字出「还可输入 N 字」；2000 上限出「已到 2000 字上限——把核心问题写在最前面，更多细节可以分几条提交」（利他，不说教）；maxLength 硬拦截；空内容禁提交；联系方式带隐私说明「不会随反馈带任何笔记内容、文件名或搜索词」（d1/d2/d3）

## 打回项（供 Main 派修，按严重度排序）

1. **GitHub 页签添加源无 owner/repo 前置校验**（中）
   - 位置：`app/src/plugins/official.hub/HubView.tsx` `addSource()`（约 :136-161，校验分支只有 RSS 的 https 判断）
   - 现象：GitHub 页签下 `http://example.com/feed.xml` 这类任意字符串直接入列，直到拉取才在 toast 里报「失败 1 个源（http --example.com-feed.xml）」——错误反馈滞后一个动作
   - 期望：添加时用现成 `githubEndpoints()` 判形状（`lib/hub.ts` 已有），不合格即 toast「仓库格式应为 owner/repo（公开仓库）」，与占位符口径一致
2. **渠道「测试连接」失败 toast 直排上游原始错误**（低-中）
   - 位置：Rust `msg_channel_test` 错误组装（`app/src-tauri/src/nova-core/dispatch.rs:2559` 起）→ 前端 `MessagingView.test()` 原样上 toast
   - 现象：m5 截图中 toast 单行长滚动：`「测试企微」连接检查未通过：企业微信 token 未签发：invalid corpid, hint:[179727…], from ip:140.206.130.218, more info at https://open.work.weixin.qq.com/devtool/query?e=40013` —— hint 数组/来源 IP/完整调试 URL 对用户是噪音，且超长 toast 遮半屏底栏
   - 期望：toast 保留人话首因（「企业 ID 不对，请核对 corpid」级别）；原始细节进日志或「查看详情」；长度截断
3. **主页「编辑卡片」popover 不响应 Esc**（低）
   - 位置：`app/src/components/HomeView.tsx:328-348`（仅全屏透明垫 `onClick` 关闭，无 Esc 监听）
   - 现象：Esc 无效，只能点外关闭；与 `FloatCard`（点外/Esc 均关）交互口径不一致
   - 期望：补 Esc 关闭，与其余浮层一致

## 观察项（不阻断，供参考）

- **「三分钟上手」onboarding 浮层**整个会话盖在视图标题/表单上方不自动消失（截图 m1-m5/h1/c2 可见）——非批3范围，建议功能侧确认其生命周期（换视图/完成首步后是否应让位）
- **空态样式不一致**：消息通道/入站会话用虚线卡居中，Hub 用裸段落——两处口径可统一（低）
- **hnrss.org 源拉取「成功但新增 0 条」**（多轮一致）——UI 侧无法分辨，转功能验收核 `parseFeed`/去重链
- FeedbackDialog ✕ 24px 低于 28px 指引，但属窗口 chrome 级按钮、可达性可接受；T-113② 验收口径（显式 ✕ + 超长提示）已满足
- 通道卡内「仅发送」能力边界文案与添加区说明卡重复出现（同屏双份）——信息冗余但无害

## 环境事项（转 Main，不属 UIUX 判定）

- **常驻 QA core `D:/navo-target-qa/debug/nova-core.exe`（12-14 20:53）是切片构建，无 `msg_channels`/`msg_channel_upsert` 命令面**（实测报「未纳入 nova-core 本切片命令面」）——用它跑批3消息通道会永远卡「正在读取通道…」。本次改用 `app/src-tauri/target/debug/nova-core.exe`（12-15 03:37，HEAD 构建）。建议按规则 6 重建 QA 常驻 core，避免功能验收 agent 误用。
- 并行会话占用桌面时 Playwright 真实鼠标注入不稳定（窗口被盖时 rAF 节流卡 actionability）；本检查交互经 DOM 事件派发走浏览器自身命中链（React 处理器真实执行），截图均为真实渲染，非脚本造页。
