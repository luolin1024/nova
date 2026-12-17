# T-174 去 Tauri 独立功能实测报告（FunTestT174，2026-12-17）

方法：真实 Electron 壳（desktop 生产构建 out/main + app/dist，本批完成后重建）+ 新构建 nova-core.exe
（app/core/target/debug，Dec 17 22:50）。Playwright _electron 驱动，独立 NOVA_HOME/userdata/临时 vault。
前置修正：进场时 desktop/out 与 app/dist 为 T-174 之前旧产物（仍含 tauri://resize/__TAURI_INTERNALS__），
已 `cd desktop && pnpm build` 重建后开测（构建日志 build-desktop.log）。

CORE = D:\Projects\2070\nova\app\core\target\debug\nova-core.exe
DESKTOP_MAIN = D:\Projects\2070\nova\desktop\out\main\index.js

## 结论速览
| 项 | 结论 |
|---|---|
| 1 窗口三键 + nova://resize | PASS |
| 2 拖拽区 data-nova-drag-region | PASS |
| 3 知识库（真库/双链/落盘/重开） | PASS |
| 4 设置对话框能开 | PASS |
| 5 stale-editor 回归 | FAIL（根因在测试页夹具，非本批引入；详见下） |
| 6 控制台零 IPC 报错 | PASS（两会话 error/pageerror 均为 0） |
| 7 s1-first-launch 完整 spec | PASS（15.4s） |

## 逐项证据
1. **三键**：按钮组 [面板开/收, 反馈, GitHub, 最小化, 最大化, 关闭]。最大化点击 → aria-label 翻「还原」
   + BrowserWindow.isMaximized=true；还原点击 → 翻回「最大化」+ false。label 翻转由 nova://resize →
   isMaximized 查询驱动，双向正确 = 事件链通。最小化 → isMinimized=true，restore 后 false。
   干净态点「关闭」→ 进程退出 code=0（两会话复验），关窗守卫链（flush→closeSplit→壳拦截
   nova://close-requested→renderer approve_close）全程走通。
   缩放（模拟拖拽）：1280→1000→1280，nova://resize 订阅计数 1→2，UI 跟随。
   证据：shots/01-maximized.png、09-resize-1000x700.png、RESULT 下方原始行。
2. **拖拽区**：data-nova-drag-region 总数 3（可见 2，TabStrip/AI 面板顶条），首个可见元素
   computed `-webkit-app-region: drag`（preload webFrame.insertCSS 生效）。
   证据：shots/02-drag-region-titlebar.png。
3. **知识库**：临时 vault（首页.md + 侧链笔记.md）→ FileTree 列出真库两篇 → 打开首页（正文装载）
   → `.wiki-pill`（双链胶囊）真实点击 → 激活签「侧链笔记」、正文装载 → Control+End + 真实键盘输入
   「T174落盘验证」→ 磁盘轮询命中：`"# 侧链笔记\n\n侧链正文 ABC。T174落盘验证\n"` → 关闭 → 重启同
   NOVA_HOME → 重开还原（编辑器含上次编辑文本）。
   证据：shots/03-home-opened.png、04-wikilink-opened-side.png、05-edited-saved.png、06-reopen-restored.png。
4. **设置对话框**：`[aria-label="设置（Ctrl+,）"]` 点击 → `[aria-label="设置分组"]` 出现 → 关闭正常
   （settings/** 他人改动面未验细节，按要求只验能开）。
   证据：shots/07-settings-open.png。
5. **stale-editor**：**FAIL · 打开笔记不改写文件**（页面错误 0，error boundary「界面出了点问题」）。
   根因（trace 归档 t174-stale-trace.mjs / t174-stale-dom.mjs，invoke 全量记录）：
   - 页面假后端 get_settings 返回页内 DEFAULTS（无 `favorites` 键）；store.boot 原样采用
     （store.ts:1180 不补默认值）→ Shell 渲染 favoritesOf()（store.ts:415 `state.settings.favorites[root]`）
     抛 `Cannot read properties of undefined (reading '/vault')` → React error boundary，目录树/编辑器
     不挂载 → 页面 harness 首 until 超时（save_note: none）。
   - **非本批引入**：HEAD 与工作树的 favoritesOf / boot 合并逻辑逐字节一致（git diff 仅 isTauri→isDesktop
     改名）；页内 DEFAULTS 两版一致；T-174 对该页的 16 行 diff 只是 IPC 面 `__TAURI_INTERNALS__`→
     `window.nova` 的忠实替换。真实壳两会话同一 settings 路径零报错（Rust 端 serde 默认补全 favorites，
     app/core/src/settings.rs:58,306），证明桥与前端链路健康。
   - 建议修法（一处、测试页侧）：页内 `get_settings` mock 改为返回 `{ ...<store 前端默认>, last_vault:
     ROOT, recent_vaults: [ROOT] }`（或 DEFAULTS 补 `favorites:{}` 等缺省键），否则新键每次进设置都会
     再爆。登记打回，不代修。
   证据：shots/08-stale-editor.png。
6. **控制台**：两会话 error/pageerror 总数 0；`window.nova is undefined` / invoke reject / __TAURI 残留
   命中 0。console-session1.log、console-session2.log。
7. **加强证据**：`verify/e2e/s1-first-launch.spec.ts` 全绿（首启三选一 → 载入示例库 → 38 篇索引就绪 →
   list_notes=38，15.4s；NOVA_E2E_CORE 指向本批新构建 core）。

## 环境
- desktop 构建产物在本批 T-174 源码上重建（out/main 90.52 kB；vendor readability/turndown 齐全）。
- worktree 中 settings/** 他人未提交改动被一并构建进 renderer；项 4 仅验能开，未验功能细节。

## 遗留
- 项 5 的测试页夹具修复属他人改动面外的独立小修，建议随本批收口一并登记 TASKS.md。
