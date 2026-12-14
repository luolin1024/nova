# Wave C UIUX 独立检查（UiuxWaveC 2026-12-14）

环境：QA sidecar `D:/navo-target-qa`（sccache 重建 0.97s，无 Rust 重编）+ vite :1420（devUrl）+ Electron 真壳（`electron-userdata-uix`，NOVA_HOME=隔离 `uiux-home`，克隆自 waveb home）。真实交互链路：新建工作流（含 script 节点 + 白名单 chips）→ 运行三态 → 日志回显 → 删除确认；设置 → 关于；反馈弹窗。隔离目录已清（uiux-home / uiux-vault / electron-userdata-uix*），dev vite 已停。

截图：本目录 `uix-*.png`（驱动 `uiux.mjs`、`uiux-feedback.mjs`）。

## 一、工作流视图（AutomationView.tsx）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 1 | 空态引导 | **PASS** | 三节（工作流/执行历史/触发历史）各有可操作的空态文案（`uix-wf-list-empty.png`），如「还没有工作流。点『新建工作流』…」——读了就知道下一步 |
| 2 | 节点表单清晰度（原动作） | **PASS** | 每字段带中文 placeholder（提示词/查询词/任务名…），表单自解释（`uix-wf-form-new.png`） |
| 3 | skill_step 表单 | **PASS** | 技能下拉 + 参数模板 JSON（placeholder 讲了 `{{prev.output}}/{{输出名}}`）+ 输出名行内提示，引用机制看得懂（`uix-wf-form-skill.png`） |
| 4 | mcp_tool 表单 | **PASS** | Server 名/工具名/参数 JSON 三字段紧凑明了（`uix-wf-form-mcp.png`） |
| 5 | script 节点（textarea + 白名单） | **PASS** | 代码 textarea 等宽字体 + placeholder 说明了可用 `fetch`/`readArticle`/`return`；白名单 chips 增删顺、重复域名自动去重（实测 chips=2）、空态提示「空 = 脚本无法访问网络」（`uix-wf-form-script.png` / `uix-wf-form-chips.png`） |
| 6 | 运行状态可读性 | **PASS** | 状态 chip（圆点+文字）三态实测：执行中（绿点+取消钮）、失败（红点+错误行+续跑钮）、成功节点（灰点）；错误文案具体指因——「fetch 域名不在白名单：127.0.0.1」「新建任务节点的任务名不能为空」（`uix-wf-run-running.png` / `uix-wf-run-failed.png`） |
| 7 | 日志回显层次 | **PASS** | 逐节点行：状态 chip + 节点名 + id + 耗时 ms + 输出 JSON（截断+title 全文）；运行级错误红色单列一行，层次分明（`uix-wf-run-logs.png` / `uix-wf-run-failed-logs.png`） |
| 8 | 删除两段确认 | **PASS** | 首点变「再点一次确认删除」红边按钮，误删防线有效（`uix-wf-del-confirm.png`） |
| 9 | 编辑复用表单 | **PASS** | 编辑态标题/按钮区分明确（`uix-wf-edit-form.png`） |
| 10 | **删除工作流整链路断** | **打回** | 点确认删除后弹黑条 toast：「未纳入 nova-core 本切片命令面：workflow_delete（缺口清单见 dispatch.rs 头注与切片报告）」——动作实际未执行，且内部术语（dispatch.rs/切片报告）直接漏给用户。根因已定位：`nova-core/dispatch.rs` 有 `workflow_delete` 处理器（:1258）但命令表漏注册（:2036-2049 十一个兄弟都在，独缺它），一行 `put("workflow_delete", workflow_delete)` 可修 |
| 11 | 节点级「成功」圆点灰 | 建议 | `STATE_DOT` 缺 `succeeded` 键（automation.ts / AutomationView.tsx:33-41）——节点日志里「成功」落灰点，与「等待/跳过」同色；运行级「已完成」反而是 accent 色。建议补 `succeeded: 'bg-ok'`，成功读感一致 |
| 12 | 运行级「运行中」显示成「执行中」 | 建议 | `StateChip` 标签表 `{...RUN_STATE_LABELS, ...NODE_STATE_LABELS}` 后者盖掉前者：run 行的 running 显示节点口径「执行中」而非「运行中」。语义能懂，但两套词汇混用一处，建议按上下文取表 |
| 13 | 列表行触发信息重复 | 建议 | 行内同时出现「手动」（triggerText）和链文「手动触发 → 脚本 → …」，同屏两个口径的触发词；建议链文里已含触发时省略前者 |
| 14 | 触发节点也显示「重试」 | 建议 | 首节点（触发）不能失败，重试次数输入无意义，建议触发节点隐藏该字段 |
| 15 | 默认模板埋着必败节点 | 建议 | 新建默认 `AI分析(空提示词) → 新建任务(空任务名)`，不懂的用户保存即运行必败于第三个节点（本次实测踩中「任务名不能为空」）。建议保存时做一次完整性预检（空参数 toast 提示），或模板首建只给触发节点 |

## 二、设置 → 关于（SettingsDialog / settingsGroups.ts）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 16 | 整页层级 | **PASS** | 「关于」一句话定位 → 版本 → 自动更新/更新源 → 分隔线 → 「数据与隐私」小节，落点清晰（`uix-about-top.png`） |
| 17 | 数据与隐私结构 | **PASS** | 两开关（匿名使用统计/崩溃报告）+ 各自利他说明文案（说清数据如何帮到社区+永不采集清单）+ 小节尾总述，语义完整（`uix-about-privacy.png`） |
| 18 | 开关依赖语义 | **PASS**（代码验证） | 崩溃报告开启项在匿名统计关闭时 disabled + tooltip「需先开启匿名使用统计」，说明文案同步声明依赖（SettingsDialog.tsx:766-774）；实机 disabled 断言脚本超时未截到图，以源码与 hint 文案为准 |
| 19 | **崩溃报告开关保存语义与相邻开关不一致** | **打回** | 同页：匿名使用统计/自动更新/更新源拨动即生效（onSave 即时），「崩溃报告」却进 draft、要滚到底点「保存」才落盘（SettingsDialog.tsx:773 vs :701/:722）——用户拨完顺手 ✕/Esc 关窗即静默丢改动，且无任何「未保存」提示。同一小节两颗开关两种提交模型，状态反馈不清晰。建议改为与邻居一致的即拨即存（`void onSave({ crash_report: key === 'on' })`） |
| 20 | Segmented 宽度风格不一 | 建议 | 更新源/遥测开关是整宽两大块（各 ~220px），自动更新是紧凑段控+检查更新钮，同页两种体量；统一为紧凑段控更克制（`uix-about-top.png`） |
| 21 | 「数据与隐私」小节标题弱 | 建议 | 小节标题字号/灰度与说明文字接近，扫读时不像标题；建议加一点字重或上间距 |
| 22 | 「两项默认开启」文案 | **PASS** | 文案与实现一致（crash_report Rust 缺省 true 有单测锁定；遥测默认开为负责人 2026-12-14 修订硬规则 9④，App.tsx:482 注明），口径无冲突 |

## 三、反馈弹窗（FeedbackDialog.tsx）

| # | 项 | 结论 | 依据 |
|---|---|---|---|
| 23 | 内容与密度 | **PASS** | 必填 textarea（placeholder 标明「必填」）+ 称呼/邮箱两选填并排 + 一句隐私边界说明，密度合适不挤（`uix-feedback.png`） |
| 24 | 利他边界句 | **PASS** | 「选填——留下称呼和邮箱，我们才能回访你反馈的问题。不会随反馈带任何笔记内容、文件名或搜索词。」一句讲清动机+边界，读感自然 |
| 25 | 主按钮层级 | **PASS** | 唯一主按钮「提交」右下 accent 实心；空描述禁用（实测 disabled），填联系人不误启用（实测仍 disabled），三项齐才亮（`uix-feedback-filled.png`） |
| 26 | 交互路径 | **PASS** | 打开=标题栏反馈钮一步直达；Esc 关闭实测生效；焦点自动落在描述框 |

## 结论汇总

- **打回 2**：#10 工作流删除链路断（dispatch 表漏注册 `workflow_delete`，一行修 + toast 文案勿漏内部术语）；#19 崩溃报告开关 draft 保存与同页即存开关不一致、无未保存提示。
- **建议 7**：#11 成功圆点灰、#12 运行/执行中词汇混用、#13 触发词重复、#14 触发节点重试字段、#15 默认模板必败节点、#20 Segmented 宽度不一、#21 小节标题弱。
- **PASS 16** 项，无阻断视觉/布局缺陷；整体视觉层级、间距、用色克制达标。
