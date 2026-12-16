// S2 诊断：删除 → patch → refresh → 开菜单，dump 真实 DOM/store 状态
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const APP = path.join(ROOT, 'app')
const EXE = 'D:/navo-target-qa/debug/app.exe'
const RUN = path.join(ROOT, 'verify/run-sessionfix-1216')
const CDP = 9491
const VAULT = `${RUN}/vault`.replace(/\\/g, '/')
const sleep = ms => new Promise(r => setTimeout(r, ms))

for (const d of ['home', 'userdata', 'vault/pages']) fs.mkdirSync(path.join(RUN, d), { recursive: true })
for (const [name, body] of [['甲.md', '# 甲\n\n占位。\n']]) fs.writeFileSync(`${RUN}/vault/pages/${name}`, body)
fs.writeFileSync(`${RUN}/home/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], pages_folder: 'pages' }))
fs.writeFileSync(`${RUN}/seed.py`, `import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("INSERT OR IGNORE INTO ai_conversations (id, vault_root, title, created_at, updated_at) VALUES (1, ?, '演练会话', strftime('%s','now'), strftime('%s','now'))", (sys.argv[2],))
conn.execute("INSERT OR IGNORE INTO ai_messages (id, conversation_id, role, content, cites, created_at) VALUES (1, 1, 'user', '演练问题', '[]', strftime('%s','now'))")
conn.commit()
`)

const vite = spawn('node', ['node_modules/vite/bin/vite.js', '--strictPort'], { cwd: APP, stdio: 'ignore' })
for (let i = 0; i < 60; i++) { try { if ((await fetch('http://localhost:1420/')).ok) break } catch {} await sleep(500) }
const child = spawn(EXE, [], {
  cwd: path.dirname(EXE), detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: `${RUN}/home`, WEBVIEW2_USER_DATA_FOLDER: `${RUN}/userdata`, NOVA_CDP_PORT: String(CDP) },
})
let ws = null
for (let i = 0; i < 60 && !ws; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
    const page = list.find(t => t.type === 'page' && (t.url ?? '').includes('localhost:1420'))
    if (page) { ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej }); ws._nextId = 1 }
  } catch {}
  if (!ws) await sleep(500)
}
if (!ws) { vite.kill(); process.exit(1) }
const evalJs = (expression, timeoutMs = 30000) => new Promise(resolve => {
  const id = ws._nextId++
  let done = false
  const onMsg = e2 => {
    const m = JSON.parse(e2.data)
    if (m.id === id) { ws.removeEventListener('message', onMsg); if (!done) { done = true; resolve(m.error || m.result?.exceptionDetails ? null : m.result.result?.value) } }
  }
  ws.addEventListener('message', onMsg)
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
  setTimeout(() => { if (!done) { done = true; resolve(null) } }, timeoutMs)
})
const until = async (expr, ms = 20000) => { for (let t = 0; t < ms; t += 400) { const v = await evalJs(expr); if (v) return v; await sleep(400) } return null }
const store = `import('/src/lib/store.ts')`

const realRoot = await until(`${store}.then(m => { const s = m.getState(); return s.booted && s.root ? s.root : '' })`, 40000)
execFileSync('python', [`${RUN}/seed.py`, `${VAULT}/.nova/index.db`, realRoot], { encoding: 'utf8' })
await until(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 对话坞')); b?.click(); return true })() && !!document.querySelector('aside[aria-label="AI 坞"] textarea')`, 20000)
await until(`${store}.then(m => m.getState().aiConvs.length === 1)`)

const dump = () => evalJs(`import('/src/lib/store.ts').then(m => {
  const s = m.getState()
  const aside = document.querySelector('aside[aria-label="AI 坞"]')
  const pops = [...aside.querySelectorAll('[aria-haspopup]')].map(b => b.getAttribute('aria-haspopup') + ':' + (b.textContent ?? '').trim().slice(0, 20))
  const menu = aside.querySelector('[role="menu"]')
  return JSON.stringify({ aiConvsError: s.aiConvsError, aiConvs: s.aiConvs.length, pops, menuOpen: !!menu, menuText: menu ? menu.textContent.slice(0, 80) : null })
})`)

console.log('T0 菜单前:', await dump())
// 开菜单点删除
await evalJs(`(() => { document.querySelector('aside[aria-label="AI 坞"] [aria-haspopup="menu"]')?.click(); return 1 })()`)
await until(`!!document.querySelector('aside[aria-label="AI 坞"] [role="menu"]')`)
console.log('T1 菜单开:', await dump())
await evalJs(`(() => { const menu = document.querySelector('aside [role="menu"]'); const b = [...menu.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '') === '删除对话：演练会话'); b?.click(); return 1 })()`)
await until(`${store}.then(m => m.getState().aiConvs.length === 0)`)
await sleep(1000)
console.log('T2 删除后:', await dump())
await evalJs(`import('/src/lib/backend.ts').then(b => { b.backend.__r = b.backend.aiConversations; b.backend.aiConversations = () => Promise.reject(new Error('演练：清单读不到')); return 1 })`)
const rr = await evalJs(`${store}.then(m => m.refreshAiConversations(m.getState().root)).then(() => 'refreshed')`)
console.log('T3 refresh:', rr)
await evalJs(`(() => { document.querySelector('aside[aria-label="AI 坞"] [aria-haspopup="menu"]')?.click(); return 1 })()`)
await sleep(1500)
console.log('T4 重开菜单后:', await dump())
await shot2()
async function shot2() {
  const id = ws._nextId++
  const b64 = await new Promise(resolve => {
    const onMsg = e2 => { const m = JSON.parse(e2.data); if (m.id === id) { ws.removeEventListener('message', onMsg); resolve(m.result?.data ?? null) } }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } }))
    setTimeout(() => resolve(null), 15000)
  })
  if (b64) fs.writeFileSync(`${RUN}/diag.png`, Buffer.from(b64, 'base64'))
}

try { ws.close() } catch {}
try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
vite.kill()
try {
  const out = execFileSync('wmic', ['process', 'where', `commandline like '%run-sessionfix-1216%'`, 'get', 'processid'], { encoding: 'utf8' })
  for (const m of out.matchAll(/(\d{3,})/g)) { const pid = Number(m[1]); if (pid !== process.pid) { try { spawn('taskkill', ['/F', '/T', '/PID', m[1]], { stdio: 'ignore' }) } catch {} } }
} catch {}
process.exit(0)
