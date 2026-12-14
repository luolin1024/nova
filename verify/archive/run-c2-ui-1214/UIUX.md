# Wave C2 UIUX 独立检查（UiuxAgent 2026-12-14 · T-114 三面）

环境：QA sidecar `D:/navo-target-qa/debug/nova-core.exe`（mtime 2026-12-14 20:53:48 = 门槛值，含 deny 清单，免重建）+ `pnpm build`（12.6s，sccache，vendor 齐全）+ vite :1420（devUrl）+ Electron 真壳（隔离 home 克隆 waveb、独立 vault/userdata）。真实链路实测：新建会话 → 头部切 Claude Code → 真实 claude CLI 单轮（Glob 步骤回显）→ 长任务点停止 → 切回内置 Pi 核对历史 → 设置 → Agents 区块重扫/启停/默认运行时回落。驱动 `uiux-c2.mjs`，自动化断言 22/22 PASS（首跑 13/14 + 修 strict 定位后补齐启停段 9/9）。

截图：本目录 `c2-*.png`。隔离目录已清（home / vault / userdata 已删），vite 已停，无残留 electron 进程。

## 一、设置 →「Agents」区块（AgentsSection.tsx / settingsGroups.ts）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 1 | 区块命名与导航 | **PASS** | 左列分组「Agents」高亮、页签「模型对接」默认落位；区块标题 Agents 与「对话模型/向量模型」同级小节，层级一致不抢戏（`c2-settings-models-top.png` / `c2-agents-section.png`） |
| 2 | 扫描列表行 | **PASS** | 三行（Claude Code 2.1.332 · claude.cmd / omp 19.6.1 / OpenCode 1.16.32），checkbox（accent 蓝）+ 名称 ink + 版本·路径 faint + 右侧「可用」胶囊，行高 ~44px 密度合适、分隔线克制（`c2-agents-rescan.png` / `c2-agents-toggle-back.png`） |
| 3 | 重新扫描反馈 | **PASS** | 扫描中按钮 disabled + 文案变「扫描中…」；完成后 `role=status`「扫描完成：检测到 3 个 agent」，结果即时刷进列表（实测首扫 1 行 claude → 重扫 3 行，说明首扫/重扫差异来自 probe 超时窗口，结果收敛一致）（`c2-agents-rescan.png`） |
| 4 | 启停与默认运行时联动 | **PASS** | 实测：默认设为 Claude Code → 取消勾选 → 默认下拉即时回落「内置 Pi（本地模型 / BYOK）」；重新勾选 → 选项恢复，无布局跳动（`c2-agents-toggle-off.png` / `c2-agents-toggle-back.png`）。首扫全启用、无 pi 时默认空（内置 Pi）与 Rust `agent_scan` 口径一致（dispatch.rs:1216-1221） |
| 5 | pi-sdk 回落说明 | **PASS** | 尾注两句讲清「会话头部逐会话切换（不重置历史）+ 无 agent 自动回落内置 pi-sdk + 写盘必经 Diff」，与硬规则 9③ 口径一致（`c2-agents-rescan.png`） |
| 6 | **omp 行「可用」胶囊夸大** | 建议 | omp 适配器执行是显式占位拒绝（agent_gateway.rs 单测 `omp_execute_is_an_explicit_placeholder_rejection`：「omp 协议接入待定」），但列表胶囊标「可用」且默认运行时/会话头部下拉都给 omp 选项——用户选了必败于对话时才见报错。探测到 CLI 在场 ≠ 协议可用，建议 omp 行胶囊改「待接入」或从两个下拉里暂时摘除，待协议落地再放回 |
| 7 | 版本·路径列信息量弱 | 建议 | 行内显示「2.1.332 · claude.cmd」——只有文件名，`title={a.path}` 悬浮提示同值（probe 返回值即裸名），tooltip 无增益；建议展示完整路径或去掉 title 免得暗示有全文 |
| 8 | 零 agent 空态 | **PASS**（代码验证） | 本机装了 3 个 CLI，`found.length===0` 的「尚未扫描…」Later 虚线框无法实测；源码走 `shared.tsx Later`（虚线框+浅底，与其他设置空态同一组件），风格一致性可保。登记为未实测项，下次在无 CLI 机器复核 |
| 9 | 区块即存 vs 弹窗「取消/保存」 | 建议 | Agents 小节所有控件即时落盘（onSave 直写），而弹窗右下有全局「取消/保存」钮（外观/编辑器组走 draft）——用户勾完 agent 点「取消」不会回退勾选。这是弹窗层两种提交模型并存的既有格局（AI 页签四节全部即存，Agents 跟随同管线），非本批引入；建议后续统一为「即拨即存」并摘掉页脚（同 Wave C 报告 #19 同类问题） |

## 二、AI 会话头部运行时切换（AIPanel.tsx）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 10 | 下拉 + 徽标成对呈现 | **PASS** | 运行时下拉（内置 Pi + 启用清单）与右侧胶囊「本机 Claude Code 2.1.332」相邻成组，选中即徽标即时更新（实测切 Claude Code ≤0.5s 内徽标变），胶囊浅底描边不抢视觉（`c2-header-pi.png` / `c2-header-claude.png`） |
| 11 | 切换不扰动历史 | **PASS** | 实测链路：claude 轮完成 → 切回「内置 Pi」→ 首轮问答与已停止轮次原样在场、会话标题不变（自动化断言 + `c2-header-back-pi.png`）；运行时存会话列（ai_conversations.runtime），无重载闪烁 |
| 12 | 头部密度 | **PASS** | 新增下拉+胶囊后头部 7 控件（新对话/派活/模型/思考/运行时/徽标/Bot），1280px 宽一行放下无换行；胶囊 max-w-36 截断保护在位 |
| 13 | 「内置 Pi」vs「内置 pi」大小写不一 | 建议 | 下拉选项「内置 Pi」、徽标「内置 pi」、设置里默认选项「内置 Pi（本地模型 / BYOK）」三种写法并存；统一为「内置 Pi」更整齐（runtimeBadge 与 option 文案两处） |
| 14 | 徽标与下拉同值时的重复信息 | 建议 | 默认态下下拉「内置 Pi ▾」+ 徽标「内置 pi」紧邻同义重复；徽标的价值在系统 agent 场景（补版本号）。可考虑徽标仅在 resolved ≠ 下拉显示值或为系统 agent 时出现，头部再省一格 |
| 15 | 空会话态可切运行时 | **PASS** | 还没有会话时头部运行时控件即在场可切（会话级 override 路径），发了首轮才落库——无死区，先配置后提问的心智顺（`c2-header-pi.png`） |

## 三、系统 agent 回显（对话流）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 16 | 运行中三重反馈 | **PASS** | 发送即见：助手位「…」占位 + 头部「运行中」胶囊 + composer 发送变「停止」（主按钮），三处状态一致无歧义（`c2-echo-running.png`） |
| 17 | 停止链路 | **PASS** | 点停止 → 杀 CLI 子进程 → 红色「Agent 任务已停止」落助手位，无空泡残留，composer 恢复「发送」（实测真杀 claude 进程，`c2-echo-killed.png`） |
| 18 | 折叠态摘要 | **PASS** | 答案上方灰字「1 步 · 1 个工具调用」+ 气泡底「▸ 推理细节（1 步）」，默认折叠、faint 色克制，历史消息同样可展开（`c2-echo-done.png`） |
| 19 | **展开态步骤详情恒为空** | **打回** | 展开「推理细节」只有一行「工具 · agent / Glob」，无任何参数/详情——根因：`stepToAi`（AIPanel.tsx:828）把 CLI 步骤详情放进 `args` 而 `result: ''`，但 transcript 行渲染走 `stepRows`（aiPanel.ts:60-64）只显示 `result`，`args` 全界面无处渲染。pi 原生步骤有 result（工具输出 240 字）有内容，agent 轮永远空 detail——展开等于只看工具名，违背「推理细节」的自我承诺。一行修复：`stepToAi` 改 `result: s.detail`（或 stepRows 对空 result 回落 args） |
| 20 | 步骤行「agent /」前缀 | 建议 | 行标题格式 `{server} / {tool}`，agent 轮显示「agent / Glob」——「agent」是网关注册名，对用户是内部术语噪音；server==='agent' 时建议只显工具名 |
| 21 | 冷启动空窗 | 建议 | claude CLI 冷启动 ~5-10s 内界面只有「…」，无「正在启动 Claude Code…」类中间态；有头部运行中+停止钮兜底不算死区，加一行启动文案更稳（非必须） |

## 结论汇总

- **打回 1 项**：#19 agent 轮推理细节展开恒空（`stepToAi` result/args 错位，一行修复）。
- **建议 7 项**：#6 omp「可用」胶囊夸大（最值得做：防选必败）、#7 路径 tooltip 空增益、#9 即存 vs 取消/保存双模型、#13 内置 Pi 大小写统一、#14 徽标同值重复、#20 步骤行 server 前缀噪音、#21 冷启动文案。
- **PASS 13 项**：扫描列表/重扫反馈/启停联动/回落说明/头部切换/历史保持/运行中三态/停止链路/折叠摘要等主链路全部实测达标。

主链路（装 agent → 扫描 → 启停 → 默认运行时 → 会话级切换 → 真实 CLI 回显 → 停止 → 回落）端到端可走通，交互路径短、状态反馈及时；唯「展开推理细节」这一步内容缺位，修复成本一行。
