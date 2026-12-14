// T-106 反馈对话框 UIUX 采集：浏览器里 WindowChrome 因 isTauri=false 整组不渲染，
// 本脚本用 init stub 伪造 __TAURI_INTERNALS__（仅 feedback_submit / event|listen 成功，
// 其余 invoke 拒绝）→ chrome 组渲染出「反馈」钮；其余数据面降级为空库（顺带采集空库引导卡）。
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
await page.addInitScript(() => {
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: () => 1,
    invoke: (cmd) =>
      cmd === 'feedback_submit' || cmd === 'plugin:event|listen'
        ? Promise.resolve(null)
        : Promise.reject(new Error('qa-stub: ' + cmd)),
  }
})
try {
  await page.goto(APP, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('body', { timeout: 30000 })
  await sleep(1500)
  const cont = page.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) await cont.click()
  await sleep(300)

  // shim 态落在选库屏：进主页（metas 空 → 空库引导卡分支）
  await page.getByRole('button', { name: '主页', exact: true }).first().click()
  await page.locator('[aria-label="主页视图"]').waitFor({ state: 'visible', timeout: 5000 })
  await sleep(400)

  // 空库引导卡（主库演示态看不到的分支）
  const emptyCard = page.locator('[aria-label="空库引导"]')
  if (await emptyCard.isVisible().catch(() => false)) await shot(page, 'u9-empty-vault')
  else console.log('empty-vault card NOT visible')

  // 反馈入口（窗口控制组）
  const fbBtn = page.getByRole('button', { name: '反馈' })
  console.log('反馈按钮可见:', await fbBtn.isVisible().catch(() => false))
  await fbBtn.click()
  await page.locator('#nova-feedback-title').waitFor({ state: 'visible', timeout: 3000 })
  await sleep(300)
  await shot(page, 'u5-feedback-empty')
  console.log('空输入时提交禁用:', await page.getByRole('button', { name: '提交' }).isDisabled())
  console.log('焦点在输入框:', await page.evaluate(() => document.activeElement?.tagName === 'TEXTAREA'))

  await page.locator('textarea[placeholder*="必填"]').fill('UIUX 检查：这是一条测试反馈')
  await sleep(250)
  await shot(page, 'u6-feedback-typed')
  await page.getByRole('button', { name: '提交' }).click()
  await sleep(700)
  await shot(page, 'u7-feedback-after-submit')
  console.log('提交后对话框关闭:', !(await page.locator('#nova-feedback-title').isVisible().catch(() => false)))
  console.log('成功 toast 可见:', await page.getByText('已提交，感谢反馈', { exact: false }).first().isVisible().catch(() => false))
  await sleep(2500)
  await shot(page, 'u7b-feedback-toast-late')

  // Esc 关闭链路
  await fbBtn.click()
  await page.locator('#nova-feedback-title').waitFor({ state: 'visible', timeout: 3000 })
  await page.keyboard.press('Escape')
  await sleep(400)
  console.log('Esc 关闭:', !(await page.locator('#nova-feedback-title').isVisible().catch(() => false)))
} finally {
  await browser.close()
}
console.log('DONE')
