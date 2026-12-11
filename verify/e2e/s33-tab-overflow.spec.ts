// 场景三十三（统一标签页架构溢出修复，2026-12-10 缺陷：标签过多把右上角窗口三键挤出视口）：
// 开 15+ 标签 → 三键（最小化/最大化/关闭）boundingBox 恒在视口内且命中测试可点（不真点击窗口键）；
// 标签收缩到 min-width 后条内横滚（滚轮）可达；逐个关标签至 1，全程每个标签可真点击激活。
import fs from 'node:fs'
import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep, attachOnFailure, shot } from './helpers'

const PORT = 9450

/** 主列标签条内所有窗口键的视口内 + 命中测试结果（不触发点击，只验可点性） */
const chromeHit = `(() => {
  const win = ['最小化', '最大化', '还原'].map(l => \`button[aria-label="\${l}"]\`).join(',')
  const btns = [...document.querySelectorAll('[aria-label="窗口控制"] button')]
    .filter(b => b.matches(win) || b.getAttribute('aria-label') === '关闭')
  return btns.map(b => {
    const r = b.getBoundingClientRect()
    const inVp = r.top >= 0 && r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight && r.width > 0
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { label: b.getAttribute('aria-label'), inVp, clickable: !!hit && (hit === b || b.contains(hit)) }
  })
})()`

const TABS = '[aria-label="主列标签"] [role="tab"]'
const tabCount = (page: Page) => page.evaluate(`document.querySelectorAll('${TABS}').length`)
const chromeAllOk = (page: Page) =>
  page.evaluate(chromeHit).then((rows: { label: string; inVp: boolean; clickable: boolean }[]) => {
    expect(rows.length, '三键都在（最小化/最大化/关闭）').toBe(3)
    for (const r of rows) expect(`${r.label} inVp=${r.inVp} clickable=${r.clickable}`, `窗口键 ${r.label} 视口内且可点`).toEqual(`${r.label} inVp=true clickable=true`)
  })

test('s33 标签溢出：15+ 标签三键恒在可点、条内滚轮横滚、逐个关闭全程可激活', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s33')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n标签溢出回归基线。\n')
  writeHomeConfig(home, VAULT)
  await sleep(300)
  const app = await launchApp(PORT, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    expect(await tabCount(page), '启动默认 1 个标签').toBe(1)

    // ---- 开 15 个新标签（无标题，全程不输入 → 无脏态，关闭无保存门） ----
    for (let i = 2; i <= 16; i++) {
      await page.evaluate(`document.querySelector('[aria-label="新建文档"]')?.click()`)
      expect(await until(page, `document.querySelectorAll('${TABS}').length === ${i} ? ${i} : null`, 15000, 200), `第 ${i} 个标签开出来`).toBe(i)
    }
    expect(await tabCount(page)).toBe(16)

    // ---- 门禁 1：15+ 标签挤压下三键 boundingBox 在视口内且命中测试可点（不真点击） ----
    await chromeAllOk(page)
    // ---- 门禁 2：收缩到 min-width 后仍溢出 → 条内滚动存在，滚轮横滚可达右侧标签 ----
    const overflowing = await page.evaluate(`(() => { const l = document.querySelector('[aria-label="主列标签"]'); return l.scrollWidth > l.clientWidth })()`)
    expect(overflowing, '16 标签时条内确实溢出（用例有效性）').toBeTruthy()
    const mid = await page.evaluate(`(() => { const r = document.querySelector('[aria-label="主列标签"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    const sl = `document.querySelector('[aria-label="主列标签"]').scrollLeft`
    const before = await page.evaluate(sl) // 活动标签自动滚到最右 → 起点近最大值，直接验双向
    await page.mouse.move(mid.x, mid.y)
    await page.mouse.wheel(0, -600)
    await expect.poll(() => page.evaluate(sl), { timeout: 5000 }).toBeLessThan(before - 100) // 滚轮向下 = 条内左滚
    await page.mouse.wheel(0, 600)
    await expect.poll(() => page.evaluate(sl), { timeout: 5000 }).toBeGreaterThan(before - 150) // 滚轮向上 = 条内右滚（回到近起点）
    await sleep(800) // 滚动落定再截图
    await shot(page, 's33-tab-overflow-16tabs')

    // ---- 门禁 3：16 个标签逐个真点击激活（Playwright 真实鼠标：溢出在外自动滚入再点） ----
    for (let i = 0; i < 16; i++) {
      await page.locator(TABS).nth(i).click()
      const on = await page.evaluate(`document.querySelectorAll('${TABS}')[${i}].getAttribute('aria-selected')`)
      expect(on, `标签 ${i + 1} 真点击激活`).toBe('true')
    }

    // ---- 门禁 4：逐个关闭至 1，每步先激活再关（活动标签关闭钮常显），三键全程在位 ----
    let n = 16
    while (n > 1) {
      const first = page.locator(TABS).first()
      await first.click()
      await expect(first, '关闭前先激活').toHaveAttribute('aria-selected', 'true')
      await first.locator('button[aria-label="关闭"]').click()
      const left = await until(page, `document.querySelectorAll('${TABS}').length === ${n - 1} ? ${n - 1} : null`, 15000, 200)
      expect(left, `关到 ${n - 1} 个`).toBe(n - 1)
      n--
      if (n === 15 || n === 8 || n === 1) await chromeAllOk(page)
    }
    expect(await page.evaluate(`!!document.querySelector('.ProseMirror')`), '关到 1 个仍有正文').toBeTruthy()
    await chromeAllOk(page)
    await shot(page, 's33-tab-overflow-1tab')
  } catch (e) {
    await attachOnFailure(page, testInfo)
    throw e
  } finally {
    await stopAll()
  }
})
