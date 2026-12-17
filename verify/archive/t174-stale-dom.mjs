import { spawn, execSync } from 'node:child_process'
import { createRequire } from 'node:module'
const ROOT = 'D:/Projects/2070/nova'
const req = createRequire(ROOT + '/verify/e2e/package.json')
const { chromium } = req('@playwright/test')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const vite = spawn('pnpm', ['--dir', ROOT + '/app', 'exec', 'vite'], { shell: true, stdio: 'ignore', detached: true })
let up = false
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch('http://localhost:1420/')).ok } catch {} if (!up) await sleep(1000) }
if (!up) { console.log('VITE_NOT_UP'); process.exit(1) }
const browser = await chromium.launch()
const page = await browser.newPage()
const errs = []
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push(`[${m.type()}] ${m.text().slice(0, 300)}`) })
page.on('pageerror', e => errs.push(`[pageerror] ${e.message.slice(0, 300)}`))
await page.goto('http://localhost:1420/tests/stale-editor.html', { waitUntil: 'domcontentloaded' })
let title = ''
for (let i = 0; i < 45; i++) { title = await page.title(); if (title.startsWith('PASS') || title.startsWith('FAIL')) break; await sleep(1000) }
const dom = await page.evaluate(`({
  rootChildren: document.querySelector('#root')?.childElementCount,
  overlay: !!document.querySelector('vite-error-overlay'),
  bodyText: document.body.innerText.slice(0, 400),
  treeHtml: document.querySelector('[aria-label="知识库目录"]')?.outerHTML?.slice(0, 300) ?? null,
})`)
console.log('TITLE:', title)
console.log('DOM:', JSON.stringify(dom, null, 1))
console.log('CONSOLE ERRORS (' + errs.length + '):')
errs.slice(0, 15).forEach(e => console.log(' ', e))
await browser.close()
for (const p of execSync('netstat -ano', { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/)).filter(f => f[1]?.endsWith(':1420') && f[3] === 'LISTENING').map(f => f[4])) { try { execSync(`taskkill /PID ${p} /T /F`, { stdio: 'ignore' }) } catch {} }
process.exit(0)
