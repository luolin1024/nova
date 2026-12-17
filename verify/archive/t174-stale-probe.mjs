// stale-editor FAIL 详情抓取：读页面 #out 的错误清单（项5 归因用）
import { spawn, execSync } from 'node:child_process'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const req = createRequire(ROOT + '/verify/e2e/package.json')
const { chromium } = req('@playwright/test')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const vite = spawn('pnpm', ['--dir', ROOT + '/app', 'exec', 'vite'], { shell: true, stdio: 'ignore', detached: true })
let up = false
for (let i = 0; i < 60 && !up; i++) {
  try { up = (await fetch('http://localhost:1420/')).ok } catch {}
  if (!up) await sleep(1000)
}
if (!up) { console.log('VITE_NOT_UP'); process.exit(1) }

const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto('http://localhost:1420/tests/stale-editor.html', { waitUntil: 'domcontentloaded' })
let title = ''
for (let i = 0; i < 180; i++) {
  title = await page.title()
  if (title.startsWith('PASS') || title.startsWith('FAIL')) break
  await sleep(1000)
}
const out = await page.evaluate(`document.querySelector('#out')?.textContent ?? '(no #out)'`)
console.log('TITLE:', title)
console.log('OUT:', out)
await page.screenshot({ path: ROOT + '/verify/run-t174-functest-1217/shots/08-stale-editor.png' }).catch(() => {})
await browser.close()
for (const p of execSync('netstat -ano', { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/)).filter(f => f[1]?.endsWith(':1420') && f[3] === 'LISTENING').map(f => f[4])) {
  try { execSync(`taskkill /PID ${p} /T /F`, { stdio: 'ignore' }) } catch {}
}
process.exit(0)
