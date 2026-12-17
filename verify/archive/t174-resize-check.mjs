// 补充证据：非最大化态下窗口缩放（模拟拖拽缩放）→ nova://resize 广播 + UI 响应
import fs from 'node:fs'; import path from 'node:path'
import { createRequire } from 'node:module'
const ROOT = 'D:/Projects/2070/nova'
const RUN = ROOT + '/verify/run-t174-functest-1217'
const req = createRequire(ROOT + '/verify/e2e/package.json')
const { _electron } = req('@playwright/test')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const home = RUN + '/stage/home', userdata = RUN + '/stage/userdata'
const app = await _electron.launch({
  args: ['--user-data-dir=' + userdata, ROOT + '/desktop/out/main/index.js'],
  cwd: ROOT + '/desktop',
  env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: ROOT + '/app/core/target/debug/nova-core.exe' },
  executablePath: ROOT + '/desktop/node_modules/electron/dist/electron.exe',
})
const win = await app.firstWindow()
await win.waitForLoadState('domcontentloaded')
for (let i = 0; i < 120; i++) { if (await win.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`).catch(() => false)) break; await sleep(250) }
await win.evaluate(`(async () => { window.__rsz = 0; const cbid = window.nova.transformCallback(() => { window.__rsz++ }); await window.nova.invoke('plugin:event|listen', { event: 'nova://resize', target: { kind: 'Any' }, handler: cbid }) })()`)
const w0 = await win.evaluate(`window.innerWidth`)
await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().filter(w => w.isVisible()).forEach(w => w.setSize(1000, 700)) })
let w1 = 0, rsz1 = 0
for (let i = 0; i < 40; i++) { w1 = await win.evaluate(`window.innerWidth`); rsz1 = await win.evaluate(`window.__rsz`); if (w1 === 1000 && rsz1 >= 1) break; await sleep(250) }
await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().filter(w => w.isVisible()).forEach(w => w.setSize(1280, 800)) })
let w2 = 0, rsz2 = 0
for (let i = 0; i < 40; i++) { w2 = await win.evaluate(`window.innerWidth`); rsz2 = await win.evaluate(`window.__rsz`); if (w2 === 1280 && rsz2 >= 2) break; await sleep(250) }
fs.writeFileSync(RUN + '/shots/09-resize-1000x700.png', await win.screenshot({ timeout: 10000 }))
const label = await win.evaluate(`(() => { const b = document.querySelector('[aria-label="窗口控制"] button[aria-label="最大化"]'); return b ? b.getAttribute('aria-label') : null })()`)
console.log(`resize: innerWidth ${w0} -> ${w1} -> ${w2}; nova://resize 计数 ${rsz1} -> ${rsz2}; 最大化钮 label=${label}`)
const exitP = new Promise(r => { try { app.process().once('exit', r) } catch { r(0) } })
await win.evaluate(`document.querySelector('[aria-label="窗口控制"] button[aria-label="关闭"]')?.click()`)
console.log('exit:', await Promise.race([exitP, sleep(15000).then(() => 'TIMEOUT')]))
process.exit(0)
