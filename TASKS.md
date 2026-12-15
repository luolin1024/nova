# TASKS.md — 开发任务台账（2026-12-10 收拢）

> 用途：全仓待办唯一台账，收拢自 HANDOFF.md、docs/prd/ 14 份 PRD、容量门遗留、README/负责人侧待办。新待办一律登记于此，防散落。
> 状态：**待办 / 进行中 / 已办 / 已丢弃**（已丢弃=明确裁定不做，记录防复活）；争议项标 **待确认**（不作自行定性）。
> 优先级：**P1**=阻塞主线/发布/数据正确性；**P2**=近期批次候选；**P3**=远期、条件性或低优。标注【负责人侧】=需负责人输入/操作；【待裁定】=等负责人拍板；【条件性】=触发条件出现才做。
> 纪律：本文件只登记不删改其他文件；批次收官时由主 Agent 更新对应行状态。开工核对与状态回写纪律见 CLAUDE.md 规则 8（开工前必核对，完成即回写）。
> 历史批次叙事与交接细节（原 HANDOFF.md）：已由负责人于 2026-12-11 归档至维护者侧（本仓不再保留），查证历史时向负责人索取；本文照常作为唯一台账使用。

## 0. 收拢覆盖度声明

| 源 | 覆盖方式 | 结果 |
|---|---|---|
| HANDOFF.md（741 行，§0 二次交接 + 0a–0ae 各批 + A–F + §1–§19） | 逐节过，所有「待办/登记/遗留/已知开项/后置清单」逐条抽出（合并去重后成行） | 见 §1–§4 各行「来源」列 HANDOFF 引用 |
| docs/prd/ 14 份 PRD | 逐份过「待办节/延后项/Non-goals 顺延项」；全部交付型 PRD 的不做项归入已丢弃节或 P3 backlog 合并行；商业域 2 份（25/26）按维护者定向豁免公开 backlog，仅收其 Non-goal 顺延项 | T-28/T-44~T-61/T-65~T-69 等＋X-11 |
| 容量门遗留（点名三组） | PerfSearch2 tf-index 后续→T-36/T-37；GateClose 真安装流程→T-06；三红测 s18/s30/s11→T-01/T-02＋D-07 | 5 组全收 |
| README.md + HANDOFF 负责人侧 | 页面文件→T-07、签名证书→T-05、天擎排除→T-29、域名真值→T-16、POC⑤ 证据→T-04、官网素材→T-75 | 6 组全收 |
| 补充对账源（超出指定四源，仅用于对账） | FEATURES.md ⬜/🔶 行→T-62~T-65、IMPLEMENTATION-PROGRESS.md→T-40/T-70~T-72、work-os.md→T-27、REBUILD-PLAN.md→T-74/X-10 | 8 行 |

台账合计 **144 行**（2026-12-14 官网波收口后重计：待办 66（含待确认 4）/ 进行中 2 / 已办对账 60 / 已丢弃 16。审计结论保留：出处 18/18 属实；6 处 PRD 顺延项漏收→T-61 扩容＋T-88~T-92 补收；1 处已丢弃漏登记→X-16；重复 ID T-76/T-77 改号 T-84/T-85）。批次级完成史（0a–0ae 各批、docs/review/ 验收报告）不逐条复制，已办节只收「其他来源仍标未完/后置、现已收口」的对账行。

## 1. 待办

### P1（阻塞主线/发布/数据正确性）

| ID | 状态 | 事项 | 来源 | 缘由/优先级 |
|---|---|---|---|---|
| T-99 | 已办 | macOS 适配批（负责人 2026-12-14 报障）：①窗口三键 mac 不可见——壳 titleBarStyle:'hidden' 启用原生红绿灯（electron#5697：mac 上压过 frame:false；Windows 沿 frame:false 自绘三键不变），WindowChrome mac 隐藏三键、顶条留 76px 避让拖拽条，首启页补顶条；②打开知识库无反应——根因 nova-core mac 编译不过（tracing 三件套误放 cfg(windows) 段，移回 [dependencies]）+ 半合并断点收口（search::find_filtered FTS NOT 补齐 / ai chat_prepare skill_params 线程化 / agent_task spawn runtime 参数 + CodexGateway / agent_gateway codex helpers 补齐），pickFolder 失败由静默吞改 toast 回显；壳侧原生关窗守卫（nova://close-requested ↔ approve_close/cancel_close）保防丢稿契约；dev.mjs 缺省自动接 cargo 产物。UIUX 审查打回两处随批修复：首启顶条短条（补 flex-1 全宽包络）、rail 收起灯组压 col1（收起宽 mac 专用 76px 灯组入轨）。门禁：desktop tsc 0 + node --test 32/32 + app tsc 0 + cargo build 0 + cargo unit 464/493（29 失败为 mac 既有环境缺口：/tmp 符号链接前缀断言、projects DB fixture sort_order 缺列等，HEAD 基线在 mac 连编译都不过，非本批引入——登记 T-100）。独立验收：功能测试 subagent 实操 5 项（红绿灯可见/NSOpenPanel 弹出/示例库全链路/AX 开库/AX 窗口行为=PASS×4+修复后全过）；UIUX subagent 两轮审查终判全部达标 | 负责人报障 | mac 可用性；本地能力 100% 可用红线 |
| T-100 | 待办 | mac 既有单测缺口收编（本批发现）：cargo unit 29 失败全部为 mac 环境问题非业务回归——agent_gateway fake_claude /tmp→/private/var 符号链接前缀断言、projects/automation/orchestrator/learning 共 28 处 fixture 类失败（如 projects sort_order 缺列=测试 DB 建档路径 mac 差异）；mac 构建验证恢复时（T-73）一并收编 | T-99 批 cargo unit 首跑发现 | mac 基线从未立过（HEAD 此前在 mac 编译不过）；随 T-73 恢复节奏 |
| T-77 | 进行中 | 示例库引导升级（负责人 2026-12-11）：首启「载入示例库」已在位（空态三选一+随包分发），补任务式分步引导——导览读完自动点亮下一步、首次进入各视图气泡讲解、三分钟体验清单化。2026-12-12 切片：三分钟清单卡+四视图气泡已实现（onboarding.ts/Onboarding.tsx，行为埋点，localStorage 三态持久化，tsc 0 + node --test 8/8），待合并验收后转已办 | 负责人指令「示例库快速完成操作介绍」 | 上手关键路径；P1 后 |
| T-01 | 已办 | s18-images 红根因诊断：重开实例粘贴图片未落盘（attachCount 2≠3） | HANDOFF §16/§19 CR1 | §19 已实证非懒树因；测试红＋疑功能缺陷 |
| T-02 | 待办 | s30「在系统中显示」测试修法待裁定：invoke 拦截探针实证不可修，只剩「断言 OS 效应/Rust 侧断言」 | HANDOFF §16/§19 CR1，探针 verify/archive/probe-tauri-invoke.spec.ts | 【待裁定】功能面已有实现与单测，仅断言口径未定 |
| T-03 | 已办 | 索引 resolve 收尾段被中断后重开库不补跑链接解析（pending 行永久滞留）；最小修法=快照重建发现 pending 行远超悬空设计值时补一次 resolve_targets | HANDOFF §17 待办 | 数据正确性；1M bench 库实证 1057 万链接 0 resolved（本次以同语义 SQL 修数据） |
| T-04 | 已办 | 阶段 1 POC 第 5 项证据（下载/弹窗/权限处置） | REBUILD-PLAN §4 | poc.ts 已随阶段 1 生产化退役（browser.ts 接管三处置），证据由 s25-browser 下载/_blank 断言承接（AC 段绿） |
| T-05 | 待办 | 发布工程（原 W5 收尾项）：签名证书→签名/公证/Updater 端点；发布时上传 latest.json 与签名安装包（tauri/electron build 自动出 .sig，私钥 verify/archive/nova-updater.key） | HANDOFF 0s④/0p/§15，README | 【负责人侧输入：证书】阻塞对外分发，不阻塞开发 |
| T-06 | 已办 | 真安装流程验证（v0.1.0 stable 首发收口）：GitHub Releases 资产齐（exe 135,496,019B+latest.yml 均 200 可下载）→ 本机静默安装（/S exit 0）→ 装机位完整（Nova.exe+resources/nova-core+dist+插件）→ 启动冒烟（进程+窗口 Nova，ProductVersion 0.1.0）→ app-update.yml feed 契约在位 | HANDOFF §15①（GateClose ①） | 首个公开发布 v0.1.0（stable，releaseType=release）已上线；旧 build.N 预发布客户端 semver 自动收到本版 |
| T-07 | 待办 | 页面文件改自动管理或扩容（现固定 16GB）＋编译期关吃内存常驻程序 | HANDOFF 0z/0ad MemCrashDiag②、REBUILD-PLAN 风险 1 | 【负责人侧】系统级内存提交耗尽是本机构建怪病与卡死总根因（14 天 88 次告警） |
| T-86 | 已办 | **客户端↔服务端对接批（客户端侧）**：按 `docs/api-contract.md` 契约接线——免登录解绑/密码找回/verify-email 三链路（Tauri+sidecar 双壳：account.rs 五命令+dispatch+backend 桥+store+AccountSection 流程）、T-84 DocBar 分享入口回归（SharePanel 重建入 FileTree 右键）。FuncTest 独立二次验收：链路 1/3/4 UI PASS＋服务端解绑链 curl 全证；D1 实证（桌面壳 mapError 丢 err.data→409 面板不渲染）→打回修复（sidecar.ts 结构化 reject+protocol.ts data 透传+sidecar.test 4 断言）；tsc ×2 0/node 66+20/cargo account 24 全绿；批次收官 cargo 全量 463/463 | 负责人指令 2026-12-11（server 对接开发） | 账号/同步功能上线路径；cb83aef（FileTree/contextMenu/lazyTree/sidecar/protocol 部分随并行会话 062a3db 先行入库） |
| T-87 | 已办 | **服务端对接批（契约补齐）**：找回链接 GET→POST 方法错配修复（邮件改「令牌+客户端粘贴指引」文案，消 405）；SMTP(lettre) 接入——MAIL_* 配置即真投递、留空=console dev 态不变，消 register 验证链接黑洞；purge_due_accounts/gc_sync 双定时器每小时调度。ServerDev：41 单元（含 mail 5 新）+account/device_unbind/sync 12 集成+commerce/share 12 回归全绿（navo-pg 服务损坏走 docker@5433）；主会话契约 §6 十二步全链路 curl 冒烟全绿 | 负责人指令 2026-12-11 | 对接生产可用前置 |

### P2（近期批次候选）

> 第五波（2026-12-12 深夜）六路并行：W17 归因复验批（T-81/T-83/T-94/T-39+视觉证据主树复验）/W18 实测批（T-21+T-90）/W19 embedding 对标（T-33）/W20 编辑器批（T-49+T-42）/W21 插件批（T-48+T-55+T-50）/W22 壳与提取批（T-38+T-35）。新规：所有代理禁全局清杀 electron（窗口三杀事故后入约）。已收口：W20(T-49+T-42)/W22/W21/W18/W19/W17(T-81 4/5+T-83 同根修+T-39；t98 挂点修复 15/17-32s+t60 三段 paste 通道全绿+截图 23 张主树落盘；T-94 5/12 前置=重启机器)/W17 归因两真缺陷修复(13f7708：members 契约断裂=00c773c 合并静默丢块已重放；recheckDoc 工具标签误关已守卫)。

> 第三波（2026-12-12 夜间）**全部收口**：T-98(1e01404 九条+8/13 E2E 实证)/T-60(da423b5)/T-59(e236439)/T-52(b969a1b+CLI 真唤醒 5/5)/T-89(d4f0ba4+b969a1b)；W12 首实例因上游错误中断重派 W12b。收官全量 cargo 491/0+tsc×2 0+node 512/27 绿+sidecar 部署重启(64064)。T-93 十三处已合并(17a3a41)。遗留：T-60 三段 e2e 待跑+T-98 ②⑧ 最后一公里截图（脚本就绪）。

| ID | 状态 | 事项 | 来源 | 缘由/优先级 |
|---|---|---|---|---|
| T-08 | 待办 | 设备超限面板按钮接线免登录解绑端点（客户端小批） | HANDOFF 0q | 端点已上线（迁移 0006），仅剩 UI 接线 |
| T-09 | 已办 | approve_run 微秒 TOCTOU 硬化（rows-affected 判定） | HANDOFF 0v/0w | Automation 登记非阻断；随下个 Rust 批顺手收 |
| T-10 | 已办 | orchestrator patch_run 无事务回写 | HANDOFF 0u | 登记在案；与 T-09 同面 |
| T-11 | 已办 | RunPanel 挂载即 sweep（沿 research 启动清扫先例） | HANDOFF 0u | 登记在案 |
| T-12 | 已办 | W1 扫描间隙亚秒竞态：ReadResult 增 mtime/size | HANDOFF 0c/FEATURES P2 后置清单 | reviewer CR 登记的非阻断残留 |
| T-13 | 待办 | patchLedgerFresh 尚余约一次 IPC 往返竞争窗口（真原子需 server 账本 CAS，代码有注记） | HANDOFF 0e | 真机联调残留 |
| T-14 | 待办 | 同步 3 P3 残留：异容文件首同步无引导 / 解绑无本地提示 / 钥匙串单条目跨账号串恢复 | HANDOFF 0e | 三件合一登记，可单小批收 |
| T-15 | 待办 | 附件（>4MiB 分片）与图片分享后置 | HANDOFF 0c/FEATURES SYNC | P2 提前交付时明确后置 |
| T-16 | 待办 | API/分享域名=配置占位，负责人填真值 | HANDOFF 0c/0i、平台化 PRD 待办节 | 【负责人侧】SHARE_BASE/资源地址常量已备好 |
| T-17 | 待办 | 插件共享单 origin 可跨读——放第三方插件前另立决策（按插件划分协议主机/宿主代理读文件） | HANDOFF 0c、plugin.rs 顶部注释、FEATURES | 【待裁定】网络面已封死（CSP connect-src 'none'），放第三方前必须决策 |
| T-18 | 待办 | 第三方插件开放（依赖 T-17 决策） | FEATURES §8 | 与 T-17 合并跟踪 |
| T-19 | 已办 | MCP-06 工具 schema 哈希固定＋变更重审批 | HANDOFF 0f/0j/0u、mcp/README 技术债节 | 多批重复登记，安全语义 |
| T-20 | 已办 | env 明文落盘技术债（MCP stdio 环境变量） | HANDOFF 0f、mcp/README | 技术债登记 |
| T-21 | 已办 | 零截断实证成立（50 万字逐字透传+三档库检索针全 Top-1）；冷索引 153s=大库真风险面；6 截断点 3 建议入 T-101；报告 docs/review/2026-12-12-T21-长上下文透传实测.md 长上下文实测（中继透传无截断，未跑大库） | HANDOFF 0k | AI 主线路径验证 |
| T-22 | 待办 | DDG 真外网直连验证（本机无直连外网，降级语义经 mock 实证） | HANDOFF 0t、IMPLEMENTATION-PROGRESS | 【条件性】待真外网环境冒烟 |
| T-23 | 待办 | Tavily/Brave 真 Key→research 真上游冒烟 | HANDOFF 0s③/0l/0p/0q | 【负责人侧】本地假端点全链路已过；Key 经设置填入即测 |
| T-24 | 已办 | 内置技能随包更新不覆盖已有副本（同官方插件语义，需删除重装才升级） | HANDOFF 0m | 升级体验缺口 |
| T-25 | 已办 | S4 IPC 契约自动生成接入（ts-rs derive 渐进→tauri-specta 最后步；骨架与建议已落） | HANDOFF §12 延续项 | crates.io 403 曾阻塞，nova-mcp 批已证实可达 |
| T-26 | 已办 | 安装包重打（品牌换标后＋UIPolish 收尾后；里程碑交付口径，electron-builder 阶段 3 切换）；2026-12-14 负责人指令清理旧 exe 重打：旧产物清空重出 Nova_0.1.0_x64-setup.exe 137,408,751B＋latest.yml＋blockmap；物料核齐（out/main/vendor readability/turndown、resources/{nova-core 18.6MB＝QA 12-13 新 sidecar, app/dist, 插件/skills/sample-library}、exe 目录 nova-ort-link/onnxruntime.dll）；win-unpacked 冒烟窗口在 ProductVersion 0.1.0。打包运维三条（T-115 期间实证）：①Defender 锁刚落盘 exe → resEdit UNKNOWN，重跑即过勿改配置；②electron-builder 输出必须指真实 NTFS 目录 `-c.directories.output=D:/navo-target-<用途>-<MMDD>/release`（omp 隔离 worktree 的 FS 二次写 exe 报 UNKNOWN，非 app-builder 问题）；③打包前必 `pnpm build`（electron-builder 单跑会打旧 out/，已误判三连教训） | HANDOFF 0ac/0ad | 【负责人侧前置：内存＋退出 dev 实例】0z <4GB rustc 必崩；本次内存 13GB 通过 |
| T-27 | 已办 | Information Hub 连接器（RSS/GitHub，插件化；上班族/自媒体场景 P1 模块） | HANDOFF 0u④/0v④/0w、work-os.md | 场景覆盖 ◐→✅ 的缺口 |
| T-28 | 已办 | 定时触发第二批（Automation 触发面；定时任务模式界面已等价迁移） | HANDOFF 0v②/0w、Automation PRD Non-goals、工作模式重构 §0.8 | 界面已就位，能力第二批 |
| T-29 | 待办 | 天擎目录排除→MSI 重打（或信任 tauri/light 进程后重跑） | HANDOFF 0k/0z/0p | 【负责人侧/IT】注意：Electron 阶段 3 打包链切 electron-builder，MSI 是否仍需要【待确认】 |
| T-30 | 待办 | 极简审计 10 条清单批量修 | HANDOFF 0j 待办 | 清单出处未随登记落盘【待确认：需先找回清单本体】 |
| T-81 | 已办 | 两真缺陷修后复验 s10/s11real/s12/s13 全绿（4/5）；残留 s11-fake=HANDOFF §19 旧账脆性 spec（非缺陷）；报告 docs/review/2026-12-13-归因复验批.md+截图 5 张 E2E 存量流转红归因收口：基线复跑（worktree a2bf6d9＋旧断言）已证 s10/s12/s13/s21/s23a/s23b/s24 为存量红（基线同红，非本批回归）；s21/s23a/s23b/s24 已按标签范式重写断言并复跑全绿。仍待归因 = s10/s12/s13（基线同红的存量流，疑环境/时段相关）＋ s11×2（假/真 claude 全链「反馈后 completed」null；真 CLI 依赖本机 claude）；s18/s30 为既有 T-01/T-02 红 | W-07 收口批 E2E 全电池（27 绿）＋基线判别复跑（7 红同现）＋重写后复跑（s21/s23a/s23b/s24 4 绿） | 【待归因】s10/s12/s13/s11×2；红不计入回归基线回退 |
| T-94 | 待办 | 对接批复验尾巴（2b-2f 409 面板 UI/5 分享端到端/6 双实例同步＋规则 11 UIUX 检查）——2026-12-14 复验窗口结论：服务端级再证全过（找回 reset 4/4、409 形状 PASS、D1 修复在位无新缺陷）；UI 复验不可行＝12-12 dist 扫入了未收口 wave-5/6 源码（非 D1 纯净态，新 UI 形态套件无法等价迁移）。前置＝wave-5/6 收口出官方 dist 后重跑 verify/run-functest-1211/functest-1211.mjs（池账号/端口/首屏 seed 已适配，openSettings/closeSettings 按新侧栏页再适配约 30 分钟）。附带风险项：wave-5/6 现状启动自动把 desktop/out/main/（构建产物目录）当知识库打开——clean/重建产物目录＝默认库数据丢失观感，建议 wave 侧修 | FuncTest 复验 2026-12-14 | 【条件性】wave-5/6 收口后执行；REPORT.md ⑤ 节在案 |
| T-95 | 已办 | **官网波（同进程静态托管）**：server 加静态文件服务能力（tower-http ServeDir 兜底＋/v1 子路由 JSON 404 保持＋NOVA_STATIC_DIR 缺失即禁用零行为变化；路由层两态测试 ×2，cargo 43/43）＋官网两页（index.html 首屏 hook+云同步卖点段+BYOK 免费段；download.html v0.1.0 直链；logo 资源；纯静态 ≤60KB）＋话术口径修订（功能现状与话术-v1.md 云同步转已交付+卖点一句式+红线裁定记录；未实测性能数字已软化） | 负责人 Round 1 裁定 2026-12-12 | nova-private b81447f；本地 curl 验收 / 与 /download 200、/v1 隔离完好；公网公开前置=域名真值（T-16）+部署（local_only 后置）；飞书通知拆 T-97 |
| T-96 | 待办 | **生产化全量波（Round 1 all_in 裁定）**：S3/MinIO/R2 BlobStore（trait 已留，MinIO docker 本地可测）＋4MiB 分片上传会话（16 号 §5.3）＋注销时 blob 对象删除＋每设备 60req/min 限流＋反代真实 IP 透传开关（【条件性】有反代环境才可真验）＋OpenAiCompatProvider 真实接线+SSE 流式+hold 残留对账（【条件性】NOVA_AI_UPSTREAM_* 真值，T-68）＋manual_grant 管理脚本＋客户端配套（托管 AI 调用接线、blob 100MiB 预检、api_base 设置 UI 随 T-16） | 负责人 Round 1 裁定 2026-12-12 | 全量排上；部署后置（local_only）不阻塞本波开发 |
| T-98 | 已办 | 附注：②⑧ 最后一公里 UI 复验（剪贴板令牌/发送钮几何）因 Playwright 主世界限制本机未跑——双侧契约测试已覆盖，desktop build 后 `node verify/t98-check.mjs` 可补两张截图 FinalUiux 九面审查需修清单：①T-77 气泡 effect 互抵（[activePath] 清 [kind]）+清单卡盖搜索弹窗 ②Webhook 成功回 503（dispatch 裸数组 vs 壳期待 {started}）③T-57 到期日无 UI 入口+看板第 4 列 704px 裁切+拖拽无指示线 ④T-64 重命名合并/智能集合 UI 入口复核（疑在 DocPanel 需开笔记， discoverability 差）⑤运行坞盖 AI 发送钮 ⑥图谱 Esc 先关浮层再退视图 ⑦孤岛 chip 裁切/滑杆自适应 | FinalUiux 九面审查 | 需修 3 件 P1+若干 nit | 错误处理加固批（负责人「治一类病而非逐个修」裁定）：静默失败全仓排查落规范 `docs/error-handling.md` + 报告 `docs/review/2026-12-12-静默失败排查.md`（11 高危/9 中危/低危留档）；病类 B 危险默认值 4 处改失败即中止、病类 C 无容错聚合 3 处统一 FileTree 口径、病类 D 用户决定持久化 3 处改 Res+error（account.rs:392 随 T-86 验证批）、research.ts mapPool 注释兑现 + 中风险 2 处可见错误 | 负责人指令 | 依赖切片 1/2/3 合并（同文件面），随批收官 |

### P3（远期/条件性/低优）

| ID | 状态 | 事项 | 来源 | 缘由/优先级 |
|---|---|---|---|---|
| T-31 | 已办 | ui5 补窗口边缘缩放断言＋删 --nova-size-tabbar 死 token | HANDOFF 0g | 小扫尾 |
| T-32 | 已办 | AI 技能 triggers 自动建议 | HANDOFF 0g/0j | 体验增强 |
| T-33 | 已办 | 42 组实测：内置 bge-small-zh-int8 够用（hit@3 64.3%/MRR 0.624，INT8 无损伤）不建议切；e5 远端 MRR 0.703 备选；融合负作用入 T-102；报告 docs/review/2026-12-13-T33-embedding质量对标.md §7 复现 embedding 模型质量对标（口语化语义桥接仍依赖模型端点质量） | HANDOFF 0j | N4 落地后遗留的质量项 |
| T-34 | 已办 | webfetch 理论 DNS 重绑定窗口（彻底闭合需自定义解析器客户端） | HANDOFF 0l | 全量公网 IP 判定已缓解 |
| T-35 | 已办 | PDF 深度提取（CID/Type0 中文字体按单源跳过） | HANDOFF 0l | 已知限制 |
| T-36 | 待办 | tf-index 早停界安全余量 1.01/0.99——未来换 FTS 列/列权时重审 | HANDOFF §18③（PerfSearch2 后续） | 【条件性】账目真值单测锁定 |
| T-37 | 待办 | 迁移 V22 大库首开耗时进度事件上报（1M 级 ≈1-2h 一次性，现口径「首开吸收」） | HANDOFF §18④ | 体验项 |
| T-38 | 已办 | Electron 壳 nova:// 越界闸改 `appDist + path.sep` 前缀判 | HANDOFF §19 CR 非阻断 | 小加固 |
| T-39 | 已办 | 清理 verify/run-review/e2e/s11|s10 被孤儿进程句柄锁死的旧目录（重启后执行；spec 已换 stage 名绕开） | HANDOFF §19 环境遗留 | 环境清理 |
| T-40 | 已办 | AgentGateway CR 两件：under_repo 路径校验增 `..` 段拒绝或 canonicalize＋单测；Windows 取消改 taskkill /T /F 或 Job Object＋shim 取消单测 | IMPLEMENTATION-PROGRESS CR 登记 | 非阻断 CR |
| T-41 | 待办 | 接 SMTP 后加 per-(user,device) 发码上限 | HANDOFF 0q | 【条件性】依赖 SMTP 接入 |
| T-42 | 进行中 | 编辑器偏好「对话框内实时预览」（保存即生效已满足验收） | HANDOFF §14③ | 体验项 |
| T-43 | 已办 | writeModel invoke 拒绝路径静默吞改显式报错（App.tsx:857-860） | HANDOFF 0ad MemCrashDiag⑥ | 可选加固 |
| T-44 | 待办 | /compact 摘要卡「查看原文」钮 | HANDOFF 0x③、ChatReview PRD | 【待裁定】后置与否待负责人 |
| T-45 | 待办 | 归私库文档波（ChatReview PRD 已随商业域文档迁私库，公开仓无该文件）——compact_of 列以游标等价实现——PRD 文本修订对齐 | HANDOFF 0x② | 仅文档修订 compact_of 列以游标等价实现——PRD 文本修订对齐 | HANDOFF 0x② | 仅文档修订 |
| T-46 | 待办 | ai_import_run（Run 导入会话，ChatReview AC10 后置；现仅 db.rs:442 注释） | HANDOFF 0x | 功能缺口 |
| T-47 | 待办 | steps 持久化 240 字/条截断——登记体积观察点 | ChatReview PRD 裁定补充 4 | 观察项，超限再议 |
| T-48 | 已办 | PicGo 官方插件（图片管线第二波；paste_image_policy=pigco 档已留禁用位） | HANDOFF 0y、编辑增强 PRD | 插件化路线 |
| T-49 | 进行中 | TOC / 脚注 | HANDOFF 0y、编辑增强 PRD Non-goals | backlog |
| T-50 | 已办 | nova-asset SVG 策略备忘（安全口径成文） | HANDOFF 0y | SVG 已在协议白名单，策略待成文 |
| T-51 | 待办 | 未复现「后端 CPU 风暴」若再现：按 watch.rs/vault.rs 自写标记链路排查（命令级无日志=观测缺口） | HANDOFF 0ae | 【条件性】 |
| T-52 | 进行中 | Bots 最小版（SOUL.md 自维护记忆＋常驻会话） | HANDOFF 0aa 路线排序 | 路线 2，排序在文内批注后 |
| T-53 | 已办 | 文内批注（批注架＋一键发回，与 DiffView 行级批注并存） | HANDOFF 0aa 路线排序 | 路线 1 |
| T-54 | 已办 | Parallel UI（子 agent 活状态块＋全局运行坞） | HANDOFF 0aa 路线排序 | 路线 3 |
| T-55 | 已办 | Plugins 贡献点全量对齐（orca 式；manifest 视图贡献 v0 已落） | HANDOFF 0aa 路线 4、工作模式重构 修订一 3 | 路线 4 |
| T-56 | 已办 | Codex 适配器（AgentGateway trait 留位未实现） | AgentGateway PRD Non-goals | 外部适配器第二例 |
| T-57 | 已办 | 后半六件已交付(复现：cargo projects 16 绿+verify/t57b-check.mjs 11/11；截图随 worktree 丢失待主树复跑) Projects/Tasks backlog：工作流联动（P7 已落地未接）/ Agent 执行联动（agent_status 预留）/ 甘特图 / 日历周·年视图 / 任务提醒通知 / 项目模板 / 团队协作 UI（members 字段预留）/ 子任务多层 / 看板列内排序 | Projects-Tasks PRD Non-goals | 合并登记；前两项前置已落地可提前 |
| T-58 | 已办 | Automation backlog：循环/并行节点 / 画布编辑器（后置官方插件）/ 跨库工作流 / 通知推送 / 模板市场与导入导出 / 事件重放与补偿事务 / Webhook 外部事件源 | Automation PRD Non-goals | 前半四件（循环并行节点 / Webhook 外部事件源 / 通知推送 / 事件重放）T-58 前半批已交付待合并；余项（画布编辑器 / 跨库工作流 / 模板市场 / 补偿事务）后置 |
| T-59 | 进行中 | Learning Center backlog：EPUB/视频/音频资料 / 间隔重复算法 / 选择题测验 / 学习统计报表 / 多资料混合计划 | LearningCenter PRD Non-goals | 合并登记 |
| T-60 | 已办 | 附注（主树复现 2026-12-12，`node verify/t60-render-check.mjs`）：5/10 PASS——嵌套引用渲染 ✓；callout≥5 计数与 mermaid 围栏在合成键入序列下不稳（单 callout 渲染有 worktree 截图佐证；疑输入模拟保真度而非渲染缺陷），convert 两命令依赖前态未得证——脚本保真度修正或人工核验，登记为后续小项 编辑器 backlog：块引用 / Callout / Mermaid / pptx 预览与 `![[嵌入]]` 语法 / FilePreview 切 nova-asset 通道 / 图片压缩与缩略图 / 表格重做 / 双链格式批量互转 | 编辑增强 PRD Non-goals、HANDOFF 0t② | 合并登记 |
| T-61 | 已办 | workflow 引擎已交付(主树复现 wf 5/skills 24/bin 21+真两步冒烟 PASS)；顺延：运行无取消按钮(cancel_session 通道可后挂) skills backlog：技能参数配置 UI / `/` 拼音过滤 / 跨库技能同步 / workflow 引擎执行 / 技能市场 / 技能签名 / 远程安装（ADR-052 后置） | skills 重做 PRD Non-goals | 合并登记；后三件 2026-12-11 对齐审计补收 |
| T-62 | 已办 | 检索 backlog：结构化查询语法（SRCH-KW-01）/ 字符区间定位（SRCH-FULL-02）/ 完整多条件面板（SRCH-FILTER-01）/ 最近打开（SRCH-HIST-01） | FEATURES §3 | 合并登记 |
| T-63 | 已办 | 图谱 backlog：筛选（GRAPH-VIEW-01）/ LOD 与视口裁剪（-02）/ 时间轴生长 / 聚类孤岛 / 三跳关系查询 | FEATURES §4 | 合并登记 |
| T-64 | 已办 | 组织 backlog：属性类型与校验（ORG-PROP-02）/ 标签重命名合并（ORG-TAG-02）/ 集合查询视图 / 文档模板 / 扩展面板日历与热力图（SYS-EXT-01） | FEATURES §1 | 合并登记 |
| T-65 | 待办 | M2~M7 远期功能面（未排期）：多语言 / 无障碍 / 低内存模式 / 性能诊断面板 / 多窗口 / 历史版本同步 / 离线编辑专项队列 / MCP Server 写授权与审计 / OPEN-API·CLI / 导出 Word·PDF·HTML / nova:// 协议 / AI 自动整理与分析（M4-M5）/ AI 记忆与批量（M5）/ 高级路由与多 Agent 并发（M6）/ Team 知识空间（M7）/ 套餐展示与计量计费生命周期 | FEATURES 各域 ⬜ 行、BIZ 节 | 合并登记；M2~M7 编号沿用 30 号口径 |
| T-66 | 待办 | E2E 加密与恢复密钥方案（ADR-027 与 16 号 §7 顺延独立里程碑） | HANDOFF 0c、平台化 PRD 待办节 | 云同步后安全里程碑 |
| T-67 | 待办 | 云服务远期规划 | 负责人指令 | 【条件性】负责人供渠道/密钥后另立波次 |
| T-68 | 待办 | server AI 真实上游联调(NOVA_AI_UPSTREAM_BASE_URL/API_KEY 环境接缝已留,无真值) | 负责人指令 | 【负责人侧输入】 |
| T-69 | 待办 | AI 面板托管模型「需托管」标注(另波) | 负责人指令 | 另波 |
| T-70 | 待办 | P3 Knowledge 补齐（Organization 技能化） | IMPLEMENTATION-PROGRESS P3 | 场景模块后置项 |
| T-71 | 待办 | 远程 Connector（局域网先行已裁定） | HANDOFF 0v⑤、IMPLEMENTATION-PROGRESS P8 | P8 |
| T-72 | 待办 | Mobile/中继（P9） | HANDOFF 0u⑤、IMPLEMENTATION-PROGRESS P9 | 【待裁定】依赖负责人产品决策 |
| T-73 | 待办 | mac/Linux 构建验证与签名公证（首发收缩 Windows+NSIS 后暂停，何时恢复听负责人） | HANDOFF 0r/0s② | 【待裁定】 |
| T-74 | 待办 | 剪藏 Chrome 扩展（延后独立立项；握手=本地 loopback http+token 备选） | REBUILD-PLAN §4/§7、FEATURES | 负责人裁定延后 |
| T-75 | 待办 | 官网/博客站建设——2026-12-12 Round 1 裁定：server 同进程静态托管（营销单页+下载页），官网含云同步卖点，博客后置；执行拆 T-95 | 负责人指令＋Round 1 裁定 | 远期→波次化 |
| T-97 | 待办 | 飞书 webhook 运营通知（新注册→群机器人；多维表格收集需 app_token）——Round 1 裁定原则采用、执行后置；验证投递不适用 webhook（安全边界：解绑/找回必须达注册邮箱持有者，SMTP 通道保留） | 负责人 Round 1 裁定 2026-12-12 | 【条件性】运营需要时排；不阻塞 T-95/T-96 |
| T-103 | 已办 | 批1 bug：AI 划线胶囊 AI 对话输入框「有内容才隐藏」逻辑错→改为点击胶囊外空白即隐藏（outside-click+Esc 统一事件模型，root-cause 非补丁）。落码：MarkdownEditor.tsx aiInput/pathEdit 浮层 data-nova-float-input + capture mousedown 外点关闭 effect。门禁：tsc ✅ node 34/34 ✅；功能测试 subagent 7/7 全 PASS（真实点击链路：浮层出现/空白收起/与内容无关/Esc/Enter 空内容/图片路径浮层同语义；报告+截图+可重跑脚本 verify/archive/run-capsule-1214/）；无布局改动，规则11 UIUX 检查不适用 | 负责人六项修复指令 2026-12-14 | 需求确认单 requirement/1214-六项修复-确认单.md |
| T-104 | 已办 | 批1 bug：向量「找不到 onnxruntime.dll」狂报→三层根因全修：①desktop resourcesRoot() 打包分支双拼 'resources'（Electron resourcesPath 本身就是 extraResources 位）→ __bootstrap 空串致 DLL/官方插件/技能装配全哑（装机日志实证）②local.rs find_runtime_dll DLL 探测自包含（exe 同目录→exe/nova-ort-link→父级 nova-ort-link），不再依赖 bootstrap 登记时序 ③ai/mod.rs 索引故障事件边沿触发（坏→坏只发一次）＋store.ts toast 同文案 30s 去重。门禁：cargo unit DLL 探测 1/1 ✅、local_inference_smoke ✅16.4s、tsc×2 ✅ node 66/66 ✅；功能测试 subagent 打包态真启动：找不到 DLL 0 次、无 ai-index WARN、插件/技能装配恢复（webdav+6 skills 实证）；重出 Nova_0.1.0_x64-setup.exe 137,409,180B + latest.yml 匹配 | 负责人六项修复指令 2026-12-14 | 附注：启动时 updater 404 属 v0.1.0 未发布的渠道问题，非本批 |
| T-105 | 已办 | 批2：学习插件全链移除＋V24 drop 迁移（learning.rs/learning 插件目录/registry/manifest/Ribbon/tabLayout/piRuntime/AIPanel 讲解链/App/store/backend/dispatch 14 命令/db V24 .bak 升级/settings 白名单两件/Ribbon 图标/测试重写）。验收：cargo unit 全量 487/0；真库仿真 V23→V24 drop+.bak 核验（FuncTestWaveA）；残留审计归零（仅 pending_learning Run 域字段与 V24 物理表名属必要）；ReviewWaveA PASS | 负责人六项修复指令 2026-12-14 | 待澄清裁定项：pending_learning 改名牵 automation 会话文件面，保持不动 |
| T-106 | 已办 | 批2：反馈收口单按钮＋飞书集成基座（feishu.rs：token 缓存/Bitable 追加/群 webhook/文件队列 outbox+bootstrap 拉取+10min 定时+单飞闸；open_base 测试缝）。E2E 真验（FuncTestWaveA 5/5）：先入队→bitable→webhook→剔行时序实证；线级载荷恰 content/version/created_at 三字段（零采集达标）；无凭据入队保留零网络；旧库升级共存。凭据=负责人侧后填（内置空常量，NOVA_FEEDBACK_CONFIG_JSON 覆盖） | 负责人六项修复指令 2026-12-14 | 基座供 T-107 消息通道复用；attempts 无上限=反馈不丢 |
| T-107 | 已办 | 批3：信息中心重构＋消息通道插件。**2026-12-15 负责人裁定**：①五渠道一次做完（飞书+企业微信+公众号+QQ 官方+个人微信灰色）；②入站消息执行=设置-Agents 默认 runtime（会话级可切，复用 T-114 runtime 字段）；③消息通道=独立顶栏插件入口（与信息中心平级），信息中心只收 RSS/GitHub；④两路并行实现。红线不变：入站=不可信输入面、AI 写盘走 Diff 门、渠道凭据只存本地（keychain/settings）零上传 | 负责人六项修复指令 2026-12-14 | 个人微信灰色方案封号/合规风险负责人已裁定接受；复用 T-106 飞书基座；收消息按渠道选官方可行的拉取/长连接面，回调依赖型渠道降级为发送+引导。**收官（2026-12-15）**：A1 引擎+飞书/QQ（6b77060）、A2 三渠道（9bff3fc）、终审修复（cb3d0b75：入站认领 event_id 化修同会话第二条不回复、长连接停机信号贯通修停用后双连接、UIUX 三打回）入库；验收 FuncTestBatch3 AC-1~8 全 PASS（47/47 断言+假服务 E2E）+ UiuxBatch3 三打回全修 + ReviewBatch3 两阻断修复复验；s34/s37 双绿；v0.1.2 随版发布（release-notes/0.1.2.md）。2026-12-15 主 checkout s34 专测稳定化收口：T-113①「编辑卡片 popover」失败的机制=spec 点「知识库」导航（store.focusDocTab 聚焦笔记标签），boot 兜底已开主页.md 时 HomeView 永不挂载——幽灵切库（6adb958 修）前错误库根开不出笔记标签才兜底落主页，按钮在场是 bug 副产品；已改走真用户路径（顶栏贡献区「主页」钮，openToolTab('home')）并对按钮到位补显式断言，probe-pop-edit.spec.ts 定案删除；s34 连续两轮全绿，证据 verify/run-hubshell-fix-1215/ |
| T-109 | 已办 | 模型配置重构落地：settings 新 schema（ai_connections/ai_models/active ids）+ sanitize 迁移（旧档案→连接+条目，钥匙串 ai-key:<id> 零迁移，撞名 while 找空位）+ ai/mod.rs 运行时投影（Config::load=active_chat/active_embed 分连接；test_target 草稿优先且回落已存连接钥匙串；ai_status 喂 connections/models）+ relay profile_target 重写 + AiSection 上下两区（连接头摘要/行内编辑/测试连接直测草稿）。验收：cargo unit 全量 503 过 0 挂（含投影正向单测/迁移/F1 回归锁）；FuncTestWaveB AC-M1~6 全 PASS（假 OpenAI 端点真接/迁移往返实测）；UiuxWaveB 2 打回（F1/F2）+ReviewWaveB 打回（B1/B2/N2）全修复复验 PASS（docs/review/2026-12-14-waveb-t109-t110-uiux.md） | 负责人「按推荐」2026-12-14 | 确认单追加轮 §7；实现经三段 subagent（schema/UI/运行时面）+主 Agent 合并 |
| T-110 | 已办 | Skills 新增/编辑落地：skills.rs 7 命令（edit_copy 幂等/files/read/write 防穿越 canonicalize+frontmatter name 校验/new 骨架/discard/newer_version+.snapshots 首次改前快照）+ SkillsSection 编辑器（文件页签/校验失败 toast 不落盘）/新建直达编辑/有新版徽标+弃用副本/vault_nova 删除两步确认/builtin 行隐藏删除。验收：FuncTestWaveB AC-S1~5 全 PASS（含路径注入负测 invoke 实测）；UiuxWaveB F2 打回修复复验 PASS | 负责人「按推荐」2026-12-14 | 确认单追加轮 §8 |
| T-111 | 已办 | 工作流统一引擎三处合一：automation 底座扩 skill_step（{{prev.output}} 执行期解析）/mcp_tool（走 Hub 授权+写类确认）/script（utilityProcess 沙箱：无 shell、域名白名单默认全禁逐跳校验、30s vm+60s 壳+70s Rust 三层帽、256MB 堆、vendor readability+turndown）；orchestrator WfDef 迁移（runtime 保留/坏文件不炸/幂等，单测锁）；顶栏更名+设置 sub-tab 删净。验收：FuncTestWaveC W1-W5f 17/17（含脚本节点真桌面 fetch+readability 实测）；cargo unit 全量 498/0+bin 22/22；UiuxWaveC 打回1（workflow_delete 漏注册）已修 | 负责人「按推荐」2026-12-14 | 迁移占位 25 槽（无 schema 变更）；分支编辑入口刻意收窄（API 维护）；.runs.json 历史不迁（运行史在库内四表） |
| T-112 | 已办 | 下一轮：主页仪表盘 7 卡落地（HomeView 重写+homeWidgets 注册表/配置持久+App 接线；会话点击补 openToolTab('ai') 导航）。验收：FuncTestHome 13/13（H4 打回→修复→复测闭环，真库 110 篇笔记实测）；UIUX 独立检查 0 打回 9 PASS 4 建议（2 已修：热力空格 bg-line 对比度、三处日期统一 localDateStr；2 记 T-113）；空态文案与卡片词汇一致性 PASS | 负责人「按推荐」2026-12-14 | 快速跳转第三入口暂「定时任务」，T-111 落地后随工作流 tab 更名 |
| T-108 | 已办 | 答疑：项目插件数据存储位置——库内 .nova/index.db（SQLite 可重建索引库）表 projects/tasks/task_deps/project_docs/project_activity；学习 learning_materials/learning_mastery；链路 frontend backend.* → nova-core sidecar → db.rs | 负责人六项修复指令 #2 | 只读查证，无代码变更 |
| T-113 | 待办 | 打磨尾巴台账：①主页编辑卡片 popover ↑↓ 加 tooltip+扩大命中区；②反馈框显式 ✕（FloatCard 惯例评估）与 maxLength=2000 或透传后端错误文案；③「只用本机模型」单 checkbox 视觉孤立（WaveB 建议4）；④Esc 关设置无草稿丢弃提示（WaveB 建议5，与技能编辑器双重确认口径不一致）；⑤空库引导卡首次空库回归补测；⑥verify/final-verify.mjs 归档评估；⑦skills.rs snapshot_once 前缀撞名跳拍（ReviewWaveB N1，升级为副本内落标记文件）；⑧工作流列表行触发词与链文重复（WaveC 建议3）；⑨触发节点隐藏「重试」输入（WaveC 建议4）；⑩新建默认模板空参数保存预检（WaveC 建议5，实测保存即跑必败）；⑪关于页 Segmented 两种宽度风格统一（WaveC 建议6）；⑫「数据与隐私」小节标题字重（WaveC 建议7）；⑬AI 页签即存 vs 弹窗「取消/保存」双提交模型并存（UIUX-C2 建议9，既有格局）；⑭claude 冷启动 5-10s 只有「…」占位（UIUX-C2 建议21，加阶段提示） | UIUX verify/archive/run-home-1214/UIUX.md + run-waveb-1214/UIUX.md + run-wavec-1214/UIUX.md + run-c2-ui-1214/UIUX.md + ReviewWaveA/B 备忘 | WaveB 建议1/2/3/6、WaveC 建议1/2、C2 建议2-6 与两打回已随批修；打磨项不阻塞批次 |
| T-114 | 已办 | 对话级 Agent 模式+系统扫描落地：agent_gateway 扩 PiCli/OpenCode/Omp 适配器+scan_agents（并发探测+版本）；settings agents_found/enabled/default_runtime（sanitize）；ai_conversations.runtime 列（V26 占位）+fork 随行；设置-AI 更名「Agents」+区块内 Agents 小节（最终裁定落地）；AIPanel 头部下拉+徽标（内置态不渲染）+整轮分派+事件回显+停止杀进程。**红线闭环（FuncTestAgent 三轮）**：claude_args 只读白名单 Read,Glob,Grep + --disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash（deny 压制用户 settings allow 并集——CLI 级实证 WRITE-WENT-THROUGH→DENIED），写盘唯一通道 = Diff 门 + agent_save_result。验收：FuncTestAgent A1-A7 全 PASS（claude 真话回显/持久化/无 agent 回落/console 0 错）；UiuxAgent 13 PASS+1 打回（推理详情进 result）已修；ReviewC2 PASS（docs/review/2026-12-14-T114-终验.md）。真跑证据：claude 2.1.332 stream-json/扫描命中 claude+omp+opencode/pi+codex 未装回落内置（单测锁） | 负责人对话级 agent 指令 | omp 对话协议待接入（探测在位，UI 标「待接入」）；非阻塞 2 条（origin 枚举校验/空结果 boot 重扫）记 T-113 |
| T-115 | 已办 | 三平台右键集成（语义=单进程多窗口：文件→最后聚焦窗打开（库外父目录作库新窗）；目录→已开窗聚焦否则新窗；Linux 同逻辑 %u）：单实例锁+routeOpenPaths（argv/open-file 同函数）+wins 映射+lastFocused+__grant_open 同级授权+preload __NOVA_SHELL__ 桥（验收抓漏补落）；installer.nsh HKCU 两键+卸载删净；mac extendInfo（NSServices 不声明有据——Electron 无内置 selector）；linux %u+MimeType。验收：Windows 真机（右键 InvokeVerb/单实例/多窗五场景/卸载 reg 删净，证据 navo-target-t115-nsis-1214/shots）+ FuncTestWaveC C1-C3 10/10（electron 产物 argv 回归）；ReviewWaveC 四锚点核过 | 负责人右键集成指令 | mac/linux「产物已出未真机验证」注释在位，随里程碑装机收口；里程碑重打 NSIS 沿 T-26 三条运维 |
| T-116 | 已办 | 隐私并入关于（「数据与隐私」小节：两遥测开关+利他说明+永不采集清单）+ 首启同意卡删净 + 遥测默认开（settings.rs Default/DEFAULT_SETTINGS/pick 三处一致；consent=null 启动即 decide(true)；显式 denied 重启保持关——单测锁）+ payload 白名单（出网仅 {kind,code} 归一化枚举，JS 冻结事件表+Rust 白名单双测）+ 17 处利他文案（清单 docs/review/2026-12-14-利他文案清单-COPY.md，每处采集说明带边界句）。CLAUDE.md 9④ 已按指令修订（ReviewWaveC 核忠实度 PASS）；崩溃报告开关改 onSave 即拨即存（UiuxWaveC 打回2） | 负责人隐私与文案指令 | s26/s1 e2e 随新契约更新；UiuxWaveC 打回/建议闭环记录在 T-113 |
| T-117 | 已办 | 反馈表单选填字段：怎么称呼+联系邮箱（空=载荷不含=零采集默认保持恰 3 字段；填了=5 字段+群通知带称呼邮箱，未留则无括号段）。轻校验：邮箱无 @ 拒绝（回访信必退）、称呼/邮箱 trim 截断 40/120。feishu 单测扩展（3/5 字段面+通知文本+trim 落库+空选填不落）；cargo 全量 498/0、tsc、desktop 40/40。**凭据落位（负责人裁定 local-extra）**：desktop/build/feishu.local.json（gitignored，App ID/Secret 已落）+ feishu.local.example.json 模板入库 + extraResources filter 打包 + 壳启动注入 NOVA_FEEDBACK_CONFIG_JSON（env 显式 > 本地文件 > 内置空常量；假飞书 E2E 优先级不受影响）。**待负责人补三项**：bitable_app_token / bitable_table_id / group_webhook 填入同一文件即出站（现在=只入队不出站）；Bitable 真表需建「称呼」「邮箱」两列 | 负责人反馈选填字段指令 + 凭据指令 | FuncTestWaveC E2E 进行中 |
| T-82 | 已办 | 重启恢复路径树竞态：mount tick setKids({}) 清已载子层不补拉（FileTree.tsx:423），活动笔记祖先目录自动展开后 0 子行 >15s，手动折叠再展开恢复（BatchVerify dump 实证）| BatchVerify 上报 | 自动展开 effect 补 kids 缺层重拉或 tick 时不清已载层 |
| T-83 | 已办 | 与 T-81 红二同根（recheckDoc 误关工具标签）——守卫修后文件级批跑 s23b 绿；机制推断+实证见归因报告 s23b 批跑恒挂 AC5、单跑恒绿、基线批跑绿——playwright 批间干扰归因（与改动面无交集）| TreeBatch CR① | 复跑批跑定夺；红不计入回归基线 |
| T-84 | 已办 | DocBar 分享入口 UI 回归（账号功能上线时一并恢复；后端 /v1/shares 与命令保留未删） | HANDOFF 0ab④ | 入口+SharePanel 随 T-86 对接批落地（cb83aef）；端到端功能判定归 T-94 复验尾巴；原编号 T-76 与 P1 行撞号，2026-12-11 审计改号 |
| T-88 | 已办 | 跨文档块拖动（平台化 PRD P1-5「跨文档后置」） | 平台化与体验升级 PRD | 2026-12-11 对齐审计补收 |
| T-89 | 已办 | ADR-061 落 docs/adr/公开延伸账首篇（权威台账在私库）；plugin.rs Manifest.signature 解析留位+单测 11/11 插件签名策略（平台化 PRD Non-goal「14 号 D14-3 留白」） | 平台化与体验升级 PRD | 2026-12-11 对齐审计补收；放第三方插件前必决，与 T-17 同面 |
| T-90 | 已办 | 实测批交付，结论=条件上：LLM listwise nDCG@5 0.69→0.93 但 +38s/+$0.18 每查询——建议弱信号定向触发+bge-reranker ONNX 本地路线，实施另立；报告 docs/review/2026-12-12-T90-Reranker实测对比.md Reranker（「实测再上」，ADR-016） | AI-Research-MVP PRD Non-goals | 2026-12-11 对齐审计补收 |
| T-91 | 待办 | ChatReview backlog：Orca rail / 队列卡片 / Rewind（后置版本评估） | ChatReview PRD Non-goals | 2026-12-11 对齐审计补收 |
| T-92 | 待办 | 内嵌网页标签（单独立项：安全评审＋ADR＋低内存评估） | 对话交互骨架 PRD 缓做、工作模式重构 | 2026-12-11 对齐审计补收；CONTEXT.md 链接路由词条已留位 |

### 待确认（争议项，不作定性）

| ID | 状态 | 事项 | 来源 | 缘由 |
|---|---|---|---|---|
| T-85 | 待确认 | MCP server 真机端到端冒烟（0k 登记）是否已被 nova-mcp 批覆盖（Claude Code 真连两次命中合成库） | HANDOFF 0k 待办 vs 0u | 如指内嵌 MCP 通道则仍未冒烟，需负责人定口径；原编号 T-77 与 P2 行撞号，2026-12-11 审计改号 |
| T-78 | 待确认 | 30 号路线文档修订（M2 重编号＋ADR-041 时点；PRD 待办节指定负责人修订）在 Electron 迁移线下是否仍执行 | 平台化 PRD 待办节 vs REBUILD-PLAN v2 | 迁移线可能取代 Tauri 路线文档口径 |
| T-79 | 待确认 | FTS/全量切片瓶颈「进 nova-bench 正式场景」（0n③）是否已由容量门 bench 六项场景覆盖 | HANDOFF 0n③ vs §17/§18 bench REPORT | REPORT 已含检索/save 场景，是否另有专项清单待核对 |
| T-80 | 待确认 | MemCrashDiag 诊断报告全文（「见 agent 留痕」）是否需要落盘归档 | HANDOFF 0ad⑥ | 报告本体未在 docs/review/ 找到对应文件 |

## 2. 进行中

| ID | 状态 | 事项 | 来源 | 缘由 |
|---|---|---|---|---|
| T-118 | 已办 | **设置收口批**：①删「文件与链接」页尾「网页」展望占位（SettingsDialog:672）；②「Agents」→「智能体」三处（settingsGroups:13/SettingsDialog:439 aria/AgentsSection:48+test 断言）；③删「只用本机模型」全链（AiSection:386 行+ai/mod.rs GlobalAi.offline+provider.rs guard:257+relay.rs:8,117 拦截+aiSetConfig 载荷；行为变化=远程连接直接可用）；④内置运行时显示名 Pi→nova-pi（设置侧；对话侧随 T-119）；⑤ai_status 本地 OpenAI 兼容端点探测（11434=Ollama/1234=LM Studio）+一键导入连接+拉 /v1/models 建模型条目；⑥settings.rs 新增 journal_template(Option<String>)/templates_folder(默认 "templates") 两键+文件页两行选择器 | 负责人 Round1/2 裁定（Q1-Q5 按推荐；Q13 改日志模板绑定） | 取代 T-113③；设置键/text 字段为 T-120 消费契约（T-120 侧按同文本复刻合并去重）；门禁 tsc×2+node+cargo ai/settings 过滤 |
| T-119 | 已办 | **智能体体验批**：①对话头部改「先选智能体」（nova-pi+已扫描启用 agent；外部选中隐藏模型下拉，零模型/Key 配置直用 CLI 自身模型与配置）；②外部智能体连续会话（CLI 原生会话恢复：claude --resume 等，装机 CLI 逐一 --help 实证；db V27 存 agent_session_id；fork=新开外部会话；omp 维持占位不扩面）；③外部会话隐藏 /compact（CLI 自管上下文）；④未配置失控修复：AIPanel:1458 整面替换改「保留会话列表+新建+输入框，只挡发送+引导条」，外部 agent 不触发模型门；⑤「内置 Pi」→「nova-pi」对话侧文案（外部 Pi 徽标不动） | 负责人 Round1/2 裁定（Q2A/Q3/Q4+零配置补充口径） | 红线不变：claude_args 只读白名单+deny 并集、写盘必经 Diff 门；backend.ts 仅动 agent/aiChat 区（T-118 仅 ai 配置区）；门禁 tsc+node+cargo agent/messaging 过滤+claude --resume 真冒烟 |
| T-119a | 已办（真网复验 PASS） | **codex 连续会话延伸**：codex CLI（0.174.0-alpha.17 本机实证）接入原生会话恢复——首轮 `thread.started.thread_id` 提取落 agent_session_id（与 claude 同管线，agent_task.rs 零改动），后续轮 argv 改 `codex exec resume <id> --json --skip-git-repo-check -`（resume 子命令不收 --sandbox，档位随会话持久化=首轮 read-only 全程生效）；无锚/空白锚回落首轮单轮形状，不阻塞对话。单测锁 argv 两形状+禁绕过旗标+thread_id 提取 | T-119 契约（codex 当时无实证旗标降级单轮，负责人裁定补接） | 实证证据：exec --json 首事件 thread.started 带真 id；exec resume 真 id 复现同 thread_id、假 id 报 no rollout found；跨轮模型记忆真网复验 PASS（2026-12-15：用户换本地网关 127.0.0.1:23456 后两轮实证——首轮「收到」+thread id 提取；`exec resume <id>` 同 thread+暗号「菠萝披萨77」复述成功；期间发现旧中继 coding.xuelangyun.com 公网 NXDOMAIN 已死、真 CLI 事件字段 item.type 与 Rust 解析器双兼容一致；证据 verify/run-codexnet-1215/RESULT.md + r*-events.jsonl，脚本归档 verify/archive/codexnet-verify.mjs） |
| T-120 | 已办 | **文件与日志批**：①拖拽移动落地（FileTree 树行 drop target+目录可拖+effectAllowed copyMove+movePath 守卫复用；现结构缺失非 bug：目录行无 onDrop/目录不可拖）；②右键「移动到」改输入框（默认当前目录、首字符触发目录模糊匹配=noteMatch 五级打分扩目录版、批量多选沿用 MoveDialog→输入卡）；③openTodayNote 统一走 journal_folder 落点（store:1706 硬编码根+绕过已存在短路=12-15 双份根因；Ctrl+Shift+J/侧栏入口随之一致）+根目录 YYYY-MM-DD.md 一次性 toast 迁移提示（可忽略，Q10=B）；④模板能力：模板文件夹（templates_folder）+插入模板+{{date}}/{{time}}/{{title}} 变量+新建笔记可选模板+日志创建自动套 journal_template（未配置=空，Q13 口径）；⑤双链未解析点击自动创建（沿新建笔记默认落点 pages_folder；[[a/b]] 建嵌套路径；#锚点/\|别名建目标文件后打开） | 负责人 Round1/2 裁定（Q7-Q10 按推荐+新增自动创建） | 消费 T-118 设置键（worktree 内按同文本复刻 settings.rs/generated 字段，合并去重）；门禁 tsc+node+cargo vault 过滤 |
| T-127 | 已办 | **v0.1.3 正式切版 + mac/linux 包补齐（负责人 2026-12-15 裁定）**：正式版 **v0.1.3 已发布并 --latest 顶位**（releases/latest → Release Nova 0.1.3；资产齐：exe / dmg-arm64 / AppImage / deb / latest+latest-mac+latest-linux 三份更新 yml / blockmaps；已装 v0.1.2 稳定版客户端会自动收到更新）。落地链（4 轮 CI 修到绿）：①electron-builder.yml 补 mac.target=dmg / linux.target=AppImage+deb + linux.maintainer/category（author 无 email 是 deb 炸点）+ package.json homepage（deb/AppImage metadata 强制项，::error:: 注释注入器实证）；②release.yml 三平台 matrix（非 win sidecar 无后缀；mac unsigned CSC 关自动发现）；③发布权单点化到 ensure-assets（run98/99 实证三腿并发 gh release create 同 tag 双 422 被 || true 吞错→绿灯假象无 release；矩阵腿只传工件）；④ensure-assets 补 checkout（--notes-file 读仓库文件，缺失 exit 1）；⑤调试注入器已撤净 | 负责人 2026-12-15 | 实证 run102 三平台全绿（build.102）+ run v0.1.3-2 正式版全绿；mac unsigned（首开右键放行）；gitee 链路（GITEE_TOKEN 在 GitHub secrets 时自动同步附件）未实测 token 在否；失败轮无半截 release 残留（98/99 从未建成，v0.1.3 首跑被 retag 替换） |
| T-126 | 已办 | **里程碑打包批次（负责人 2026-12-15 指示）**：①本地 NSIS 三件套重打完成（0.1.0 未切版：Nova_0.1.0_x64-setup.exe 132.1MB+latest.yml sha512 核验+blockmap，desktop/release/，win-unpacked 留 QA）；②CR 注销：desktop/resources/plugins-available/{hub,picgo,webdav}.zip 齐套入库（hub 按最新源重打含 T-122 contributions.views，T-121 旧 zip 作废；webdav 1.0.1 取 official-plugins 唯一源）；③远程自动包：GitHub SSH 直推（gitee 凭据无头环境不可用，负责人免推）触发 release.yml → **v0.1.0-build.97 三件套已发布**（run 49497984175 success，head=204390b，已装预发布客户端会收到递增更新）；④历史无用包清理：desktop/release 旧产物+navo-target-plugins-1215+target/release 残渣 1.7G+本批临时 660M | 负责人 2026-12-15 | 门禁：cargo unit 全量 539/0 · node 573/573+41/41 · tsc×2 0；冒烟：隔离实例主窗+设置 8 分组+exit 0，plugins-available 三 zip/vendor（readability+turndown）/release sidecar 20.6MB 均核实在包；过程注记：本机 fat-LTO 两次 OOM→release 构建带 CARGO_PROFILE_RELEASE_LTO=thin（env 覆盖，Cargo.toml 未动，CI 不受影响）；D 盘曾 100% 满，余 2.2G，后续批次先查盘 |
| T-125 | 已办 | **任务栏右键「新建窗口」打开知识库（负责人 2026-12-15 口头需求）**：①win32 `app.setUserTasks`「新建窗口」（program=execPath, arguments=--new-window，Electron 45 接口字段 arguments）；②second-instance 带 `isNewWindowArgv` 旗标 → `createWindow({pick:true})` 新开选库窗（loadURL 拼 `?pick=1`，dev/nova:// 两形态；不聚焦旧窗）；③冷启动带旗标首窗即选库态；④渲染 `store.boot(pick)` 旗标窗跳过 openVault(last_vault) 停选库界面；单实例锁与无旗标全部原语义不变 | 负责人 2026-12-15 | 实现 ToughPony（commit 0cd6cbc）；门禁 tsc×2 0 · openPaths 8/8 · store 35/35；独立功能测试 FuncTestWin **5/5 PASS**（跳表/二次启动新窗选库态不恢复上库/冷启动/无旗标回归/rootless 领养衔接，证据 verify/run-functest-t125-1215/REPORT.md）；UIUX 检查不适用（无新增界面元素，选库界面复用既有） |
| T-124 | 已办 | **国内口径遥测/崩溃收口（负责人 2026-12-15 裁定）**：①「关于」页「数据与隐私」开关块整体移除（匿名使用统计/崩溃报告两 Segmented+文案）；②telemetry.setEnabled 删（遥测静默默认开，boot decide(true) 无条件含存量 denied 翻回开，consent_outcome 仍每安装至多一条）；③settings.crash_report 键全链清退（rust 字段/默认/测试 + generated + backend 类型/默认）；④崩溃上报改「下次启动弹窗确认」：crash.ts 捕获即落 logs/crash-pending.jsonl（exit 行不入队、200 行截断）→ telemetry.rs crash_pending_read/resolve（行校验=crash 事件表 Pick 规则直查）→ dispatch telemetry_crash_pending/resolve → backend.telemetryCrashPending/Resolve → App boot 查询+确认弹窗（发送=逐条 send_crash 后清空；不发送=仅清空） | 负责人 2026-12-15 口头裁定（CLAUDE.md 9④ 已同步修订） | rust+ts 双面批；门禁 tsc×2+node telemetry/settingsGroups+cargo telemetry/settings 过滤；CLAUDE.md 9④/docs/api-contract 同步改 |
| T-123 | 已办 | **AC4「壳静默消亡」诊断：产品无罪，测试脚本缺陷**。三重实证：headless sidecar 直驱全链 0.05s（自建 :8789 服务端+行协议驱动，verify/run-t123-1215/repro.py）；活体探针真壳内 ledger/cursor/entries 落盘成功且页面全程 2ms 响应（probe.mjs）；修复定位器后回执真渲染。根因=`filter({hasText:'同步|上传|失败'})` 字符串在 Playwright 为字面子串永不命中→每轮 textContent 等满 30s（25 轮=12.5min>8min 看门狗强杀）→误判壳死亡；4 次挂死全谱系=2 孤儿锁+1 T-07+1 本缺陷。harness 五修：hasText 正则化+限时、裸 click 启用守卫、AC2f 先装回前置、409 设备上限经应用会话解绑（account_devices/unbind）、AC4g 关 auto_sync 竞态窗口+本地变体按次唯一 | 活体探针+headless 直驱（REPORT.md Reproof-final 节） | **T-121 补证收口：functest2 8/8 PASS**（AC4a/f/g/h/i/j+AC2f+登录态，LWW 冲突→前版恢复→降级隐藏全链真 E2E）；panic hook/崩溃转储方案不需要（无产品缺陷） |
| T-121 | 已办（补证 8/8 全 PASS，见 T-123） | **同步与插件批**：①WebDAV 自动同步（对齐官方云：落盘 10s 防抖+手动立即同步，不做轮询）；②官方云整库同步（范围=非 dot 段+SKIP_DIRS 同款排除(.git/node_modules/.obsidian/.trash/.nova/.venv/target)、单文件≤100MiB 客户端预检=契约 §4 遗留6 同批修、二进制经 Rust 侧直读文件上传避免 JS 文本 IPC 损坏、非 md 冲突 LWW+服务端保留前版 blob 可恢复、云同步 UI 明示「服务端明文存储」）；③hub/PicGo 迁出官方内置（OFFICIAL_PLUGINS）→沙箱包（webdav 形态落 resources 可安装清单）+picgo_upload（仅 127.0.0.1）/hub_fetch 宿主代执行桥+权限清单扩展+ADR+设置插件页导入安装（plugin_install 已在）+paste_image_policy 缺插件回落 local+GitHub Releases 分发 zip 产出 | 负责人 Round2 裁定（Q6=B/Q7=A/Q8 按推荐/Q11/Q12=A/Q14） | 一方自研沙箱+宿主代执行不依赖 T-17/T-89（第三方信任/市场另决）；服务端前版保留改 nova-private 仓；门禁 tsc+node+cargo plugin/webdav/cloud_sync 过滤+服务端子集测试 |
| T-122 | 已办 | hub 顶栏直达入口恢复：沙箱插件 manifest 加 `contributions.views[]{id,title,icon?}`（manifest.ts:70-93 校验）；plugin.rs Manifest/PluginInfo 透传（serde 透传、形状校验前端归一）；pluginRegistry 汇入已装启用插件的贡献视图（官方优先，测试锁）；Ribbon+命令面板双入口 → openPluginPanel 抽屉；卸载/停用入口即时消失 | 负责人裁定恢复直达入口 | 隔离内 tsc 0 · node 18/18 · cargo plugin 14/14；**打包 CR**：desktop/resources/plugins-available 无产出源而 electron-builder.yml 引用之——里程碑打包必核（app 侧 resources 由 T-121 zip 流程产出，desktop 侧需复制步骤或并入打包脚本） |
| T-76 | 已办 | **原生多 Agent 编排 MVP（负责人最高优先级）**：Nova 内派活给 Claude Code CLI（托管运行/流式回显/Diff 确认写回）。**Rust 侧已完成**（agent_spawn/status/kill/save_result 进 dispatch + 只读白名单 + 看门狗；cargo agent 19/19 + 真冒烟 PASS）；**前端零接线（虚报修正 2026-12-11：T76Orch 声称的 AIPanel 派活入口实际未交付，主树 grep 零命中）**——待补：backend.ts 命令桥 + AI 标签页派活入口/运行卡/Diff 确认落盘 | 负责人 README 指令⑤ + 试用发现入口缺失 | 差异化核心能力 |


## 3. 已办对账

| ID | 状态 | 事项 | 来源 | 收口证据 |
|---|---|---|---|---|

| D-01 | 已办 | 免登录解绑端点（两段式，迁移 0006） | HANDOFF 0c/0e/0f 登记、FEATURES P2 后置清单首项仍列 | 0q：server 34 单元+24 集成全绿（FEATURES 该行滞后，随下次刷新修订） |
| D-02 | 已办 | server 集成测试 Docker+Postgres 补跑 | HANDOFF 0c/0p 登记 | 0e：便携 navo-pg@54329，28+12 全绿 |
| D-03 | 已办 | relay 双 /v1 修复（relayPath 按 base path 剥离） | HANDOFF 0n① | piRuntime.test 6 条回归锁定 |
| D-04 | 已办 | NSIS 重打＋research 狗粮补跑 | HANDOFF 0n② | 2026-12-05 02:29 版真安装全链路零缺陷 |
| D-05 | 已办 | 客户端权益感知批（原 0k 后置批） | HANDOFF 0k 待办 | 0p：CDP ent-check 18/18 |
| D-06 | 已办 | E2E 红 s2/s7/s17/s19（懒树折叠行不在 DOM） | HANDOFF §16 红清单 | §19 CR1：FileTree activePath 祖先自动展开，四场景复绿 |
| D-07 | 已办 | E2E 红 s11（夹具旧仓路径＋h2 选择器吃输入） | HANDOFF §16/§19 | §19 CR4 三件修复，s11 两用例全绿 |
| D-08 | 已办 | E2E 红 s31（断言笔误＋未导航「关于」组） | HANDOFF §15/§16 | §19 CR5 修正复绿 |
| D-09 | 已办 | E2E 红 s22/s23b（右键菜单取值 null/胶囊交接未进文本，§17 归因待回退基线） | HANDOFF §17② | §19 复跑 s22/s23a/s23b/s27 全绿 4/4 |
| D-10 | 已办 | 1M 档补录＋dump cmp BYTE-IDENTICAL＋临时目录清理 | HANDOFF §18①②/§19 CR2/CR3 | samples/1m-tf 六项回填；run-search-1210/home-dump-* 已清 |
| D-11 | 已办 | 右侧日期组件＋s23.1 断言补齐（0ad 挂起批两件） | HANDOFF 0ad、工作模式重构 修订七 | 随批落地，s27 绿 |
| D-12 | 已办 | 容量门收官（PerfSearch2/GateClose 主线）：检索 p95 169.1ms@1M 首次过线、冷启动两档全过线、六项三档全绿 | HANDOFF §17/§18/§19、README、verify/bench/REPORT.md | 阶段 0 终验 PASS；遗留项已逐条入台账（T-03/T-36/T-37/T-06） |
| D-13 | 已办 | 大规模压测顺延项（平台化 PRD「M2 大规模压测顺延」） | 平台化 PRD | 由 Electron 容量合同六项三档（100k/300k/1M）收官覆盖 |
| D-14 | 已办 | CrashGuard 崩溃上报批（panic hook/log_crash/RunEvent/server crash 端点/CPU 两小源/s26） | W-02 遗留行 | 六波收官 58123a6 提交并推送；reviewer PASS 在案 |
| D-15 | 已办 | UIPolish 四件修正批（知识库图标/SearchDialog/专注归位/⛶ 正交） | W-03 遗留行 | c87dd54 提交推送；安装包重打仍待（T-26） |
| D-16 | 已办 | TASKS.md 台账建立＋文档清理审计清单 28 项 | 负责人 Q1/Q2 裁定、TasksLedger | 111 行四态收拢；审计待负责人勾选（§5） |
| D-17 | 已办 | 阶段 1 嵌入式浏览器（web://state 红根因=QA 旧 exe 枚举回落＋存库 fs 断言＋s24 复跑＋HANDOFF §20） | W-01/W-05 | BrowserFix 交付；98bd0c9 提交推送 |
| D-18 | 已办 | 优化轮四件（TASKS 台账 111 行＋28 项审计/划线胶囊三件/面板四件/chrome 三件） | W-04 | FixCapsule/FixPanels/FixChrome/TasksLedger 四路并行交付；98bd0c9 收录 |
| D-19 | 已办 | 阶段 2 划线收藏（隔离世界注入高亮/W3C 双锚点/模糊回退还原 100%/划线入库；零 Rust 改动） | W-06 | HighlightPhase2 交付＋CR-1 跨 key 断言收口；fa15331a 提交 |
| D-20 | 已办 | 文档漂移清理（README 三工作区/基线 2026-12-10/ARCHITECTURE 迁移态/PRD 标注 14 份/desktop-README/CLAUDE 规则 7） | DocsSweep＋DocsRetire＋Main | 30371d1＋a99bcc2 提交推送 |
| D-21 | 已办 | 统一标签页架构（W-07 收口）：六钮（AI助手/定时任务/任务清单/项目/主页/全局图谱）全改「开标签页」（`tool:` 伪标签，单实例聚焦），work_mode 整屏模式语义退役（Rust settings 字段一并撤除，存量落盘键由 serde 忽略）；知识库钮 = 聚焦笔记标签（无则主页兜底）；全局图谱由覆盖视图改标签（graphOpen/pluginView 会话态撤除）；列1 面板列拖柄 200–420 常在（笔记/AI 标签在场即可拖，宽度沿 settings.sidebar_width 落盘）；学习标签右缘挂讲解坞（唯一右槽例外） | 负责人 2026-12-10 两项 UI 布局指令（W-07） | tsc ×2 0 / node --test 320 全绿（store 工具标签新用例＋tabLayout 排除断言）/ desktop 13 单测 / cargo settings 19 绿 / E2E 全电池 27 绿＋s22/s23 断言重写与 s21/s23/s24 复跑 4 绿（坞交接=新开笔记标签+1、六钮单实例、外链=应用内网页标签）；截图 verify/run-review/e2e/shots/s23a-tab-*.png（六标签各一）、s22-col1-{before,after}-drag.png（列1 拖动前后）、s22-tab-graph.png |
| D-22 | 已办 | W-09 永久删除卡死（Electron 层）：删除路径子树级自写登记（begin/end_delete + is_self_write 祖先匹配）+ watcher 压制；2100 文件实测 eval 峰 619→195ms、get_settings 875→352ms、>500ms 样本 8→0 | DeleteFix 交付、s28 ①c 断言收口 | 根因=自写窗口盖不住逐子项 fs 事件→vault-fs-changed 风暴；非 RPC 串行（sidecar 每请求一线程已证） |
| W-08 | 已办 | 划线收藏真实页面无反应：SPA 水合竞态有界重试（6×700ms）+ 真页口径 E2E s33 | 8c906c4 交付 | fixture 与真页双绿（划线真页修复批） |
| W-09 | 已办 | 永久删除失败+二次确认取消无效：根因=试用窗口跑的 QA exe（21:33）早于 DeleteFix（23:25），watcher 风暴未修→事件洪泛冻结 UI。重建 sidecar（09:19）部署 QA 路径并重启窗口；直连取证 2000 文件/20 子目录 delete_permanent_path 537ms 真删零卡死（verify/permdelete-qa-check.mjs）；delete 单测 5/5 绿 | 负责人复测报失败 | 旧二进制错峰为根因；新 exe 已在用 |
| W-10 | 已办 | 标签溢出挤掉窗口三键：标签条三键保留区恒定+标签收缩+滚轮横滚，16 标签实测三键常在 | TabOverflowFix 批 | tsc/typecheck 绿＋新窗口可复测 |
| D-23 | 已办 | 删除交互重建（负责人裁定）：弹窗 Portal 脱离面板层叠上下文（CDP elementFromPoint 实证按钮被 Milkdown DOM 拦截——FloatCard 原语根治，MoveDialog 同步迁移）+ 去全屏灰罩 + 配置矩阵（确认关=任何方式不弹窗直删）+ 永久删除语义改「移入系统回收站」（SHFileOperationW FOF_ALLOWUNDO，失败退物理删除；purge_trash 同步）+ 键位 Del/Shift+Del/Ctrl+D + 设置文案新语义 | 负责人试用复测（按钮失灵/灰罩/永久删除语义） | 矩阵实测 5/5（verify/delete-matrix-check.mjs：四组合+键位）；cargo delete 5/5；tsc 0；e5ca348 |
| D-24 | 已办 | 快速反馈入口（负责人指令）：左下角反馈按钮+FloatCard 浮层（类型/描述/环境信息）+双出口（GitHub Issue 预填跳转/飞书表单占位跳转——表单链接待负责人提供后替换 feedback.ts 常量） | 负责人指令 | tsc 0 / desktop typecheck 0 / node --test 334 含新增 4 例；ba698e6 |
| D-25 | 已办 | 右上角 GitHub Mark 钮（收起钮与最小化之间，openWebTab 应用内直达仓库）+ 有更新时⬇下载钮 + 设置-关于更新源配置（GitHub/国内镜像 gitee 动态 feed：latest release 解析 tag→releases/download/<tag>/）+ AppSettings.update_source | 负责人指令（README 宣传批同源） | tsc ×2 / desktop typecheck 0 / desktop node --test 16/16 / app 429/429 / cargo settings 20/20；6a2d45c |
| D-26 | 已办 | T-76 多 Agent 编排 MVP：agent_spawn/status/kill/save_result 进 nova-core dispatch——只读白名单 spawn `claude -p` stream-json（红线加固：CLI 无 Write/Edit，写盘必经 agent_save_result Diff 确认唯一落盘）、任务内存登记+`agent-task` 通知行推前端、AI 标签页派活入口/运行卡/DiffView；ClaudeGateway 复用 12-07 网关 run_process | 负责人最高优先级指令（T-76） | cargo agent 19/19＋真冒烟 PASS（spawn→done→tokens，库零改动）；T76Orch 交付，主树合并验收；34257a7（2026-12-11 虚报修正：其中前端接线部分未交付主树，以 T-76 行修正注为准） |
| D-27 | 已办 | T-03 resolve 收尾中断补跑：index.rs spawn_backlog_resolve（pending>悬空设计值 1000 阈值→DISTINCT target 游标分批幂等补解析，复用 vault-index-progress/done 进度，每库每进程一轮防空转），vault.rs 三收口出口统一挂钩 | HANDOFF §17 待办（数据正确性） | 中断复现单测绿（乙/占位 1002 条重开补跑转正+真悬空保持+done 恰 1 次）；cargo backlog 2/2＋resolve 7/7＋全模块 76/76；T03Res 交付合并；34257a7 |
| D-28 | 已办 | T-01 s18-images 红归因收口：根因=测试缺陷（⑥重开步复用已入库 PNG，哈希去重零落盘 attachCount 2≠3；产品粘贴链路正常），⑥改贴全新 PNG 复跑绿 | HANDOFF §16/§19 CR1（T-01） | s18 复跑绿＋tsc 0＋node 429/429；T01Img 交付；0010a7e |
| D-29 | 已办 | release 资产自愈：electron-builder 半截发布实证（build.9/10 仅 blockmap 落地，exe/latest.yml 缺失）→ CI ensure-assets job 校验缺件补传+终校验；gitee-release job（同 tag release+产物上传，GITEE_TOKEN 未配自动跳过）；GitHub chrome 钮改系统默认浏览器（负责人裁定） | 负责人指令「release 要有安装 exe」 | expanded_assets 实证 build.9/10 缺件；YAML_OK；296846d |
| D-31 | 已办 | 文件树批量操作+删除 BUG 修复（负责人指令「Shift+左键批量操作/删除后目录读取失败」）：BUG 根因=重拉时单失效目录层 Promise.all 整体拒绝→逐层容错+已删目录静默收缩；Shift+点选=同父连续区间选区（视图态），批量删除逐项走确认矩阵（确认开=单卡列 N 项）、批量移动 MoveDialog 一次选目标逐个 movePath；独立实测 11/11（BatchVerify：BUG 无横幅/批量删关开/批量移动/选区语义/单行回归六口径）| 负责人指令 | EXIT=0+17 截图；verify/batch-check.mjs 可复跑；
| D-32 | 已办 | 第二波 backlog 八切片+T-93 加固批全量收口（T-53 文内批注/T-54 运行坞/T-56 Codex 适配器/T-57 Projects 四件/T-58 Automation 四件/T-61 skills 三件/T-62 检索四件/T-63 图谱三件/T-64 组织三件/T-77 引导清单/T-93 错误处理 13 处）：各切片门禁绿+主树合并验收（tsc 0/node 489/cargo 全量 unit 463→482 绿）；FinalUiux 九面审查 6 PASS+3 面需修清单入 T-98；FuncVerify E2E 部分完成（T-77 重启 PASS，看板合成 DnD 卡死强制取消——拖拽交互登记 T-98③）| 负责人「所有任务开发完+开发完成后 E2E 功能测试」指令 | 8 切片+T-93 六单交付合并；多提交推送 |
| D-32 | 已办 | **客户端↔服务端对接批收口（T-86/T-87/T-84＋契约文档）**：服务端=找回 405 修复＋SMTP(lettre) 真发信＋purge/GC 双定时器；客户端=解绑/找回/验证三链路双壳接线＋分享入口回归；D1（sidecar mapError 丢结构化错误）FuncTest 实证→ClientDev 修复→复验通过；契约 26 端点双仓镜像落盘（nova/docs/api-contract.md＋nova-server/docs/CLIENT-CONTRACT.md）；主会话服务端十二步 curl 冒烟＋批次收官 cargo 全量 463/463；StaticReview 静态 PASS | 负责人指令 2026-12-11 | 详见 T-86/T-87 行与 verify/run-functest-1211/REPORT.md；服务端仓无台账本行代记；复验尾巴 T-94 |
| D-30 | 已办 | Ponytail 死代码清扫（负责人指令「无效代码全局检查不残留」）：Rust 19 警告→3（crash.rs 整模块删——Tauri 时代崩溃上报 Electron 侧已接管、plugin/skills 两死函数、orchestrator::get_row 收私有）+ TS（SharePanel.tsx 整文件删——UI 不可达、insertMarkdown/trackedRuns/showDate/cloudStatusStore 四死符号、两处零引用类型再导出）+ CommandPalette 输入区去胶囊灰边（负责人「说人话」UI 指令）；净 -441 行＋aiOutbox 孤儿队列连根删（负责人裁定：批注反馈已由 DiffView onFeedback「反馈给 Agent」承载，outbox 为重复副本——state/push/shift/消费环/测试五处；6e7c0fa） | 负责人指令 + git 重置为 init 后的残渣清理要求 | tsc ×2 0 / node 429+16 全绿 / cargo agent 19/19；26515cc |

## 4. 已丢弃（明确裁定不做，记录防复活）

| ID | 状态 | 事项 | 来源 | 裁定缘由 |
|---|---|---|---|---|
| X-01 | 已丢弃 | 导入/导出为 Markdown/导出整库/整库备份/Office·PDF 只读索引 | ADR-039/040、README 硬规则 5、FEATURES IMP 行 🚫 | 数据所有权=库即文件夹；取消项不得复活 |
| X-02 | 已丢弃 | 源码模式编辑 | ADR-038、FEATURES | 裁定取消 |
| X-03 | 已丢弃 | Rooms（bot 群聊） | HANDOFF 0ab 登记 | 依赖 Bots，负责人裁定先不做 |
| X-04 | 已丢弃 | 0aa「会话=笔记同标签体系」混排设计 | HANDOFF 0ab（65b9b09 后按原型改造） | 被 0ab 原型定稿取代；会话不再进笔记标签条 |
| X-05 | 已丢弃 | 阅读视图批（工作模式重构 修订六：openLink 分流 reader＋ReaderView） | HANDOFF 0ad 挂起批、工作模式重构 §12 | 被 Electron 阶段 1「阅读视图退役」取代（REBUILD-PLAN §2：fetch 抓取管线退役，提取迁注入式） |
| X-06 | 已丢弃 | 内存泄漏修复批 | HANDOFF 0ad 挂起批 | MemCrashDiag 诊断证伪：Nova 无泄漏；判型系统级内存提交耗尽，缓解=负责人侧（T-07） |
| X-07 | 已丢弃 | S17④「Key 绑定地址主机」强校验 | HANDOFF §14② | 随 AI 多模型档案制退役；替代口径=换端点后「测试连接」直测兜底 |
| X-08 | 已丢弃 | 设置页装/停技能后坞内选择器不刷新 | HANDOFF 0m① | 0q skills 交互重做移除技能下拉（改 `/` 唤起），该缺口随形态消失 |
| X-09 | 已丢弃 | 「八组」设置重组 PRD 前提修正 | HANDOFF 0t③ | 前提有误（技能/MCP 早已并入 AI 组，页签化意图已达成），留档 |
| X-10 | 已丢弃 | orca 地基方案（REBUILD-PLAN v1） | HANDOFF §16、REBUILD-PLAN 头注 | 负责人裁定不基于 orca、就地迁移；v1 归档 git 历史 |
| X-11 | 已丢弃 | 自动读书摘要/自动全书笔记 | LearningCenter PRD Non-goals | 永久拒（违背「帮理解而非代思考」原则） |
| X-12 | 已丢弃 | 不支持 function calling 的本地模型提供 chat 工具能力 | HANDOFF 0k、ADR-053 | 已知代价，接受；write 不受影响 |
| X-13 | 已丢弃 | s16 偶发丢反馈的产品代码修复 | HANDOFF 0ad⑥/MemCrashDiag⑥ | 根因=环境级 vite 全页 reload 竞态（两次现场捕获＋24/24 循环零丢失）；裁定产品不修，幂等重试已加 |
| X-14 | 已丢弃 | 目录右键「新建」项 | 六项打磨 PRD 范围 3 | 负责人撤销 |
| X-15 | 已丢弃 | 分屏自动触发（双链自动分列） | 工作模式重构 §0.5/修订一 | 推翻 0g 旁边窗格打开；手动分屏能力保留 |
| X-16 | 已丢弃 | CLI 转交整体撤除（AI 会话转交 CLI 执行的入口方案） | 工作模式重构 修订二 3 | 负责人裁定不做；2026-12-11 对齐审计补登记防复活 |

