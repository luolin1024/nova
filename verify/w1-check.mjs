// W1 AI Research（PRD docs/prd/2026-12-04-AI-Research-MVP-PRD.md）真机冒烟：
// 隔离实例（NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER 前缀）+ CDP + 本地假搜索端点 + 假模型。
// 链路：研究开关 → research_create（Rust 六态状态机）→ 拆解（Pi 通道 complete → ai_relay 中继 → mock）
// → 子问题确认 → research_search（假 Tavily 端点，Key 在 Rust 拼好发来）→ research_fetch（真实公网页面，
// SSRF 闸门只放公网 https）→ 报告生成 → 越界引用剔除 → Diff 确认落盘 → 双链跳转 → 取消 → 强杀中断清扫。
// 断言红线：假搜索端点收到的请求带 Rust 拼的鉴权头（前端零密钥）；真上游（Tavily/Brave 官方）未实测，
// 交付说明按「本地假端点全链路」口径声明。
// 用法：先 cargo build（debug exe）并起 pnpm dev（1420），再 node verify/w1-check.mjs
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_W1_EXE ?? `${ROOT}/app/src-tauri/target/debug/app.exe`
const RUN = `${ROOT}/verify/run-review/w1`
const PORT = 9351
const AI_PORT = 18091
const SEARCH_PORT = 18092
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 合成语料：一篇可被 [[双链]] 的实体笔记 + 一篇方法论 ----------
const VAULT = `${RUN}/vault`
fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件，未变化文件不重新分词；全文与向量两路混合检索。\n')
fs.writeFileSync(`${VAULT}/pages/方法论.md`, '# 方法论\n\n先拆解问题，再检索来源，最后交叉验证成稿。\n')

// ---------- 假搜索端点（Tavily 形状）：记录每次请求的鉴权头，结果指向真实公网页面 ----------
const searchLog = []
const searchServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    searchLog.push({ path: req.url, auth: req.headers.authorization ?? null, query: null })
    try { searchLog.at(-1).query = JSON.parse(body || '{}').query ?? null } catch {}
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        results: [
          { title: '本地优先知识库的增量索引', url: 'https://example.com/', content: 'example.com 官方页面的占位正文，说明这个域名保留用于文档示例。' },
          { title: '双链与反链的实践', url: 'https://www.iana.org/', content: 'IANA 官网首页，介绍互联网号码分配与协议资源。' },
        ],
      }),
    )
  })
})

// ---------- 假模型：按提示词形状区分拆解 / 报告；报告夹带一处越界引用 [9] 供剔除断言 ----------
const aiLog = []
let reportDelay = 0
let reportGate = null
const aiServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', async () => {
    if (req.url.endsWith('/embeddings')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
      return
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }))
      return
    }
    const userText = (JSON.parse(body || '{}').messages ?? []).filter(m => m.role === 'user').map(m => String(m.content ?? '')).join('\n')
    let answer
    if (userText.includes('拆成 3 到 8 条')) {
      answer = JSON.stringify(['本地优先知识库的索引机制是什么', '有哪些公开资料介绍双链与反链', '增量索引与全文检索如何配合'])
      aiLog.push({ kind: 'breakdown' })
    } else if (userText.includes('写一份研究报告')) {
      aiLog.push({ kind: 'report' })
      if (reportDelay > 0) await sleep(reportDelay)
      // 闸只等一段有限时间：取消会掐断中继流，假服务不能无限扣住响应（真实模型服务总会回话或断开）
      let gated = 0
      while (reportGate && gated < 30000) { await sleep(200); gated += 200 }
      answer = [
        '## 研究结论',
        '',
        '增量索引只重算变化的文件，未变化的不重新分词 [1]。',
        '',
        '双链与反链是本地知识库的基本连接方式，官方域名页面对此有示例性说明 [2]。',
        '',
        '相关笔记见 [[索引原理]]。',
        '',
        '另有来源称每秒可重建百万文档 [9]。',
      ].join('\n')
    } else {
      answer = '（未识别的请求）'
      aiLog.push({ kind: 'other' })
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    let i = 0
    const timer = setInterval(() => {
      if (i >= answer.length) {
        clearInterval(timer)
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
      i += 12
    }, 8)
    res.on('close', () => clearInterval(timer))
  })
})
await new Promise(r => searchServer.listen(SEARCH_PORT, '127.0.0.1', r))
await new Promise(r => aiServer.listen(AI_PORT, '127.0.0.1', r))
console.log(`mock search on ${SEARCH_PORT}, mock ai on ${AI_PORT}`)

// ---------- CDP 基础（与 pi-check 同一套） ----------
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
const clickButton = (ws, text, scope = 'document') =>
  evalJs(ws, `[...${scope}.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click()`)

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
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 240)}`) }

const home = `${RUN}/home`
const wudf = `${RUN}/userdata`
const QUESTION = '本地优先知识库的增量索引与双链机制，外部资料怎么看？'
const REPORT_TITLE = '本地优先知识库的增量索引与双链机制，外部资料怎么看？'
const REPORT_REL = `pages/${REPORT_TITLE}.md`
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages' }))
fs.writeFileSync(
  `${home}/ai.json`,
  JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }),
)

// 坞可能因打开笔记等交互被切走（右栏与文档面板互斥）：关键点击前确保坞可见
const ensureDock = async ws => {
  const open = await evalJs(ws, `!!document.querySelector('aside[aria-label="AI 坞"] textarea')`)
  if (!open) {
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    await until(ws, `!!document.querySelector('aside[aria-label="AI 坞"] textarea')`, 10000, 300)
  }
}

// 输入框置词 + 发送（研究模式）
const askResearch = async (ws, question) => {
  await evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    if (!ta) return false
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(question)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await clickButton(ws, '开始研究')
}

let { child, ws } = await connectApp(home, wudf)
try {
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  // 首启遥测同意弹窗：先关掉，别让它挡住后面的模态交互
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
  await until(ws, `![...document.querySelectorAll('[role="dialog"]')].some(d => d.innerText.includes('匿名使用统计'))`, 10000, 300)
  await sleep(1500)
  // 打开 AI 坞
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  const dock = await until(ws, `!!document.querySelector('aside textarea')`, 20000)
  record('ai-dock-opened', !!dock, {})
  // 详细模式（步骤可见，AC4）
  await clickButton(ws, '详细')

  // ---------- 用例 A：未配 Key 发起 → PRD 文案 + 「去设置」直达（AC1） ----------
  // 钥匙串是全机的：先清掉可能的上次冒烟残留，并让坞刷新状态
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { clear_tavily_key: true, clear_brave_key: true } }).then(() => { window.dispatchEvent(new Event('nova:ai-config-changed')); return true })`)
  await sleep(1200)
  const toggleMuted = await evalJs(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return b ? b.className.includes('text-faint') : null
  })()`)
  record('research-toggle-muted-without-key', toggleMuted === true, { toggleMuted })
  await evalJs(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    b?.click()
    return true
  })()`)
  await askResearch(ws, QUESTION)
  // 长文案会被换行切断，用两段特征子串断言（完整原文在 Rust/前端里逐字锁定）
  const gateMsg = await until(ws, `(() => {
    const t = document.body.innerText ?? ''
    return t.includes('研究功能需要搜索密钥') && t.includes('设置 → AI → 研究搜索') && t.includes('免费层可用')
  })()`, 8000, 300)
  record('no-key-message-verbatim', !!gateMsg, { gateMsg })
  await shot(ws, '01-no-key-gate')

  // ---------- 用例 B：设置 → AI → 研究搜索 填 Key 保存（AC1/AC2） ----------
  await evalJs(ws, `[...document.querySelectorAll('aside button')].find(b => (b.getAttribute('aria-label') ?? '') === '模型设置')?.click()`)
  const dialog = await until(ws, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`, 10000)
  record('settings-opened-at-ai', !!dialog, {})
  await until(ws, `document.querySelector('[role="dialog"]').innerText.includes('研究搜索')`, 10000)
  await evalJs(ws, `(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const passwords = [...dialog.querySelectorAll('input[type="password"]')]
    // 0 = 对话 API Key，1 = Tavily，2 = Brave
    const tavily = passwords[1]
    if (!tavily) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(tavily, 'sk-w1-smoke')
    tavily.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await clickButton(ws, '保存', 'document.querySelector(\'[role="dialog"]\')')
  const closed = await until(ws, `!document.querySelector('[role="dialog"][aria-modal="true"]')`, 15000, 300)
  record('settings-saved-and-closed', !!closed, {})
  await sleep(1000)
  // AC2：settings.json / ai.json 全文不含 Key 明文
  const settingsText = fs.readFileSync(`${home}/settings.json`, 'utf8') + fs.readFileSync(`${home}/ai.json`, 'utf8')
  record('no-key-plaintext-in-configs', !settingsText.includes('sk-w1-smoke'), {})
  const researchReady = await until(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return b && !b.className.includes('text-faint')
  })()`, 15000, 400)
  record('research-ready-after-key', !!researchReady, {})

  // ---------- 用例 C：全链路（拆解 → 确认 → 检索 → 报告 → 预览） ----------
  await askResearch(ws, QUESTION)
  await sleep(2500)
  const dbg = await evalJs(ws, `JSON.stringify({ dock: document.querySelector('aside[aria-label="AI 坞"]')?.innerText.slice(0, 300) })`)
  console.log('DEBUG after ask:', dbg)
  const taskRow = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r[0] ?? null))`, 15000, 400)
  const task = JSON.parse(taskRow ?? 'null')
  record('task-created-and-persisted', !!task && ['pending', 'running', 'waiting_confirmation'].includes(task.state) && task.provider === 'tavily', task && { id: task.id, state: task.state })
  const subsEditor = await until(ws, `!!document.querySelector('[aria-label="子问题"]')`, 90000, 600)
  record('breakdown-editor-shown', !!subsEditor, {})
  const subCount = await evalJs(ws, `document.querySelectorAll('aside [aria-label^="启用子问题"]').length`)
  record('sub-questions-three-to-eight', subCount >= 3 && subCount <= 8, { subCount })
  const breakdownCalls = aiLog.filter(l => l.kind === 'breakdown').length
  record('single-breakdown-call', breakdownCalls === 1, { breakdownCalls })
  await shot(ws, '02-breakdown-confirm')

  // AC3：关闭一条再开始 → 检索只对启用的子问题发起（假端点收到 2 次）
  await evalJs(ws, `(() => {
    const boxes = [...document.querySelectorAll('[aria-label^="启用子问题"]')]
    boxes[boxes.length - 1]?.click()
    return true
  })()`)
  await clickButton(ws, '确认子问题，开始检索')
  const stageHit = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r.some(t => t.stage === 'retrieval' || t.stage === 'report'))`, 20000, 150)
  record('retrieval-stage-entered', stageHit === true, { stageHit })
  let searchesDone = false
  for (let t = 0; t < 120000 && !searchesDone; t += 500) {
    searchesDone = searchLog.length >= 2 && searchLog.every(s => s.auth === 'Bearer sk-w1-smoke')
    if (!searchesDone) await sleep(500)
  }
  record('search-via-rust-with-key-header', !!searchesDone, searchLog)
  const searchQueries = searchLog.map(s => s.query)
  record('disabled-sub-not-searched', searchQueries.length === 2 && searchQueries.every(q => !q.includes('全文检索如何配合')), { searchQueries })
  await shot(ws, '03-retrieval')

  // 报告确认闸门（含剔除步骤 AC10）
  const reportGateReady = await until(ws, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘')`, 240000, 800)
  record('report-draft-ready', !!reportGateReady, {})
  const stripStep = await evalJs(ws, `document.body.innerText.includes('剔除 1 处')`)
  record('unknown-cite-stripped-counted', !!stripStep, {})
  const wikiPill = await evalJs(ws, `(() => {
    const pill = [...document.querySelectorAll('.wiki-pill')].find(p => p.textContent.includes('索引原理'))
    return !!pill
  })()`)
  record('report-renders-wikilink-pill', !!wikiPill, {})
  const sourceCards = await evalJs(ws, `(() => {
    const cards = [...document.querySelectorAll('[aria-label="来源"] li')]
    return JSON.stringify({ n: cards.length, single: cards.filter(c => c.textContent.includes('单源')).length, domains: cards.every(c => /example\\.com|iana\\.org/.test(c.textContent)) })
  })()`)
  let sources = null
  try { sources = JSON.parse(sourceCards) } catch {}
  record('source-cards-domain-and-mark', !!sources && sources.n === 2 && sources.single === 2 && sources.domains, sources)
  await shot(ws, '04-report-preview')

  // AC14：预览取消不落盘（Esc），任务停在 waiting_confirmation
  await clickButton(ws, '报告预览，确认落盘')
  const diffOpen = await until(ws, `!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 10000, 300)
  record('diffview-opened', !!diffOpen, {})
  const notesBefore = fs.existsSync(`${VAULT}/${REPORT_REL}`) ? 1 : 0
  await evalJs(ws, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await sleep(600)
  await evalJs(ws, `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`)
  await sleep(600)
  const stillWaiting = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r[0]?.state))`)
  record('preview-cancel-stays-waiting', stillWaiting === '"waiting_confirmation"' && !fs.existsSync(`${VAULT}/${REPORT_REL}`), { stillWaiting })

  // 双链可跳转（AC11）：报告卡里的 [[索引原理]] pill 点击打开该笔记
  await evalJs(ws, `(() => {
    const pill = [...document.querySelectorAll('.wiki-pill')].find(p => p.textContent.includes('索引原理'))
    pill?.click()
    return true
  })()`)
  const wikiOpened = await until(ws, `document.querySelector('.ProseMirror')?.textContent.includes('增量索引只重算变化的文件')`, 10000, 300)
  record('wikilink-jumps-to-note', !!wikiOpened, {})

  // ---------- 用例 D（提前）：单实例冲突（AC8）——趁任务一还在确认闸门时发起第二单 ----------
  await ensureDock(ws)
  await askResearch(ws, '第二个研究问题，同时至多一个任务')
  const conflict = await until(ws, `(() => {
    const dock = document.querySelector('aside[aria-label="AI 坞"]')
    return (dock?.innerText ?? '').includes('已有研究任务进行中，完成后可发起新任务。')
  })()`, 10000, 300)
  record('single-instance-conflict-message', !!conflict, {})

  // Diff 全确认落盘（AC13）：标题 = 问题派生，正文含 [n] 与 [[双链]]
  await clickButton(ws, '报告预览，确认落盘')
  const diffReopened = await until(ws, `!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 10000, 300)
  record('diffview-reopened-for-save', !!diffReopened, {})
  // 「应用」按钮带 Ctrl+Enter 提示，按前缀匹配
  await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))
    btn?.click()
    return !!btn
  })()`)
  await sleep(2500)
  const savedBtn = await until(ws, `(() => { const dock = document.querySelector('aside[aria-label="AI 坞"]'); return !!dock && [...dock.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '打开报告笔记') })()`, 30000, 500)
  record('report-saved-card-completed', !!savedBtn, {})
  record('saved-file-on-disk', fs.existsSync(`${VAULT}/${REPORT_REL}`), { rel: REPORT_REL })
  if (fs.existsSync(`${VAULT}/${REPORT_REL}`)) {
    const body = fs.readFileSync(`${VAULT}/${REPORT_REL}`, 'utf8')
    record('saved-content-cites-and-wikilink', body.includes('[1]') && body.includes('[2]') && body.includes('[[索引原理]]') && !body.includes('[9]'), { len: body.length })
  }
  // 落盘进索引（哈希比对交给 Rust 单测；这里断言清单里有它）
  const inVault = await until(ws, `window.__TAURI_INTERNALS__.invoke('list_notes', { root: ${JSON.stringify(VAULT)} }).then(r => r.some(m => m.path === ${JSON.stringify(REPORT_REL)}))`, 30000, 500)
  record('saved-note-indexed', !!inVault, {})
  // 反链可见（AC13）：被链笔记的反向链接含报告（get_note_info 的反链表 + 面板同一数据源）
  const backlink = await until(ws, `window.__TAURI_INTERNALS__.invoke('get_note_info', { root: ${JSON.stringify(VAULT)}, path: 'pages/索引原理.md' }).then(info => JSON.stringify(info.backlinks.some(b => b.path === ${JSON.stringify(REPORT_REL)})))`, 30000, 500)
  record('backlink-of-report-resolves', backlink === 'true', { backlink })
  await shot(ws, '05-saved')

  // ---------- 用例 E：运行中取消（AC5） ----------
  // 保存完成后任务一已是终态，可发起新单：取消放在报告阶段——给 mock 报告加闸，确认后卡在「生成报告中」
  await ensureDock(ws)
  await askResearch(ws, '运行中取消的任务应当停在 cancelled')
  const secondTask = JSON.parse(await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.state !== 'completed') ?? null))`) ?? 'null')
  // 拆解是异步的：等到子问题确认闸门再继续
  const secondReady = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r.find(t => t.id === ${JSON.stringify(secondTask?.id)})?.state === 'waiting_confirmation')`, 90000, 500)
  if (secondReady && secondTask) {
    reportGate = true
    await clickButton(ws, '确认子问题，开始检索')
    await until(ws, `document.body.innerText.includes('生成报告中')`, 120000, 500)
    const cancels = searchLog.length
    await clickButton(ws, '取消任务')
    const cancelledState = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.id === ${JSON.stringify(secondTask.id)})?.state))`, 15000, 300)
    const cancelErr = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.id === ${JSON.stringify(secondTask.id)})?.error))`)
    console.log('DEBUG cancel:', cancelledState, cancelErr)
    record('cancel-mid-run-terminal', cancelledState === '"cancelled"', { cancelledState })
    await sleep(2500)
    record('cancel-freezes-external-calls', searchLog.length === cancels && aiLog.filter(l => l.kind === 'report').length >= 1, { searchCalls: searchLog.length })
    reportGate = null
    const againBtn = await evalJs(ws, `(() => { const dock = document.querySelector('aside[aria-label="AI 坞"]'); return !!dock && [...dock.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '再次研究') })()`)
    record('cancelled-card-has-again', !!againBtn, {})
  } else {
    record('cancel-mid-run-terminal', false, { secondTask })
  }
  await shot(ws, '06-cancelled')

  // ---------- 用例 F：强杀 → 重启清扫 failed(interrupted)（AC7） ----------
  await ensureDock(ws)
  await askResearch(ws, '强杀进程后应当被清扫中断的任务')
  const third = JSON.parse(await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.state !== 'completed' && t.state !== 'cancelled') ?? null))`) ?? 'null')
  record('third-task-created', !!third, { third })
  if (third) {
    await until(ws, `document.querySelector('aside [aria-label="子问题"]')`, 90000, 600)
    await clickButton(ws, '确认子问题，开始检索')
    const running = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r.some(t => t.id === ${JSON.stringify(third.id)} && t.state === 'running'))`, 30000, 300)
    record('third-task-running-before-kill', !!running, {})
    spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' })
    await sleep(5000)
    try { ws.close() } catch {}
    ;({ child, ws } = await connectApp(home, wudf))
    const reopened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record('app-restarted', !!reopened, {})
    await sleep(1500)
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    await until(ws, `!!document.querySelector('aside textarea')`, 20000)
    const dbgSweep = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.map(t => ({ q: t.question.slice(0, 10), state: t.state, interrupted: t.interrupted }))))`)
    console.log('DEBUG after restart:', dbgSweep)
    const interruptedCard = await until(ws, `(() => {
      const dock = document.querySelector('aside[aria-label="AI 坞"]')
      const t = dock?.innerText ?? ''
      return t.includes('上次研究任务因应用退出中断。') && [...dock.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '重新执行')
    })()`, 30000, 500)
    record('sweep-marks-interrupted-with-retry', !!interruptedCard, {})
    await shot(ws, '07-interrupted-sweep')
  }
} catch (e) {
  record('crashed', false, String(e))
} finally {
  // 清理：摘掉冒烟写进系统钥匙串的测试 Key
  try {
    await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { clear_tavily_key: true, clear_brave_key: true } }).then(r => JSON.stringify(r))`, 10000)
  } catch {}
  try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(4000)
  searchServer.close()
  aiServer.close()
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
