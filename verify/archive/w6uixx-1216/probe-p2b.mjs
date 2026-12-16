// P2-B 定向复验：失败卡缺 Key 真按钮 + 深链研究设置
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { chromium } from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.mjs'
const ROOT = path.resolve('../..'), DIR = path.resolve('.')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const CDP = 9445, AI_PORT = 18639, SEARCH_401 = 18697
function startMockAI(port) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = c => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x?.text ?? JSON.stringify(x)).join('') : String(c ?? '')))
      const user = msgs.filter(m => m.role === 'user').map(m => flat(m.content)).join('\n')
      const answer = user.includes('拆成 3 到 8 条') ? JSON.stringify(['子问题一', '子问题二', '子问题三']) : '普通回答。'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) { clearInterval(timer); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); res.end(); return }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
        i += 12
      }, 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise(r => server.listen(port, '127.0.0.1', () => r(server)))
}
const s401 = http.createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ detail: 'Invalid API key' })) })
await new Promise(r => s401.listen(SEARCH_401, '127.0.0.1', r))
const aiSrv = await startMockAI(AI_PORT)
const home = `${DIR}/run6/home`, userdata = `${DIR}/run6/userdata`, vault = `${DIR}/run6/vault`
for (const d of [home, userdata, `${vault}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E', base_url: `http://127.0.0.1:${AI_PORT}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }, { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 }],
  active_chat_model_id: 'm1', active_embed_model_id: 'm2' }))
fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_401}`, brave_base_url: '' } }))
const child = spawn(path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'), [`--remote-debugging-port=${CDP}`, `--user-data-dir=${userdata}`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')], {
  cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', 'ignore', 'ignore'],
  env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: `${DIR}/bin/nova-core.exe` },
})
let page = null
for (let i = 0; i < 90 && !page; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
    if (list.some(t => t.type === 'page')) {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`)
      page = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
    }
  } catch {}
  if (!page) await sleep(1000)
}
const DOCK = 'aside[aria-label="AI 坞"]'
const until = async (expr, timeout = 30000, step = 300) => { for (let t = 0; t < timeout; t += step) { try { const v = await page.evaluate(expr); if (v) return v } catch {} await sleep(step) } return null }
const shot = async n => fs.writeFileSync(`${DIR}/shots/${n}.png`, await page.screenshot({ timeout: 15000 }))
const out = {}
try {
  await until(`!!document.querySelector('.ProseMirror')`, 60000, 500)
  await page.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
  await page.keyboard.press('Control+j')
  await until(`!!document.querySelector('${DOCK} textarea')`)
  await page.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  await sleep(600)
  for (let i = 0; i < 10; i++) {
    const on = await page.evaluate(`(() => { const b = [...document.querySelectorAll('${DOCK} button[role="switch"]')].find(b => b.textContent.trim() === '研究'); if (!b) return null; if (b.getAttribute('aria-checked') === 'true') return true; b.click(); return false })()`)
    if (on === true) break
    await sleep(500)
  }
  await page.evaluate(`(() => { const ta = document.querySelector('${DOCK} textarea'); ta.focus(); const s = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; s.call(ta, '/knowledge-research 复验缺Key失败卡'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('${DOCK} button')].find(b => (b.textContent ?? '').trim() === '开始研究'); b?.click(); return !!b })()`)
  // 等「失败」卡出现且带「研究搜索」按钮
  const keyBtn = await until(`(() => { const cs = [...document.querySelectorAll('${DOCK} [aria-label^="研究任务"]')]; const c = cs.find(x => x.textContent.includes('失败')); if (!c) return null; const b = [...c.querySelectorAll('button')].find(x => x.textContent.includes('研究搜索')); return b ? b.tagName : null })()`, 180000, 800)
  out.keyBtnTag = keyBtn
  await page.evaluate(`(() => { const cs = [...document.querySelectorAll('${DOCK} [aria-label^="研究任务"]')]; const c = cs.find(x => x.textContent.includes('失败')); c?.scrollIntoView({ block: 'start' }); return true })()`)
  await sleep(400)
  await shot('reverify-failed-keybtn')
  if (keyBtn === 'BUTTON') {
    await page.evaluate(`(() => { const cs = [...document.querySelectorAll('${DOCK} [aria-label^="研究任务"]')]; const c = cs.find(x => x.textContent.includes('失败')); [...c.querySelectorAll('button')].find(x => x.textContent.includes('研究搜索')).click(); return true })()`)
    const opened = await until(`(() => { const d = document.querySelector('[role="dialog"][aria-label="设置"]'); return d && d.textContent.includes('研究搜索') ? true : null })()`, 12000, 300)
    out.settingsDeeplink = !!opened
    await sleep(400)
    await shot('reverify-settings-deeplink')
  }
  console.log(JSON.stringify(out))
} catch (e) {
  console.log('ERR', String(e).slice(0, 220))
  await shot('p2b-error').catch(() => {})
} finally {
  try { await page.context().browser()?.close() } catch {}
  spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  await sleep(3000)
  aiSrv.close(); s401.close()
  fs.writeFileSync(`${DIR}/p2b-out.json`, JSON.stringify(out, null, 2))
}
