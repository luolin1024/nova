# Nova — app/（共享前端 + Rust 核心）

Nova 是本地优先的 Markdown 双链 AI 知识库（对标 Notion / Obsidian）。桌面壳是 Electron，位于 [`../desktop/`](../desktop/README.md)。

- 根入口：[`../README.md`](../README.md)
- 架构与门禁基线：[`../技术架构.md`](../技术架构.md) §7
- 领域词汇：[`../CONTEXT.md`](../CONTEXT.md)

## 目录

```
src/            前端唯一源（React 19 + TS + Vite + Tailwind v4 + Milkdown Crepe），被 desktop 零拷贝复用
  components/   Ribbon · FileTree · TabStrip · WindowChrome · ConversationList · AIPanel ·
                SettingsDialog · CommandPalette · GraphView · DocPanel · DiffView · MoveDialog …
  lib/          backend.ts（IPC 契约唯一封装）· ipc.ts（IPC 面：invoke / listen / Channel，经 window.nova 进壳）·
                store.ts（全局状态）· piRuntime.ts（nova-pi 运行时）· 其余按域拆分：automation / account /
                annotations / aiWrite / diff / frontmatter …
  plugins/      官方插件（official.projects / official.messaging / official.automation，manifest 声明进工作模式栏）
  styles/       tokens.css（全部 --nova-* Token，唯一允许色值处）+ editor.css
tests/          stale-editor.html 回归页（打开笔记不得改写文件）
core/           Rust 核心工作区（crate nova-core-lib）：产出 nova-core（Electron sidecar，stdio JSON-RPC）
                与 nova-mcp（MCP Server，见 core/NOVA-MCP.md）
public/         vite 静态资源（favicon、工作模式图标等，代码里以 /xxx 绝对路径引用）
```

## IPC 形态

- 前端只经 `src/lib/ipc.ts` 通信（`invoke` / `listen` / `Channel`），底层是 preload 暴露的 `window.nova`
  → ipcRenderer → main → nova-core sidecar（stdio JSON-RPC）。
- 浏览器直开（无壳）时 `ipc.ts` 检测不到 `window.nova`，`backend.ts` 回退到内存演示库。
- 命令与返回值以 `src/lib/backend.ts` 为准（JS 传参 camelCase，返回字段 snake_case）。

## 运行（桌面端入口在 desktop/）

```bash
cd ../desktop && pnpm install && pnpm dev        # 双进程：vite(:1420 热更新) + Electron 壳
cd core && cargo build --bin nova-core           # sidecar；或 NOVA_CORE_CMD=<exe> 显式指定
```

## 检查（门禁基线见 技术架构.md §7）

```bash
pnpm exec tsc --noEmit                           # 前端类型检查
node --test src/**/*.test.ts                     # 前端单测
cd core && cargo test                            # 后端单测（unit 目标，src/lib.rs 为根）
```

- **回归检查（打开笔记不得改写文件）**：`cd ../desktop && pnpm dev` 后开 <http://localhost:1420/tests/stale-editor.html>，标题变 PASS/FAIL。内存假后端跑真实前端代码，断言三条不变量与恢复/外部修改处理。
- **构建产物想放到别的盘**：`CARGO_TARGET_DIR=<目录> cargo build`（临时隔离目录按规则 6：`navo-target-<用途>-<MMDD>`，批次收官即清）。

## 必须守住的约定

违反前三条就是数据事故：

1. **路径与正文同批更新**：先 `await readNote()` 拿到正文，再在同一次渲染里切换活动路径；编辑器只按 `path` / `rebuildKey` 重建。
2. **未编辑不写盘**：编辑器只在文档真的变化时上报；`store.flush()` 不能拿编辑器的序列化结果和落盘正文比——Crepe 会规范化源码（列表 `-` → `*`、去掉末尾空行），没编辑过的笔记两者本来就不同。
3. **不覆盖外部修改**：保存带读取时的 `hash`，后端回 `conflict` 时不写盘，由用户选「重新加载 / 覆盖」。
4. 命令实现不得占调用线程长阻塞（sidecar 每请求一线程；慢操作走后台/线程池）。
5. 颜色只写在 `styles/tokens.css`；组件里不写任意值类和裸色值。
6. 组件不判断壳环境（桌面 / 浏览器）：非壳环境由 `backend.ts` 回退到演示库。
