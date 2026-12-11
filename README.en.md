<div align="center">

[简体中文](README.md) | **English**

# Nova

### Your Knowledge. Your Work. Your AI.

**AI Personal Workspace** — a personal workspace driven by AI

Nova is an AI-driven personal workspace that fuses your knowledge base, project & task management, and AI agents into one place. From capturing information and researching topics to planning and executing work — knowledge stops being something you merely store, and starts actively driving what you do.

> **Local-first** your data stays yours · **AI-native** AI embedded in real workflows · **Knowledge-driven** knowledge compounds and gets reused · **Workflow-oriented** from information to action to results

[![License](https://img.shields.io/badge/License-Apache%202.0-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows-blueviolet)](功能规划.md)
[![Release](https://img.shields.io/badge/Download-latest-2ea44f)](../../releases/latest)
[![Release CI](https://img.shields.io/badge/Build-release.yml-grey)](../../actions/workflows/release.yml)

**[Download](../../releases/latest) · [Feature plan](功能规划.md) · [Roadmap](#-roadmap-on-the-way) · [Contributing](#-contributing) · [License](#-license)**

</div>

---

## ✨ Why Nova

Every tool on the market is great at one thing — and you keep hauling yourself between them: Obsidian has backlinks and plain local files, Logseq has journals, Notion has modern editing and collaboration, and AI tools live on yet another island. **Nova fuses them into one workspace**, and it is AI-native from day one — AI is not a bolted-on sidebar, it's an organ.

- **You own your data**: a vault is just a plain folder of `.md` files that Obsidian can open directly. Indexes can be deleted and rebuilt at any time; copying the folder is a complete backup.
- **Industrial capacity, flagship responsiveness**: stress-tested at 1 million notes with 10 million links — searches return in milliseconds, saving and graph browsing stay instant, and memory remains flat under heavy use.
- **AI embedded in every action**: answers with citations that jump back to sources, highlights that summarize and polish, and every AI write gated behind a diff you approve — capabilities live inside real workflows, not a chat window.
- **Local capabilities are free forever**: editing, backlinks, graph, search, version history, and AI via local models / BYOK — all work offline with no sign-in.

## ✨ Features

**Knowledge base (the best of Obsidian × Logseq × Notion, in one)**

- WYSIWYG Markdown editing with a Typora-grade feel: tables, code blocks, image paste, backlink autocomplete.
- Bidirectional links, global & local graph views, full-text + semantic hybrid search, version history, tags, trash.
- One-click switch between journal mode (chronological stream) and knowledge-base mode (networked structure).
- Previews for non-md files (images / PDF / Word / Excel), favorites, hover previews.

**AI & Agents (AI-native, not plugin bolt-ons)**

- OpenAI / Anthropic dual protocol + fully local models, one-click multi-profile switching, keys stored in the OS keychain.
- An assistant that actually does the work: searches your notes, breaks down tasks, runs multi-step research and writes results back as Markdown — every write is previewed as a diff, and you decide what lands.
- Experience flywheel: the AI distills lessons from every completed task and reuses them next time — the more you use it, the better it knows you.
- **nova-mcp**: expose your whole vault as an MCP Server so external AI tools like Claude Code can read and write your notes directly.
- **Native multi-agent orchestration** (in development): dispatch work to agents like Claude Code or Codex right inside Nova — managed sessions, results streamed back, diff-gated writes to your vault. No terminal switching, no tool hopping.

**Projects / Tasks (ideas become results)**

- Projects / tasks / dependencies / activity timelines / document links; list, board and calendar views; an AI assistant turns a paragraph of ideas into an executable task chain.

**Embedded browser & web highlights (research without leaving Nova)**

- A real Chromium viewport inside the app: logins, cookies and SPAs all work.
- Highlight any web page — highlights restore automatically on revisit; run AI summarize/polish on a highlight, or clip it into your vault as a Markdown note.

**Platform**

- Account + official cloud sync (free), share links, sandboxed plugins, WebDAV sync plugin.

## 📸 Screenshots

| | |
| --- | --- |
| ![Editor & knowledge base](docs/screenshots/overview.png) | ![Global graph](docs/screenshots/graph.png) |
| ![AI assistant](docs/screenshots/ai-chat.png) | ![Tasks](docs/screenshots/tasks.png) |
| ![Embedded browser & highlights](docs/screenshots/browser-clip.png) | |

## 📦 Install

- Download the Windows installer (NSIS, unsigned; packaged with electron-builder) from [Releases](../../releases/latest).
- Auto-update: built-in electron-updater with the `latest.yml` release contract.
- macOS / Linux: planned — see the [Roadmap](#-roadmap-on-the-way).

## 🚀 Quick start (developers)

Desktop client (Electron shell + Rust sidecar):

```bash
cd desktop
pnpm install
pnpm dev            # dual process: app/ vite (:1420 HMR) + Electron shell
NOVA_CORE_CMD=<path to nova-core.exe> pnpm dev   # explicit sidecar (default: shell only, explicit error surface)
pnpm build && pnpm start   # stable snapshot (builds main/preload + app/dist, no HMR)
```

Rust core (sidecar):

```bash
cd app/src-tauri && cargo build --bin nova-core
```

Check baseline (run after every change):

```bash
cd app && pnpm exec tsc --noEmit
cd app && node --test src/**/*.test.ts          # frontend unit tests (node --test)
cd app/src-tauri && cargo test                  # backend unit tests
```

Current baseline (2026-12-10): tsc ×2 0 errors, node --test 425, cargo 457/0/8 (8 ignored), desktop 13/13, Playwright E2E all green.

## 🏗 Architecture

> Electron shell + `nova-core` Rust sidecar: the frontend is reused verbatim, and the core logic ships with 450+ unit tests. Design and capacity contract: [`REBUILD-PLAN.md`](REBUILD-PLAN.md).

| Project | Description |
| --- | --- |
| [`desktop/`](desktop/README.md) | **Desktop client (mainline)**: Electron + React 19 + TypeScript + Vite + Tailwind v4 + Milkdown Crepe; the Rust core (SQLite/FTS/backlinks/graph/AI relay) is reused as a `nova-core` sidecar process |
| [`app/`](app/README.md) | Single frontend source + Rust core workspace (`src/` reused by desktop; `src-tauri/` hosts the nova-core workspace) |

<details>
<summary>Directory layout</summary>

```
nova/
├── desktop/                    # Desktop client (mainline, Electron shell)
│   ├── src/main/               # Shell services: window / sidecar lifecycle / WebContentsView / updater
│   └── src/preload/            # Compat bridge (frontend reused verbatim from app/src)
├── app/                        # Frontend source + Rust core
│   ├── src/                    # Frontend (components / pure TS logic / sync engine / styles)
│   └── src-tauri/              # nova-core sidecar workspace (vault / index / search / graph / ai / …)
├── docs/                       # Screenshots & release notes
├── verify/                     # Verification scripts (CDP smoke, E2E, benchmarks)
├── CONTEXT.md                  # Domain glossary (single source of term semantics)
├── 功能规划.md                  # Feature plan: map, roadmap, implementation status
├── 技术架构.md                  # Architecture: system, modules, data flow, security
└── TASKS.md                    # Task ledger
```

Not in git: `node_modules/`, `dist/`, `target/`, `tmp/`, `verify/run/`, `.env`.

</details>

<details>
<summary>Doc map</summary>

| Doc | Content |
| --- | --- |
| [`功能规划.md`](功能规划.md) | **Feature plan**: capability map, roadmap, implementation status |
| [`技术架构.md`](技术架构.md) | **Architecture**: system, modules, data flow, security boundaries |
| [`CONTEXT.md`](CONTEXT.md) | Domain glossary: tags, backlinks, versions, journal streams, etc. |
| [`TASKS.md`](TASKS.md) | Task ledger (current tasks & status) |

</details>

## 🗺 Roadmap (on the way)

| Direction | Description | Status |
| --- | --- | --- |
| **Native multi-agent orchestration** | Dispatch work to agents like Claude Code / Codex inside Nova: managed sessions, results streamed back, diff-gated writes to your vault — no terminal, no tool hopping | **Top priority, in development** |
| macOS / Linux | Native builds & signing/notarization | Planned |
| Plugin marketplace | Community plugin distribution & ecosystem | Planned |
| Browser clipper extension | One-click clip from Chrome into Nova | Planned |
| First-class WebDAV | Sync with your own NAS/cloud drives | Planned |
| Mobile | Your vault, on the go | Planned |

The full task ledger lives in [`TASKS.md`](TASKS.md).
## 📌 Current status (2026-12-10)

- All three migration phases complete: Electron shell + Rust sidecar, with the **embedded browser and web highlighting ready to use**.
- Test pyramid all green: node 425 / cargo 457/0/8 (8 ignored) / desktop 13/13 / Playwright E2E all green.
- Detailed progress and decisions: [`HANDOFF.md`](HANDOFF.md).

## 🤝 Contributing

**Nova is actively looking for collaborators — come join us.**

The project is in fast-growth mode, and everything on the [Roadmap](#-roadmap-on-the-way) is up for adoption: multi-agent orchestration, macOS/Linux support, the plugin marketplace, the clipper extension… Whether you're an Electron / React / Rust veteran or want to contribute docs, design, translations, or testing feedback — every contribution counts.

- Read first: [`TASKS.md`](TASKS.md) (task ledger), [`CONTEXT.md`](CONTEXT.md) (the single source of domain terms), and [`CLAUDE.md`](CLAUDE.md) (product hard rules & collaboration discipline).
- Design deviations go through a decision record first (ADR numbers are annotated inline in [`技术架构.md`](技术架构.md)).
- External contributions fall under this repository's license (below).

## 📄 License

This project is licensed under the **[Apache License 2.0](LICENSE)**:

- **Anyone** may use, modify, and redistribute it, including commercially — just keep the copyright and license notices.
- **Trademark**: the Nova name and branding are not covered by this license — forks and redistributions must rename.
