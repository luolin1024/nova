// T-112/T-106 UIUX 采集（真桌面链路）：CDP 附着 electron-vite dev 起 Electron 壳
// （__TAURI_INTERNALS__ shim 经 preload，nova-core sidecar 真后端），载入示例库后逐项截图。
// 前置：home-vite(:1420) + home-electron(--remoteDebuggingPort 9333) 已起。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const shot = async (page, name) => { await page.screenshot({ path: path.join(here, `${name}.png`) }); console.log(`shot ${name}`) }

const browser = await chromium.connectOverCDP('http://localhost:9333')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p => p.url().includes('localhost:1420')) ?? ctx.pages()[0]
console.log('attached page:', page.url())
try {
  await page.waitForSelector('nav[aria-label="工作模式"]', { timeout: 30000 })
  await sleep(800)
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) { await cont.click(); await sleep(400) }

  // 选库屏 → 载入示例库（真后端复制包内资源）
  const sample = page.getByRole('button', { name: '没有笔记？载入示例库先逛逛' })
  if (await sample.isVisible().catch(() => false)) {
    await sample.click()
    console.log('载入示例库 clicked; waiting library…')
    await page.locator('.ProseMirror, [aria-label="主页视图"]', ).first().waitFor({ state: 'visible', timeout: 30000 })
    await sleep(1000)
  } else {
    console.log('已挂库，跳过示例库载入')
  }

  // ---- 主页（真实样例数据）----
  await page.getByRole('button', { name: '主页', exact: true }).click()
  await page.locator('[aria-label="主页视图"]').waitFor({ state: 'visible', timeout: 5000 })
  await page.waitForFunction(() => document.querySelectorAll('[aria-label="主页视图"] section').length >= 6, undefined, { timeout: 8000 }).catch(() => {})
  await sleep(600)
  console.log('card titles:', JSON.stringify(await page.locator('[aria-label="主页视图"] section h3').allTextContents()))
  await shot(page, 'r1-home-fold')
  await page.screenshot({ path: path.join(here, 'r1-home-full.png'), fullPage: true })
  console.log('--- home innerText ---')
  console.log(await page.locator('[aria-label="主页视图"]').innerText())

  // ---- 编辑卡片 popover ----
  await page.getByRole('button', { name: '编辑卡片' }).click()
  const pop = page.locator('[role="group"][aria-label="卡片显隐与排序"]')
  await pop.waitFor({ state: 'visible', timeout: 3000 })
  await sleep(200)
  await shot(page, 'r2-popover')
  await pop.getByRole('checkbox', { name: '快速跳转' }).click()
  await sleep(300)
  await shot(page, 'r3-popover-hidden')
  await pop.getByRole('checkbox', { name: '快速跳转' }).click()
  await page.mouse.click(300, 500)
  await sleep(250)

  // ---- hover 行 ----
  const firstRow = page.locator('[aria-label="主页视图"] section button').first()
  await firstRow.hover()
  await sleep(350)
  await shot(page, 'r4-row-hover')

  // ---- 反馈全链路（真后端 feedback_submit → outbox）----
  await page.getByRole('button', { name: '反馈', exact: true }).click()
  await page.locator('#nova-feedback-title').waitFor({ state: 'visible', timeout: 3000 })
  await sleep(300)
  await shot(page, 'r5-feedback-empty')
  console.log('空输入提交禁用:', await page.getByRole('button', { name: '提交' }).isDisabled())
  console.log('焦点在输入框:', await page.evaluate(() => document.activeElement?.tagName === 'TEXTAREA'))
  await page.locator('textarea[placeholder*="必填"]').fill('UIUX 检查：真实链路测试反馈')
  await sleep(250)
  await shot(page, 'r6-feedback-typed')
  await page.getByRole('button', { name: '提交' }).click()
  await sleep(800)
  await shot(page, 'r7-feedback-after-submit')
  console.log('提交后对话框关闭:', !(await page.locator('#nova-feedback-title').isVisible().catch(() => false)))
  console.log('成功 toast:', await page.getByText('已提交，感谢反馈', { exact: false }).first().isVisible().catch(() => false))

  // Esc 关闭
  await page.getByRole('button', { name: '反馈', exact: true }).click()
  await page.locator('#nova-feedback-title').waitFor({ state: 'visible', timeout: 3000 })
  await page.keyboard.press('Escape')
  await sleep(400)
  console.log('Esc 关闭:', !(await page.locator('#nova-feedback-title').isVisible().catch(() => false)))

  // ---- 顶栏导航洁度（T-105 残影）----
  const navItems = await page.locator('nav[aria-label="工作模式"] button, nav[aria-label="工作模式"] a').allInnerTexts()
  console.log('nav items:', JSON.stringify(navItems))
} finally {
  browser.close() // 只断开 CDP，不关 Electron
}
console.log('DONE')
