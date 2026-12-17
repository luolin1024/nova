# Nova 前端 UI/UX 设计规范

> 唯一事实来源：取值只在 `app/src/styles/tokens.css`；Tailwind 映射与组件原语在 `app/src/index.css`。
> 组件**不写裸色值、裸字号、裸时长**。新增控件先查本文档有没有现成原语，没有再按本文档的规则扩展。

---

## 1. 设计原则

1. **常态无边框，靠底色区分层级**——这是 Notion 质感的核心。灰色边框（`border-line`）只用于分隔线（`divide-*` / `border-b` / `border-l`），**不用于控件描边**。
2. **反馈必须存在且克制**——任何可交互元素都要有 hover 态；可点击元素要有按压反馈；聚焦要有环。三者都不能省略。
3. **过渡落在 150–250ms**——`--nova-duration-fast`（150ms）用于控件反馈，`base`（180ms）默认，`moderate`（240ms）用于弹窗入场。`slow`（320ms）只留给大面板位移，不做控件反馈。
4. **只动 transform / opacity / 颜色**——不动画 `width` / `height` / `top` / `left`，避免触发布局。
5. **原语优先**——控件视觉一律走 §3 的原语类，组件里只补布局类（`flex` / `gap-*` / `w-*` / `mt-*` 等）。

---

## 2. 色彩体系

### 2.1 背景与表面

| Token | 亮色 | 暗色 | 用途 |
|---|---|---|---|
| `--nova-color-bg-canvas` | `#ffffff` | `#212121` | 正文主背景 |
| `--nova-color-bg-subtle` | `#f9f9f9` | `#171717` | 侧栏 / 铬条 |
| `--nova-color-surface-raised` | `#ffffff` | `#2f2f2f` | 弹窗 / 浮层 |
| `--nova-color-surface-sunken` | `#f4f4f4` | `#2f2f2f` | 代码块 / 下沉面 |
| `--nova-color-surface-overlay` | `rgba(13,13,13,.28)` | `rgba(0,0,0,.52)` | 模态蒙层 |
| `--nova-color-interact-hover` | `rgba(13,13,13,.05)` | `rgba(255,255,255,.06)` | 行 / 按钮悬停底 |

### 2.2 控件配色（输入框 / 次按钮）

| Token | 亮色 | 暗色 | 用途 |
|---|---|---|---|
| `--nova-color-control-bg` | `#f4f4f4` | `#2f2f2f` | 常态底 |
| `--nova-color-control-bg-hover` | `#eeeeee` | `#383838` | 悬停底 |
| `--nova-color-control-bg-focus` | `#ffffff` | `#2f2f2f` | 聚焦底（亮色翻白） |
| `--nova-color-control-ring` | `rgba(13,13,13,.14)` | `rgba(255,255,255,.2)` | 聚焦环 |
| `--nova-color-control-ring-strong` | `rgba(13,13,13,.24)` | `rgba(255,255,255,.32)` | 键盘聚焦环 |
| `--nova-color-control-disabled-bg` | `#f7f7f7` | `#262626` | 禁用底 |

> 暗色下控件底**比面板深一档**而非浅一档——反色会显脏。

### 2.3 文字与语义

| Token | 用途 |
|---|---|
| `--nova-color-text-primary` / `secondary` / `tertiary` / `inverse` | 正文 / 次要 / 辅助 / 反白 |
| `--nova-color-accent-default` / `hover` / `solid` | 主按钮与选中态（中性墨色，**不是蓝色**） |
| `--nova-color-brand-default` | 品牌蓝绿，只用于图谱与 AI 标识 |
| `--nova-color-danger-default` | 危险操作 |
| `--nova-color-warning-default` / `success-default` | 警告 / 成功 |

### 2.4 阴影

| Token | 用途 |
|---|---|
| `--nova-shadow-card` | 卡片 / 浮层 |
| `--nova-shadow-overlay` | 普通浮层 |
| `--nova-shadow-modal` | **模态弹窗专属**（三层投影，比浮层更「浮」） |
| `--nova-shadow-focus` | 通用聚焦环 |

---

## 3. 组件原语

全部定义在 `app/src/index.css` 的 `@layer components` 内。

> **为什么必须分层**：Tailwind v4 层序是 `theme < base < components < utilities`。原语一旦写成无层规则，优先级会高于一切层，**压掉组件上用工具类写的 `flex-1` / `w-28` / `text-accent-ink`**。放在 components 层，utilities 才能正常覆盖——「原语基类 + 工具类微调」才成立。**新增原语必须放进 `@layer components`。**

### 3.1 输入框

```html
<input class="nova-input nova-input-md" />
<textarea class="nova-input" />
<select class="nova-input nova-input-sm" />
```

| 类 | 说明 |
|---|---|
| `.nova-input` | 基类：无边框、下沉底、悬停加深、聚焦翻白叠环 |
| `.nova-input-sm` / `-md` / `-lg` | 高度 26 / 30 / 36px |
| `.nova-input-danger` | 错误态聚焦环 |

- 常态 `border: 0`；**不要**写 `border-line` / `bg-panel` / `outline-none` / `focus:border-*` / `hover:border-*` / `transition-colors`——原语已内置。
- `textarea` 自动切内边距并 `resize: vertical`；`select` 自动收紧右侧内边距。
- `.nova-input` 自带 `width: 100%`——行内控件若不需撑满，加 `w-auto`。
- **checkbox / radio / range 滑杆不走此原语**（原生外观另有设计）。

### 3.2 按钮

```html
<button class="nova-btn nova-btn-primary">保存</button>
<button class="nova-btn nova-btn-ghost nova-btn-icon nova-btn-sm" aria-label="关闭"><svg class="nova-icon">…</svg></button>
```

| 层级类 | 视觉 | 适用 |
|---|---|---|
| `.nova-btn-primary` | 实心墨色，悬停提亮 | 提交 / 保存 / 确认 / 发送 |
| `.nova-btn-secondary` | 下沉底，悬停加深 | 取消 / 次要动作 / 重扫 |
| `.nova-btn-ghost` | 透明底，悬停浮出浅底 | 工具条 / 关闭钮 / 图标钮 |
| `.nova-btn-text` | 无底无框，只换字色 | 行内文字动作（重试 / 查看） |
| `.nova-btn-danger` | 实心红 | 删除 / 注销等不可逆操作 |

| 尺寸类 | 高度 |
|---|---|
| `.nova-btn-sm` | 26px |
| （默认） | 30px |
| `.nova-btn-lg` | 36px |
| `.nova-btn-icon` | 正方形热区，与文字按钮同高 |

- 基类已含：**按压回弹**（`scale(0.97)`，150ms）、`focus-visible` 环、`disabled` 态、`white-space: nowrap`。
- **不要**写 `active:scale-*` / `transition-colors` / 零散的 `bg-*` + `text-*` 颜色组合。
- 需要覆盖原语高度时用工具类（如 `h-9.5`），utilities 层会正常生效。
- **行内按钮**（`role="treeitem"` / `menuitem` / `option`、整行可点的列表项）用 `.nova-row` 或 `.nova-tree-row`，**不要**套 `.nova-btn`——按压缩放会把整行文字缩 3%，且基类自带 `flex: none` / 固定高度会破坏行布局。

### 3.3 弹窗与浮层

| 场景 | 做法 |
|---|---|
| **模态弹窗**（有蒙层、居中） | 蒙层 `.nova-backdrop`；面板 `.nova-modal` |
| **浮层 / 气泡 / 下拉**（无蒙层） | 只去 `border border-line`，保留 `bg-panel` + `shadow-card`/`shadow-overlay` + `rounded-lg` + `nova-fade-in` |

```html
<div class="nova-backdrop fixed inset-0 z-(--nova-z-modal) flex items-center justify-center p-5">
  <div role="dialog" aria-modal="true" class="nova-modal w-full max-w-120 p-5">…</div>
</div>
```

- `.nova-modal` 已含 12px 圆角 + 浮层底色 + 三层阴影 + 240ms 缩放位移入场。**不要**再写 `nova-fade-in` / `border border-line` / `bg-panel` / `shadow-overlay` / `rounded-lg`。
- `.nova-backdrop` 已含遮罩色 + 240ms 淡入。**不要**再写 `bg-overlay`。
- 退出动画：加 `data-state="closed"`（蒙层淡出 / 面板收场），由调用方在卸载前切换。
- **小气泡不套 `.nova-modal`**——模态级阴影与入场缩放过重。
- **已在容器内的面板不重复套**（如 `FloatCard` 已是 `.nova-modal`，其内部面板只保留布局类，否则会叠出双重动画与双层阴影）。

### 3.4 文件树行

```html
<div class="nova-tree-row px-1.5" data-active={on}>…</div>
```

- 基类已含：28px 等高、6px 圆角、悬停浅底、150ms 过渡；`data-active="true"` 为选中态。
- 行间留 **2px** 间隙（`mb-0.5`），让相邻行的高亮块不粘连、圆角可见。
- 行左右留 `px-1.5`，高亮块内缩不贴面板边缘。
- 缩进 `12 + depth * 14`。
- 选中态**不用** `border-l-2` 竖线，用 `data-active` + 文字 `font-medium text-accent-ink`。

### 3.5 通用行反馈

`.nova-row` —— 列表项 / 菜单项 / 命令面板项的悬停 + 按下反馈（150ms）。替代零散的 `hover:bg-hover` / `hover:bg-line-soft`。

---

## 4. 字体与字阶

字体族只用系统栈，不引入 Web 字体：UI 走 `--nova-font-ui`，代码走 `--nova-font-mono`。

**八档字阶，禁止 `text-[13px]` 这类裸值：**

| 档 | 字号 / 行高 | 用途 |
|---|---|---|
| `text-caption` | 11 / 16 | 辅助文字、计数、角标 |
| `text-small` | 12 / 18 | 次要正文、按钮文字 |
| `text-label` | 12 / 16 | 紧凑标签 |
| `text-body` | 13 / 20 | **正文默认** |
| `text-body-lg` | 14 / 22 | 设置项标题、强调正文 |
| `text-title` | 17 / 26 | 弹窗标题、笔记标题 |
| `text-headline` | 22 / 32 | 页面标题 |
| `text-display` | 28 / 40 | 大标题（少用） |

**字重只有四档**：`--nova-weight-regular`(400) / `medium`(500) / `semibold`(600) / `bold`(700)。不要随手 `font-bold`。

**字距**：标题 `--nova-tracking-tight`，正文 `normal`，辅助文字 `--nova-tracking-wide`。

---

## 5. 动效标准

| Token | 值 | 用途 |
|---|---|---|
| `--nova-duration-fast` | 150ms | **控件反馈（hover / focus / 按压）** |
| `--nova-duration-base` | 180ms | 默认过渡 |
| `--nova-duration-moderate` | 240ms | 弹窗 / 浮层入场 |
| `--nova-duration-slow` | 320ms | 大面板位移（列宽变化等） |
| `--nova-ease-standard` | `cubic-bezier(.2,0,0,1)` | 通用 |
| `--nova-ease-enter` | `cubic-bezier(.16,1,.3,1)` | 入场 |
| `--nova-ease-exit` | `cubic-bezier(.4,0,1,1)` | 退场 |
| `--nova-ease-press` | `cubic-bezier(.2,0,0,1)` | 按压 |
| `--nova-press-scale` | `0.97` | 按压缩放 |

- **响应延迟目标 200–300ms 内**：所有交互都要有即时视觉反馈，不允许无反馈操作。
- **减少动效**：`prefers-reduced-motion: reduce` 下全部时长降到 1ms，按压缩放关闭（token 与原语都已兜住）。

---

## 6. 间距与圆角

**间距 4px 基准**：`--nova-space-1` … `-16`（4/8/12/16/20/24/32/40/48/64px）。禁止 `p-[10px]` / `gap-[7px]` 这类破坏体系的裸值。

**圆角六档**：`xs`(4) / `sm`(6，控件默认) / `md`(8) / `lg`(12，弹窗) / `xl`(16) / `full`。

**控件高度三档**：`--nova-control-sm`(26) / `-md`(30) / `-lg`(36)；文件树行 `--nova-size-tree-row`(28)。

---

## 7. 图标体系

**统一规范**：`16×16 viewBox` 线性图标，`fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"`，用 `className="nova-icon"` + `aria-hidden="true"`。

- 尺寸与描边由 `.nova-icon` 统一提供，**不写** `width` / `height` / `stroke-width`。
- 小一号用 `.nova-icon-sm`（14px）。
- **禁止** `viewBox="0 0 1024 1024"` + `fill: currentColor` 的实心填充图标——与线性体系视觉重量不一致。
- **不引入图标库**，纯手写 path。
- 智能体图标走 `AgentIcon` 组件（`app/src/components/AgentIcon.tsx`），按运行时 id 渲染：`pi-sdk` / `pi` / `codex` / `claude` / `omp` / `opencode`，未知 id 回落中性圆点。
- 例外：编辑器工具条内联 SVG 字符串常量（`MarkdownEditor.tsx` 的 `ICON_*`）属另一套体系，不在此规范内。

---

## 8. 响应式与兼容性

- 固定高度/宽度的控件要用 `flex-none` 或 `shrink-0` 防挤压；弹性容器内的控件加 `min-w-0` 防止文字溢出撑破布局。
- 输入框/按钮在窄窗口下**不允许变形**：`.nova-input` 自带 `min-width: 0`，`.nova-btn` 自带 `flex: none` + `white-space: nowrap`。
- 4K / 高 DPI：全部用矢量 SVG 与 CSS 变量，无位图资源，不存在放大模糊。
- 窗口缩放时用 `max-w-*` + `w-full` 组合，不用写死像素宽。

---

## 9. 提交前自检

- [ ] 没有裸色值（`#xxx` / `rgb()`）、裸字号（`text-[13px]`）、裸时长
- [ ] 输入框没有 `border-line`；按钮走了 `.nova-btn` 四层级之一
- [ ] 模态弹窗用了 `.nova-backdrop` + `.nova-modal`，没有残留 `shadow-overlay` / `nova-fade-in`
- [ ] 图标是 16×16 线性，没有 1024 实心图标
- [ ] 新增原语放进了 `@layer components`
- [ ] 所有可交互元素有 hover 态；可点击元素有按压反馈
- [ ] `.\node_modules\.bin\tsc.cmd --noEmit` 通过（**不要用 `npx tsc`**，路径解析有问题）

---

## 10. 环境异常处理

遇到依赖缺失、配置错误时，按下列步骤修复，不要只报错：

| 现象 | 原因 | 处理 |
|---|---|---|
| `Cannot find module '...\typescript\bin\tsc'` | `npx` 路径解析异常 | 改用本地二进制：`.\node_modules\.bin\tsc.cmd --noEmit` |
| `node_modules` 缺失或包版本不符 | 依赖未装 | `cd app && pnpm install` |
| 构建报 Tailwind 类不存在 | token 未映射 | 检查 `index.css` 的 `@theme inline` 是否声明了该 token |
| 新原语不生效 / 工具类被压掉 | 原语写成了无层规则 | 包进 `@layer components`（见 §3 说明） |
| 桌面图标出现黑边 | 图标源图问题 | 替换 `desktop/build/icon-source.png`（方形、四边 8–12% 透明安全边距）后跑 `cd desktop && pnpm icons`；脚本自带边距与背板残影守卫 |
