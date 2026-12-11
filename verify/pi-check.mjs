// Pi Runtime（ADR-053）真机冒烟：隔离实例（NOVA_HOME/WUDF 前缀）+ CDP 9349 + 原生 tool calling mock。
// 链路：前端 pi-agent-core Agent → openai-completions（StreamOptions.fetch）→ Rust ai_relay 中继
// → mock（第一轮回原生 tool_calls: nova__search_notes）→ 应用经 ai_search_notes（Rust）执行内置检索
// → 第二轮请求带 role:"tool" 结果 → mock 引用命中作答 → 流式 delta / 步骤 / 落库 / 取消 / write 通道。
// 断言红线：mock 收到的请求无 Authorization 头（Key 只在 Rust）；tools 参数走原生 function calling。
// 用法：node verify/pi-check.mjs（需先构建 debug exe：cargo build，并起 pnpm dev 于 1420）
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_PI_EXE ?? `${process.env.TEMP ?? process.env.TMP}/nova-rig/target/debug/app.exe`
const RUN = `${ROOT}/verify/run-review/pi`
const PORT = 9349
const AI_PORT = 18085
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 合成语料（与 n4 同构：实体长文 + 方法论短笔记群） ----------
const VAULT = `${RUN}/vault`
const entityBody = [
  '# 2025-10-23-美的公司分析',
  '',
  '今年对美的做了一次完整的基本面研究，记录如下。',
  '',
  ...Array.from({ length: 8 }, (_, i) =>
    `第${i}节。这一节记录当时收集的资料要点与行业背景信息，包括白电市场的规模、渠道结构、原材料价格走势，以及当时的汇率环境。这些内容与估值判断关系不大，但保留了完整的档案。\n`),
  '结论：把美的列入了关注清单，等待合适的投资价格。',
].join('\n')
const methods = [
  ['20-Areas/01-投资/方法论/分析方法笔记.md', '# 分析方法笔记\n\n分析方法三步：拆解、对比、归纳。分析方法要成套，分析方法重在练，分析方法服务于结论。'],
  ['20-Areas/01-投资/方法论/选股方法论.md', '# 选股方法论\n\n看公司的商业模式，看公司的竞争壁垒，看公司的管理层。选公司先看生意再做决定。'],
  ['20-Areas/01-投资/方法论/护城河笔记.md', '# 护城河笔记\n\n护城河来自品牌、成本与网络效应。公司的护城河要年年复核。'],
  ['20-Areas/01-投资/方法论/管理层评估.md', '# 管理层评估\n\n管理层看诚信与配置能力。评估一家公司先看管理层的历史决策。'],
  ['20-Areas/01-投资/方法论/投资决策清单.md', '# 投资决策清单\n\n投资之前过一遍清单：投资逻辑、投资价格、投资期限。投资清单是纪律。'],
  ['20-Areas/01-投资/方法论/仓位纪律.md', '# 仓位纪律\n\n分批建仓，投资仓位跟着确定性与价格走。投资纪律高于观点。'],
  ['20-Areas/01-投资/方法论/卖出原则.md', '# 卖出原则\n\n基本面变了、价格到了、更好的标的出现，三者居其一才考虑卖出。'],
  ['20-Areas/01-投资/方法论/复盘模板.md', '# 复盘模板\n\n每笔投资之后写复盘：投资的依据、后来的变化、下一次改进什么，复盘跟投资一一对应。'],
  ['20-Areas/01-投资/方法论/估值入门.md', '# 估值入门\n\n估值一家公司：相对估值与绝对估值。估值是工具，给公司出价前先算两遍。'],
  ['20-Areas/01-投资/方法论/行业研究框架.md', '# 行业研究看格局、看渗透率、看产业链，研究框架按行业裁剪。'],
]
fs.mkdirSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录`, { recursive: true })
fs.writeFileSync(`${VAULT}/20-Areas/01-投资/价值投资/投资记录/2025-10-23-美的公司分析.md`, entityBody)
for (const [rel, body] of methods) {
  fs.mkdirSync(`${VAULT}/${rel.replace(/\/[^/]+$/, '')}`, { recursive: true })
  fs.writeFileSync(`${VAULT}/${rel}`, body)
}

// ---------- mock：原生 function calling 两轮环；可切慢速流给取消用例 ----------
const DIM = 16
const vec = t => { const v = new Array(DIM).fill(0); for (let i = 0; i < t.length; i++) v[(t.charCodeAt(i) + i) % DIM] += 1; const n = Math.hypot(...v) || 1; return v.map(x => x / n) }
const requests = [] // {tools: string[], auth: string|null, round2: boolean, toolMsg: string|null, model: string|null}
let slow = false
let expectHit = '2025-10-23-美的公司分析.md'
const ai = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/embeddings')) {
      const input = JSON.parse(body || '{}').input || ['']
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: input.map(t => ({ index: 0, embedding: vec(String(t)) })) }))
      return
    }
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
    if (req.url.endsWith('/chat/completions')) {
      const parsed = JSON.parse(body || '{}')
      const toolMsg = (parsed.messages ?? []).filter(m => m.role === 'tool').map(m => String(m.content ?? '')).join('\n') || null
      requests.push({
        tools: (parsed.tools ?? []).map(t => t?.function?.name),
        auth: req.headers.authorization ?? null,
        model: parsed.model ?? null,
        round2: !!toolMsg,
        toolMsg,
      })
      let answer
      if (toolMsg) {
        answer = toolMsg.includes(expectHit)
          ? '命中：你对美的公司做过一轮投资分析，记录见 2025-10-23-美的公司分析。'
          : '两轮检索后没有找到相关记录。'
      } else {
        answer = '让我先在库里查一下「美的」的记录。'
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      if (!toolMsg) {
        // 第一轮：原生 function calling（OpenAI 流式 tool_calls 增量）
        send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'nova__search_notes', arguments: '{"query":"美的"}' } }] } }] })
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      // 第二轮：正文分块流出（慢速模式给取消用例留窗口）
      let i = 0
      const gap = slow ? 120 : 10
      const timer = setInterval(() => {
        if (i >= answer.length) { clearInterval(timer); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); res.end(); return }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 8) } }] })
        i += 8
      }, gap)
      res.on('close', () => clearInterval(timer))
      return
    }
    res.writeHead(404).end()
  })
})
await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r))
console.log(`mock-ai on ${AI_PORT}`)

// ---------- CDP 基础（与 n4-check 同一套） ----------
function evalJs(ws, expression, timeoutMs = 30000) {
  return new Promise(resolve => {
    const id = ws._nextId++
    let done = false
    const onMsg = e2 => {
      const m = JSON.parse(e2.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (done) return
        done = true
        if (m.error || m.result?.exceptionDetails) resolve(null)
        else resolve(m.result.result?.value)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    setTimeout(() => { if (!done) { done = true; ws.removeEventListener('message', onMsg); resolve(null) } }, timeoutMs)
  })
}
const until = async (ws, expr, ms = 20000, step = 400) => {
  for (let t = 0; t < ms; t += step) {
    const v = await evalJs(ws, expr)
    if (v) return v
    await sleep(step)
  }
  return null
}
const shot = async (ws, name) => {
  const id = ws._nextId++
  const b64 = await Promise.race([
    new Promise(resolve => {
      const onMsg = e2 => {
        const m = JSON.parse(e2.data)
        if (m.id === id) { ws.removeEventListener('message', onMsg); resolve(m.result?.data ?? m.result?.result?.data) }
      }
      ws.addEventListener('message', onMsg)
      try { ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } })) } catch { resolve(null) }
    }),
    new Promise(resolve => setTimeout(() => resolve(null), 15000)),
  ])
  if (b64) fs.writeFileSync(`${RUN}/${name}.png`, Buffer.from(b64, 'base64'))
  console.log(`[shot] ${name} ${b64 ? 'ok' : 'TIMEOUT'}`)
}

async function connectApp(home, wudf) {
  const child = spawn(EXE, [], {
    cwd: EXE.replace(/[^/\\]+$/, ''),
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: wudf, NOVA_CDP_PORT: String(PORT) },
  })
  console.log('app pid', child.pid)
  let page = null
  for (let i = 0; i < 60 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      page = list.find(t => t.type === 'page') ?? null
    } catch {}
    if (!page) await sleep(1000)
  }
  if (!page) throw new Error(`CDP ${PORT} 未就绪`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  ws._nextId = 1
  return { child, ws }
}

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 300)}`) }

const home = `${RUN}/home`
const wudf = `${RUN}/userdata`
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light' }))
fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))
const { child, ws } = await connectApp(home, wudf)
try {
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
  // 检索就绪门（实体笔记可被混合检索命中）
  const ready = await until(
    ws,
    `window.__TAURI_INTERNALS__.invoke('ai_retrieve_authed', { root: ${JSON.stringify(VAULT)}, query: '美的', k: 3 })
      .then(r => Array.isArray(r) && r.some(h => (h.path ?? '').includes('2025-10-23-美的公司分析')))
      .catch(() => false)`,
    300000,
    2000,
  )
  record('retrieval-ready', !!ready, {})
  if (!ready) throw new Error('扫描/索引 5 分钟内未就绪')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  const panel = await until(ws, `!!document.querySelector('textarea[placeholder*="@"]')`)
  record('ai-panel-opened', !!panel, {})
  await evalJs(ws, `[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '详细')?.click()`)

  // ---------- 用例一：Pi 两轮工具环 ----------
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '我之前都对哪些公司做过投资分析')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
  const waitRequests = async (ms, step = 500) => {
    for (let t = 0; t < ms; t += step) {
      if (requests.length >= 2 && requests[1].round2) return true
      await sleep(step)
    }
    return false
  }
  const okRounds = await waitRequests(120000, 1000)
  record('two-round-loop', !!okRounds, requests)
  const [r1, r2] = requests
  record('relay-url-by-profile-only', !!r1 && r1.model === 'mock-chat', r1)
  record('no-authorization-header', !!r1 && r1.auth === null, { auth: r1?.auth })
  record('native-tools-declared', !!r1 && Array.isArray(r1.tools) && r1.tools.includes('nova__search_notes'), r1?.tools)
  record('round2-tool-result-hits-entity', !!r2?.toolMsg && r2.toolMsg.includes(expectHit), r2?.toolMsg?.slice(0, 200))

  await until(ws, `!document.body.innerText.includes('停止')`, 60000, 500)
  const ui = await evalJs(ws, `(() => {
    const steps = document.querySelector('[aria-label="工具调用步骤"]')
    return JSON.stringify({
      stepTitle: steps ? steps.textContent.slice(0, 60) : null,
      answerHit: document.body.innerText.includes('你对美的公司做过一轮投资分析'),
    })
  })()`)
  let parsed = null
  try { parsed = JSON.parse(ui) } catch {}
  record('ui-step-renders', !!parsed?.stepTitle && parsed.stepTitle.includes('nova / search_notes'), parsed)
  record('ui-answer-cites-hit', !!parsed?.answerHit, parsed)
  await shot(ws, '01-pi-chat')

  // ---------- 用例二：会话落库与恢复 ----------
  const convos = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify({ n: r.length, title: r[0]?.title }))`)
  let convo = null
  try { convo = JSON.parse(convos) } catch {}
  record('conversation-persisted', !!convo && convo.n >= 1, convo)
  // 恢复：重开历史对话，消息回来
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '＋ 新对话')?.click()`)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-expanded') !== undefined && b.textContent.includes('历史对话'))) ?.click()`)
  await sleep(500)
  const restored = await evalJs(ws, `(() => {
    const items = [...document.querySelectorAll('[role="menuitem"]')]
    const target = items.find(b => b.textContent.includes('我之前都对哪些公司做过投资分析'))
    target?.click()
    return !!target
  })()`)
  await sleep(1200)
  const historyBack = await evalJs(ws, `document.body.innerText.includes('你对美的公司做过一轮投资分析') && document.body.innerText.includes('我之前都对哪些公司做过投资分析')`)
  record('history-restored', !!restored && !!historyBack, { restored, historyBack })

  // ---------- 用例三：取消（慢速流 + 停止按钮） ----------
  slow = true
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '＋ 新对话')?.click()`)
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '再问一次美的')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
  const sawStop = await until(ws, `document.body.innerText.includes('停止')`, 30000, 300)
  record('streaming-shows-stop', !!sawStop, {})
  const partial = await until(ws, `(() => {
    const t = document.body.innerText
    return t.includes('命中：') || t.includes('让我先在库里查一下') ? t.includes('让我先在库里查一下') || t.includes('命中') : false
  })()`, 30000, 300)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '停止')?.click()`)
  const stopped = await until(ws, `!document.body.innerText.includes('停止')`, 30000, 300)
  record('cancel-stops', !!stopped && !!partial, { stopped, partial })
  await sleep(1500)
  const convosAfter = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('ai_conversations_authed', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify({ n: r.length }))`)
  record('cancel-still-persists', !!convosAfter && JSON.parse(convosAfter).n >= 2, convosAfter)

  // ---------- 用例四：write 通道（划线补全不走 Pi，直连 ai_stream） ----------
  const writeEvent = await evalJs(ws, `import('/src/lib/backend.ts').then(async m => {
    let last = null
    const id = await m.backend.aiStream(${JSON.stringify(VAULT)}, 'write', [{ role: 'user', content: '总结：Nova 是本地优先的知识库。' }], e => { last = e })
    for (let i = 0; i < 100 && (!last || last.type !== 'done'); i++) await new Promise(r => setTimeout(r, 100))
    return JSON.stringify({ last: last?.type, id })
  })`, 60000)
  let write = null
  try { write = JSON.parse(writeEvent) } catch {}
  record('write-channel-intact', !!write && write.last === 'done', write)

  await shot(ws, '02-pi-final')
} catch (e) {
  record('crashed', false, String(e))
} finally {
  try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(4000)
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
