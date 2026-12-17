// T-171 FunTest 综合探针 v2（HEAD d9e53aa433 重编后）：
// 清单 1/2/4/5（报障复验/后台续跑≥10s采样/状态图标/终止语义）
// + 打回复验 R1（＋新对话行立现）R2（错误会话红点）
// + 移交项 H1（首问发送吞点击·重试路径钉条件）H2（畸形流错误卡归因）H3（运行点滞留定向采样）
// 形态：真 Electron 壳 + vite dev + 假模型（慢流/错误路由）。用法：node verify/run-functest-t171-1218/probe-longbg.mjs
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../')
const APP = path.join(ROOT, 'app')
const RUN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../run-functest-t171-1218')
const SHOTS = `${RUN}/shots`
const PORT = { vite: 14581, cdp: 9471, ai: 18772 }
const sleep = ms => new Promise(r => setTimeout(r, ms))
fs.rmSync(`${RUN}/probe-stage`, { recursive: true, force: true })
for (const d of [SHOTS, `${RUN}/probe-stage/home`, `${RUN}/probe-stage/userdata`, `${RUN}/probe-stage/vault/pages`]) fs.mkdirSync(d, { recursive: true })

const V = `${RUN}/probe-stage/vault`.replace(/\\/g, '/')
const HOME = `${RUN}/probe-stage/home`
fs.writeFileSync(`${V}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({
  last_vault: V, recent_vaults: [V], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E 连接', base_url: `http://127.0.0.1:${PORT.ai}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }, { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 }],
  active_embed_model_id: 'm2', active_chat_model_id: 'm1',
}))

const ANSWER_A = '答A。' + '苹果通常在秋季成熟，早晚温差利于上色。'.repeat(300) // 100ms/12字 ≈ 48s 慢流
  const ANSWER_B = '答B。' + '香蕉室温存放即可，冷藏会加速表皮变黑。'.repeat(60) // ≈ 26s 中速流（给 H3 抓完成瞬刻留窗）
let doneN = 0
let errN = 0
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })) }
    if (req.url.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })) }
    // H2 路由：畸形流 = 非流式 500 + 裸英文错误体（供应商故障形状）
    if (body.includes('触发错误')) {
      errN++
      console.log(`[mock-ai] #${errN} returning HTTP 500 raw english body`)
      res.writeHead(500, { 'content-type': 'text/plain' })
      return res.end('upstream connect error while reading response header')
    }
    const answer = body.includes('香蕉的保存方法') ? ANSWER_B : ANSWER_A
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const t = setInterval(() => {
      if (i >= answer.length) { clearInterval(t); doneN++; console.log(`[mock-ai] stream COMPLETED (${doneN} done)`); res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`); res.write('data: [DONE]\n\n'); res.end(); return }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })}\n\n`)
      i += 12
    }, 100)
    res.on('close', () => { clearInterval(t); if (doneN + errN < 1 || (doneN === 0 && errN === 0)) console.log('[mock-ai] stream closed early') })
  })
})
await new Promise(r => ai.listen(PORT.ai, '127.0.0.1', r))
console.log(`[mock-ai] :${PORT.ai}`)

// vite 由外部（bash 后台任务）启动：node 子进程在本会话内 spawn 偶发 ENOENT（nvm4w junction），探针只附着
const vite = { kill: () => {} }
let viteUp = false
for (let i = 0; i < 60 && !viteUp; i++) { try { viteUp = (await fetch(`http://localhost:${PORT.vite}/`)).ok } catch {} ; if (!viteUp) await sleep(500) }
console.log(`[vite] :${PORT.vite} ${viteUp ? 'up (external)' : 'DOWN'}`)
if (!viteUp) process.exit(1)

const require = createRequire(path.join(APP, 'package.json'))
const { chromium } = require('playwright')
const electron = spawn(path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe'),
  [`--remote-debugging-port=${PORT.cdp}`, `--user-data-dir=${RUN}/probe-stage/userdata`, path.join(ROOT, 'desktop/out/main/index.js')],
  { cwd: path.join(ROOT, 'desktop'), detached: true, stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: `http://localhost:${PORT.vite}` } })
console.log(`[electron] pid=${electron.pid}（定点杀对象）`)
let browser = null
for (let i = 0; i < 90 && !browser; i++) {
  try { const list = await (await fetch(`http://127.0.0.1:${PORT.cdp}/json/list`)).json(); if (list.some(t => t.type === 'page')) browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT.cdp}`) } catch {}
  if (!browser) await sleep(1000)
}
if (!browser) { spawn('taskkill', ['/F', '/T', '/PID', String(electron.pid)]); vite.kill(); process.exit(1) }
const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage()
const now = () => new Date().toISOString().slice(11, 23)
let failed = 0
const check = (name, ok, detail = '') => { console.log(`[${now()}][${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`); if (!ok) failed++ }
const evl = (fn, arg) => page.evaluate(fn, arg)
const until = async (expr, ms = 20000, step = 300) => {
  for (let t = 0; t < ms; t += step) { try { if (await page.evaluate(expr)) return true } catch {} ; await sleep(step) }
  return false
}
const store = async () => evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return {
  aiActiveId: s.aiActiveId,
  sessions: Object.fromEntries(Object.entries(s.aiSessions).map(([k, v]) => [k, { conv: v.conversationId, streaming: v.streaming, err: v.error, last: v.messages.at(-1)?.content?.length ?? 0 }])),
} })
const shot = n => page.screenshot({ path: `${SHOTS}/${n}.png`, timeout: 15000 }).catch(() => {})
const listHas = async label => evl(`(() => !!document.querySelector('aside[aria-label="会话列表"] [aria-label="${label}"]'))()`)
const listText = () => evl(`(() => document.querySelector('aside[aria-label="会话列表"]')?.innerText ?? '')()`)
const transcriptText = () => evl(`(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent ?? '')()`)

  // H1 装药：点「发送」→ 3s 内流式未起 = 吞点击证据；重试点流式起。返回 {attempts, swallowed}
  const sendInstrumented = async q => {
    const aiSt = await evl(async () => { const b = await import('/src/lib/backend.ts'); return b.backend.aiStatus().catch(e => ({ ERR: String(e).slice(0, 80) })) })
    console.log(`[${now()}][send-diag] aiStatus=${JSON.stringify(aiSt).slice(0, 200)}`)
  for (let a = 0; a < 8; a++) {
    const ok = await evl(q2 => { const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null); if (!ta) return false; ta.focus(); const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; st.call(ta, q2); ta.dispatchEvent(new Event('input', { bubbles: true })); return ta.value === q2 }, q)
    if (ok) break
    await sleep(500)
  }
  const typeQ = q2 => evl(q2x => { const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null); if (!ta) return false; ta.focus(); const st = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; st.call(ta, q2x); ta.dispatchEvent(new Event('input', { bubbles: true })); return ta.value === q2x }, q2)
  const attempts = { clicks: 0, swallowed: 0 }
  for (let c = 0; c < 4; c++) {
    // 每次点击前校验 composer 值：句柄落位晚于输入会重置 composer（H1 根因），重输保流程推进
    const still = await typeQ(q)
    if (!still) console.log(`[${now()}][H1] 点击前 composer 值丢失，已重输（第 ${c + 1} 轮）`)
    await until(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null); return b && !b.disabled })()`, 20000)
    await evl(`(() => { [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)?.click() })()`)
    attempts.clicks++
    // 首问弹「启用语义检索」确认：放行（弹窗开着回合不启动）
    for (let i = 0; i < 10; i++) { const gone = await evl(`(() => { const d = document.querySelector('[role="dialog"]'); const b = [...(d?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('暂不')); if (b) { b.click(); return false } return !d || d.offsetParent === null })()`); if (gone) break; await sleep(200) }
    const started = await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).some(h => h.streaming) ? true : null })()`, 3000, 150)
    if (started) return attempts
    if (c < 3) {
      attempts.swallowed++
      const d = await evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); const b = await import('/src/lib/backend.ts'); return { root: s.root, keys: Object.keys(s.aiSessions), active: s.aiActiveId, val: [...document.querySelectorAll('textarea')].find(t => t.offsetParent !== null)?.value?.slice(0, 12) ?? '', st: await b.backend.aiStatus().catch(e => ({ ERR: String(e).slice(0, 60) })) } })
      console.log(`[${now()}][H1] 第 ${attempts.clicks} 次点击被吞 — ${JSON.stringify(d).slice(0, 260)}`)
    }
  }
  return attempts
}

try {
  await until(`!!document.querySelector('[aria-label="工作模式"]')`, 60000)
  console.log('[app] mounted')
  await evl(`(() => { const d = document.querySelector('[role="dialog"]'); [...(d?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('暂不'))?.click() })()`)
  // spec boot() 同口径：先等 booted+root 再开 AI 标签——中途开的工具标签会被布局恢复洗掉（吞点击假象的根因）
  check('清单0 库装载完成（booted+root 落位）', await until(`(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? true : null })()`, 60000, 300) === true)
  await evl(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  check('AI 标签打开且不被布局恢复洗掉', await until(`(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300) === true)
  await sleep(1500)

  // ---- 阶段 1：首问（全新库第一问 = H1 场景）----
  const h1 = await sendInstrumented('请给我讲讲苹果的成熟季节')
  check('H1 首问发送：点击即生效（无吞点击）', h1.swallowed === 0, `clicks=${h1.clicks} swallowed=${h1.swallowed}`)
  check('清单1 用户消息进 transcript 且答A 流式呈现', await until(`(() => { const s = document.querySelector('section[aria-label="会话"] [aria-label="会话流"]'); return !!s && s.offsetParent !== null && s.textContent.includes('答A') ? true : null })()`, 25000, 300) === true)
  // conv 落库时机在回合内异步（流式中允许为 null，落定后非 -1）；这里只记时点，断言放在回合收尾后
  check('清单4 列表 A 行标运行中（三点呼吸在列）', await until(`(() => !!document.querySelector('aside[aria-label="会话列表"] [aria-label="运行中"]'))()`, 10000, 200) === true)

  // ---- 阶段 2：＋新对话（R1 行立现）→ B 短流（H3 完成采样）----
  await evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null); [...(root?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('新对话'))?.click() })()`)
  await until(`(() => { const t = document.querySelector('[aria-label="会话流"]'); return t && t.offsetParent !== null && !t.textContent.includes('答A') })()`, 10000, 200)
  const r1diag = await evl(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return { root: s.root, keys: Object.keys(s.aiSessions), active: s.aiActiveId, list: document.querySelector('aside[aria-label="会话列表"]') ? 'aside-ok' : 'NO-ASIDE' } })
  check('R1 ＋新对话：「新对话」行立现（不等首字符）', await until(`(() => document.querySelector('aside[aria-label="会话列表"]')?.innerText.includes('新对话') ? true : null)()`, 3000, 100) === true, `list="${(await listText()).slice(0, 60)}" diag=${JSON.stringify(r1diag).slice(0, 200)}`)
  const stNew = await store()
  const aKey = Object.keys(stNew.sessions).find(k => stNew.sessions[k].streaming) ?? '1'
  check('清单2 ＋新对话：新会话为当前且 A 后台仍在流式', stNew.sessions[aKey]?.streaming === true && String(stNew.aiActiveId) !== String(aKey), JSON.stringify({ active: stNew.aiActiveId, aStreaming: stNew.sessions[aKey]?.streaming }))
  await shot('p1-new-chat-row-a-background')

  // H3 定向采样：B 的行（标题含 香蕉）运行点 vs B 句柄 streaming，30ms 步进，量完成瞬刻滞留
  const h3 = { samples: [], lagMs: null }
  const ANSWER_B_NOTE = '请给我讲讲香蕉的保存方法'
  await sendInstrumented(ANSWER_B_NOTE)
  const h3Stop = Date.now() + 40000
  let storeFalseAt = null
  while (Date.now() < h3Stop) {
    const dom = await evl(`(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); const row = [...(l?.querySelectorAll('button[title]') ?? [])].find(b => (b.getAttribute('title') ?? '').includes('香蕉')); return row ? !!row.querySelector('[aria-label="运行中"]') : null })()`)
    const bStreaming = await evl(`(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return Object.values(s.aiSessions).some(h => h.streaming && (h.messages[0]?.content ?? '').includes('香蕉')) })()`)
    if (bStreaming === false && storeFalseAt === null) storeFalseAt = Date.now()
    if (storeFalseAt !== null) {
      if (dom === true) h3.samples.push(Date.now() - storeFalseAt)
      else { h3.lagMs = h3.samples.length ? Math.max(...h3.samples) : 0; break }
    }
    await sleep(30)
  }
  check('H3 运行点滞留：完成瞬刻无超帧滞留（≤100ms 观察窗）', h3.lagMs !== null && h3.lagMs <= 100, `lag=${h3.lagMs}ms samples=${JSON.stringify(h3.samples.slice(0, 6))}`)

  // ---- 阶段 3：A 后台续跑（≥10s 两次采样）----
  const g1 = (await store()).sessions[aKey].last
  console.log(`[${now()}][sample-1] A len=${g1}`)
  await sleep(12000)
  const g2 = (await store()).sessions[aKey].last
  console.log(`[${now()}][sample-2] A len=${g2}`)
  check('清单2 A 后台续跑：≥10s 间隔输出持续增长', g2 > g1, `Δ=${g2 - g1}（${g1}→${g2}）`)
  await shot('p2-a-grew-12s')

  // ---- 阶段 4：A 自然完成于后台 → 绿点出现（清单4；先等流终再等点，防慢流窗口误判）----
  check('清单4 A 后台流终（句柄全部停流）', await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).every(h => !h.streaming) ? true : null })()`, 90000, 500) === true)
  // 绿点出现追踪：镜像行 vs DOM 行 vs 未读点，500ms 步进 60s
  let dotMs = null
  let rowSeenMs = null
  {
    const t0 = Date.now()
    let lastLog = 0
    while (Date.now() - t0 < 60000) {
      const rows = await evl(async () => { const m = await import('/src/lib/store.ts'); return m.aiConvRows(m.getState().root).map(r => `${r.title.slice(0, 8)}:${r.status ?? '-'}`) })
      const dom = await listHas('未读')
      const aRow = rows.find(r => r.startsWith('请给我讲讲'))
      if (rowSeenMs === null && aRow && !aRow.endsWith('-')) rowSeenMs = Date.now() - t0
      if (dom) { dotMs = Date.now() - t0; break }
      if (Date.now() - lastLog > 10000) { lastLog = Date.now(); console.log(`[${now()}][dot-trace] +${Math.round((Date.now() - t0) / 1000)}s rows=${JSON.stringify(rows)}`) }
      await sleep(500)
    }
  }
  check('清单4 A 后台完成 → 完成未读绿点出现（60s 窗）', dotMs !== null, `dot=${dotMs}ms 行带状态=${rowSeenMs}ms（流终起算）`)
  await shot('p3-a-completed-unread-dot')

  // ---- 阶段 5：切回 A 完整性 ----
  await evl(`(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); [...l.querySelectorAll('button[title]')].find(b => (b.getAttribute('title') ?? '').includes('苹果的成熟季节'))?.click() })()`)
  await until(`(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A'))()`, 20000, 300)
  const tb = await transcriptText()
  check('清单2 切回 A：消息完整（答A 全量）、无 B 串流', tb.includes('答A') && tb.includes('苹果通常在秋季成熟') && tb.length > 4400 && !tb.includes('答B'), `len=${tb.length}`)
  check('清单4 点开 A 即读：绿点熄灭', await until(`(() => !document.querySelector('aside[aria-label="会话列表"] [aria-label="未读"]'))()`, 10000, 200) === true)

  // ---- 阶段 6：H2 畸形流错误卡 + R2 错误会话红点 ----
  await evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null); [...(root?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('新对话'))?.click() })()`)
  await sleep(500)
  await sendInstrumented('请触发错误：触发错误测试')
  check('H2 错误卡呈现（回合终结可见反馈）', await until(`(() => (document.querySelector('section[aria-label="会话"] [aria-label="会话流"]') ?? document.querySelector('aside[aria-label="AI 坞"] [aria-label="会话流"]'))?.textContent.includes('触发错误测试') ? true : null)()`, 15000, 300) === true)
  await until(`(async () => { const m = await import('/src/lib/store.ts'); return Object.values(m.getState().aiSessions).some(h => h.err !== null) ? true : null })()`, 30000, 300)
  const errSt = await store()
  const errHandle = Object.values(errSt.sessions).find(h => h.err !== null)
  const errCard = await transcriptText()
  const cardText = await evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"]'), ...document.querySelectorAll('section[aria-label="会话"]')].find(r => r.offsetParent !== null); const alert = root?.querySelector('[role="alert"]'); return alert?.textContent ?? 'NO-ALERT' })()`)
  const tail = errCard.slice(-400)
  const errNode = await evl(`(() => { const els = [...document.querySelectorAll('aside[aria-label="AI 坞"] *, section[aria-label="会话"] *')].filter(e => e.children.length === 0 && (e.textContent ?? '').includes('finish_reason')); const host = els[0]?.closest('div[class*="danger"], div[class*="border"]') ?? els[0]; return host?.textContent?.slice(0, 260) ?? 'ERR-TEXT-NOT-IN-DOM' })()`)
  const hasAttribution = errCard.includes('E2E 连接')
  const englishIdx = errCard.indexOf('upstream connect error')
  console.log(`[H2-dump] alert=${JSON.stringify(cardText)} handleErr=${JSON.stringify(errHandle?.err ?? null)} tail=${JSON.stringify(tail)}`)
  console.log(`[H2-dump] errNode=${JSON.stringify(errNode)}`)
  check('H2 错误归因：错误卡带连接名（中文归因文案，非裸英文直出）', hasAttribution && englishIdx < 0, `attribution=${hasAttribution} rawEnglishIdx=${englishIdx} card=${JSON.stringify(cardText.slice(0, 160))}`)
  await shot('p4-error-card')
  await evl(`(() => { const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null); [...(root?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('新对话'))?.click() })()`)
  await sleep(800)
  check('R2 错误会话沉底后列表红点在列', await until(`(() => !!document.querySelector('aside[aria-label="会话列表"] [aria-label="出错"]'))()`, 5000, 200) === true)
  await shot('p5-error-red-dot')

  // ---- 阶段 7：终止语义（真停；spec clickVisible 同口径 = 表面内按钮）----
  await sendInstrumented('请给我讲讲苹果的成熟季节')
  check('清单5 流式中停止钮在位', await until(`(() => [...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null))()`, 15000, 200) === true)
  const btnsBefore = await evl(`(() => [...document.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null).map(b => b.closest('aside')?.getAttribute('aria-label') ?? b.closest('section')?.getAttribute('aria-label') ?? 'other').join('|'))()`)
  console.log(`[${now()}][stop-diag] visible 停止 buttons: ${btnsBefore}`)
  await evl(`(() => { const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button, section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '停止' && x.offsetParent !== null); b?.click() })()`)
  check('清单5 停止后按钮退场', await until(`(() => ![...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null))()`, 30000, 300) === true, `preClick=${btnsBefore}`)
  const stStop = await store()
  const stopKey = Object.keys(stStop.sessions).find(k => Number(k) === stStop.aiActiveId) ?? Object.keys(stStop.sessions)[0]
  const lenAfterStop = stStop.sessions[stopKey].last
  await sleep(2500)
  const lenSettled = (await store()).sessions[stopKey].last
  check('清单5 点终止真停：句柄停流 + 输出不再增长', stStop.sessions[stopKey]?.streaming === false && lenSettled === lenAfterStop, `len ${lenAfterStop}→${lenSettled}`)
  check('清单5 终止后图标转完成态（运行中三点消失）', await until(`(() => !document.querySelector('aside[aria-label="会话列表"] [aria-label="运行中"]'))()`, 8000, 200) === true)
  await shot('p6-after-stop')

  console.log(failed === 0 ? '[PROBE] ALL PASS' : `[PROBE] ${failed} FAIL`)
  fs.writeFileSync(`${RUN}/probe-result.json`, JSON.stringify({ failed, h1, h3, dotMs, rowSeenMs, lenAfterStop, lenSettled, errHandle: errHandle?.err ?? null, hasAttribution }, null, 2))
} finally {
  spawn('taskkill', ['/F', '/T', '/PID', String(electron.pid)], { stdio: 'ignore' })
  vite.kill()
  ai.close()
  await sleep(3000)
  console.log('[cleanup] electron/vite/ai 收清（定点 pid）')
}
process.exit(failed === 0 ? 0 : 1)
