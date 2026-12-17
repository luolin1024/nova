// T-171 诊断：真机复现「新会话卡死在原来的会话」——
// Electron 壳（生产 out/main）+ vite dev（本 worktree 前端，ELECTRON_RENDERER_URL 指路）+ 假模型（慢流）。
// 驱动：AI 标签 → 长问题流式中 → ＋新对话 → 再发一条 → dump store/DB，看消息落点与列表。
// 用法：node verify/run-sessionbg-1218/diag.mjs
import fs from 'node:fs'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const APP = path.join(ROOT, 'app')
const RUN = path.join(ROOT, 'verify/run-sessionbg-1218')
const PORT = { vite: 1421, cdp: 9421, ai: 1422 }
const sleep = ms => new Promise(r => setTimeout(r, ms))
for (const d of ['shots', 'diag-stage/home', 'diag-stage/userdata', 'diag-stage/vault/pages']) fs.mkdirSync(path.join(RUN, d), { recursive: true })

const V = `${RUN}/diag-stage/vault`.replace(/\\/g, '/')
const HOME = `${RUN}/diag-stage/home`
fs.writeFileSync(`${V}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${V}/pages/双链实践.md`, '# 双链实践\n\n双链与反链是本地知识库的基本连接。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({
  last_vault: V, recent_vaults: [V], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E 连接', base_url: `http://127.0.0.1:${PORT.ai}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }, { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 }],
  active_embed_model_id: 'm2',
  active_chat_model_id: 'm1',
}))

// ---------- 假模型：慢流（40ms/12字），长回答给流式中切会话留窗口 ----------
const ANSWERS = [
  '答一（会话A的背景任务）：' + '增量索引只重算变化的文件，其余保持原样。'.repeat(40),
  '答二（新会话B）：' + '双链与反链构成知识网络。'.repeat(40),
]
let aiN = 0
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })) }
    if (req.url.endsWith('/embeddings')) {
      const input = JSON.parse(body || '{}').input || ['']
      const vec = t => { const v = new Array(8).fill(0); for (let i = 0; i < String(t).length; i++) v[(String(t).charCodeAt(i) + i) % 8] += 1; return v }
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: input.map((t, i) => ({ index: i, embedding: vec(t) })) }))
    }
    const answer = ANSWERS[Math.min(aiN++, ANSWERS.length - 1)]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const t = setInterval(() => {
      if (i >= answer.length) { clearInterval(t); res.write('data: [DONE]\n\n'); res.end(); return }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 12) } }] })}\n\n`)
      i += 12
    }, 40)
    res.on('close', () => clearInterval(t))
  })
})
await new Promise(r => ai.listen(PORT.ai, '127.0.0.1', r))
console.log(`[mock-ai] :${PORT.ai}`)

// ---------- vite dev（本 worktree 前端） ----------
const vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(PORT.vite), '--strictPort'], { cwd: APP, stdio: 'ignore' })
let viteUp = false
for (let i = 0; i < 60 && !viteUp; i++) { try { viteUp = (await fetch(`http://localhost:${PORT.vite}/`)).ok } catch {} ; if (!viteUp) await sleep(500) }
console.log(`[vite] :${PORT.vite} ${viteUp ? 'up' : 'DOWN'}`)
if (!viteUp) process.exit(1)

// ---------- Electron 壳 + CDP ----------
const require = createRequire(path.join(APP, 'package.json'))
const { chromium } = require('playwright')
const { spawn: sp } = await import('node:child_process')
const electron = sp(path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe'),
  [`--remote-debugging-port=${PORT.cdp}`, `--user-data-dir=${RUN}/diag-stage/userdata`, path.join(ROOT, 'desktop/out/main/index.js')],
  { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: `http://localhost:${PORT.vite}` } })
let browser = null
for (let i = 0; i < 90 && !browser; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT.cdp}/json/list`)).json()
    if (list.some(t => t.type === 'page')) browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT.cdp}`)
  } catch {}
  if (!browser) await sleep(1000)
}
if (!browser) { vite.kill(); process.exit(1) }
const ctx = browser.contexts()[0]
const page = ctx.pages()[0] ?? (await ctx.newPage())
const shot = n => page.screenshot({ path: `${RUN}/shots/${n}.png` }).catch(() => {})
const evl = (fn, arg) => page.evaluate(fn, arg)
const until = async (expr, ms = 20000, step = 300) => {
  for (let t = 0; t < ms; t += step) { try { if (await page.evaluate(expr)) return true } catch {} ; await sleep(step) }
  return false
}
const store = async () => evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return {
  aiActiveId: s.aiActiveId,
  sessions: Object.fromEntries(Object.entries(s.aiSessions).map(([k, v]) => [k, { conversationId: v.conversationId, streaming: v.streaming, msgs: v.messages.map(m => `${m.role}:${(m.content ?? '').slice(0, 24)}…(${(m.content ?? '').length})`) }])),
  convs: s.aiConvs.map(c => ({ id: c.id, title: c.title })),
} })
const dbq = sql => { try { return execFileSync('python', ['-c', 'import sys,sqlite3,json;c=sqlite3.connect(sys.argv[1],timeout=15);c.execute("PRAGMA busy_timeout=12000");cur=c.execute(sys.argv[2]);print(json.dumps([list(map(str,r)) for r in cur.fetchall()],ensure_ascii=False))', `${V}/.nova/index.db`, sql], { encoding: 'utf8' }).trim() } catch (e) { return `ERR ${String(e).slice(0, 120)}` } }

// ---------- 驱动 ----------
await until(`!!document.querySelector('[aria-label="工作模式"]')`)
console.log('[app] mounted')
await sleep(1200)
console.log('[root]', await evl(async () => (await import('/src/lib/store.ts')).getState().root))
await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
await until(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`)
console.log('[ai-tab] open')
await shot('01-ai-tab-fresh')
console.log('[store fresh]', JSON.stringify(await store()))

// Q1 发送（慢流 ≈5s+）
const typeSend = async q => {
  await evl(q2 => { const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null); if (!ta) throw new Error('no composer'); ta.focus(); const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; st.call(ta, q2); ta.dispatchEvent(new Event('input', { bubbles: true })) }, q)
  await evl(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)?.click() })
  // 首问弹「启用语义检索」确认（ADR-048 情境触发）：点「暂不」放行纯对话
  for (let i = 0; i < 20; i++) {
    const gone = await evl(() => {
      const d = document.querySelector('[role="dialog"]')
      const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不'))
      if (b) { b.click(); return false }
      return !d || d.offsetParent === null
    })
    if (gone) break
    await sleep(300)
  }
}
const st = await evl(async () => { const b = await import('/src/lib/backend.ts'); return b.backend.aiStatus().catch(e => ({ ERR: String(e) })) })
console.log('[aiStatus]', JSON.stringify(st).slice(0, 300))
await typeSend('长任务一：讲讲索引原理')
await until(`(() => { const s = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); return !!s && s.offsetParent !== null && s.textContent.length > 40 })()`, 15000)
console.log('[store A-streaming]', JSON.stringify(await store()))
await shot('02-A-streaming')

// ＋新对话
await evl(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null); [...(root?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('新对话'))?.click() })
await sleep(800)
console.log('[store after-new-chat]', JSON.stringify(await store()))
await shot('03-after-new-chat')

// Q2 发送
await typeSend('长任务二：讲讲双链实践')
await until(`(() => { const s = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); return !!s && s.offsetParent !== null && s.textContent.includes('双链') })()`, 15000)
console.log('[store B-streaming]', JSON.stringify(await store()))
await shot('04-B-streaming')

// 等 A 流完（B 在前台）——观察 A 后台是否续跑：间隔 2s 两次读 A 的长度
const lenA = async () => evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return Object.values(s.aiSessions).find(x => (x.messages[0]?.content ?? '').includes('长任务一'))?.messages.at(-1)?.content.length ?? -1 })
const a1 = await lenA(); await sleep(2000); const a2 = await lenA(); await sleep(2500)
console.log('[A background growth]', a1, '->', a2, a2 > a1 ? '(续跑 ✓)' : '(停滞 ✗)')

await sleep(8000)
console.log('[store final]', JSON.stringify(await store()))
await shot('05-final')
console.log('[db convs]', dbq('SELECT id,title FROM ai_conversations ORDER BY id'))
console.log('[db msgs]', dbq('SELECT conversation_id, role, substr(content,1,20), length(content) FROM ai_messages ORDER BY id'))

// 切回 A（列表点开）验证消息完整性
await evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); const hit = Object.values(s.aiSessions).find(x => (x.messages[0]?.content ?? '').includes('长任务一')); if (hit?.conversationId) { const b = document.querySelector('aside[aria-label="会话列表"]'); const row = [...(b?.querySelectorAll('button') ?? [])].find(x => (x.title ?? '').length > 0); } })
await shot('06-done')

electron.kill(); vite.kill(); ai.close()
await sleep(1500)
console.log('[diag] done')
