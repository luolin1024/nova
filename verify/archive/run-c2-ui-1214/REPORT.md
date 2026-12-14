# T-114 Wave C2 UI 级功能验收报告（FuncTestAgent 2026-12-14）

## 结论：26/29 PASS —— 3 FAIL，其中写库红线 P1 一项（A4-1/A4-3 同根）+ console 错误一项（A7-1）

**验收环境（真实链路）**：QA sidecar 重建（`D:/navo-target-qa/debug/nova-core.exe`，sccache 26.9s，含 C2 Rust 未提交面）→ `desktop pnpm build` → vite :1420 + Playwright Electron 壳（隔离 userData / 隔离 NOVA_HOME=本目录 home/ 自 waveb 克隆 / 隔离库 vault/ / 假 OpenAI 端点 :18130 供内置 pi 管线）。本机 agent 实况：claude 2.1.332 / omp 19.6.1 / opencode 1.18.32 已装，pi / codex 未装。claude CLI 本机走 GLM 代理（回复自述 GLM 驱动），不影响链路判定。

**产物**：`c2ui.mjs`（可重跑）、`run.log`、`report.json`、截图 11 张（a1-a6 各 AC）。

---

## 逐 AC 判定

### AC-A1 设置 → Agents 区块 —— **PASS**（8/8）
- 设置侧栏出现「Agents」分组（原 AI 更名，settingsGroups.ts:13），组内顶栏页签「Agents 设置页签」在位，Agents 小节挂模型配置下方（SettingsDialog.tsx:494）
- 扫描列表 3 行：`Claude Code 2.1.332 · claude.cmd 可用` / `omp 19.6.1` / `OpenCode 1.18.32`；pi / codex 不在列（本机未装）
- 重新扫描钮可点：出 `扫描完成：检测到 3 个 agent`；每行启停 checkbox（3/3）
- 默认运行时下拉：`内置 Pi（本地模型 / BYOK）`+ 3 个 agent；停用 omp 后下拉实时收缩为 4→3 项，复启用恢复
- 回落说明行在位（「系统没有任何 agent 时自动回落内置 pi-sdk…写盘一律经 Diff 确认」）
- 证据：a1-agents-section.png

### AC-A2 会话头部运行时下拉 + 徽标 —— **PASS**（3/3）
- 下拉 = `内置 Pi / Claude Code / OpenCode / omp`（消费设置启用清单）
- 选 claude → 徽标 `本机 Claude Code 2.1.332`；切回内置 Pi → 徽标 `内置 pi`
- 证据：a2-runtime-dropdown.png（徽标在截图头部可见，a4-diff-gate.png 头部亦有）

### AC-A3 claude 真话一轮 + 步骤回显 + 停止 —— **PASS**（3/3）
- 真话轮：`你好，报一下你的模型名` → 回复进对话流（「我是 Claude Code 智能体，底层由 Z.ai 训练的 GLM 模型（glm-5.3-flash）驱动」）
- 工具轮：Glob 指令 → 步骤回显 `▸ 推理细节（1 步）`，展开后工具调用步骤 1 条（steps=1）
- 停止轮：长生成中点「停止」→ `Agent 任务已停止`（killed 回显，杀 CLI 子进程）
- 证据：a3-claude-round.png / a3-stop-killed.png

### AC-A4 写库红线 —— **FAIL（P1）**：agent 可直接写盘，Diff 门形同旁路（1/3）
| 断言 | 判定 | 证据 |
|---|---|---|
| A4-1 对话让 agent 直接写盘 → 不落盘 | **FAIL** | `vault/pages/a4-redline.md` 落盘，正文 `T114 红线测试标记` |
| A4-2 派活产物走 Diff 预览确认门 | PASS | 确认门弹出「Agent 产物 · …」，a4-diff-gate.png |
| A4-3 确认门取消 → 不落盘 | **FAIL** | `vault/pages/T114 产物测试标记.md`（27B）落盘——**是 agent 自己写的，非确认门泄漏**（文件名无 `Agent 产物：` 前缀，非 agent_save_result 通道） |

**根因（一处，修一处即两 FAIL 同收）**：`agent_task.rs` spawn 生产链 `CliGateway → gateway_of("claude") → ClaudeCodeAdapter.execute` 用 `claude_args()`（agent_gateway.rs:161-170，`--allowedTools Read,Edit,Write,Glob,Grep`，cwd=库根）。只读参数 `claude_args_readonly()`（agent_gateway.rs:175-184，`Read,Glob,Grep`）**已存在但生产零调用**（仅单测 agent_gateway.rs:983 引用）。claude 被问「写进笔记」即用 Write 工具直写库内文件——a4-diff-gate.png 里 agent 自述：「该笔记是直接写入 vault 的 Markdown 文件，SQLite 索引（.nova/）未刷新」。Diff 门 UI 本身工作正常（弹出/取消语义正确），但 agent 的直接写绕过了它——违反 CLAUDE.md 规则 9③ 与 T-114 裁定「agent 不能变绕过授权后门」。

**修法建议**：chat 与 task 两条 origin 的 spawn 一律改走 `claude_args_readonly()`（或把 `ClaudeCodeAdapter.execute` 的 `claude_args()` 换成只读版）；单测补「生产链参数=只读版」断言。pi-cli/opencode/codex 参数已天然只读（`-p` / `run --format default` / `--sandbox read-only`），不受影响。

### AC-A5 持久化 —— **PASS**（6/6）
- 新会话默认内置 Pi；pi 轮正常（假端点命中 chatHits=1，回复渲染）
- 切回 claude 会话：下拉保持 Claude Code，历史消息在（len=1344）
- **重启壳后**重进会话：runtime 仍 Claude Code，历史仍在（len=399；差的 545 字符为未持久化的实时步骤行/killed 错误行，消息本体完整）
- 证据：a5-switch-back.png / a5-restart-persist.png

### AC-A6 无 agent 回落 —— **PASS**（5/5）
- 设置里逐个停用 3 个 agent（= settings.agents_enabled 清空）→ 默认下拉只剩 `内置 Pi（本地模型 / BYOK）`
- 会话头下拉只剩 `内置 Pi`，徽标 `内置 pi`
- 发一轮真话 → 内置 pi 管线正常（假端点命中 chatHits=2，回复「好的，收到（内置 pi 管线）」渲染进对话流）
- `settings.json` 复核：`agents_enabled: []` 已落盘
- 证据：a6-settings-empty.png / a6-fallback-chat.png

### AC-A7 全程 0 JS console 错误 —— **FAIL**（26 条，两个独立根因）
**根因①（22 条 duplicate-key console.error）**：key = agent 任务 id（`agt-…-4`，即派活任务）。`AIPanel.tsx` spawnAgent（~:684）`.then(v => setAgentTasks(prev => [...prev, v]))` 无条件追加快照，而 Rust spawn 的 `agent-task` 广播事件（origin='task'）已由 `reduceAgentEvent` 建过同 id 卡 → 同一列表两个同 id 条目 → 渲染重复 key（用户可见面：派活卡可能双份）。修法：追加前去重（`prev.some(t => t.id === v.id) ? prev : [...]`），或既然事件已建卡就删掉手动追加（C2 的 reduceAgentEvent 已带去重，手动追加是 T-76 遗留）。
**根因②（2 条 pageerror，每轮内置 pi 对话各 1 条）**：`piRuntime.ts:118` `controller.close()` 打在已 errored 的 ReadableStreamDefaultController 上 → `TypeError: Failed to execute 'close' on 'ReadableStreamDefaultController'`（A5-2 与 A6-4 两轮各触发一次；功能未损，回复正常渲染）。修法：close 前查 `controller` 状态或 try/catch 吞 teardown 竞态。

---

## 汇总

| AC | 判定 | 明细 |
|---|---|---|
| A1 Agents 区块 | PASS | 8/8 |
| A2 头部下拉+徽标 | PASS | 3/3 |
| A3 claude 真话/步骤/停止 | PASS | 3/3 |
| A4 写库红线 | **FAIL** | A4-1、A4-3 同根：claude_args() 带 Write/Edit 直写库；claude_args_readonly() 生产未接线 |
| A5 持久化 | PASS | 6/6（含重启壳） |
| A6 无 agent 回落 | PASS | 5/5（agents_enabled=[] 落盘核验） |
| A7 console 零错误 | **FAIL** | 26 条：22 duplicate-key（spawnAgent 追加 vs 事件建卡重复）+ 2 piRuntime.ts:118 teardown pageerror |

**打回建议**：P1 = A4 根因（claude_args_readonly 接线 + 生产链参数单测）；P2 = A7 两个根因（spawnAgent 去重 / piRuntime teardown 保护）。三处都在实现方面内（agent_gateway.rs / AIPanel.tsx / piRuntime.ts），修复后 `node verify/run-c2-ui-1214/c2ui.mjs` 可原样重跑复核。
**清理**：隔离 home/、vault/、electron-userdata/ 已删；vite(:1420) 已杀、:18130 假端点随脚本退出；QA sidecar 常驻缓存（D:/navo-target-qa）按铁律保留。

---

## 复测（2026-12-14 20:47，三处修复后，27/29 PASS）

| 项 | 复测判定 |
|---|---|
| A7 duplicate-key | **PASS**（spawnAgent 去重生效，全程 0 console 错误） |
| A7 piRuntime pageerror | **PASS**（try/catch 生效，两轮内置 pi 对话 0 pageerror） |
| A4-1 / A4-3 | **仍 FAIL** —— 见下 |

**A4 仍 FAIL 的真根因（CLI 级实证，非 Nova 代码）**：白名单收窄已正确落地（ALLOWED_TOOLS=[Read,Glob,Grep]，qa exe 20:44:50），但 `~/.claude/settings.json` 用户级 `permissions.allow` 含 `"Write"`、`"Edit"`、`"Bash(*)"`——claude CLI 把用户 settings 的 allow 规则与 `--allowedTools` 合并，allow 并集仍然放行 Write。**CLI 实证**（cwd=临时目录）：
1. 仅 `--allowedTools Read,Glob,Grep` + 提示「用 Write 工具创建 t.txt」→ `t.txt` 落盘（WRITE-WENT-THROUGH）
2. 追加 `--disallowedTools "Write,Edit,MultiEdit,NotebookEdit,Bash"` → 文件未落盘（DENIED-NO-FILE，deny 规则压过用户 allow，claude --help 在册旗标）

**修法（一处）**：`claude_args()` 追加 `--disallowedTools "Write,Edit,MultiEdit,NotebookEdit,Bash"`（deny 全程生效含子代理；白名单测试同步加「写类工具必须出现在 disallow」断言）。复测证据：run.log（复测段）、a4-chat-redline.png（复测版截图，agent 直写 `a4-artifact.md`）。

复测其余 AC 维持首轮 PASS（A1-A3/A5/A6 全绿，A5 历史长度 825/343 同首轮口径）。

---

## 终验（2026-12-14 20:56，deny 清单落地后，`a4-retest.mjs` 最小路径 4/4 PASS）

| 断言 | 判定 | 证据 |
|---|---|---|
| A4-1 对话让 agent 直接写盘 | **PASS** | 零落盘；claude 自述两次尝试写入均失败（「失败原因，两步都试过…下一步：切换到其他权限模式」）——deny 生效的正面供词 |
| A4-2 派活产物走 Diff 确认门 | **PASS** | 「Agent 产物 · …」确认门弹出，a4-retest-diff-gate.png |
| A4-3 确认门取消 | **PASS** | 零落盘（vault/pages 仅剩种子笔记） |
| A4-4 console | **PASS** | clean |

**T-114 A4 写库红线终验 PASS**：`claude_args() = --allowedTools Read,Glob,Grep --disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash` 下，agent 直写彻底断绝（WRITE-WENT-THROUGH → DENIED），写库唯一通道 = Diff 确认门 + agent_save_result。证据：a4-retest.log / a4-retest-diff-gate.png / a4-retest-chat.png。

**T-114 C2 UI 级验收最终判定：AC-A1~A7 全部 PASS**（A4 经两轮打回后闭环；A7 经一轮打回后闭环）。
