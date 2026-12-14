// 探针 2：草稿直测 happy path（连接+模型都在草稿）→ 测试连接反馈 + 设置页脚截图 + Esc 行为
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const requireFromApp = createRequire(path.join(here, '..', '..', 'app', 'package.json'))
const { chromium } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const shot = async (page, name) => { try { await page.screenshot({ path: path.join(here, `${name}.png`) }); console.log(`SHOT ${name}`) } catch (e) { console.log(`shot fail ${e.message}`) } }

const browser = await chromium.connectOverCDP('http://127.0.0.1:9223')
const ctx = browser.contexts()[0]
const page = ctx.pages().find(p => p.url().includes(':1420'))
await sleep(600)

await page.keyboard.press('Control+,')
await sleep(700)
await page.getByRole('button', { name: 'AI', exact: true }).click()
await sleep(300)
await page.getByRole('tablist', { name: 'AI 设置页签' }).getByRole('tab', { name: '模型对接' }).click()
await sleep(400)
await page.getByRole('button', { name: '＋ 连接' }).click()
await sleep(400)
await page.getByLabel('名称', { exact: true }).fill('草稿直测')
await page.getByLabel('地址', { exact: true }).fill('http://127.0.0.1:9/v1')
await page.getByRole('button', { name: '＋ 模型' }).click()
await sleep(300)
await page.getByLabel('模型名', { exact: true }).fill('draft-model')
await page.getByRole('button', { name: '收起', exact: true }).click()
await sleep(300)
await page.getByRole('button', { name: '测试连接', exact: true }).click()
await sleep(3000)
const msgs = await page.locator('[role="status"]').allTextContents()
console.log('draft-test-feedback:', JSON.stringify(msgs))
await shot(page, 'r4-draft-test-fail')
// 页脚（保存/取消）+ Esc 行为
const box = await (await page.locator('[role="dialog"]').first()).boundingBox()
if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.7); await page.mouse.wheel(0, 8000); await sleep(400) }
await shot(page, 'r4-dialog-footer')
await page.keyboard.press('Escape')
await sleep(500)
console.log('dialog-after-esc:', await page.locator('[role="dialog"]').count())
await page.keyboard.press('Control+,')
await sleep(600)
const connStill = await page.getByRole('button', { name: /草稿直测/ }).count()
console.log('draft-after-esc-reopen:', connStill)
await page.keyboard.press('Escape')
await sleep(300)
process.exit(0)
