// 探针：划线胶囊三件优化取证（AI 钮换稿去绿 / 颜色合并 popover / 拖柄拖动）。
// CAPSULE_PHASE=before 取旧貌基线（绿色 AI 钮 + 双色钮 + 「+」号），after 取新貌与交互证据。
// 拖动走 BlockService 合成链（mousedown→dragstart→dragover→drop），与 verify/block-drag-check.mjs 同一命中方式；
// 拖动中一帧截 dropCursor 落点指示。
// 运行：cd app && CAPSULE_PHASE=before node node_modules/playwright/cli.js test --config ../verify/e2e/playwright.config.ts probe-capsule-drag
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, shot } from '../e2e/helpers'

const PORT = 9426
const AFTER = process.env.CAPSULE_PHASE === 'after'

test('probe 划线胶囊三件', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, userdata, dir } = stage('probe-capsule-drag')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(
    `${VAULT}/pages/胶囊验收.md`,
    '# 胶囊验收\n\nALPHA 段落，第一段。\n\nBETA 段落，第二段。\n\nGAMMA 段落，第三段。\n',
  )
  writeHomeConfig(home, VAULT)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`document.querySelector('[data-row][data-path="pages/胶囊验收.md"] [role="treeitem"]').click()`)
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('GAMMA')`, 15000, 300)
    await sleep(800)

    // ---- 划线胶囊：双击词选中 → 工具条出现 ----
    const alpha = await until(page, `(() => {
      const p = [...document.querySelectorAll('.ProseMirror p')].find(el => el.textContent.includes('ALPHA'))
      if (!p) return null
      const r = p.getBoundingClientRect()
      return JSON.stringify({ x: r.left + 30, y: r.top + r.height / 2 })
    })()`, 10000, 300)
    expect(alpha, 'ALPHA 段落存在').toBeTruthy()
    const pos = JSON.parse(String(alpha))
    await page.mouse.click(pos.x, pos.y)
    await page.mouse.dblclick(pos.x, pos.y)
    await until(page, `!!document.querySelector('.milkdown-toolbar[data-show="true"]')`, 10000, 300)
    await sleep(500)
    const items = await page.evaluate(`[...document.querySelectorAll('.milkdown-toolbar [data-toolbar-item]')].map(b => b.dataset.toolbarItem).join(',')`)
    console.log('CAPSULE_ITEMS:', items)
    if (AFTER) {
      expect(items, '扩写按钮已删除').not.toContain('nova-expand')
      expect(items, '合并色钮在位').toContain('nova-palette')
      expect(items, '旧文字颜色钮已收编').not.toContain('nova-color')
      expect(items, '旧高亮钮已收编').not.toContain('nova-highlight')
      expect(items, 'AI 三钮在位').toContain('nova-summarize')
      expect(items).toContain('nova-rewrite')
      expect(items).toContain('nova-custom')
    } else {
      expect(items, '基线：双色钮与扩写钮在位').toContain('nova-expand')
      expect(items).toContain('nova-color')
      expect(items).toContain('nova-highlight')
    }
    await shot(page, `capsule-${AFTER ? 'after' : 'before'}`)

    // ---- after：合并 popover 展开 + 点外收起 ----
    if (AFTER) {
      await page.locator('[data-toolbar-item="nova-palette"]').click()
      await until(page, `!!document.querySelector('[role="dialog"][aria-label="文字颜色与高亮"]')`, 5000, 200)
      const swatches = await page.evaluate(`document.querySelectorAll('[role="dialog"][aria-label="文字颜色与高亮"] button').length`)
      expect(swatches, '两行色板 = 8 文字色 + 6 高亮色').toBe(14)
      await sleep(300)
      await shot(page, 'palette-open')
      await page.mouse.click(pos.x + 200, pos.y + 120)
      await sleep(400)
      const gone = await page.evaluate(`!document.querySelector('[role="dialog"][aria-label="文字颜色与高亮"]')`)
      expect(gone, '点外部收起').toBeTruthy()
    }

    // ---- 拖柄：收起选区 → 悬停 BETA → 拖到 GAMMA 前 ----
    await page.evaluate(`(() => { const p = document.querySelector('.ProseMirror'); p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.getSelection()?.removeAllRanges(); return true })()`)
    await sleep(400)
    const beta = await until(page, `(() => {
      const p = [...document.querySelectorAll('.ProseMirror p')].find(el => el.textContent.includes('BETA'))
      if (!p) return null
      const r = p.getBoundingClientRect()
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    })()`, 10000, 300)
    const bp = JSON.parse(String(beta))
    // 鼠标移到 BETA 中心唤出拖柄（BlockService mousemove 节流 200ms）
    await page.mouse.move(bp.x, bp.y)
    await page.mouse.move(bp.x + 1, bp.y)
    await until(page, `!!document.querySelector('.milkdown-block-handle[data-show="true"]')`, 10000, 400)
    await sleep(600)
    const ops = await page.evaluate(`[...document.querySelectorAll('.milkdown-block-handle .operation-item')].filter(el => getComputedStyle(el).display !== 'none').length`)
    console.log('HANDLE_OPS:', ops)
    if (AFTER) expect(ops, '「+」号已移除，仅余拖柄').toBe(1)
    else expect(ops, '基线：+ 号与拖柄都在').toBe(2)

    const grip = await until(page, `(() => {
      const h = document.querySelector('.milkdown-block-handle[data-show="true"]')
      const g = h?.querySelector('.operation-item:last-child')
      if (!g) return null
      const r = g.getBoundingClientRect()
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, draggable: h.draggable })
    })()`, 5000, 200)
    expect(grip, '拖柄元素在位').toBeTruthy()
    const gp = JSON.parse(String(grip))
    expect(gp.draggable, '拖柄 draggable=true（BlockService provider #init）').toBe(true)

    const gamma = await page.evaluate(`(() => {
      const p = [...document.querySelectorAll('.ProseMirror p')].find(el => el.textContent.includes('GAMMA'))
      const r = p.getBoundingClientRect()
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    })()`)
    const gpos = JSON.parse(String(gamma))

    // 合成拖动链：mousedown 建块选区 → dragstart（BlockService 置 view.dragging）→
    // dragover 让 dropCursor 画出落点 → 截「拖动中」→ drop 走 PM 原生 handleDrop 完成搬移
    await page.evaluate(`(() => {
      const h = document.querySelector('.milkdown-block-handle[data-show="true"]')
      const grip = h.querySelector('.operation-item:last-child')
      const gr = grip.getBoundingClientRect()
      grip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: gr.left + gr.width / 2, clientY: gr.top + gr.height / 2, button: 0 }))
      return true
    })()`)
    await sleep(200)
    await page.evaluate(`(() => {
      const h = document.querySelector('.milkdown-block-handle[data-show="true"]')
      h.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: new DataTransfer() }))
      return document.querySelector('.ProseMirror').dataset.dragging ?? ''
    })()`)
    await sleep(300)
    const draggingFlag = await page.evaluate(`document.querySelector('.ProseMirror').dataset.dragging ?? ''`)
    expect(draggingFlag, 'BlockService 已接管 dragstart（view.dragging 置位）').toBe('true')
    // 拖动中：dragover 途经中点 → dropCursor 显示落点
    await page.evaluate(`(() => {
      const view = document.querySelector('.ProseMirror')
      view.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer(), clientX: (${gpos.x} + ${bp.x}) / 2, clientY: (${gpos.y} + ${bp.y}) / 2 }))
      return true
    })()`)
    await sleep(350)
    await page.evaluate(`(() => {
      const view = document.querySelector('.ProseMirror')
      view.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer(), clientX: ${gpos.x}, clientY: ${gpos.y} }))
      return true
    })()`)
    await sleep(350)
    await shot(page, `drag-in-progress${AFTER ? '' : '-before'}`)
    await page.evaluate(`(() => {
      const view = document.querySelector('.ProseMirror')
      view.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer(), clientX: ${gpos.x}, clientY: ${gpos.y} }))
      document.querySelector('.milkdown-block-handle[data-show="true"]')?.dispatchEvent(new DragEvent('dragend', { bubbles: true }))
      return true
    })()`)
    await sleep(600)
    const order = await page.evaluate(`[...document.querySelectorAll('.ProseMirror p')].map(p => (p.textContent.match(/ALPHA|BETA|GAMMA/) ?? ['?'])[0]).join(',')`)
    console.log('ORDER_AFTER_DROP:', order)
    expect(order, 'BETA 已拖到 GAMMA 处（顺序改变）').not.toBe('ALPHA,BETA,GAMMA')

    // 落盘：Ctrl+S 后磁盘上的顺序一致
    await page.evaluate(`document.querySelector('.ProseMirror').blur()`)
    await page.keyboard.press('Control+s')
    let md = ''
    for (let t = 0; t < 15000; t += 500) {
      md = fs.readFileSync(`${VAULT}/pages/胶囊验收.md`, 'utf8')
      if (!md.includes('ALPHA 段落，第一段。\n\nBETA')) break
      await sleep(500)
    }
    const mdOrder = md.split('\n').filter(l => /ALPHA|BETA|GAMMA/.test(l)).map(l => l.slice(0, 4)).join(',')
    console.log('MD_ON_DISK:', mdOrder)
    expect(md, '落盘顺序已随拖动改变').not.toMatch(/ALPHA[^\n]*\n\nBETA[^\n]*\n\nGAMMA/)
  } finally {
    await stopAll()
  }
})
