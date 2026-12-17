// T-171 FunTest 定向小探针（d9e53aa433）：①绿点（规格形状 SSE：finish 块带 index:0）②H2 错误卡文案取证
// ③多会话实例里的停止语义（第 5 个复验样本）。用法：node verify/run-functest-t171-1218/probe-err.mjs
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../')
const APP = path.join(ROOT, 'app')
const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../run-functest-t171-1218')
const PORT = { vite: 14582, cdp: 9472, ai: 18773 }
const sleep = ms => new Promise(r => setTimeout(r, ms))
fs.rmSync(`${RUN}/err-stage`, { recursive: true, force: true })
for (const d of [`${RUN}/err-stage/home`, `${RUN}/err-stage/userdata`, `${RUN}/err-stage/vault/pages`]) fs.mkdirSync(d, { recursive: true })
const V = `${RUN}/err-stage/vault`.replace(/\\/g, '/')
const HOME = `${RUN}/err-stage/home`
fs.writeFileSync(`${V}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({
  last_vault: V, recent_vaults: [V], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E 连接', base_url: `http://127.0.0.1:${PORT.ai}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }, { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 }],
  active_embed_model_id: 'm2', active_chat_model_id: 'm1',
}))
const SHORT = '答甲。' + '苹果通常在秋季成熟，早晚温差利于上色。'.repeat(20) // ≈ 8s
const LONG = '答长。' + '香蕉室温存放即可，冷藏会加速表皮变黑。'.repeat(300) // ≈ 47s
const chunk = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })) }
    if (req.url.endsWith('/embeddings')) { const input = JSON.parse(body || '{}').input || ['']; res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: input.map((t, i) => ({ index: i, embedding: [1, 0] })) })) }
    if (body.includes('触发错误')) {
      // P2 复验场景：截断流（SSE 起了头、无 finish_reason 无 [DONE] 直接断）
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      chunk(res, { choices: [{ index: 0, delta: { content: '答到一半' } }] })
      return setTimeout(() => res.end(), 400)
    }
    const answer = body.includes('香蕉') ? LONG : SHORT
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const t = setInterval(() => {
      if (i >= answer.length) { clearInterval(t); chunk(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); chunk(res, {}); res.end(); return }
      chunk(res, { choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
      i += 12
    }, 100)
    res.on('close', () => clearInterval(t))
  })
})
await new Promise(r => ai.listen(PORT.ai, '127.0.0.1', r))
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(PORT.vite), '--strictPort'], { cwd: APP, stdio: 'ignore' })
let up = false
for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`http://localhost:${PORT.vite}/`)).ok } catch {} ; if (!up) await sleep(500) }
if (!up) process.exit(1)
console.log(`[vite] up`)
const require = createRequire(path.join(APP, 'package.json'))
const { chromium } = require('playwright')
const electron = spawn(path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe'),
  [`--remote-debugging-port=${PORT.cdp}`, `--user-data-dir=${RUN}/err-stage/userdata`, path.join(ROOT, 'desktop/out/main/index.js')],
  { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: `http://localhost:${PORT.vite}` } })
console.log(`[electron] pid=${electron.pid}`)
let browser = null
for (let i = 0; i < 90 && !browser; i++) { try { const l = await (await fetch(`http://127.0.0.1:${PORT.cdp}/json/list`)).json(); if (l.some(x => x.type === 'page')) browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT.cdp}`) } catch {} ; if (!browser) await sleep(1000) }
if (!browser) process.exit(1)
const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage()
const now = () => new Date().toISOString().slice(11, 23)
let failed = 0
const check = (n, ok, d = '') => { console.log(`[${now()}][${ok ? 'PASS' : 'FAIL'}] ${n}${d ? ' — ' + d : ''}`); if (!ok) failed++ }
const evl = (fn, a) => page.evaluate(fn, a)
const until = async (expr, ms = 20000, step = 300) => { for (let t = 0; t < ms; t += step) { try { if (await page.evaluate(expr)) return true } catch {} ; await sleep(step) } return false }
const shot = n => page.screenshot({ path: `${RUN}/shots/${n}.png`, timeout: 15000 }).catch(() => {})
const transcriptText = () => evl(`(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent ?? '')()`)
const send = async q => {
  await until(`(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].some(t => t.offsetParent !== null))()`, 15000)
  for (let a = 0; a < 6; a++) {
    const ok = await evl(q2 => { const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null); if (!ta) return false; ta.focus(); const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; st.call(ta, q2); ta.dispatchEvent(new Event('input', { bubbles: true })); return ta.value === q2 }, q)
    if (ok) break
    await sleep(400)
  }
  await until(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null); return b && !b.disabled })()`, 20000)
  await evl(`(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)?.click() })()`)
  for (let i = 0; i < 10; i++) { const g = await evl(`(() => { const d = document.querySelector('[role="dialog"]'); const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不')); if (b) { b.click(); return false } return !d || d.offsetParent === null })()`); if (g) break; await sleep(200) }
}
const newChat = () => evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null); [...(root?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('新对话'))?.click() })()`)

try {
  await until(`!!document.querySelector('[aria-label="工作模式"]')`, 60000)
  await evl(`(() => { const d = document.querySelector('[role="dialog"]'); [...(d?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('暂不'))?.click() })()`)
  check('清单0 booted+root', await until(`(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? true : null })()`, 60000, 300) === true)
  await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  await until(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`)
  await sleep(1200)

  // ① 绿点：规格形状 SSE 的成功回合，后台完成 → 绿点
  await send('请给我讲讲苹果的成熟季节')
  check('成功回合流式开始', await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).some(h => h.streaming) ? true : null })()`, 15000, 200) === true)
  await newChat()
  check('成功回合后台流终', await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).every(h => !h.streaming) ? true : null })()`, 30000, 300) === true)
  const rows1 = await evl(async () => { const m = await import('/src/lib/store.ts'); return m.aiConvRows(m.getState().root).map(r => `${r.title.slice(0, 6)}:${r.status ?? '-'}`) })
  const dotDom = await evl(`(() => !!document.querySelector('aside[aria-label="会话列表"] [aria-label="未读"]'))()`)
  check('清单4 成功后台完成 → 绿点（无伪 error 遮蔽）', dotDom === true && rows1.some(r => r.endsWith('unread')), `rows=${JSON.stringify(rows1)} domDot=${dotDom}`)
  await shot('e1-green-dot')

  // ② H2：错误回合 → 会话内错误卡文案取证
  await newChat()
  await send('请触发错误：触发错误测试')
  let errText = null
  const t0 = Date.now()
  while (Date.now() - t0 < 30000 && errText === null) {
    errText = await evl(`(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); const h = Object.entries(s.aiSessions).find(([, h]) => (h.messages[0]?.content ?? '').includes('触发错误')); return h && h[1].error ? h[1].error : null })()`)
    if (errText === null) await sleep(300)
  }
  check('H2 错误落到会话句柄', errText !== null, `err=${JSON.stringify(errText)}`)
  await sleep(800)
  const alertText = await evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"]'), ...document.querySelectorAll('section[aria-label="会话"]')].find(r => r.offsetParent !== null); const a = root?.querySelector('[role="alert"]'); return a ? a.textContent.slice(0, 220) : 'NO-ALERT' })()`)
  console.log(`[${now()}][H2-dump] alert=${JSON.stringify(alertText)} handleErr=${JSON.stringify(errText)}`)
  const hasEn = /finish_reason|upstream connect error/i.test(alertText)
  const hasCn = alertText.includes('E2E 连接') || alertText.includes('模型调用失败')
  check('H2 错误卡走中文归因（含连接名/模型调用失败前缀，非裸英文直出）', errText !== null && hasCn && !hasEn, `cn=${hasCn} en=${hasEn}`)
  await shot('e2-error-card')

  // ③ 多会话实例的停止（第 5 样本）：错误会话在场后，新会话长流 → 停止
  await newChat()
  await send('请给我讲讲香蕉的保存方法')
  check('长流开始', await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).some(h => h.streaming) ? true : null })()`, 15000, 200) === true)
  const lenBefore = await evl(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).find(h => h.streaming)?.messages.at(-1)?.content.length ?? 0 })()`)
  await evl(`(() => { const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button, section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '停止' && x.offsetParent !== null); b?.click() })()`)
  const stopped = await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).every(h => !h.streaming) ? true : null })()`, 12000, 200)
  await sleep(2500)
  const lenAfter = await evl(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).find(h => (h.messages[0]?.content ?? '').includes('香蕉'))?.messages.at(-1)?.content.length ?? -1 })()`)
  check('清单5 多会话实例点终止真停（12s 内停流 + 输出冻结）', stopped === true && lenAfter === lenBefore, `stopped=${stopped} len ${lenBefore}→${lenAfter}`)
  await shot('e3-stop')

  console.log(failed === 0 ? '[MINI] ALL PASS' : `[MINI] ${failed} FAIL`)
} finally {
  spawn('taskkill', ['/F', '/T', '/PID', String(electron.pid)], { stdio: 'ignore' })
  vite.kill()
  ai.close()
  await sleep(3000)
  console.log('[cleanup] done')
}
process.exit(failed === 0 ? 0 : 1)
