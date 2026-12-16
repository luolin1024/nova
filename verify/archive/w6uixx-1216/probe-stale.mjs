// 定向：面板旧查询结果是否滞留（zzz 查询下是否仍显示旧结果/错误结果）
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { chromium } from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.mjs'
const ROOT = path.resolve('../..'), DIR = path.resolve('.')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const CDP = 9441, AI_PORT = 18635
function startMockAI(port) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); setTimeout(() => res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })), 300); return }
      if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '回答。' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n'); res.end()
    })
  })
  return new Promise(r => server.listen(port, '127.0.0.1', () => r(server)))
}
const aiSrv = await startMockAI(AI_PORT)
const home = `${DIR}/run3/home`, userdata = `${DIR}/run3/userdata`, vault = `${DIR}/run3/vault`
for (const d of [home, userdata, `${vault}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${vault}/pages/其他笔记.md`, '# 其他笔记\n\n完全无关的内容，星星月亮。\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E', base_url: `http://127.0.0.1:${AI_PORT}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }, { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 }],
  active_chat_model_id: 'm1', active_embed_model_id: 'm2' }))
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
const until = async (expr, timeout = 20000, step = 250) => { for (let t = 0; t < timeout; t += step) { try { const v = await page.evaluate(expr); if (v) return v } catch {} await sleep(step) } return null }
const type = t => page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, ${JSON.stringify(t)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
const groups = () => page.evaluate(`[...document.querySelectorAll('[role="dialog"] [role="group"]')].map(g => ({ t: g.getAttribute('aria-label'), rows: [...g.querySelectorAll('[role="option"]')].map(r => r.textContent.slice(0, 30)) }))`)
const out = {}
try {
  await until(`!!document.querySelector('.ProseMirror')`, 60000, 500)
  await page.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
  await page.keyboard.press('Control+k')
  await until(`!!document.querySelector('[role="dialog"][aria-label="命令面板"]')`)
  await type('增量索引')
  await until(`[...document.querySelectorAll('[role="dialog"] [role="group"]')].some(g => g.getAttribute('aria-label') === '笔记')`, 8000, 200)
  await sleep(600)
  out.resultsFor = (await groups())
  await type('zzz完全无关查询词')
  await sleep(2500)
  out.stateAfterZzz = await page.evaluate(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.textContent.replace(/\\s+/g, ' ').slice(0, 260) : 'closed' })()`)
  out.groupsAfterZzz = await groups()
  await page.screenshot({ timeout: 10000 }).then(b => fs.writeFileSync(`${DIR}/shots/palette-stale-check.png`, b))
  console.log(JSON.stringify(out, null, 1))
} catch (e) { console.log('ERR', String(e).slice(0, 150)) }
finally {
  try { await page.context().browser()?.close() } catch {}
  spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
  await sleep(2500); aiSrv.close()
}
