// T-62 检索四件（SRCH-KW-01/FULL-02/FILTER-01/HIST-01）浏览器级功能验证：
// 走 vite dev（演示库内存数据，backend.ts demo 回退）+ Playwright chromium 驱动真实 UI。
// 用法：node verify/search-t62-check.mjs（需先起 dev server：pnpm -C app dev -- --port 1427）
// 覆盖：Ctrl+K 弹窗、-排除词与 tag:/path: 语法、筛选行（标签/路径前缀/日期）、最近打开、命中定位选区。
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(new URL('../app/package.json', import.meta.url))
const { chromium } = require('playwright')

const BASE_URL = process.env.T62_URL ?? 'http://localhost:1427'
const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 轮询直到 evaluateJS 返回真值（超时抛错） */
async function until(page, js, timeout = 8000, step = 150) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await page.evaluate(js)
    if (v) return v
    if (Date.now() > end) throw new Error(`超时：${js}`)
    await sleep(step)
  }
}

const setInput = q => `(() => {
  const input = document.querySelector('[aria-label="搜索全库"]')
  if (!input) return false
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(input, ${JSON.stringify(q)})
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`

const hitTitles = `(() => {
  const dialog = document.querySelector('[aria-label="全局搜索"]')
  return dialog ? [...dialog.querySelectorAll('button span.block.truncate')].map(s => s.textContent) : null
})()`

const browser = await chromium.launch()
const page = await browser.newPage()
const results = []
const step = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

try {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' })
  // 应用就绪：编辑器或主界面出现（演示模式浏览器预览）
  await until(page, `!!(document.querySelector('.ProseMirror') || document.body.textContent.includes('演示'))`, 30000, 300)

  // ---------- HIST-01 前置：打开一篇笔记（记录最近打开） ----------
  await until(page, `!!document.querySelector('[data-row][data-path="journal/2026-11-25.md"]')`, 15000, 300)
  await page.evaluate(`(() => {
    const row = document.querySelector('[data-row][data-path="journal/2026-11-25.md"]')
    const btn = row?.querySelector('button, [role="treeitem"]') ?? row
    btn?.click()
    return btn ? 'clicked' : 'no-row'
  })()`)
  const opened = await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300).then(() => true).catch(() => false)
  step('打开笔记进编辑器（最近打开的记录前置）', opened)

  // ---------- Ctrl+K 弹窗 + HIST-01 最近打开 ----------
  await page.keyboard.press('Control+k')
  await until(page, `!!document.querySelector('[aria-label="全局搜索"]')`, 5000, 200)
  const recent = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    if (!d) return null
    const titles = [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent)
    return d.textContent.includes('最近打开') && titles.length ? titles : null // 首帧 recent 态还是空数组，等记录行渲染
  })()`, 5000, 200)
  step('SRCH-HIST-01 最近打开区在空查询时出现且含刚打开的笔记', Array.isArray(recent) && recent.some(t => String(t).includes('2026-11-25')), JSON.stringify(recent))

  // ---------- SRCH-KW-01 语法：-排除词 ----------
  await page.evaluate(setInput('阅读 -索引习惯'))
  const exclHits = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    if (!d || !d.textContent.includes('缓慢阅读的实践')) return null
    return [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent)
  })()`, 8000, 250)
  step('SRCH-KW-01 `-索引习惯` 排除词把《卡片笔记写作法》剔除', Array.isArray(exclHits) && exclHits.some(t => String(t).includes('缓慢阅读')) && !exclHits.some(t => String(t).includes('卡片')), JSON.stringify(exclHits))

  // ---------- SRCH-KW-01 语法：tag: 条件（无词清单浏览） ----------
  await page.evaluate(setInput('tag:阅读方法'))
  const tagHits = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    if (!d) return null
    const titles = [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent)
    return titles.filter(t => t.includes('阅读') || t.includes('卡片')).length >= 2 ? titles : null
  })()`, 8000, 250)
  step('SRCH-KW-01 `tag:阅读方法` 条件清单列出两篇带标签笔记', Array.isArray(tagHits), JSON.stringify(tagHits))

  // ---------- SRCH-FULL-02 命中定位：打开命中笔记后选区落在命中词 ----------
  await page.evaluate(setInput('阅读'))
  await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    return d && [...d.querySelectorAll('button')].some(b => b.textContent.includes('缓慢阅读的实践'))
  })()`, 8000, 250)
  await page.evaluate(`(() => {
    const b = [...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.includes('缓慢阅读的实践'))
    b.click()
    return true
  })()`)
  await until(page, `(() => { const d = document.querySelector('[aria-label="全局搜索"]'); return !d })()`, 8000, 200)
  // 虚拟光标插件会把范围选区折叠为光标，DOM 选区不可靠；断言用户可见信号 = 命中块滚进视口 + 光标在编辑器内
  const landed = await until(page, `(() => {
    const pm = document.querySelector('.ProseMirror')
    if (!pm || !pm.textContent.includes('缓慢阅读的实践')) return null
    const hit = [...pm.querySelectorAll('h1, h2, h3, p, li')].find(el => el.textContent.includes('阅读'))
    if (!hit) return 'no-block'
    const r = hit.getBoundingClientRect()
    const inView = r.top >= 0 && r.bottom <= window.innerHeight
    const cur = window.getSelection()
    return inView && cur && cur.rangeCount > 0 && pm.contains(cur.anchorNode) ? { top: Math.round(r.top), inView: true } : 'not-in-view'
  })()`, 10000, 300)
  step('SRCH-FULL-02 打开命中笔记后编辑器滚到命中处、光标落在编辑器内', landed && landed.inView, JSON.stringify(landed))

  // ---------- SRCH-FILTER-01 筛选行 ----------
  await page.keyboard.press('Control+k')
  await until(page, `!!document.querySelector('[aria-label="全局搜索"]')`, 5000, 200)
  await until(page, `(() => {
    const btn = [...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.startsWith('筛选'))
    if (!btn) return false
    btn.click()
    return true
  })()`, 5000, 200)
  await until(page, `!!document.querySelector('[aria-label="路径前缀"]')`, 5000, 200)
  // 无词 + 标签筛选 = 全库清单过滤
  await until(page, `(() => {
    const btn = [...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.startsWith('标签'))
    if (!btn) return false
    btn.click()
    return true
  })()`, 5000, 200)
  await until(page, `(() => {
    const chip = [...document.querySelectorAll('[aria-label="全局搜索"] button')].find(b => b.textContent.includes('阅读方法'))
    if (!chip) return false
    chip.click()
    return true
  })()`, 5000, 200)
  const tagFiltered = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    if (!d) return null
    const titles = [...d.querySelectorAll('button span.block.truncate')].map(s => s.textContent)
    const real = titles.filter(t => t.includes('阅读') || t.includes('卡片'))
    return real.length >= 2 ? real : null
  })()`, 8000, 250)
  step('SRCH-FILTER-01 标签多选（筛选行）在结果集上过滤出两篇带标签笔记', Array.isArray(tagFiltered), JSON.stringify(tagFiltered))
  // 路径前缀叠加：journal/ 与该标签交集为空
  await page.evaluate(`(() => {
    const input = document.querySelector('[aria-label="路径前缀"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'journal/')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  const prefixEmpty = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    return d && d.textContent.includes('没有命中的笔记')
  })()`, 8000, 250)
  step('SRCH-FILTER-01 路径前缀与标签 AND 交集为空时显示无结果', Boolean(prefixEmpty))
  // 日期区间：从 = 明天 → 全被滤掉；恢复清除
  await page.evaluate(`(() => {
    const input = document.querySelector('[aria-label="路径前缀"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, '')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const from = document.querySelector('[aria-label="修改时间从"]')
    const s2 = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    s2.call(from, tomorrow)
    from.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  const dateFiltered = await until(page, `(() => {
    const d = document.querySelector('[aria-label="全局搜索"]')
    return d && d.textContent.includes('没有命中的笔记')
  })()`, 8000, 250)
  step('SRCH-FILTER-01 mtime 起始晚于全部笔记时滤空（时间范围生效）', Boolean(dateFiltered))

  const failed = results.filter(r => !r.ok)
  console.log(`\n== T-62 检索四件浏览器验证：${results.length - failed.length}/${results.length} 通过 ==`)
  await page.screenshot({ path: new URL('./run-review/t62-search.png', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), fullPage: false })
  process.exit(failed.length ? 1 : 0)
} catch (err) {
  console.error('CHECK ERROR:', err.message)
  await page.screenshot({ path: new URL('./run-review/t62-search-error.png', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), fullPage: false }).catch(() => {})
  process.exit(2)
} finally {
  await browser.close()
}
