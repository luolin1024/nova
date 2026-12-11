// N4 真机冒烟（多步检索 Agent 环）：隔离实例（NOVA_HOME/WUDF 前缀）+ CDP 9347 + mock 两轮环。
// 链路：mock AI 第一轮回 ```mcp-tool nova/search_notes {"query":"美的"}``` → 应用执行内置检索
//（标题加权）→ 第二轮提示词应带【工具结果】且命中实体笔记 → mock 引用它作答 → 详细模式步骤 + 截图。
// 语料一：合成投资库（仿真实库结构，不含真实库内容）。
// 语料二（可选）：NOVA_N4_REAL_VAULT=<真实库路径> 时，整目录复制为本地只读副本再开
//（源库零写入：脚本对源目录只读，应用打开的是副本）。
// 用法：node verify/n4-check.mjs   （需先构建 debug exe：cargo build）
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_N4_EXE ?? `${process.env.TEMP ?? process.env.TMP}/nova-rig/target/debug/app.exe`
const RUN = `${ROOT}/verify/run-review/n4`
const PORT = 9347
const AI_PORT = 18083
const REAL = process.env.NOVA_N4_REAL_VAULT ?? null
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 语料一：合成投资库（仿真实库结构；实体长文 + 方法论短笔记） ----------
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
  ['20-Areas/01-投资/方法论/行业研究框架.md', '# 行业研究框架\n\n行业研究看格局、看渗透率、看产业链，研究框架按行业裁剪。'],
]
function buildVault(base) {
  fs.mkdirSync(`${base}/20-Areas/01-投资/价值投资/投资记录`, { recursive: true })
  fs.writeFileSync(`${base}/20-Areas/01-投资/价值投资/投资记录/2025-10-23-美的公司分析.md`, entityBody)
  for (const [rel, body] of methods) {
    fs.mkdirSync(`${base}/${rel.replace(/\/[^/]+$/, '')}`, { recursive: true })
    fs.writeFileSync(`${base}/${rel}`, body)
  }
}
buildVault(VAULT)

// ---------- mock AI：第一轮发起内置检索，第二轮引用工具结果作答 ----------
const DIM = 16
const vec = t => { const v = new Array(DIM).fill(0); for (let i = 0; i < t.length; i++) v[(t.charCodeAt(i) + i) % DIM] += 1; const n = Math.hypot(...v) || 1; return v.map(x => x / n) }
let reports = []
let expectHit = '2025-10-23-美的公司分析.md' // 本轮案例里第二轮工具结果必须带上的路径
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
      const msgs = JSON.parse(body || '{}').messages || []
      const sys = msgs.filter(m => m.role === 'system').map(m => m.content)
      const lastUser = msgs.filter(m => m.role === 'user').at(-1)?.content ?? ''
      const toolResult = lastUser.match(/【工具结果】([\s\S]*?)【工具结果结束】/)?.[1] ?? null
      const report = {
        hasBuiltinTool: sys.some(s => s.includes('search_notes')),
        hasGuidance: sys.some(s => s.includes('回忆型问题') && s.includes('最多 2 次')),
        round2: !!toolResult,
        hit: toolResult ? toolResult.includes(expectHit) : null,
        toolResultSnippet: toolResult ? toolResult.slice(0, 120) : null,
      }
      reports.push(report)
      const answer = report.round2
        ? (report.hit ? '命中：你对美的公司做过一轮投资分析，记录见 2025-10-23-美的公司分析。' : '两轮检索后没有找到相关记录。')
        : '让我先在库里查一下「美的」的记录。\n```mcp-tool\n{"server":"nova","tool":"search_notes","arguments":{"query":"美的"}}\n```'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end(); return }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 8) } }] })}\n\n`)
        i += 8
      }, 10)
      res.on('close', () => clearInterval(timer))
      return
    }
    res.writeHead(404).end()
  })
})
await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r))
console.log(`mock-ai on ${AI_PORT}`)

// ---------- CDP 基础 ----------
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
// mock 收满两个请求（第二轮带工具结果）——mock 状态在 Node 侧，轮询本进程变量
const waitReports = async (ms, step = 500) => {
  for (let t = 0; t < ms; t += step) {
    if (reports.length >= 2 && reports[1].round2 === true) return true
    await sleep(step)
  }
  return false
}

// 一个案例 = 开库 → 开面板 → 详细模式 → 提问 → 等 mock 收到两轮 → 断言 + 截图 → 杀进程
async function runCase(tag, base, seedHome, wudf) {
  reports = []
  fs.writeFileSync(`${seedHome}/settings.json`, JSON.stringify({ last_vault: base, recent_vaults: [base], theme: 'light' }))
  fs.writeFileSync(`${seedHome}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))
  const { child, ws } = await connectApp(seedHome, wudf)
  try {
    const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record(`${tag}.vault-opened`, !!opened, {})
    if (!opened) throw new Error('库未打开')
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
    // 就绪门：后台扫描进行中时检索会落空（真实库 1k+ 篇要扫一阵）。
    // 轮询 ai_retrieve 直到实体笔记可被检索到（顺带触发切片 sync，之后 search_notes 秒回）
    const ready = await until(
      ws,
      `window.__TAURI_INTERNALS__.invoke('ai_retrieve_authed', { root: ${JSON.stringify(base)}, query: '美的', k: 3 })
        .then(r => Array.isArray(r) && r.some(h => (h.path ?? '').includes('2025-10-23-美的公司分析')))
        .catch(() => false)`,
      300000,
      2000,
    )
    record(`${tag}.retrieval-ready`, !!ready, {})
    if (!ready) throw new Error('扫描/索引 5 分钟内未就绪')
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    const panel = await until(ws, `!!document.querySelector('textarea[placeholder*="@"]')`)
    record(`${tag}.ai-panel-opened`, !!panel, {})
    // 详细模式：Agent 步骤逐轮可见
    await evalJs(ws, `[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '详细')?.click()`)

    await evalJs(ws, `(() => {
      const ta = document.querySelector('textarea[placeholder*="@"]')
      ta.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '我之前都对哪些公司做过投资分析')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return ta.value
    })()`)
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
    // 两轮环：mock 先后收到「无工具结果」与「带工具结果」两个请求（真实库首轮要先切完全库切片，放宽时限）
    const twoRounds = await waitReports(240000, 1000)
    record(`${tag}.two-round-loop`, !!twoRounds, reports)
    const [r1, r2] = reports
    record(`${tag}.builtin-tool-in-system`, !!r1?.hasBuiltinTool && !!r1?.hasGuidance, r1)
    record(`${tag}.round1-was-tool-call`, !!r1 && !r1.round2, r1)
    record(`${tag}.round2-tool-result-hits-entity`, !!r2?.hit, r2)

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
    record(`${tag}.ui-step-renders`, !!parsed?.stepTitle && parsed.stepTitle.includes('nova / search_notes'), parsed)
    record(`${tag}.ui-answer-cites-hit`, !!parsed?.answerHit, parsed)
    await shot(ws, `${tag === 'synthetic' ? '01' : '02'}-${tag}-panel`)
  } catch (e) {
    record(`${tag}.crashed`, false, String(e))
  } finally {
    try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
    await sleep(4000)
  }
}

// ---------- 案例一：合成语料 ----------
await runCase('synthetic', VAULT, `${RUN}/home`, `${RUN}/userdata`)

// ---------- 案例二（可选）：真实库的本地只读副本（源库零写入） ----------
if (REAL && fs.existsSync(REAL)) {
  const copy = `${RUN}/vault-real-copy`
  console.log(`copying real vault to read-only local copy (source stays untouched): ${copy}`)
  fs.cpSync(REAL, copy, { recursive: true, filter: src => !/(^|[\\/])\.nova([\\/]|$)|(^|[\\/])\.trash([\\/]|$)/.test(src) })
  const home2 = `${RUN}/home-real`
  fs.mkdirSync(home2, { recursive: true })
  fs.mkdirSync(`${RUN}/userdata-real`, { recursive: true })
  await runCase('real', copy, home2, `${RUN}/userdata-real`)
} else {
  record('real.skipped', true, { reason: 'NOVA_N4_REAL_VAULT 未设置或路径不存在' })
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
