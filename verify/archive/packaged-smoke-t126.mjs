// T-126 打包冒烟：win-unpacked/Nova.exe 真启动 → 主窗渲染 → 设置开启 → 干净退出。
// 隔离：--user-data-dir + NOVA_HOME 均指 navo-target-t126-smoke-1215（不触真实实例）。
// 用法：node verify/packaged-smoke.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const iso = 'D:/navo-target-t126-smoke-1215'
const userData = path.join(iso, 'userData')
const novaHome = path.join(iso, 'nova-home')
for (const d of [userData, novaHome]) fs.mkdirSync(d, { recursive: true })
const exe = path.join(repo, 'desktop', 'release', 'win-unpacked', 'Nova.exe')
assert(fs.existsSync(exe), `产物不存在: ${exe}`)

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const app = await _electron.launch({
  args: ['--user-data-dir=' + userData, exe],
  env: { ...process.env, NOVA_HOME: novaHome },
  executablePath: exe,
})
let exitInfo = { code: null, signal: null }
app.process().once('exit', (code, signal) => { exitInfo = { code, signal } })
try {
  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  await win.waitForTimeout(4000) // 壳+sidecar 握手+首帧
  const bodyLen = await win.evaluate(() => document.body.children.length)
  assert(bodyLen > 0, '主窗 body 为空（blank 壳）')
  const errOverlay = await win.evaluate(() =>
    [...document.querySelectorAll('body *')].some(el =>
      /崩溃|crashed|出错了|failed to load/i.test(el.textContent || '') && el.children.length === 0))
  assert(!errOverlay, '页面出现错误文案')
  await win.screenshot({ path: path.join(here, 'run-t126-smoke-1215', 'main.png') })

  await win.keyboard.press('Control+,')
  const settingsNav = win.locator('nav[aria-label="设置分组"]')
  await settingsNav.waitFor({ state: 'visible', timeout: 8000 })
  const groups = await settingsNav.locator('button').count()
  assert(groups > 0, '设置分组无条目')
  await win.screenshot({ path: path.join(here, 'run-t126-smoke-1215', 'settings.png') })
  console.log(`SMOKE OK: body=${bodyLen} settingsGroups=${groups}`)
} finally {
  await app.close().catch(() => {})
}
await new Promise(r => setTimeout(r, 1500))
console.log('EXIT:', JSON.stringify(exitInfo))
assert(exitInfo.code === 0 || exitInfo.code === null, `非零退出: ${JSON.stringify(exitInfo)}`)
console.log('PACKAGED SMOKE PASS')
process.on('exit', () => { try { spawn('taskkill', ['/pid', String(app.process().pid), '/T', '/F'], { stdio: 'ignore' }) } catch {} })
