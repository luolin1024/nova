# 贡献指南（Contributing）

感谢考虑为 Nova 贡献代码。

## 许可

- 你的贡献将按 [Apache License 2.0](LICENSE) 授权，与仓库整体一致。
- 提交 PR 即视为同意：你的贡献以 Apache 2.0（含专利授权条款）授予仓库与所有使用者。
- 不认可上述条款的贡献同样欢迎自行 fork 使用。
## 开发前必读

- [`TASKS.md`](TASKS.md):任务台账——**开工前先核对,完成即回写状态**
- [`技术架构.md`](技术架构.md):架构现状(Electron 单壳 + Rust sidecar)
- [`功能规划.md`](功能规划.md):功能地图、版本路线与实现状态
- [`CONTEXT.md`](CONTEXT.md):领域术语唯一来源

## 快速上手

```bash
git clone https://github.com/luolin1024/nova.git
cd nova/desktop && pnpm install
cd ../app && pnpm install && pnpm build   # 出 renderer dist
cd ../desktop && NOVA_CORE_CMD=<nova-core.exe 路径> pnpm dev
```

Rust 核心（sidecar）：

```bash
cd app/src-tauri && cargo build --bin nova-core
NOVA_CORE_CMD=../target/debug/nova-core.exe pnpm dev   # desktop 目录下
```

## 提交规范

- 提交前：`pnpm typecheck` + `pnpm test` + 相关 E2E spec 绿
- 一次 PR 一个主题；UI 变更附截图
- 不引入「已丢弃清单」（见 TASKS.md §4）中被裁定的能力
