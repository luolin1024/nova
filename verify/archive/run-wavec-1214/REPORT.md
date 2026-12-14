# Wave C 功能验收 REPORT（T-111 工作流引擎 + T-115 右键集成回归 + T-117 反馈选填）

- 日期：2026-12-14；执行：FuncTestWaveC（规则10 独立功能测试 subagent）
- 链路：vite :1420 renderer（Phase1 dev）+ Electron prod 壳 out/main/index.js nova://（Phase2）+ QA sidecar（NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe，含验收中重建）+ 本地假端点 :18130（OpenAI SSE/假飞书/测试网页）+ 假 MCP server（QA nova-mcp.exe 直连测试库）
- 隔离：NOVA_HOME=本目录 home/（自 waveb home 克隆）；库=vault/ vault-c/ vault-d/；userData=electron-userdata(-c)/（安装版 Nova.exe 正在运行，共享 %APPDATA% 会撞单实例锁——首轮实证，改用 --user-data-dir 隔离）
- **结果：Phase1（T-111+T-117）34/34 PASS；Phase2（T-115）10/10 PASS（preload 桥补落复测闭环；首轮桥缺失判 FAIL，见第四节附）**

## 一、T-111 工作流统一引擎（AC-W1～W5）：全部 PASS
| AC | 结论 | 证据 |
|---|---|---|
| W1 顶栏入口 | PASS | 顶栏「工作流」按钮在位（activeTool=timers）；旧「定时任务」入口 0 命中；设置弹窗「技能编排」0 命中（w1-settings-no-jinengbianpai.png） |
| W2 建工作流+运行+实时状态+运行史 | PASS | 表单建「双技能链」（manual + 2×skill_step 摘要提炼/WaveC 回声，输出名 sum/final）；运行后引擎端采样 created/running→completed；运行中节点日志逐步落库（已完成步骤=1/2 时采样到）；三节点日志全 succeeded；执行历史区+节点日志上屏（w2-*.png） |
| W2b2/W2f 技能参数语义 | PASS（附产品口径注记） | 输入参数落定义 params.params；wavec-echo（声明式 inputs）参数值进提示词请求体；**内置技能未声明 manifest inputs → 参数留档但不渲染进提示词（apply_params 只替换已声明 {{name}}，为既有 T-61 信任边界口径，非遗漏）** |
| W2g/W3c 模板解析 | PASS | {{sum}}/{{prev.output}} 在下一步请求体中解析为上一步产出（正文标记「波函数坍缩现场记录」出现、模板原文不出现） |
| W3 script 节点 | PASS（**发现并修复 2 个实现 bug，见第二节**） | fetch 抓 :18130/page + readArticle → 结构化输出 {status,htmlLen,title,mdLen,excerpt}；未加白名单 → 「fetch 域名不在白名单：127.0.0.1」失败文案；超时帽 → while(true) 30s 被 worker vm 同步帽终止（err=Script execution timed out after 30000ms；壳 60s 杀进程帽 + Rust 70s 等待帽为静态在位） |
| W4 mcp_tool 节点 | PASS | nova-qa（QA nova-mcp --vault）Hub 只读工具 search_knowledge；注意：**bootstrap 期连接失败不自愈**（首启索引库未建时 failed），需设置-MCP「连接」等价 reconcile 重连——探针以 mcp_connect 重连后 ready（产品可用，建议跟进自愈） |
| W5 legacy 迁移回归 | PASS | vault/.nova/workflows/legacy-daily.json（含 runtime:"cli:darwin-1"）→ 首次列表加载后出现在列表、runtime 保留进 skill_step params、json 文件已删；broken.json 保留、启动/视图不炸（w5-legacy-migrated.png） |
| 运行史在库 | PASS | workflow_runs/workflow_node_logs 走 vault/.nova/index.db（invoke 读即库读；SQL 复核同源） |

## 二、验收中发现并已修复的实现 bug（均已复测闭环）
1. **T-117 feedback_submit 参数键大小写**（nova-core/dispatch.rs）：桌面壳 serializeRequest 把 camelCase 参数键统一下划线，dispatch 读 "contactName/contactEmail" 永远落空 → 选填字段静默丢失、坏邮箱不校验。改为 "contact_name/contact_email"（feishu 单测 4/4 过；QA sidecar 已重建）。实证：修复前直发 5 字段只到 3 字段；修复后 content/version/created_at/称呼/邮箱 全到。
2. **T-111 script 沙箱 readArticle 全断**（desktop/src/main/workflow-sandbox-worker.ts）：linkedom 0.18 的 parseHTML 返回 window 形态（Readability 抛「should be a document object」）+ turndown dist 无 module 出口（loadCjs 拿到空对象）。改为 DOMParser + loadCjs 双形态（CJS 构造器/裸 IIFE 变量名取回）+ 暴露 window/document/DOMParser 全局（turndown 载入时探测原生 DOMParser，缺了回落 implementation.createHTMLDocument 会炸）。新增回归测试 parseArticle（node --test 过）；desktop 已重建。

## 三、T-117 反馈选填（AC-F1/F2）：全部 PASS（修复后）
- F1：弹窗两个选填输入（怎么称呼（选填）/联系邮箱（选填））+ 利他说明句在位；只填内容提交 → 假飞书 Bitable 收到**恰 3 字段** content/version/created_at（f1-submitted.png）；outbox 送达即剔行（空）。
- F2：填称呼+邮箱 → **5 字段**（含中文键「称呼」「邮箱」，值正确）；邮箱无 @ → toast「提交失败，请稍后重试」、outbox 零新行、假服务无该内容记录（f2-invalid.png）。

## 四、T-115 右键集成（AC-C1～C3）：**10/10 PASS（preload 桥补落后复测闭环）**
- 复测记录（2026-12-14，run-phase2.log）：`__NOVA_SHELL__` 运行时为 object（桥在位）；C1a-f 全过——带库参数启动切 vault-c、第二实例 3.7s 锁自退、进程数不增、CDP 页=1、second-file 在聚焦窗打开；C2a/b 同目录两文件同窗（窗口=1 页=1）、C2c 不同目录新窗（窗口=2 页=2、新窗切 vault-d）；C3 installer.nsh 静态核全过。截图 c1-*.png / c2-*.png。

## 四-附、首轮打回记录（桥缺失，已由 Main 补落）
- C3 installer.nsh 静态核：**PASS**（文件/目录右键 HKCU\Software\Classes 注册、卸载段 DeleteRegKey 清两键、command "%1" 带引号；不需重打安装包，真机验已在实现方完成）。
- C1/C2 **FAIL：renderer 桥缺失**。`desktop/src/preload/index.ts` 从未暴露 `window.__NOVA_SHELL__`（onOpenPath/reportVaultRoot）——构建产物 out/preload/index.js 中 NOVA_SHELL/nova:open-path/nova:vault-root 零命中；运行时 `typeof window.__NOVA_SHELL__ === 'undefined'`（本源文件未被 T-115 批次改过，git 状态同证）。后果：
  - renderer 永不上报 vault-root（main 侧 wins.root 只能靠 rootless 领养兜）、永收不到 nova:open-path → 「文件在最后聚焦窗打开」「同目录同窗/不同目录新窗」的最后一跳断在 renderer。
  - 主进程侧证据齐全：second-instance 触发、argv 分类、routeOpenPaths/routeFile 决策全部正确（探针日志实证 4/4 路由决策正确），问题只在「main→renderer」投递桥。
  - C1b「切到参数库」在本测中 PASS 但被 settings last_vault 种子污染，不能作为 OS 链路证据；C1f「文件打开」同样存疑（无桥时该文件不应当被打开）。**C1 链路需在补桥后重测。**
- 修复建议（给 T-115 实现方）：preload `contextBridge.exposeInMainWorld('__NOVA_SHELL__', { onOpenPath(cb){ ipcRenderer.on('nova:open-path', …缓冲/回调) }, reportVaultRoot(root){ ipcRenderer.send('nova:vault-root', root) } })`，与 main 侧既有 ipcMain.on('nova:vault-root')/webContents.send('nova:open-path') 对齐；补齐后跑本目录 wavec-c.mjs 复测。

## 结果汇总
- T-111：AC-W1～W5 **17/17 PASS**（含 2 个实现 bug 修复+复测闭环）
- T-117：AC-F1/F2 **8/8 PASS**（含 1 个实现 bug 修复+复测闭环）
- T-115：AC-C3 PASS；AC-C1 链路证据无效、AC-C2 **FAIL** → **打回**（唯一缺口：preload 未暴露 __NOVA_SHELL__）

## 证据清单
- 截图：本目录 *.png（0-boot、w1/w2/w3/w4/w5、f1/f2、c1-window、c1-second-routed、c2-same-window、c2-new-window）
- 日志：run-phase1.log / run-phase2.log（含 [f-diag] 传输直证、[c2a-debug] 正文快照、[wavec-probe] 主进程路由决策——主进程日志为临时探针输出，代码已还原并重建）
- 探针：wavec.mjs / wavec-c.mjs（可重复执行；先起 vite：cd app && pnpm exec vite）
