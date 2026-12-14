// T-112/T-106 UIUX 独立检查截图采集（UiuxHome 2026-12-14）
// 前置：dev :1420 已起（desktop pnpm dev）。运行：node verify/run-home-1214/uiux-home.mjs
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const APP = process.env.NOVA_APP ?? 'http://localhost:1420'
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const shot = async (page, name) => { await page.screenshot({ path: path.join(here, `${name}.png`) }); console.log(`shot ${name}`) }

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', e => errors.push(String(e)))

try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('nav[aria-label="工作模式"]', { timeout: 30000 })
  await sleep(800)
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) await cont.click()
  await sleep(300)

  // ---- 主页整页（7 卡）----
  await page.getByRole('button', { name: '主页', exact: true }).click()
  await page.locator('[aria-label="主页视图"]').waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="主页视图"] section').length >= 6, undefined, { timeout: 8000 }).catch(() => {})
  await sleep(600)
  const titles = await page.locator('[aria-label="主页视图"] section h3').allTextContents()
  console.log('card titles:', JSON.stringify(titles))
  await shot(page, 'u1-home-fold')
  await page.screenshot({ path: path.join(here, 'u1-home-full.png'), fullPage: true })

  // 卡内文案（标题下副题 / 空态）采集
  const texts = await page.locator('[aria-label="主页视图"]').innerText()
  console.log('--- home innerText ---')
  console.log(texts)

  // ---- 编辑卡片 popover ----
  await page.getByRole('button', { name: '编辑卡片' }).click()
  const pop = page.locator('[role="group"][aria-label="卡片显隐与排序"]')
  await pop.waitFor({ state: 'visible', timeout: 3000 })
  await sleep(200)
  await shot(page, 'u2-popover')
  // 取消勾选一张卡看即时视觉反馈
  await pop.getByRole('checkbox', { name: '快速跳转' }).click()
  await sleep(300)
  await shot(page, 'u3-popover-hidden')
  await pop.getByRole('checkbox', { name: '快速跳转' }).click() // 还原
  await page.mouse.click(300, 620) // 点外收起
  await sleep(250)

  // ---- hover 状态（最近笔记第一行）----
  const firstRow = page.locator('[aria-label="主页视图"] section button').first()
  await firstRow.hover()
  await sleep(350)
  await shot(page, 'u4-row-hover')

  // ---- 反馈对话框全链路 ----
  await page.getByRole('button', { name: '反馈' }).click()
  const dlg = page.locator('#nova-feedback-title')
  await dlg.waitFor({ state: 'visible', timeout: 3000 })
  await sleep(250)
  await shot(page, 'u5-feedback-empty')
  const submitDisabled = await page.getByRole('button', { name: '提交' }).isDisabled()
  console.log('submit disabled when empty:', submitDisabled)
  await page.locator('#nova-feedback-title ~ textarea, textarea[placeholder*="必填"]').first().fill('UIUX 检查：测试反馈输入')
  await sleep(250)
  await shot(page, 'u6-feedback-typed')
  await page.getByRole('button', { name: '提交' }).click()
  await sleep(600)
  await shot(page, 'u7-feedback-after-submit')
  const dlgGone = !(await page.locator('#nova-feedback-title').isVisible().catch(() => false))
  console.log('dialog closed after submit:', dlgGone)

  // ---- 小视口（1024）网格表现 ----
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.getByRole('button', { name: '主页', exact: true }).click()
  await sleep(500)
  await shot(page, 'u8-home-1024')

  console.log('pageerrors:', JSON.stringify(errors))
} finally {
  await browser.close()
}
console.log('DONE')
