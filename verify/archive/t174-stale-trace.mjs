// stale-editor 归因：记录前端实际调用的每条 invoke 命令与结果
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
await page.addInitScript(() => {
  let real = null
  Object.defineProperty(window, 'nova', {
    configurable: true,
    get() { return real },
    set(v) {
      real = v
      const orig = v.invoke.bind(v)
      window.__calls = []
      v.invoke = async (cmd, args) => {
        try {
          const r = await orig(cmd, args)
          window.__calls.push(cmd + ' -> ' + JSON.stringify(r)?.slice(0, 100))
          return r
        } catch (e) {
          window.__calls.push(cmd + ' REJECT ' + (e?.message ?? JSON.stringify(e)))
          throw e
        }
      }
    },
  })
})
await page.goto('http://localhost:1420/tests/stale-editor.html', { waitUntil: 'domcontentloaded' })
let title = ''
for (let i = 0; i < 60; i++) {
  title = await page.title()
  if (title.startsWith('PASS') || title.startsWith('FAIL')) break
  await sleep(1000)
}
const calls = await page.evaluate(`(window.__calls ?? []).slice(0, 80)`)
const hasPm = await page.evaluate(`!!document.querySelector('.ProseMirror')`)
const hasTree = await page.evaluate(`document.querySelectorAll('[role="treeitem"]').length`)
const alerts = await page.evaluate(`document.querySelector('[role="alert"]')?.textContent?.slice(0,200) ?? ''`)
console.log('TITLE:', title)
console.log('ProseMirror:', hasPm, 'treeitems:', hasTree, 'alert:', JSON.stringify(alerts))
console.log('CALLS:\n' + calls.join('\n'))
await browser.close()
for (const p of execSync('netstat -ano', { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/)).filter(f => f[1]?.endsWith(':1420') && f[3] === 'LISTENING').map(f => f[4])) {
  try { execSync(`taskkill /PID ${p} /T /F`, { stdio: 'ignore' }) } catch {}
}
process.exit(0)
