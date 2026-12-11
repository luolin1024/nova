// 关闭钮 hover danger 色 / 面板 pressed 视觉态 / 反馈钮 disabled 视觉态（v2：独立 userData + 看门狗）
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
const require = createRequire('D:/Projects/2070/nova/app/package.json')
const { _electron } = require('playwright')
const desktop = 'D:/Projects/2070/nova/desktop'
const runDir = 'D:/Projects/2070/nova/verify/run-uiux-1211'
const userData = path.join(runDir, 'userdata2')
const novaHome = path.join(runDir, 'novahome')
fs.mkdirSync(userData, { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))
setTimeout(() => { console.log('WATCHDOG'); process.exit(2) }, 90_000).unref()
const app = await _electron.launch({
  args: ['--user-data-dir=' + userData, path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, ELECTRON_RENDERER_URL: 'http://localhost:1420', NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', NOVA_HOME: novaHome },
})
try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 })
  await sleep(3000)
  const consent = page.locator('button:has-text("继续")')
  if (await consent.count()) { await consent.first().click({ timeout: 3000 }).catch(() => {}) }
  await sleep(1500)
  const chrome = page.locator('[role="group"][aria-label="窗口控制"]')
  await page.waitForSelector('nav[aria-label="工作模式"]', { timeout: 30000 }); await sleep(8000); await page.waitForSelector('[role="group"][aria-label="窗口控制"]', { timeout: 45000 })
  const close = chrome.locator('button[aria-label="关闭"]')
  const bgIdle = await close.evaluate(el => getComputedStyle(el).backgroundColor)
  await close.hover()
  await sleep(600)
  const bgHover = await close.evaluate(el => getComputedStyle(el).backgroundColor)
  const colorHover = await close.evaluate(el => getComputedStyle(el).color)
  // 反馈浮层空描述时两钮 disabled 视觉
  await chrome.locator('button[aria-label="反馈"]').click()
  await sleep(500)
  const gh = page.locator('button:has-text("提交 GitHub Issue")')
  const ghDisabled = await gh.evaluate(el => ({ disabled: el.disabled, opacity: getComputedStyle(el).opacity, bg: getComputedStyle(el).backgroundColor }))
  const fsBtn = page.locator('button:has-text("提交飞书表格")')
  const fsInfo = await fsBtn.evaluate(el => ({ disabled: el.disabled, opacity: getComputedStyle(el).opacity }))
  await page.keyboard.press('Escape')
  await sleep(300)
  const panel = chrome.locator('button[aria-label="面板开/收"]')
  const pressed = await panel.getAttribute('aria-pressed')
  const panelIdle = await panel.evaluate(el => el.className)
  await panel.click()
  await sleep(800)
  const panelAfter = await panel.evaluate(el => el.className)
  const pressedNow = await panel.getAttribute('aria-pressed')
  // 面板收起后再点回（还原）
  await panel.click()
  await sleep(500)
  console.log('RESULT ' + JSON.stringify({ bgIdle, bgHover, colorHover, ghDisabled, fsInfo, pressed, pressedNow, panelIdleChanged: panelIdle !== panelAfter }))
} catch (e) {
  console.log('ERR ' + ((e && e.message) || e))
  await page.screenshot({ path: path.join(runDir, 'probe-debug.png') }).catch(() => {})
} finally {
  await Promise.race([app.close(), sleep(8000)])
  process.exit(0)
}
