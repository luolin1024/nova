// 诊断探针：研究 Key 保存链路（设置弹窗 → 研究搜索子页签 → 填 Key → 保存 → ai_status 回读）
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORK = path.resolve(HERE, '../..')
const ELECTRON = `${WORK}/desktop/node_modules/electron/dist/electron.exe`
const DESKTOP_MAIN = `${WORK}/desktop/out/main/index.js`
const SIDECAR = `${WORK}/app/src-tauri/target/debug/nova-core.exe`
const STAGE = `${HERE}/stage`
const HOME = `${STAGE}/home`
const USERDATA = `${STAGE}/userdata`
const VAULT = `${STAGE}/vault`
const PORT = 9479
const AI_PORT = 18099
const sleep = ms => new Promise(r => setTimeout(r, ms))

for (const d of [`${HOME}`, `${USERDATA}`, `${VAULT}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n正文。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
fs.writeFileSync(`${HOME}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: 'http://127.0.0.1:18098', brave_base_url: '' } }))
const ai = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"mock-chat"}]}') })
await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r))

function evalJs(ws, expression, timeoutMs = 20000) {
  return new Promise(resolve => {
    const id = ws._nextId++
    let done = false
    const onMsg = e2 => {
      const m = JSON.parse(e2.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (!done) {
          done = true
          if (m.result?.exceptionDetails) resolve('EXC:' + String(m.result.exceptionDetails?.exception?.description ?? '').slice(0, 200))
          else resolve(m.result?.result?.value ?? null)
        }
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    setTimeout(() => { if (!done) { done = true; ws.removeEventListener('message', onMsg); resolve('EVAL_TIMEOUT') } }, timeoutMs)
  })
}
const until = async (ws, expr, ms = 15000, step = 300) => { for (let t = 0; t < ms; t += step) { const v = await evalJs(ws, expr); if (v) return v; await sleep(step) } return null }

const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${USERDATA}`, DESKTOP_MAIN], {
  cwd: `${WORK}/desktop`, detached: true, stdio: 'ignore', env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: SIDECAR },
})
let page = null
for (let i = 0; i < 60 && !page; i++) {
  try { const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); page = list.find(t => t.type === 'page') ?? null } catch {}
  if (!page) await sleep(1000)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
ws._nextId = 1

await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
await evalJs(ws, `[...document.querySelectorAll('[role="dialog"] button')].find(b => ['继续','知道了','关闭'].includes((b.textContent ?? '').trim()))?.click()`)
await sleep(1500)
await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
await until(ws, `!!document.querySelector('aside textarea')`, 15000)
await evalJs(ws, `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true })); return true })()`)
console.log('dialog:', await until(ws, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`, 10000))
const navDump = await evalJs(ws, `(() => { const d = document.querySelector('[role="dialog"]'); return JSON.stringify([...d.querySelectorAll('button, [role="tab"], li, a')].map(b => (b.textContent ?? '').trim()).filter(t => t && t.length <= 8).slice(0, 40)) })()`)
console.log('dialog nav items:', navDump)
console.log('click agents group:', await evalJs(ws, `(() => { const d = document.querySelector('[role="dialog"]'); const b = [...d.querySelectorAll('button, [role="tab"], li, a')].find(x => (x.textContent ?? '').includes('智能体')); if (!b) return 'NO_GROUP'; b.click(); return 'CLICKED:' + b.tagName })()`))
await sleep(800)
console.log('click research tab:', await evalJs(ws, `(() => { const d = document.querySelector('[role="dialog"]'); const b = [...d.querySelectorAll('button, [role="tab"], li, a')].find(x => (x.textContent ?? '').includes('研究搜索')); if (!b) return 'NO_TAB'; b.click(); return 'CLICKED:' + b.tagName })()`))
console.log('tavily input:', await until(ws, `!!document.querySelector('input[id$="-research-tavily"]')`, 8000, 300))
console.log('tavily visible:', await evalJs(ws, `(() => { const i = document.querySelector('input[id$="-research-tavily"]'); if (!i) return 'MISSING'; const r = i.getBoundingClientRect(); return JSON.stringify({ w: r.width, h: r.height, type: i.type }) })()`))
console.log('identity:', await evalJs(ws, `(() => {
  const i = document.querySelector('input[id$="-research-tavily"]')
  if (!i) return 'NO_INPUT'
  return JSON.stringify({ tag: i.tagName, isInput: i instanceof HTMLInputElement, ctor: i.constructor?.name, doc: i.ownerDocument === document, form: !!i.form, type: i.getAttribute('type') })
})()`))
console.log('set value:', await evalJs(ws, `(() => {
  const i = document.querySelector('input[id$="-research-tavily"]')
  if (!i) return 'NO_INPUT'
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(i, 'sk-diag-smoke')
  i.dispatchEvent(new Event('input', { bubbles: true }))
  return 'OK:' + i.value
})()`))
await sleep(500)
console.log('react value:', await evalJs(ws, `document.querySelector('input[id$="-research-tavily"]').value`))
await evalJs(ws, `(() => { const d = document.querySelector('[role="dialog"]'); return [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '保存')?.click() ?? 'NO_SAVE' })()`)
await sleep(2500)
console.log('ai_status:', await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_status', {}).then(s => JSON.stringify({ key_set: s.research?.tavily_key_set, engines: s.research?.engines, configured: s.configured }))`, 15000))
console.log('dialog still open:', await evalJs(ws, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`))
console.log('research msg:', await evalJs(ws, `(() => { const d = document.querySelector('[role="dialog"]'); if (!d) return 'CLOSED'; const p = [...d.querySelectorAll('p')].find(p => (p.textContent ?? '').length > 0 && (p.className ?? '').includes('danger')); return p?.textContent ?? 'no-msg' })()`))

try { spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
await sleep(2500)
try { ws.close() } catch {}
ai.close()
process.exit(0)
