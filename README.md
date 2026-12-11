<div align="center">

**简体中文** | [English](README.en.md)

# Nova

### Your Knowledge. Your Work. Your AI.

**AI Personal Workspace** —— AI 驱动的个人工作空间

Nova 是一个 AI 驱动的个人工作空间，将个人知识库、项目任务管理与 AI Agent 融为一体。从信息收集、知识研究到任务规划与执行，让知识不再只是被存储，而是持续参与和推动你的工作。

> **Local-first** 数据由用户掌控 · **AI-native** AI 深度参与工作流程 · **Knowledge-driven** 知识持续积累与复用 · **Workflow-oriented** 从信息到行动，再到成果

[![License](https://img.shields.io/badge/License-Apache%202.0-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows-blueviolet)](功能规划.md)
[![Release](https://img.shields.io/badge/Download-latest-2ea44f)](../../releases/latest)
[![Release CI](https://img.shields.io/badge/Build-release.yml-grey)](../../actions/workflows/release.yml)

**[下载安装](../../releases/latest) · [功能规划](功能规划.md) · [Roadmap](#-roadmap正在路上) · [参与共建](#-参与共建) · [协议](#-协议)**

</div>

---

## ✨ 为什么是 Nova

市面上的工具各有绝活，但你总在它们之间搬运自己：Obsidian 有双链与本地文件、Logseq 有日志流、Notion 有现代的编辑与协作体验、AI 工具又自成孤岛。**Nova 把它们合成一个空间**，并且从第一天起就是 AI 原生——AI 不做外挂，做器官。

- **数据主权归你**：库就是一个普通文件夹，全部笔记是纯 `.md` 文件，Obsidian 可直接打开；索引可随时删除重建，复制文件夹就是完整备份。
- **工业级容量，旗舰级响应**：100 万篇笔记、1000 万条双链的极限压力实测下，检索毫秒级返回，保存与图谱浏览全程即时，重度使用内存依然平稳。
- **AI 深度嵌入每个动作**：问答带引用回跳、划线即总结润色、AI 写盘必经 Diff 确认——每个能力都在真实工作流里，而不是聊天窗口里。
- **本地能力永续免费**：编辑、双链、图谱、搜索、历史版本、本地模型 / BYOK 的 AI，全部免登录离线可用。

## ✨ 特性

**知识库（Obsidian × Logseq × Notion 之长，一体拿下）**

- 所见即所得 Markdown 编辑，Typora 级手感：表格、代码块、图片粘贴、双链补全。
- 双向链接、全局/局部图谱、全文＋语义混合搜索、历史版本、标签、回收站。
- 日志流与知识库两种组织模式一键切换——按时间流水记，或按网络结构沉淀。
- 非 md 文件预览（图片 / PDF / Word / Excel）、收藏星标、悬停预览。

**AI 与 Agent（AI 原生，不是插件拼装）**

- OpenAI / Anthropic 双协议 + 全本地模型，多模型档案一键切换，Key 存本机系统钥匙串。
- AI 助手真正动手：检索笔记、拆解任务、多步研究并落盘成文——每次写入先出 Diff，改什么你说了算。
- 经验记忆飞轮：AI 每次完成任务都会沉淀经验，下次同类任务直接复用——越用越懂你。
- **nova-mcp**：把整个知识库开放为 MCP Server，Claude Code 等外部 AI 工具可以直接读写你的笔记。
- **原生多 Agent 编排**（开发中）：在 Nova 里直接派活给 Claude Code、Codex 等 Agent——托管会话、结果回传、Diff 确认写回知识库，全程不切终端、不换工具。

**Projects / Tasks（想法直接变成果）**

- 项目 / 任务 / 依赖 / 活动时间线 / 文档关联；列表、看板、日历三视图；AI 拆解助手把一段想法变成可执行任务链。

**嵌入式浏览器与划线收藏（研究和阅读不离开 Nova）**

- 应用内真 Chromium 视口：登录态、Cookie、SPA 全部正常工作。
- 网页划线高亮，重开页面自动还原；划线上直接 AI 总结/润色，或一键存入知识库变成 Markdown 笔记。

**平台**

- 账号 + 官方云同步（免费）、分享链接、插件沙箱、WebDAV 同步插件。

## 📸 界面速览

| | |
| --- | --- |
| ![编辑器与知识库](docs/screenshots/overview.png) | ![全局图谱](docs/screenshots/graph.png) |
| ![AI 助手](docs/screenshots/ai-chat.png) | ![任务清单](docs/screenshots/tasks.png) |
| ![嵌入式浏览器与划线](docs/screenshots/browser-clip.png) | |

## 📦 安装下载

- 从 [Releases](../../releases/latest) 下载 Windows 安装包（NSIS，未签名；electron-builder 打包）。
- 自动更新：内置 electron-updater，发布契约 `latest.yml`。
- macOS / Linux：规划中，见 [Roadmap](#-roadmap正在路上)。

## 🚀 快速开始（开发者）

桌面客户端（Electron 壳 + Rust sidecar）：

```bash
cd desktop
pnpm install
pnpm dev            # 开发双进程：app/ vite(:1420 热更新) + Electron 壳
NOVA_CORE_CMD=<nova-core.exe 路径> pnpm dev   # 显式指定 sidecar（缺省无 sidecar = 页面壳 + 显式错误面）
pnpm build && pnpm start   # 稳定快照（构建 main/preload + app/dist，无热更新）
```

Rust 核心（sidecar）：

```bash
cd app/src-tauri && cargo build --bin nova-core
```

检查基线（改完代码必跑）：

```bash
cd app && pnpm exec tsc --noEmit
cd app && node --test src/**/*.test.ts          # 前端单测（node --test）
cd app/src-tauri && cargo test                  # 后端单测
```

当前基线（2026-12-10）：tsc 双端 0 错、node --test 425、cargo 457/0/8（8 ignored）、desktop 13/13、Playwright E2E 全绿。

## 🏗 架构

> Electron 单壳 + `nova-core` Rust sidecar：前端零拷贝复用，核心逻辑与 450+ 单测原样保留。方案与容量合同见 [`REBUILD-PLAN.md`](REBUILD-PLAN.md)。

| 工程 | 说明 |
| --- | --- |
| [`desktop/`](desktop/README.md) | **桌面客户端（主线，迭代在此）**：Electron + React 19 + TypeScript + Vite + Tailwind v4 + Milkdown Crepe；Rust 核心（SQLite/FTS/双链/图谱/AI relay）以 `nova-core` sidecar 进程复用 |
| [`app/`](app/README.md) | 前端单一源 + Rust 核心 workspace（`src/` 被 desktop 复用；`src-tauri/` 为 nova-core workspace） |

<details>
<summary>目录结构</summary>

```
nova/
├── desktop/                    # 桌面客户端（主线，Electron 壳）
│   ├── src/main/               # 壳服务：窗口 / nova-core sidecar 生命周期 / WebContentsView / 更新
│   └── src/preload/            # 兼容桥（前端零改复用 app/src）
├── app/                        # 前端源 + Rust 核心
│   ├── src/                    # 前端（组件 / 纯 TS 逻辑 / 同步引擎 / 样式）
│   └── src-tauri/              # nova-core sidecar workspace（vault / index / search / graph / ai / …）
├── docs/                       # 截图与发布说明
├── verify/                     # 验证脚本(CDP 冒烟、E2E、基准)
├── CONTEXT.md                  # 领域词汇表(术语语义的唯一来源)
├── 功能规划.md                  # 功能地图、版本路线、实现状态
├── 技术架构.md                  # 系统架构、模块、数据流、安全边界
└── TASKS.md                    # 任务台账
```

不进 git：`node_modules/`、`dist/`、`target/`、`tmp/`、`verify/run/`、`.env`。

</details>

<details>
<summary>文档地图</summary>

| 文档 | 内容 |
| --- | --- |
| [`功能规划.md`](功能规划.md) | **功能规划**:能力域地图、版本路线、实现状态 |
| [`技术架构.md`](技术架构.md) | **技术架构**:系统架构、模块、数据流、安全边界 |
| [`CONTEXT.md`](CONTEXT.md) | 领域词汇表:标签、双链、版本、日志流等术语语义 |
| [`TASKS.md`](TASKS.md) | 任务台账(当前任务与状态) |

</details>

## 🗺 Roadmap（正在路上）

| 方向 | 说明 | 状态 |
| --- | --- | --- |
| **原生多 Agent 编排** | Nova 内直接派活给 Claude Code / Codex 等 Agent：托管会话、结果回传、Diff 确认写回知识库——不切终端、不换工具 | **最高优先级，开发中** |
| macOS / Linux | 原生构建与签名公证 | 规划中 |
| 插件市场 | 社区插件分发与生态 | 规划中 |
| 浏览器剪藏扩展 | Chrome 扩展一键剪藏到 Nova | 规划中 |
| WebDAV 官方化 | 自有网盘同步一等公民 | 规划中 |
| 移动端 | 随身知识库 | 规划中 |

完整任务台账见 [`TASKS.md`](TASKS.md)。
## 📌 当前状态（2026-12-10）

- 架构迁移三阶段全部完成：Electron 单壳 + Rust sidecar，**嵌入式浏览器与网页划线收藏已可用**。
- 测试金字塔全绿：node 425 / cargo 457/0/8（8 ignored）/ desktop 13/13 / Playwright E2E 全绿。
- 详细进度、决策与在途工作见 [`HANDOFF.md`](HANDOFF.md)。

## 🤝 参与共建

**Nova 正在寻找各路协作者，欢迎加入。**

项目处在快速成长期，[Roadmap](#-roadmap正在路上) 里的每一项都是可认领的方向：多 Agent 编排、macOS/Linux 支持、插件市场、剪藏扩展……无论你是 Electron / React / Rust 老手，还是想写文档、做设计、做翻译、提试用反馈——每一份贡献对我们来讲都至关重要。

- 开发前必读:[`TASKS.md`](TASKS.md)(任务台账)、[`CONTEXT.md`](CONTEXT.md)(领域术语唯一来源)、[`CLAUDE.md`](CLAUDE.md)(产品硬规则与协作纪律)。
- 设计偏离先修订决策记录(ADR 编号随 [`技术架构.md`](技术架构.md) 文内标注)。
- 外部贡献默认适用本仓库协议（见下节）。

## 📄 协议

本项目采用 **[Apache License 2.0](LICENSE)**：

- **任何人**可以自由使用、修改、分发，包括商业用途——保留版权与许可声明即可。
- **商标**：Nova 名称与品牌标识不在本许可范围内——fork 与二次分发须改名。
