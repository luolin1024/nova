# Nova — 应用工程

本地优先的 Markdown 知识库桌面应用：Tauri 2 + React 19 + TypeScript + Vite + Tailwind v4 + Milkdown Crepe。
技术选型见 [`../docs/product-architecture/07-技术选型与架构决策.md`](../docs/product-architecture/07-技术选型与架构决策.md)，
界面按 [`23`](../docs/product-architecture/23-UI%20UX设计规范.md) 与 [`24`](../docs/product-architecture/24-设计系统与组件规范.md)。

知识库就是磁盘上一个装着 Markdown 的文件夹（Obsidian 库可直接打开）。索引放在库内的 `.nova/index.db`，删除后下次打开会自动重建；但版本历史与 AI 会话也存在同一个库里，删掉 `.nova` 会一并永久丢失。没有导入、导出功能。

## 运行

```bash
pnpm install
pnpm tauri dev      # 桌面窗口：真实文件夹读写 + SQLite 索引
pnpm dev            # 只有前端：浏览器预览，命令自动回退到内存演示库
```

手工构建桌面发布版（不走 `tauri build`，等价于它的核心两步）：

```bash
pnpm build                                                  # 前端产物进 dist/
cd src-tauri && cargo build --release --features tauri/custom-protocol
# 产物 src-tauri/target/release/app.exe；custom-protocol 让二进制内嵌 dist，
# 缺了它 release 版会仍指向 dev server（localhost:1420）而白屏
```

## 检查

```bash
pnpm exec tsc --noEmit                                  # 前端类型检查
cd src-tauri && cargo check                             # 后端编译
cd src-tauri && cargo test                              # 后端单元测试
```

- **回归检查（打开笔记不得改写文件）**：先 `pnpm dev`，再打开 <http://localhost:1420/tests/stale-editor.html>，标题变成 PASS 或 FAIL。
  它用内存里的假后端跑真实前端代码，断言三条不变量：路径与正文同批更新、未编辑不写盘、冲突时不写盘，以及恢复版本与外部修改的处理。
- **计时**：`cd src-tauri && cargo test --release --test unit -- --ignored --nocapture bench_open`。
  生成 2,000 篇合成笔记，量 `open_vault` 的返回耗时、后台索引耗时、第二次打开耗时；结果登记在 `docs/product-architecture/20-性能基准与Benchmark方案.md` 的 P-28。
- **单元测试为什么挂在 `[[test]] name = "unit"` 上**：tauri-build 只把带 Windows 清单的资源库链给可执行文件，直接测 lib 时测试进程一加载就退出（`0xC0000139`）。所以 `Cargo.toml` 关掉了 lib 自带的测试，`build.rs` 把资源库也链给测试目标。照常 `cargo test` 即可。
- **构建产物想放到别的盘**：`CARGO_TARGET_DIR=<目录> cargo build`。

## 结构

```
src/
  App.tsx              外壳：六区布局、快捷键、知识库事件、冲突横幅；store 的唯一订阅者
  components/          Ribbon · LeftSidebar（FileTree、JournalStream）· TabBar · DocBar
                       MarkdownEditor（Crepe + [[ ]] 补全与胶囊）· DocPanel（LocalGraph）· RightRail · StatusBar
                       CommandPalette · GraphView · SettingsDialog
  lib/
    backend.ts         前后端契约：类型、命令封装、浏览器演示回退
    store.ts           状态与动作：标签页与历史、打开 / 保存 / 冲突、启动、设置
    demo.ts            演示库；links.ts 演示模式的 [[ ]] 与 #标签 解析
  styles/
    tokens.css         全部 --nova-* Token（唯一允许出现色值的地方）
    editor.css         Crepe → Token 映射、正文排版
tests/stale-editor.html   回归检查
src-tauri/src/
  lib.rs               模块声明与命令注册
  state.rs             共享状态、事件、自身写盘标记；blocking() 把命令放到线程池
  vault.rs             open_vault · sync_vault · get_tree · create_note · rename_path · trash_path · pick_folder
  index.rs             扫描、解析、分词、增量索引、后台批次与进度
  notes.rs             read_note · save_note（冲突判定、原子写、自动快照）
  search.rs            search · get_note_info · get_tags · get_tag_notes
  graph.rs             get_graph
  versions.rs          create_version · list_versions · read_version · restore_version
  settings.rs          get_settings · set_settings
  db.rs                .nova/index.db：迁移、升级前备份
  watch.rs             notify 文件监听 → vault-fs-changed
  util.rs              路径、哈希、并行工具、分词器
```

命令与返回值以 `src/lib/backend.ts` 为准（JS 传参 camelCase，返回字段 snake_case）。知识库事件有三个：
`vault-index-progress { root, done, total }`、`vault-index-done { root }`、`vault-fs-changed { root }`。

AI（M1b）的 `ai_*` 命令目前只有 `backend.ts` 里的浏览器回退，Rust 侧尚未实现。

## 必须守住的约定

违反前三条就是数据事故：

1. **路径与正文同批更新**：先 `await readNote()` 拿到正文，再在同一次渲染里切换活动路径；编辑器只按 `path` / `rebuildKey` 重建。
2. **未编辑不写盘**：编辑器只在文档真的变化时上报；`store.flush()` 不能拿编辑器的序列化结果和落盘正文比——Crepe 会规范化源码（列表 `-` → `*`、去掉末尾空行），没编辑过的笔记两者本来就不同。
3. **不覆盖外部修改**：保存带读取时的 `hash`，后端回 `conflict` 时不写盘，由用户选「重新加载 / 覆盖」。
4. 除 `pick_folder`（系统对话框）外，命令都不得占主线程。
5. 颜色只写在 `tokens.css`；组件里不写任意值类和裸色值，不直接读 `data-theme` 的取值。
6. 组件不直接判断是否在 Tauri 里：非 Tauri 环境由 `backend.ts` 回退到演示库。
