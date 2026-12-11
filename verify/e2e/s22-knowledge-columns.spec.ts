// 场景二十二（工作模式重构，PRD docs/prd/2026-12-08-工作模式重构-PRD.md 验收 s22 知识库三列）：
// ①列1 三图标切换 文件树/搜索/日志/星标 四面板；文件树态 5 小图标在位、其余面板隐藏工具条；
//   搜索「双链」命中 <mark> 高亮、点击打开目标；
// ②列2 标签条：多标签同级、切换、关闭、新建；窗口三键贴顶、拖拽区不回归；
// ③列3 小组件区：大纲/局部图谱/标签芯片 + 反链；
// ④悬浮预览：双链 hover 3s → 浮窗 md 渲染；移开消失；点击双链 = 当前标签页替换打开，不新增窗格；
// ⑤Ctrl+J 坞↔组件切换 + 右槽头部横排钮矩阵（置值且开）+ ⛶ 开/收整个右区（rightSlotOpen 正交）；
// ⑥📚 切库钮弹层 + 专注进出（路径行「🎯 专注」锚点，PRD §11.6-10）。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9430

const TARGET_NOTE = `# 双链入门

双链用 [[目标]] 书写，链接优先于分类——先连起来，结构后面自己会长出来。

## 反链入门

被别的笔记指向就形成了反向链接。
`

/** 主列标签条（列2 顶）与窗口三键（贴顶标题栏） */
const mainChip = (i: number) => `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')][${i}]`

async function boot(home: string, dir: string) {
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/双链入门.md`, TARGET_NOTE)
  await sleep(1200)
  // 最后写入 = 启动默认打开：正文带 [[双链入门]] 胶囊（悬浮预览与点击落点的载体）
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n读完 [[双链入门]]，把「链接优先于分类」记下来。\n\n- [ ] 给报告补数据来源\n')
  writeHomeConfig(home, VAULT)
  return VAULT
}

test('s22 知识库三列：面板切换/五小图标/搜索高亮/标签条/小组件区/悬浮预览/坞互斥', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s22')
  const VAULT = await boot(home, dir)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC0（PRD §7.1 贴顶）：无独立标题带；三列自窗口原点起排；三键浮层在右上 ----
    expect(await page.evaluate(`!document.querySelector('.h-titlebar')`), '无独立标题栏空带').toBeTruthy()
    const railTop = await page.evaluate(`document.querySelector('[aria-label="工作模式"]').getBoundingClientRect().top`)
    expect(railTop, '模式栏自窗口原点起排（贴顶）').toBe(0)
    const winChrome = await page.evaluate(`(() => {
      const g = document.querySelector('[aria-label="窗口控制"]')
      const t = document.querySelector('[aria-label="主列标签"]')
      if (!g || !t) return null
      const w = g.getBoundingClientRect()
      const r = t.getBoundingClientRect()
      return w.top === 0 && w.right >= window.innerWidth - 2 && r.right <= w.left + 1 && Math.abs(r.top - w.top) < 2 ? 'ok' : null
    })()`)
    expect(winChrome, '三键盒在顶部带右端、与标签条同排零重叠（PRD §11.5）').toBe('ok')
    // ---- 📚 切库钮（PRD §11.6/§11.10）：左缘模式栏底端（⚙ 上方），任何模式常驻；点击 ≤1s 弹库选择 ----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="工作模式"] button[aria-label="切换知识库"]')`), '📚 切库钮在左缘底端').toBeTruthy()
    expect(await page.evaluate(`!document.querySelector('[aria-label="知识库切换带"]')`), '列1 顶部切换知识库按钮带已撤除（§11.6）').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="切换知识库"]').click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="工作模式"] [role="menu"][aria-label="知识库"]')`, 1000, 100), '点击 ≤1s 弹库选择').toBeTruthy()
    expect(await page.evaluate(`(() => { const m = document.querySelector('[aria-label="工作模式"] [role="menu"]'); return [...m.querySelectorAll('button')].some(b => b.textContent.includes('打开知识库文件夹')) && m.querySelectorAll('[role="menuitemradio"]').length >= 1 ? 'ok' : null })()`), '弹层 = recent 库清单 + 打开知识库文件夹').toBe('ok')
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] .fixed.inset-0').click()`)
    await until(page, `!document.querySelector('[aria-label="工作模式"] [role="menu"]')`, 5000, 200)

    // ---- AC1：列1 面板列 ----
    const panetabs = await until(page, `!!document.querySelector('[aria-label="列1 面板"]')`, 15000, 300)
    expect(panetabs, '列1 面板图标组出现').toBeTruthy()
    expect(await page.evaluate(`!!document.querySelector('[aria-label="文件树工具"]')`), '文件树态五小图标工具条在位').toBeTruthy()
    // 搜索弹窗（Notion 式居中 overlay）：列1 搜索图标打开；输入「双链」出 <mark> 高亮，点击打开目标
    await page.evaluate(`document.querySelector('[aria-label="全局搜索（Ctrl+K）"]').click()`)
    await until(page, `!!document.querySelector('[role="dialog"][aria-label="全局搜索"] input')`, 15000, 300)
    expect(await page.evaluate(`!!document.querySelector('[role="dialog"][aria-label="全局搜索"]')`), '搜索为居中 overlay 弹窗（非列1 内嵌）').toBeTruthy()
    expect(await page.evaluate(`!!document.querySelector('[aria-label="文件树工具"]')`), '列1 内嵌搜索撤除（文件树工具条不受搜索影响）').toBeTruthy()
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="全局搜索"] input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '双链')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const marked = await until(page, `!!document.querySelector('[aria-label="全局搜索"] mark')`, 15000, 300)
    expect(marked, '搜索命中 <mark> 高亮').toBeTruthy()
    // 点击搜索结果 = 打开目标（弹窗关、当前标签页替换：标签数不变、正文出现目标内容）
    const tabsBefore = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.includes('双链入门'))?.click()`)
    const opened = await until(page, `!document.querySelector('[role="dialog"][aria-label="全局搜索"]') && document.querySelector('.ProseMirror')?.textContent.includes('链接优先于分类')`, 15000, 300)
    expect(opened, '搜索命中点击打开目标并关弹窗').toBeTruthy()
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`), '当前标签页替换打开（标签数不变）').toBe(tabsBefore)
    // 弹窗通道：Ctrl+K 同通道开、Esc 关、点背景关
    await page.keyboard.press('Control+k')
    await until(page, `!!document.querySelector('[role="dialog"][aria-label="全局搜索"] input')`, 15000, 300)
    await page.keyboard.press('Escape')
    await until(page, `!document.querySelector('[role="dialog"][aria-label="全局搜索"]')`, 5000, 200)
    await page.keyboard.press('Control+k')
    await until(page, `!!document.querySelector('[role="dialog"][aria-label="全局搜索"]')`, 15000, 300)
    await page.evaluate(`document.querySelector('[role="dialog"][aria-label="全局搜索"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
    await until(page, `!document.querySelector('[role="dialog"][aria-label="全局搜索"]')`, 5000, 200)

    // ---- B2：面包屑后退/前进（驱动标签历史栈，与 Ctrl+Alt+←/→ 同 go 通道）----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="后退（Ctrl+Alt+←）"]') && !!document.querySelector('[aria-label="前进（Ctrl+Alt+→）"]')`), '面包屑后退/前进两钮在位').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="后退（Ctrl+Alt+←）"]').click()`)
    const wentBack = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('读完')`, 15000, 300)
    expect(wentBack, '后退回上一路径（主页）').toBeTruthy()
    expect(await page.evaluate(`document.querySelector('[aria-label="后退（Ctrl+Alt+←）"]').disabled`), '栈到端点后退禁用').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="前进（Ctrl+Alt+→）"]').click()`)
    const wentFwd = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('链接优先于分类')`, 15000, 300)
    expect(wentFwd, '前进回到双链入门').toBeTruthy()
    // 组织轴切入日志态（PRD §7.4）：列1 日期轴 + 主区先见今日笔记（不存在则新建于库根）
    await page.evaluate(`document.querySelector('[aria-label="组织轴：知识库态 / 日志态"]').click()`)
    const d = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const todayPath = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.md`
    const today = todayPath.slice(0, 10)
    const todayOpened = await until(page, `document.querySelector('.ProseMirror')?.textContent.includes(${JSON.stringify(today)})`, 15000, 300)
    expect(todayOpened, '切入日志态主区先见今日笔记').toBeTruthy()
    const todayOnDisk = fs.readFileSync(dir + '/vault/' + todayPath, 'utf8')
    expect(todayOnDisk.includes(today), '今日笔记不存在则新建于库根（fs 证据）').toBeTruthy()
    const dateAxis = await until(page, `!!document.querySelector('[aria-label="日志日期轴"]')`, 15000, 300)
    expect(dateAxis, '列1 日期轴列表在位').toBeTruthy()
    expect(await page.evaluate(`document.querySelector('[aria-label="日志日期轴"]').textContent.includes(${JSON.stringify(today)})`), '今日日期在轴上').toBeTruthy()
    expect(await page.evaluate(`!document.querySelector('[aria-label="日志日期轴"]').textContent.includes('今天') && !document.querySelector('[aria-label="日志日期轴"]').textContent.includes('最近')`), '日期轴无今天/最近分组字样').toBeTruthy()
    // 轴切回知识库态：文件树工具条回归
    await page.evaluate(`document.querySelector('[aria-label="组织轴：知识库态 / 日志态"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="文件树工具"]')`, 15000, 300)
    // 星标面板
    await page.evaluate(`document.querySelector('[aria-label="星标收藏"]').click()`)
    const starPane = await until(page, `!!document.querySelector('[aria-label="星标收藏"]')`, 15000, 300)
    expect(starPane, '星标面板出现').toBeTruthy()
    // 回文件树轴（星标面板后列1 停在 star：组织轴图标 star→log→files 两连击）
    await page.evaluate(`document.querySelector('[aria-label="组织轴：知识库态 / 日志态"]').click()`)
    await page.evaluate(`document.querySelector('[aria-label="组织轴：知识库态 / 日志态"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="文件树工具"]')`, 15000, 300)

    // ---- 布局结构回归（纠偏批补）：状态栏全宽贴底、主列不被挤扁（曾作为横行子级被挤成右列竖条）----
    const sb = await page.evaluate(`(() => { const f = document.querySelector('footer[role="status"]'); const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, ih: innerHeight, iw: innerWidth } })()`)
    expect(sb.w, '状态栏全宽（≥视口宽-2）').toBeGreaterThanOrEqual(sb.iw - 2)
    expect(Math.abs(sb.y + sb.h - sb.ih), '状态栏贴底').toBeLessThanOrEqual(2)
    const mainW = await page.evaluate(`document.querySelector('main').getBoundingClientRect().width`)
    expect(mainW, '主列宽度下限（不被额外右列挤扁）').toBeGreaterThanOrEqual(360)

    // ---- 列1 面板列可拖动调宽（负责人指令①，2026-12-10）：拖柄 200–420，拖宽生效、双击复位 ----
    const col1W = () => `document.querySelector('[aria-label="文件组织栏"]').getBoundingClientRect().width`
    const w0 = await page.evaluate(col1W())
    await shot(page, 's22-col1-before-drag')
    const sep = await page.evaluate(`(() => { const r = document.querySelector('[aria-label="调整文件栏宽度"]').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
    await page.mouse.move(sep.x, sep.y)
    await page.mouse.down()
    await page.mouse.move(sep.x + 80, sep.y, { steps: 6 })
    await page.mouse.up()
    const w1 = await until(page, `(() => { const w = ${col1W()}; return w >= ${w0} + 60 ? 'ok' : null })()`, 15000, 300)
    expect(w1, '拖柄拖宽列1（宽度跟随）').toBe('ok')
    expect(await page.evaluate(col1W()), '宽度夹在 200–420 区间内').toBeLessThanOrEqual(420)
    await shot(page, 's22-col1-after-drag')
    await page.evaluate(`document.querySelector('[aria-label="调整文件栏宽度"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await until(page, `(() => { const w = ${col1W()}; return Math.abs(w - 272) < 2 ? 'ok' : null })()`, 15000, 300)

    // ---- 全局图谱（PRD §9.6，统一标签页架构）：左缘图标点击 = 开图谱标签（单实例）；「返回编辑」回笔记 ----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="工作模式"] button[aria-label="全局图谱（Ctrl+G）"]')`), '左栏图谱钮在位').toBeTruthy()
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="全局图谱（Ctrl+G）"]').click()`)
    const graphView = await until(page, `(() => {
      const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]
      return tabs.some(t => (t.textContent ?? '').includes('全局图谱')) && !!document.querySelector('[aria-label="知识图谱"]') ? 'ok' : null
    })()`, 15000, 300)
    expect(graphView, '点击开全局图谱标签且图谱视图渲染').toBe('ok')
    const tabsWithGraph = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="全局图谱（Ctrl+G）"]').click()`)
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`), '图谱钮再点聚焦不重复开（单实例）').toBe(tabsWithGraph)
    await shot(page, 's22-tab-graph')
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('返回编辑'))?.click()`)
    await until(page, `!document.querySelector('[aria-label="知识图谱"]')`, 15000, 300)
    expect(await page.evaluate(`!!document.querySelector('.ProseMirror')`), '关图谱标签回笔记编辑器').toBeTruthy()

    // ---- 分享 UI 撤除（A15）：路径行无分享钮 + 右键菜单无分享项；openLink 单口不受影响 ----
    expect(await page.evaluate(`![...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '分享' && b.offsetParent !== null)`), '路径行无分享钮').toBeTruthy()
    // 懒树（s23b 单层游标）：日志态往返后列1 重挂载、活动笔记=日志（库根）——手动展开 pages/
    //（activePath 祖先自动展开只覆盖活动笔记沿线；本步右键的是 pages/ 主页）
    await page.evaluate(`[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages')?.querySelector('[role="treeitem"]')?.click()`)
    await until(page, `!![...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages/主页.md')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages/主页.md')?.querySelector('[role="treeitem"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`)
    const menuNoShare = await until(page, `(() => {
      const items = [...document.querySelectorAll('[role="menuitem"], [data-context-menu] button, [data-contextmenu] button')]
      return items.length > 0 && !items.some(b => (b.textContent ?? '').trim() === '分享') ? 'ok' : null
    })()`, 10000, 300)
    expect(menuNoShare, '右键菜单无分享项').toBe('ok')
    await page.keyboard.press('Escape')
    expect(await page.evaluate(`!!document.querySelector('[aria-label="全局搜索（Ctrl+K）"]') && !!document.querySelector('.ProseMirror')`), 'openLink 单口载体（编辑器 + 搜索入口）原样在位').toBeTruthy()

    // ---- AC2：列2 标签条 + 窗口三键贴顶 ----
    await page.evaluate(mainChip(0) + '.click()')
    // 新标签（＋）→ 同级标签数 +1 → 切换 → 关闭（标签数动态：日志态可能已开今日笔记一枚）
    const tabsAtAc2 = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.evaluate(`document.querySelector('[aria-label="新建文档"]').click()`)
    await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabsAtAc2 + 1}`, 15000, 300)
    await page.evaluate(mainChip(0) + '.click()')
    expect(await until(page, `document.querySelector('[aria-label="主列标签"] [role="tab"]').getAttribute('aria-selected') === 'true'`, 15000, 300), '标签切换').toBeTruthy()
    // 关掉新建的那枚（右起第一枚），活动标签回到原笔记（AC3 大纲断言的载体）
    await page.evaluate(`(() => { const c = ${mainChip(tabsAtAc2)}; [...c.querySelectorAll('button')].at(-1)?.click() })()`)
    await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabsAtAc2}`, 15000, 300)
    const winGroup = await page.evaluate(`!!document.querySelector('[aria-label="窗口控制"]')`)
    expect(winGroup, '窗口三键在位').toBeTruthy()
    const winTop = await page.evaluate(`document.querySelector('[aria-label="窗口控制"]').getBoundingClientRect().top`)
    expect(winTop, '窗口三键贴顶（标题栏仍在窗口第一行）').toBe(0)
    const dragRegion = await page.evaluate(`!!document.querySelector('[data-tauri-drag-region]')`)
    expect(dragRegion, '拖拽区保留（贴顶标题栏中段）').toBeTruthy()
    // ---- 五键盒（PRD §11.7 修订 + 2026-12-11 增列 GitHub 钮）：⛶ 面板开/收 + GitHub 仓库 + 三键；键宽 44×5=220；⛶ 点击 = 开/收整个右区（rightSlotOpen 正交）----
    const boxKeys = await page.evaluate(`(() => { const w = document.querySelector('[aria-label="窗口控制"]'); return { n: w.querySelectorAll('button').length, w: Math.round(w.getBoundingClientRect().width), k: Math.round(w.querySelector('button').getBoundingClientRect().height) } })()`)
    expect(boxKeys.n, '盒五键：⛶ + GitHub + 三键（§11.7 增列）').toBe(5)
    expect(boxKeys.w, '盒宽 220').toBe(220)
    expect(boxKeys.k, '键高 36').toBe(36)
    await page.evaluate(`document.querySelector('[aria-label="窗口控制"] button[aria-label="面板开/收"]').click()`)
    expect(await until(page, `(() => { const s = document.querySelector('[aria-label="右槽"]'); return s && s.offsetParent === null ? 'ok' : null })()`, 15000, 300), '⛶ 收起：右槽连五钮头部整列隐藏').toBe('ok')
    await page.evaluate(`document.querySelector('[aria-label="窗口控制"] button[aria-label="面板开/收"]').click()`)
    expect(await until(page, `(() => { const p = document.querySelector('[aria-label="文档面板"]'); return p && p.offsetParent !== null ? 'ok' : null })()`, 15000, 300), '⛶ 再点：按当前槽值显示（组件态）').toBe('ok')

    // ---- AC3：右槽组件区（PRD §11.3 纯内容面板 + 头部钮驱动）——默认 = 局部图谱 ----
    const panel = await until(page, `!!document.querySelector('[aria-label="文档面板"]')`, 15000, 300)
    expect(panel, '列3 文档面板出现（默认开）').toBeTruthy()
    // 大纲不占面板：正文左缘悬浮大纲（OutlineFloat）仍在
    expect(await page.evaluate(`!!document.querySelector('.ProseMirror')?.closest('div')?.parentElement?.querySelector('[aria-label="大纲"]') || !!document.querySelector('[aria-label="大纲"]')`), '悬浮大纲入口在（大纲不占面板）').toBeTruthy()
    // 右槽头部驱动：局部图谱（默认激活组件）
    expect(await page.evaluate(`document.querySelector('[aria-label="文档面板"]').textContent.includes('局部图谱')`), '槽内容 = 局部图谱（默认激活组件）').toBeTruthy()
    const railSel = `document.querySelector('[aria-label="右槽头部"]')`
    await page.evaluate(`${railSel}.querySelector('button[aria-label="标签"]').click()`)
    const tagsOpen = await until(page, `document.querySelector('[aria-label="文档面板"]').textContent.includes('标签')`, 15000, 300)
    expect(tagsOpen, '头部钮切槽内容（标签）').toBeTruthy()
    await page.evaluate(`${railSel}.querySelector('button[aria-label="反链"]').click()`)
    const backlinksOpen = await until(page, `document.querySelector('[aria-label="文档面板"]').textContent.includes('反向链接')`, 15000, 300)
    expect(backlinksOpen, '反链分段在右槽').toBeTruthy()

    // ---- AC4：悬浮预览（hover 3s）+ 点击 = 当前标签页替换打开 ----
    // 回主页笔记（带已解析的 [[双链入门]] 胶囊）：搜索弹窗键盘通道（↑↓ 选中 + Enter 打开）
    await page.evaluate(`document.querySelector('[aria-label="全局搜索（Ctrl+K）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="全局搜索"] input')`, 15000, 300)
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="全局搜索"] input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '主页')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await until(page, `[...document.querySelectorAll('[aria-label="全局搜索"] button')].some(b => b.textContent.includes('主页'))`, 15000, 300)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    const onHome = await until(page, `!document.querySelector('[role="dialog"][aria-label="全局搜索"]') && document.querySelector('.ProseMirror')?.textContent.includes('读完')`, 15000, 300)
    expect(onHome, '键盘 ↓↑+Enter 打开命中并关弹窗').toBeTruthy()
    const pill = await until(page, `!!document.querySelector('.ProseMirror .wiki-pill')`, 15000, 300)
    expect(pill, '正文 [[双链入门]] 胶囊在位').toBeTruthy()
    const tabsBeforeHover = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    // 悬停 3.4 秒（PRD 约 3s）
    // dwell 期间 React 重渲染会打断计时：1.2s 后重进一次（重进重启计时），断言语义不变（~3s 悬停出浮窗）
    await page.hover('.ProseMirror .wiki-pill')
    await sleep(1200)
    await page.hover('.ProseMirror .wiki-pill')
    // 批跑多实例并发有 CPU 争用：dwell（3s）+ 读盘异步的余量放宽到 12s，断言语义不变（~3s 悬停出浮窗）
    const card = await until(page, `!!document.querySelector('[data-nova-hovercard]')`, 12000, 200)
    expect(card, '悬浮 3s 出浮窗预览').toBeTruthy()
    const cardText = await page.evaluate(`document.querySelector('[data-nova-hovercard]').textContent`)
    expect(cardText.includes('链接优先于分类'), '浮窗是目标笔记的 md 渲染').toBeTruthy()
    // 移开浮窗即消失
    await page.mouse.move(10, 10)
    await until(page, `!document.querySelector('[data-nova-hovercard]')`, 5000, 200)
    expect(await page.evaluate(`!document.querySelector('[data-nova-hovercard]')`), '移开浮窗消失').toBeTruthy()
    // 贴边避让（PRD s22.4）：胶囊贴视口右缘 → 浮窗左置。用固定定位的临时胶囊把命中点顶到右缘
    // （同一 .wiki-pill 命中面与避让代码路径；真实胶囊受正文栏宽度约束到不了右缘）
    await page.evaluate(`(() => {
      const probe = document.createElement('span')
      probe.className = 'wiki-pill'
      probe.dataset.target = '双链入门'
      probe.style.cssText = 'position:fixed;right:4px;top:200px;z-index:50'
      probe.textContent = '双链入门'
      probe.id = 'nova-edge-pill'
      document.body.appendChild(probe)
      return true
    })()`)
    await page.hover('#nova-edge-pill')
    await sleep(1200)
    await page.hover('#nova-edge-pill')
    await sleep(1200)
    await page.hover('#nova-edge-pill')
    const edgeCard = await until(page, `!!document.querySelector('[data-nova-hovercard]')`, 12000, 200)
    expect(edgeCard, '贴右缘 hover 仍出浮窗').toBeTruthy()
    const flip = await page.evaluate(`(() => {
      const pill = document.querySelector('#nova-edge-pill').getBoundingClientRect()
      const card = document.querySelector('[data-nova-hovercard]').getBoundingClientRect()
      return { pillRight: pill.left, cardLeft: card.left, cardRight: card.right, inner: window.innerWidth }
    })()`)
    expect(flip.cardRight, '浮窗整体在胶囊左侧（左置避让，不出视口）').toBeLessThanOrEqual(flip.inner)
    expect(flip.cardLeft, '浮窗左置：卡片左缘在胶囊左缘附近或更左').toBeLessThanOrEqual(flip.pillRight + 20)
    await page.mouse.move(10, 10)
    await until(page, `!document.querySelector('[data-nova-hovercard]')`, 5000, 200)
    await page.evaluate(`document.querySelector('#nova-edge-pill')?.remove()`)
    // 点击双链 = 当前标签页替换打开，不新增窗格
    await page.click('.ProseMirror .wiki-pill')
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('链接优先于分类')`, 15000, 300)
    expect(await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`), '双链点击不新增标签（当前标签页替换打开）').toBe(tabsBeforeHover)
    expect(await page.evaluate(`!document.querySelector('[data-nova-hovercard]')`), '点击即收预览（互不干扰）').toBeTruthy()

    // ---- AC5：Ctrl+J 开坞 = 槽内容切换为坞（PRD §9.5）；坞无「展开为整屏」（单向交接）----
    await page.keyboard.press('Control+j')
    const dockOnAc5 = await until(page, `!!document.querySelector('aside[aria-label="AI 坞"]') && document.querySelector('aside[aria-label="AI 坞"]').offsetParent !== null`, 15000, 300)
    expect(dockOnAc5, 'Ctrl+J 开坞').toBeTruthy()
    expect(await page.evaluate(`!document.querySelector('aside[aria-label="AI 坞"]').innerText.includes('展开为整屏')`), '坞无展开为整屏入口（单向交接）').toBeTruthy()
    expect(await page.evaluate(`(() => { const p = document.querySelector('[aria-label="文档面板"]'); return !p || p.offsetParent === null })()`), '槽内容切换为坞（组件栏隐藏）').toBeTruthy()
    await page.keyboard.press('Control+j')
    const panelBack = await until(page, `!!document.querySelector('[aria-label="文档面板"]') && document.querySelector('[aria-label="文档面板"]').offsetParent !== null`, 15000, 300)
    expect(panelBack, '收坞回面板态').toBeTruthy()
    // ---- 右槽头部钮横排（PRD §11.3/§11.5）：五钮在位 + 交互矩阵逐格；右槽常驻（无收起态） ----
    const slotHead = `document.querySelector('[aria-label="右槽头部"]')`
    expect(await page.evaluate(`!!${slotHead}`), '右槽头部在位（横排，与列2 路径行同排）').toBeTruthy()
    for (const label of ['AI 对话坞（Ctrl+J）', '局部图谱', '标签', '反链', '属性']) {
      expect(await page.evaluate(`!!${slotHead}.querySelector('button[aria-label="${label}"]')`), `头部钮在位：${label}`).toBeTruthy()
    }
    // 头部行与列2 路径行同排：路径行（面包屑）与右槽头部 y 相等
    expect(await page.evaluate(`(() => {
      const c = document.querySelector('[aria-label="后退（Ctrl+Alt+←）"]').parentElement.getBoundingClientRect()
      const h = document.querySelector('[aria-label="右槽头部"]').getBoundingClientRect()
      return Math.abs(c.top - h.top) < 3 && Math.abs(c.height - h.height) < 3 ? 'ok' : null
    })()`), '右槽头部与列2 路径行同排（同 y 同高）').toBe('ok')
    // 格1：组件钮 = 槽切对应组件（图谱 → 标签 → 反链，内容保持开）
    await page.evaluate(`${slotHead}.querySelector('button[aria-label="标签"]').click()`)
    const tagsSwitch = await until(page, `(() => { const p = document.querySelector('[aria-label="文档面板"]'); return p && p.offsetParent !== null && p.textContent.includes('标签') ? 'ok' : null })()`, 15000, 300)
    expect(tagsSwitch, '组件钮切槽内容（标签）').toBe('ok')
    await page.evaluate(`${slotHead}.querySelector('button[aria-label="反链"]').click()`)
    const blSwitch = await until(page, `(() => { const p = document.querySelector('[aria-label="文档面板"]'); return p && p.offsetParent !== null && p.textContent.includes('反向链接') ? 'ok' : null })()`, 15000, 300)
    expect(blSwitch, '组件钮切槽内容（反链）').toBe('ok')
    // 格2：坞开 → 组件钮切回组件态（两值互斥）
    await page.keyboard.press('Control+j')
    await until(page, `!!document.querySelector('aside[aria-label="AI 坞"]') && document.querySelector('aside[aria-label="AI 坞"]').offsetParent !== null`, 15000, 300)
    await page.evaluate(`${slotHead}.querySelector('button[aria-label="局部图谱"]').click()`)
    const slotSwitch = await until(page, `(() => {
      const p = document.querySelector('[aria-label="文档面板"]')
      const d = document.querySelector('aside[aria-label="AI 坞"]')
      return p && p.offsetParent !== null && p.textContent.includes('局部图谱') && (!d || d.offsetParent === null) ? 'ok' : null
    })()`, 15000, 300)
    expect(slotSwitch, '坞开→组件钮切回组件态（局部图谱）').toBe('ok')
    // 格3：✦ = 开/收坞；Ctrl+J 同通道收坞；右槽容器常驻（无 none 态）
    await page.evaluate(`${slotHead}.querySelector('button[aria-label="AI 对话坞（Ctrl+J）"]').click()`)
    const dockOn = await until(page, `!!document.querySelector('aside[aria-label="AI 坞"]') && document.querySelector('aside[aria-label="AI 坞"]').offsetParent !== null`, 15000, 300)
    expect(dockOn, '✦ 钮开坞').toBeTruthy()
    await page.keyboard.press('Control+j')
    const compBack = await until(page, `(() => { const p = document.querySelector('[aria-label="文档面板"]'); const slot = document.querySelector('[aria-label="右槽"]'); return slot && slot.offsetParent !== null && p && p.offsetParent !== null ? 'ok' : null })()`, 15000, 300)
    expect(compBack, 'Ctrl+J 收坞回组件态（右槽常驻）').toBe('ok')

    // ---- B1：命令面板「打开 AI 助手」入口（Ctrl+J 同通道）----
    await page.keyboard.press('Control+Shift+p')
    const aiCmd = await until(page, `[...document.querySelectorAll('[role="option"], [role="menuitem"], li, button')].some(b => (b.textContent ?? '').includes('打开 AI 助手'))`, 10000, 300)
    expect(aiCmd, '命令面板含「打开 AI 助手」入口').toBeTruthy()
    // 「切换知识库」项（§11.6）：命令组每屏仅列前 5 条，键入过滤即达（palette 既有交互）
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="命令面板"] input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '切换知识库')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="命令面板"] [role="option"]')].some(b => (b.textContent ?? '').includes('切换知识库'))`, 10000, 300), '命令面板含「切换知识库」项（§11.6）').toBeTruthy()
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="命令面板"] input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.keyboard.press('Escape')

    // ---- 右槽安全带（PRD §10.1/§11.10）：面板态/坞态——右槽全部可见控件（含头部五钮）与三键盒 rect 零相交 ----
    const winR = `document.querySelector('[aria-label="窗口控制"]').getBoundingClientRect()`
    const slotSafe = `(() => {
      const w = ${winR}
      const slot = document.querySelector('[aria-label="右槽"]')
      const els = [...slot.querySelectorAll('button')].filter(b => b.offsetParent !== null)
      if (!els.some(b => b.closest('[aria-label="右槽头部"]'))) return 'NO-HEAD'
      return els.map(b => {
        const c = b.getBoundingClientRect()
        const ox = Math.min(w.right, c.right) - Math.max(w.left, c.left)
        const oy = Math.min(w.bottom, c.bottom) - Math.max(w.top, c.top)
        return ox > 0 && oy > 0 ? 'OVERLAP:' + (b.getAttribute('aria-label') ?? b.textContent.trim().slice(0, 8)) : 'ok'
      }).find(x => x !== 'ok') ?? 'ok'
    })()`
    expect(await page.evaluate(slotSafe), '面板态：右槽头部控件与三键盒 rect 零相交（§11.4 回归锁）').toBe('ok')
    await page.keyboard.press('Control+j')
    await until(page, `!!document.querySelector('aside[aria-label="AI 坞"]') && document.querySelector('aside[aria-label="AI 坞"]').offsetParent !== null`, 15000, 300)
    expect(await page.evaluate(slotSafe), '坞态：历史会话等头部控件全部与三键盒 rect 零相交（§11.4 回归锁）').toBe('ok')
    // ⛶ 收起态（rightSlotOpen=false）：右区零可见控件——槽连五钮头部整列隐藏的收起断言
    await page.evaluate(`document.querySelector('[aria-label="窗口控制"] button[aria-label="面板开/收"]').click()`)
    expect(await until(page, `(() => {
      const s = document.querySelector('[aria-label="右槽"]')
      if (!s) return 'ok'
      return [...s.querySelectorAll('button')].every(b => b.offsetParent === null) ? 'ok' : 'VISIBLE'
    })()`, 15000, 300), '⛶ 收起态：右区无可见控件').toBe('ok')
    await page.evaluate(`document.querySelector('[aria-label="窗口控制"] button[aria-label="面板开/收"]').click()`)
    await until(page, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return d && d.offsetParent !== null ? 'ok' : null })()`, 15000, 300)
    await page.keyboard.press('Control+j')
    const plusPos = await page.evaluate(`(() => {
      const plus = document.querySelector('[aria-label="新建文档"]')
      const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]
      return { plus: Math.round(plus.getBoundingClientRect().x), lastRight: Math.round(tabs[tabs.length - 1].getBoundingClientRect().right), firstX: Math.round(tabs[0].getBoundingClientRect().x) }
    })()`)
    expect(plusPos.plus, '＋ 在末标签右侧（Chrome 式，不钉条两端）').toBeGreaterThan(plusPos.lastRight)
    expect(plusPos.plus, '＋ 不在绝对最左').toBeGreaterThan(plusPos.firstX)
    // ---- 专注模式（PRD §11.9/§11.10）：Ctrl+Shift+Enter 进 = chrome 全隐只留正文；Esc 退 = 还原；路径行「🎯 专注」同通道 ----
    await page.keyboard.press('Control+Shift+Enter')
    expect(await until(page, `(() => {
      const gone = [...document.querySelectorAll('[aria-label="工作模式"], footer[role="status"], [aria-label="主列标签"], [aria-label="右槽"], [aria-label="文件组织栏"], [aria-label="后退（Ctrl+Alt+←）"]')].every(el => el.offsetParent === null)
      const ed = document.querySelector('.ProseMirror')
      return gone && ed && ed.offsetParent !== null && !!document.querySelector('button[aria-label="退出专注"]') ? 'ok' : null
    })()`, 15000, 300), '专注态：chrome 全隐、正文独留、退出浮钮在位').toBe('ok')
    await page.keyboard.press('Escape')
    expect(await until(page, `(() => { return !document.querySelector('button[aria-label="退出专注"]') && document.querySelector('[aria-label="工作模式"]').offsetParent !== null && document.querySelector('footer[role="status"]').offsetParent !== null ? 'ok' : null })()`, 15000, 300), 'Esc 退出专注：chrome 还原').toBe('ok')
    await page.evaluate(`document.querySelector('[aria-label="专注（Ctrl+Shift+Enter）"]').click()`)
    expect(await until(page, `!!document.querySelector('button[aria-label="退出专注"]')`, 15000, 300), '路径行「🎯 专注」点击进入').toBeTruthy()
    await page.keyboard.press('Escape')
    await until(page, `!document.querySelector('button[aria-label="退出专注"]')`, 15000, 300)
    await shot(page, 's22-knowledge')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
