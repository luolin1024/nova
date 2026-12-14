# T-103 批1 bug #5 AI 胶囊浮层「点空白即收」二次验收 REPORT

- 日期：2026-12-14 · FuncTest 独立功能测试 subagent（CLAUDE.md 规则 10）
- 结论：**7/7 PASS，全项通过**
- 链路：真实 UI 操作，非代码推断。dev 实例 `cd desktop && NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe pnpm dev`（vite :1420，dev.log），Playwright chromium 1.65.2 直开 devUrl（无 `__TAURI_INTERNALS__` 走演示回退/内存库，store.test 同口径），笔记 `pages/卡片笔记写作法.md` 真实点击/键入驱动。
- 断言口径：浮层存在性以 `[data-nova-float-input]` 元素计数为准；AI 未触发以 AI 进度胶囊（`[role="status"].fixed.z-95`）为 0、Diff 对话框为 0、选区段落原样为准。全程 0 个页面 JS 错误。
- 测试脚本：本目录 `capsule-1214.mjs`（可重跑）；运行后 dev 进程树已 taskkill 清理（1420 无监听，无 electron 残留）。

## 逐条验收

| # | 验收项 | 结论 | 关键证据（截图见本目录） | 实测值 |
|---|---|---|---|---|
| 1 | 选中文本 → Crepe 工具条出现 | PASS | `1-toolbar.png` | 段落三连击选中，`.milkdown-toolbar` 可见，含 总结/润色/对话 胶囊 |
| 2 | 点「对话」→ 浮层输入框出现 | PASS | `2-ai-input.png` | `[data-nova-float-input]` 计数 = 1，placeholder = 「输入指令，Enter 让 AI 改写选中文字」，150ms 后未自闪退（排除「打开点击自己触发外点关闭」竞态） |
| 3 | 点正文空白 → 浮层消失 | PASS | `3-blank-closed.png` | 编辑区空白处真实 mousedown 后计数归 0 |
| 4 | 重开 → 输入文字 → 点空白 → 消失 | PASS | `4-typed.png` / `4-blank-closed.png` | 输入值「改得更简洁一点」已确认在框内，点空白后计数 = 0（与内容解耦） |
| 5a | 重开 → Esc → 消失 | PASS | `5a-esc-closed.png` | open=1 → Esc → 0，Esc 原语义未回归 |
| 5b | 重开 → Enter 空内容 → 消失且不触发 AI | PASS | `5b-enter-empty-closed.png` | open=1 → Enter → 0；进度胶囊 0、Diff 对话框 0、段落文本原样（runAi 空指令守卫生效） |
| 6 | 图片工具条「修改路径」浮层点空白即收 | PASS | `6-imgbar.png` / `6-pathedit-open.png` / `6-pathedit-closed.png` | 点图片弹「图片工具」工具条 → 点「修改路径」浮层出现（aria-label=修改图片引用路径，值=images/pic.png）→ 点空白计数 = 0 |

## 验收过程备注

1. **验收 6 的前置铺路**：演示库无图片，经真实 UI 链路现场造数——正文末尾 `/` 唤起指令菜单 → Image → 粘贴链接 `images/pic.png` → Confirm（`6-image-inserted.png`）。图片字节由 Playwright 路由拦截喂真 PNG，不落仓库盘。
2. **crepe 上游既有行为（非本批缺陷，不判 FAIL）**：图片刚 Confirm 后 image-block 处于 `.selected` 态，crepe 主题的 `.selected > .image-wrapper::before` 覆盖层会把点击命中吞到 wrapper（`elementsFromPoint` 首层 = image-wrapper），此时点图不出工具条；先点正文取消选中再点图即正常弹出（探针 probe-img2/probe-img3 证实，脚本已归档 `verify/archive/`）。用户正常路径（打开已有笔记点图片）不受影响；若后续要顺带打磨，属独立事项。
3. **5b 断言口径修正记录**：`[role="status"]` 全局多处使用（toast/面板均挂），直接数会误报；本验收只认 AI 进度胶囊形态（`[role="status"].fixed.z-95` 且含「正在」文本）。
4. 浮层打开点击自身不会触发外点关闭竞态：胶囊按钮 pointerdown 打开浮层后，同次点击的 mousedown 到达时 effect 尚未挂监听（React 被动 effect 时序），实测 150ms 稳定存活（验收 2 内置 150ms 复查）。

## 产物清单

- `capsule-1214.mjs` — 可重跑验收脚本
- `dev.log` — dev 实例启动日志（NOVA_CORE_CMD=QA 常驻 nova-core.exe）
- `0-boot.png` ~ `6-pathedit-closed.png` — 逐项截图证据
- 隔离产物仅本目录（带日期临时目录），无仓库根/盘根落盘；dev 进程已杀
