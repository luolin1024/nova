// 诊断探针：chat 流式链路（无研究前置）——mock 收到什么、界面渲染什么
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
const PORT = 9481
const AI_PORT = 18101
const sleep = ms => new Promise(r => setTimeout(r, ms))

for (const d of [`${HOME}`, `${USERDATA}`, `${VAULT}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
fs.writeFileSync(`${HOME}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: 'http://127.0.0.1:18102', brave_base_url: '' } }))

const aiLog = []
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname.startsWith('/control')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ aiLog }))
      return
    }
    if (url.pathname.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"mock-chat"}]}'); return }
    if (url.pathname.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"index":0,"embedding":[1,0]}]}'); return }
    const users = (JSON.parse(body || '{}').messages ?? []).filter(m => m.role === 'user')
    const last = String(users.at(-1)?.content ?? '')
    aiLog.push({ last: last.slice(0, 80), roles: (JSON.parse(body || '{}').messages ?? []).map(m => m.role) })
    const answer = `这是流式回答的第一段，介绍增量索引。${'持续推送的内容。'.repeat(40)}结尾。`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const timer = setInterval(() => {
      if (i >= answer.length) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end(); return }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })}\n\n`)
      i += 12
    }, 10)
    res.on('close', () => clearInterval(timer))
  })
})
await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r))

function evalJs(ws, expression, timeoutMs = 20000) {
  return new Promise(resolve => {
    const id = ws._nextId++
    let done = false
    const onMsg = e2 => {
      const m = JSON.parse(e2.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (!done) { done = true; resolve(m.result?.exceptionDetails ? 'EXC:' + String(m.result.exceptionDetails?.exception?.description).slice(0, 150) : m.result?.result?.value ?? null) }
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
const consoleLog = []
ws.addEventListener('message', e2 => {
  const m = JSON.parse(e2.data)
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params?.type)) {
    consoleLog.push(`[console.${m.params.type}] ` + m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200))
  }
  if (m.method === 'Runtime.exceptionThrown') {
    consoleLog.push('[exception] ' + String(m.params?.exceptionDetails?.exception?.description ?? '').slice(0, 200))
  }
})
ws.send(JSON.stringify({ id: 900000, method: 'Runtime.enable' }))

await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
await evalJs(ws, `[...document.querySelectorAll('[role="dialog"] button')].find(b => ['继续','知道了','关闭'].includes((b.textContent ?? '').trim()))?.click()`)
await sleep(1200)
await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
await sleep(800)
console.log('aiLog before send:', JSON.stringify(aiLog))
console.log('dock:', await until(ws, `!!document.querySelector('aside textarea')`, 15000))
console.log('dock buttons:', await evalJs(ws, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return JSON.stringify([...d.querySelectorAll('button, [role="button"]')].map(b => ({ t: (b.textContent ?? '').trim().slice(0, 10), aria: b.getAttribute('aria-label'), disabled: b.disabled ?? null, tag: b.tagName }))) })()`))
console.log('send element:', await evalJs(ws, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); const el = [...d.querySelectorAll('*')].find(x => x.textContent?.trim() === '发送' && x.children.length === 0); if (!el) return 'NONE'; return JSON.stringify({ tag: el.tagName, parent: el.parentElement?.tagName, role: el.parentElement?.getAttribute('role'), cls: el.parentElement?.className?.slice(0, 60) }) })()`))
await evalJs(ws, `(() => {
  const ta = document.querySelector('aside textarea')
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
  setter.call(ta, '流式测试：请详细介绍增量索引机制')
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
console.log('click send:', await evalJs(ws, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); const b = [...d.querySelectorAll('button, [role="button"]')].find(x => (x.textContent ?? '').trim().includes('发送') && !(x.disabled ?? false)); if (!b) return 'NO_SEND'; b.click(); return 'CLICKED' })()`))
console.log('embed dialog:', await until(ws, `(() => {
  const d = [...document.querySelectorAll('[role="dialog"]')].find(x => (x.innerText ?? '').includes('语义检索'))
  if (!d) return false
  ;[...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '暂不，继续纯对话')?.click()
  return true
})()`, 15000, 300))
console.log('surfaces:', await evalJs(ws, `(() => {
  const els = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="AI 坞"], aside textarea')]
  return JSON.stringify(els.map(e => ({ tag: e.tagName, visible: !!e.offsetParent, ta: e.tagName === 'TEXTAREA' ? e.value.slice(0, 20) : undefined, len: e.innerText?.length ?? 0 })))
})()`))
console.log('ta value after click:', await evalJs(ws, `document.querySelector('aside[aria-label="AI 坞"] textarea')?.value ?? 'NO_TA'`))
console.log('selects:', await evalJs(ws, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return JSON.stringify([...d.querySelectorAll('select')].map(s => ({ v: s.value, opts: [...s.options].map(o => o.value) }))) })()`))
console.log('agent cards:', await evalJs(ws, `JSON.stringify([...document.querySelectorAll('[aria-label^="Agent 任务"]')].map(c => c.innerText.slice(0, 80)))`))
console.log('assistant bubbles:', await evalJs(ws, `(() => { const d = document.querySelector('aside[aria-label="AI 坞"]'); return JSON.stringify([...d.querySelectorAll('[role="status"], .whitespace-pre-wrap')].slice(0, 5).map(e => e.textContent?.slice(0, 40))) })()`))
for (let t = 0; t < 30; t++) {
  await sleep(3000)
  const state = await evalJs(ws, `(() => {
    const aside = document.querySelector('aside[aria-label="AI 坞"]')
    return JSON.stringify({
      len: aside?.innerText.length ?? 0,
      hasStop: [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '停止'),
      err: (aside?.innerText ?? '').match(/模型调用失败[^\\n]{0,40}|[^\\n]{0,30}失败[^\\n]{0,20}/)?.[0] ?? null,
      bubbles: [...(aside?.querySelectorAll('.whitespace-pre-wrap') ?? [])].map(e => (e.textContent ?? '').slice(0, 24)),
    })
  })()`)
  console.log(`t+${(t + 1) * 3}s`, state)
  const j = JSON.parse(state ?? '{}')
  if (t >= 5 && !j.hasStop && (j.len ?? 0) > 300) break
}
console.log('aiLog:', JSON.stringify((await (await fetch(`http://127.0.0.1:${AI_PORT}/control`)).json()).aiLog))
console.log('aside head:', await evalJs(ws, `(document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? '').slice(0, 400)`))
console.log('console/exceptions:', JSON.stringify(consoleLog, null, 1))
console.log('relay channel test:', await evalJs(ws, `(() => {
  const cbId = window.__TAURI_INTERNALS__.transformCallback(p => { (window.__evts = window.__evts ?? []).push(JSON.stringify(p).slice(0, 120)) })
  window.__evts = []
  window.__TAURI_INTERNALS__.invoke('ai_relay', { profile: 'chat', path: '/v1/chat/completions', body: JSON.stringify({ model: 'mock-chat', stream: true, messages: [{ role: 'user', content: 'ping' }] }), streamKey: 424242, onEvent: { id: cbId } })
  return 'INVOKED'
})()`, 30000))
await sleep(4000)
console.log('relay events:', await evalJs(ws, `JSON.stringify((window.__evts ?? []).slice(0, 5))`))
console.log('conversations:', await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_conversations', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r), e => 'ERR:' + e)`))

try { spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
await sleep(2500)
try { ws.close() } catch {}
ai.close()
process.exit(0)
