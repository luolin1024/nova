// UIUX 检查补充轮（UiuxWaveC 2026-12-14）：只补反馈弹窗（首轮 Escape 关设置失败没走到）
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'uiux-home')
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `uix-${name}.png`), timeout: 10000 }); console.log(`SHOT uix-${name}`) } catch (e) { console.log(`shot fail ${e.message}`) } }

const ELECTRON_USERDATA = path.join(here, 'electron-userdata-uix2')
try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }) } catch {}
const app = await _electron.launch({
  args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
const win = await app.firstWindow()
win.on('pageerror', e => console.log(`[pageerror] ${e}`))
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
await sleep(1000)

await win.locator('[role="group"][aria-label="窗口控制"]').getByRole('button', { name: '反馈' }).click()
await win.locator('#nova-feedback-title').waitFor({ timeout: 5000 })
await sleep(300)
await shot(win, 'feedback')
const submitBtn = win.getByRole('button', { name: '提交', exact: true })
console.log(`empty-submit disabled = ${await submitBtn.isDisabled()}`)
await win.getByLabel('怎么称呼（选填）').fill('检查员')
await win.getByLabel('联系邮箱（选填）').fill('qa@example.com')
// 描述为空时填了联系方式仍禁提交
console.log(`desc-empty submit disabled = ${await submitBtn.isDisabled()}`)
await win.getByPlaceholder('遇到了什么问题，或想改进什么（必填）').fill('脚本节点运行正常，反馈弹窗检查。')
await sleep(200)
console.log(`filled submit enabled = ${await submitBtn.isEnabled()}`)
await shot(win, 'feedback-filled')
await win.keyboard.press('Escape')
await sleep(400)
console.log(`esc-closed = ${!(await win.locator('#nova-feedback-title').isVisible().catch(() => false))}`)
await app.close().catch(() => {})
console.log('DONE')
process.exit(0)
