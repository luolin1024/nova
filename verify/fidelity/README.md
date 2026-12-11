# 阶段 1 验收基建 · 20 URL 保真集工具链

验收口径（REBUILD-PLAN §4 阶段 1）：20 URL 保真集（SPA / 登录墙 / 图片密集 / 长文）登录成功率与截图对比。本目录是独立工具链，不改 app/ desktop/ 源码。

## 一键复现

```bash
node verify/fidelity/run.mjs
```

自动：起 fixture 服务（127.0.0.1:41900，零外网）→ Playwright `_electron` 驱动 `shell/main.cjs`（WebContentsView + `persist:fidweb` 持久分区，与产品阶段 1 机制同构）→ 逐 URL 渲染断言 + 截图 → `run-<MMDD-HHmmss>/report.md` + `results.json` + `shots/*.png`。exit code：本地条目全过 = 0。

参数：`--only <id 正则>`（跑子集）、`--public`（尝试公网 12 条，需带网）、`--out <目录名>`。

公网 12 条默认 **skip（skip-reason: public-internet）**：只做清单与形态标注，真测需人工/带网环境。带网时可 `--public` 用同一 harness 尝试；GitHub/Proton 等登录墙需人工输入凭据，截图对比走人工口径。

## 目录

| 文件 | 作用 |
|---|---|
| `fixtures/server.mjs` | 本地 fixture 服务（node:http，零依赖）：SPA（客户端路由 + fetch 懒加载壳）、登录墙（POST 表单 → session cookie → 302）、图片密集（IntersectionObserver 懒加载，n 可调）、长文（12 章确定性生成 ~5 万字） |
| `manifest.json` | 20 条 URL 清单：8 本地变体 + 12 公网站点（URL + 形态 + 期望断言 + skip 机制） |
| `shell/main.cjs` | 最小 Electron 驱动壳（仅本工具链用）：WebContentsView、persist 分区、loadURL/steps/断言轮询/capturePage |
| `harness.mjs` | 对比 harness：逐条驱动、截图、断言、聚合 report.md/results.json |
| `run.mjs` | 一键入口 |
| `run-*/` | 产物（gitignored），批次收官即清 |

## 断言口径（manifest `expect`）

- `waitFor`：正文选择器必须可见；`absentSel`：不应出现（如登录墙正文页不应还有登录表单）
- `minText`：`body.innerText` 去空白后最小字数（长文 ≥45000）
- `minImages`：滚动后已加载图片数（`complete && naturalWidth>0`）
- `minChapters`：`.chapter` 章节数；`timeout`：断言轮询上限（默认 15s）

## 「系统浏览器对照」人工口径

报告表格中该列为「待人工」。步骤：对同一 URL 在系统 Chrome 打开 → 等价等待（SPA 首屏/滚动到底）→ 截图 → 与 `shots/<id>.png` 目视对比版式、正文完整性、图片数量 → 在报告该列补「一致 / 差异说明」。

## 环境依赖（零新增）

- Node ≥20、`desktop/node_modules/electron`（驱动壳二进制）、`app/node_modules/playwright`（`_electron` 驱动）——均为仓库既有安装。
- **Electron 45 + Playwright 1.65 已知坑（两处修复已在代码内）**：① PW 在 executablePath 模式不注入 `-r loader.js`，`__playwright_run` 缺失导致 `launch` 挂起——harness 启动参数已手动带上 loader；② PW 前置的 `--remote-debugging-port=0` 在 Electron 45 flag-在-app-路径前不生效——壳 `main.cjs` 已 `app.commandLine.appendSwitch` 补挂。Electron/Playwright 升级后若 launch 再挂起，先查这两处。
- 首次跑会创建 `persist:fidweb` 分区临时 profile（Playwright 默认临时 userData，随进程消亡）。

## 顺序敏感

`local-login-remembered` 依赖同一次运行中 `local-login-wall` 先建立的 session cookie（manifest 顺序保证）。单独跑子集时用 `--only 'local-login'` 保序。
