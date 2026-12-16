// T-146 对话界面对标 Codex：真机自证（隔离 Electron 实例 + CDP + 假模型/假搜索端点）。
// 用例：①删拆解确认层（自主推进到报告闸门）②终止（研究卡「停止」/ composer「停止」+ 流式顺滑采样）
// ③缺信息询问（clarify 卡一轮问答 / 一轮为限）④错误可恢复（chat 失败卡重试 / 研究 failed 重新执行）
// ⑤报告 Diff 闸门回归（硬规则 9.3：Esc 不落盘可再预览、应用后落盘）。
// 用法：node verify/run-codexface-1216/check.mjs
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 产物落带日期后缀的临时目录（verify/run-codexface-1216），本文件只读不改
const WORK = path.resolve(HERE, '../..')
const RUN = path.resolve(WORK, 'verify/run-codexface-1216')
const ELECTRON = `${WORK}/desktop/node_modules/electron/dist/electron.exe`
const DESKTOP_MAIN = `${WORK}/desktop/out/main/index.js`
const SIDECAR = process.env.T146_SIDECAR ?? `${WORK}/app/src-tauri/target/debug/nova-core.exe`
const STAGE = `${RUN}/stage`
const HOME = `${STAGE}/home`
const USERDATA = `${STAGE}/userdata`
const VAULT = `${STAGE}/vault`
const PORT = 9477
const AI_PORT = 18095
const SEARCH_PORT = 18096
const sleep = ms => new Promise(r => setTimeout(r, ms))

for (const d of [`${HOME}`, `${USERDATA}`, `${VAULT}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件，未变化文件不重新分词；全文与向量两路混合检索。\n')
fs.writeFileSync(`${VAULT}/pages/方法论.md`, '# 方法论\n\n先拆解问题，再检索来源，最后交叉验证成稿。\n')
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
fs.writeFileSync(
  `${HOME}/ai.json`,
  JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }),
)

// ---------- 假搜索端点（Tavily 形状）：记录鉴权头与 query；URL 指向真实公网页面（带去重参数） ----------
const searchLog = []
const searchServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    let q = ''
    try { q = String(JSON.parse(body).query ?? '') } catch {}
    searchLog.push({ query: q, auth: String(req.headers.authorization ?? '') })
    const payload = {
      results: [1, 2].map(i => ({
        title: `${q}（来源 ${i}）`,
        url: `https://example.com/?q=${encodeURIComponent(q)}&i=${i}`,
        snippet: `关于「${q}」的公开资料摘要 ${i}。`,
        content: `关于「${q}」的正文片段 ${i}。`,
      })),
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
})

// ---------- 假模型：按「最后一条 user 消息」分流（拆解/报告/闲聊）；控制位 failChat 控 500 ----------
const aiLog = []
let reportGate = null
let failChat = false
let invalidActive = false // 拆解失败用例：置位期间「拆解失败」题目恒回不合格输出，复位后重试回正常数组
const control = (req, res, url) => {
  if (!url.pathname.startsWith('/control')) return false
  if (url.searchParams.has('failChat')) failChat = url.searchParams.get('failChat') === '1'
  if (url.searchParams.has('invalid')) invalidActive = url.searchParams.get('invalid') === '1'
  res.writeHead(200).end(JSON.stringify({ failChat, reportGate: !!reportGate, invalidActive, aiLog: aiLog.slice(-12) }))
  return true
}
const aiServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', async () => {
    const url = new URL(req.url, 'http://x')
    if (control(req, res, url)) return
    if (url.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }))
      return
    }
    if (url.pathname.endsWith('/embeddings')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
      return
    }
    const users = (JSON.parse(body || '{}').messages ?? []).filter(m => m.role === 'user')
    const last = String(users.at(-1)?.content ?? '')
    let answer
    if (last.includes('拆成 3 到 8 条')) {
      // 拆解：澄清标记 → clarify 对象；已带回答（重拆）→ 正常数组；一直要澄清 → 永远 clarify；失败标记 → 一次不合格
      if (last.includes('一直要澄清')) {
        // 一轮为限的真机断言：哪怕带着回答重拆，也坚持再要澄清（应由前端判失败）
        answer = '{"clarify":"还是想再确认一下：具体要对比哪些维度？"}'
        aiLog.push({ kind: 'breakdown', clarify: true })
      } else if (last.includes('用户对上一轮澄清的回答')) {
        answer = JSON.stringify(['澄清后的子问题甲', '澄清后的子问题乙', '澄清后的子问题丙'])
        aiLog.push({ kind: 'breakdown', withAnswer: true, promptTail: last.slice(-120) })
      } else if (last.includes('需要一个澄清')) {
        answer = '{"clarify":"这项对比你更关心端到端加密还是冲突合并策略？"}'
        aiLog.push({ kind: 'breakdown', clarify: true })
      } else if (last.includes('拆解失败') && invalidActive) {
        answer = '抱歉，我无法输出 JSON。'
        aiLog.push({ kind: 'breakdown', invalid: true })
      } else {
        answer = JSON.stringify(['本地优先知识库的索引机制是什么', '有哪些公开资料介绍双链与反链', '增量索引与全文检索如何配合'])
        aiLog.push({ kind: 'breakdown', normal: true })
      }
    } else if (last.includes('写一份研究报告')) {
      aiLog.push({ kind: 'report' })
      let gated = 0
      while (reportGate && gated < 60000) { await sleep(200); gated += 200 }
      answer = [
        '## 研究结论',
        '',
        '增量索引只重算变化的文件，未变化的不重新分词 [1]。',
        '',
        '双链与反链是本地知识库的基本连接方式 [2]。',
        '',
        '相关笔记见 [[索引原理]]。',
        '',
        '另有来源称每秒可重建百万文档 [9]。',
      ].join('\n')
    } else if (failChat) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'mock 上游 500（注入的失败）' } }))
      aiLog.push({ kind: 'chat', fail: true })
      return
    } else if (last.includes('流式测试')) {
      answer = `这是流式回答的第一段，介绍增量索引只重算变化的文件。${'后续内容持续推送。'.repeat(80)}结尾段：以上。`
      aiLog.push({ kind: 'chat', stream: true })
    } else {
      answer = '闲聊回复：收到了。'
      aiLog.push({ kind: 'chat' })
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
    }, 10)
    res.on('close', () => clearInterval(timer))
  })
})
await new Promise(r => searchServer.listen(SEARCH_PORT, '127.0.0.1', r))
await new Promise(r => aiServer.listen(AI_PORT, '127.0.0.1', r))
console.log(`mock search on ${SEARCH_PORT}, mock ai on ${AI_PORT}, sidecar ${SIDECAR}`)

// ---------- CDP 基础（w1-check 同一套） ----------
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
        if (m.id === id) { ws.removeEventListener('message', onMsg); resolve(m.result?.result?.data) }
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
  evalJs(ws, `[...${scope}.querySelectorAll('button')].find(b => (b.textContent ?? '').trim().includes(${JSON.stringify(text)}) && !b.disabled)?.click()`)
const invoke = (ws, expr) => evalJs(ws, `window.__TAURI_INTERNALS__.invoke(${expr}).then(r => JSON.stringify(r), e => 'ERR:' + String(e))`)
const taskState = (ws, id) => invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`).then(s => {
  try { return JSON.parse(s ?? '[]').find(t => t.id === id)?.state ?? null } catch { return null }
})

async function connectApp() {
  const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${USERDATA}`, DESKTOP_MAIN], {
    cwd: `${WORK}/desktop`,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: SIDECAR },
  })
  console.log('electron pid', child.pid)
  let page = null
  for (let i = 0; i < 90 && !page; i++) {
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

// 坞可见；输入框置词 + 发送（研究/闲聊两种模式）
const ensureDock = async ws => {
  const open = await evalJs(ws, `!!document.querySelector('aside[aria-label="AI 坞"] textarea')`)
  if (!open) {
    await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
    await until(ws, `!!document.querySelector('aside[aria-label="AI 坞"] textarea')`, 10000, 300)
  }
}
const fillInput = async (ws, text) => {
  await evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    if (!ta) return false
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(text)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}
const askResearch = async (ws, question) => {
  await ensureDock(ws)
  // 开关按 aria-checked 翻到 ON（keyup 后 aria 状态是唯一真源；muted/accent 类会随态变化）
  await evalJs(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    if (b && b.getAttribute('aria-checked') !== 'true') b.click()
    return true
  })()`)
  await fillInput(ws, question)
  const ready = await until(ws, `(() => {
    const aside = document.querySelector('aside[aria-label="AI 坞"]')
    return [...(aside?.querySelectorAll('button') ?? [])].some(x => (x.textContent ?? '').trim() === '开始研究')
  })()`, 8000, 200)
  if (!ready) throw new Error('研究开关未生效（无「开始研究」钮）')
  await clickButton(ws, '开始研究')
}
const askChat = async (ws, question) => {
  await ensureDock(ws)
  await evalJs(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    if (b && b.getAttribute('aria-checked') === 'true') b.click()
    return true
  })()`)
  await fillInput(ws, question)
  await clickButton(ws, '发送')
  // 向量模型一次性确认（S18）：mock 环境没有内置模型，出现即「暂不，继续纯对话」
  const dismissed = await until(ws, `(() => {
    const d = [...document.querySelectorAll('[role="dialog"]')].find(x => (x.innerText ?? '').includes('语义检索'))
    if (!d) return false
    ;[...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '暂不，继续纯对话')?.click()
    return true
  })()`, 8000, 200)
  if (dismissed) await until(ws, `![...document.querySelectorAll('[role="dialog"]')].some(x => (x.innerText ?? '').includes('语义检索'))`, 8000, 200)
}
// 研究任务卡里的按钮（按问题子串定位卡片，不误点 composer 的停止）
const cardButton = (ws, qSub, text) =>
  evalJs(ws, `(() => {
    const cards = [...document.querySelectorAll('aside [aria-label^="研究任务"]')]
    const card = cards.find(c => (c.getAttribute('aria-label') ?? '').includes(${JSON.stringify(qSub)}))
    return [...(card?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click() ?? false
  })()`)
const composerStop = ws =>
  evalJs(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...aside.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '停止' && !b.closest('[aria-label^="研究任务"]')).at(-1)?.click() ?? false })()`)

let { child, ws } = await connectApp()
const REPORT_REL = 'pages/本地优先知识库的增量索引与双链机制，外部资料怎么看？.md'
try {
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 90000)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  // 首启弹窗（遥测/崩溃上报）：在则关掉，不挡交互
  await evalJs(ws, `[...document.querySelectorAll('[role="dialog"] button, [aria-labelledby] button')].find(b => ['继续', '知道了', '关闭'].includes((b.textContent ?? '').trim()))?.click()`)
  await sleep(1500)
  await ensureDock(ws)
  await clickButton(ws, '详细')
  // 配 Tavily 测试 Key（设置 → 智能体 → 研究搜索；收尾清除）。Ctrl+, 开设置（坞无设置钮）；输入与标签同 id，用 input[id$=] 取输入框
  await evalJs(ws, `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true })); return true })()`)
  await until(ws, `!!document.querySelector('[role="dialog"][aria-modal="true"]')`, 10000)
  // 点「智能体」组 + 兜底点「研究搜索」子页签（textContent 带空白，用 includes 匹配）
  await evalJs(ws, `(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const group = [...dialog.querySelectorAll('button, [role="tab"], li, a')].find(x => (x.textContent ?? '').includes('智能体'))
    group?.click()
    return !!group
  })()`)
  await sleep(800)
  await evalJs(ws, `(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const tab = [...dialog.querySelectorAll('button, [role="tab"], li, a')].find(x => (x.textContent ?? '').includes('研究搜索'))
    tab?.click()
    return !!tab
  })()`)
  await until(ws, `!!document.querySelector('input[id$="-research-tavily"]')`, 10000, 300)
  await evalJs(ws, `(() => {
    const tavily = document.querySelector('input[id$="-research-tavily"]')
    if (!tavily) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(tavily, 'sk-codex-smoke')
    tavily.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await clickButton(ws, '保存', `document.querySelector('[role="dialog"]')`)
  await until(ws, `!document.querySelector('[role="dialog"][aria-modal="true"]')`, 15000, 300)
  const keySet = await until(ws, `window.__TAURI_INTERNALS__.invoke('ai_status', {}).then(s => JSON.stringify({ set: s.research?.tavily_key_set ?? false }))`, 15000, 400)
  record('tavily-key-saved', keySet === '{"set":true}', { keySet })
  const researchReady = await until(ws, `(() => {
    const b = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return b && !b.className.includes('text-faint')
  })()`, 15000, 400)
  record('research-ready-after-key', !!researchReady, {})

  // ---------- AC1 删拆解确认层：拆解完成自主推进，不再停 breakdown 确认 ----------
  const confirmBtnEver = await evalJs(ws, `window.__t146Poll = { seen: false }; true`)
  await askResearch(ws, '本地优先知识库的增量索引与双链机制，外部资料怎么看？')
  const poll = setInterval(async () => {
    const seen = await evalJs(ws, `(() => {
      const aside = document.querySelector('aside[aria-label="AI 坞"]')
      return [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '确认子问题，开始检索')
    })()`)
    if (seen) await evalJs(ws, `window.__t146Poll.seen = true`)
  }, 250)
  const atGate = await until(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') })()`, 180000, 800)
  clearInterval(poll)
  record('ac1-auto-proceed-to-report-gate', !!atGate, { atGate })
  const confirmSeen = await evalJs(ws, `window.__t146Poll.seen`)
  record('ac1-no-breakdown-confirm-button', confirmSeen === false, { confirmSeen })
  const autoSteps = await evalJs(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return ['拆解', '检索', '报告'].every(k => t.includes(k)) })()`)
  record('ac1-steps-breakdown-retrieval-report', autoSteps === true, { autoSteps })
  const statesQ1 = await invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`)
  const q1 = JSON.parse(statesQ1 ?? '[]').find(t => t.question.includes('增量索引与双链机制'))
  record('ac1-task-at-report-gate', q1?.state === 'waiting_confirmation' && q1?.stage === 'report', q1 && { state: q1.state, stage: q1.stage })
  await shot(ws, '01-auto-report-gate')

  // ---------- 报告 Diff 闸门回归（硬规则 9.3 保留）：Esc 不落盘可再预览；应用后落盘 ----------
  await clickButton(ws, '报告预览，确认落盘')
  const diffOpen = await until(ws, `!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 10000, 300)
  record('diff-gate-opened', !!diffOpen, {})
  await evalJs(ws, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await sleep(600)
  await evalJs(ws, `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true })()`)
  await sleep(600)
  const stillWaiting = await taskState(ws, q1.id)
  record('diff-gate-esc-stays-waiting', stillWaiting === 'waiting_confirmation' && !fs.existsSync(`${VAULT}/${REPORT_REL}`), { stillWaiting })
  // 引用剔除步骤（AC10）在报告闸门阶段断言（completed 后编排步骤区隐藏）
  const stripStep = await evalJs(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('剔除 1 处') })()`)
  record('diff-gate-strip-step-shown', stripStep === true, { stripStep })
  await clickButton(ws, '报告预览，确认落盘')
  await until(ws, `!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 10000, 300)
  await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))
    btn?.click()
    return !!btn
  })()`)
  const savedBtn = await until(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '打开报告笔记') })()`, 30000, 500)
  record('diff-gate-save-completes', !!savedBtn && fs.existsSync(`${VAULT}/${REPORT_REL}`), { savedBtn })
  const savedBody = fs.existsSync(`${VAULT}/${REPORT_REL}`) ? fs.readFileSync(`${VAULT}/${REPORT_REL}`, 'utf8') : ''
  record('diff-gate-saved-content', savedBody.includes('[1]') && savedBody.includes('[2]') && savedBody.includes('[[索引原理]]') && !savedBody.includes('[9]'), { len: savedBody.length })
  // 引用剔除步骤在报告闸门阶段就要看（completed 后步骤区隐藏）

  // ---------- AC2 研究终止：运行中卡片「停止」→ cancelled 终态可见 ----------
  reportGate = true
  await askResearch(ws, '运行中点停止的任务应当停在已取消')
  const stopTask = JSON.parse(await invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`) ?? '[]').find(t => t.question.includes('点停止'))
  const generating = await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('生成报告中') })()`, 120000, 500)
  const stopBtnThere = await evalJs(ws, `(() => {
    const cards = [...document.querySelectorAll('aside [aria-label^="研究任务"]')]
    const card = cards.find(c => (c.getAttribute('aria-label') ?? '').includes('点停止'))
    return [...(card?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '停止')
  })()`)
  record('ac2-stop-button-while-running', stopBtnThere === true && !!generating, { generating, stopBtnThere })
  const searchesAtStop = searchLog.length
  await cardButton(ws, '点停止', '停止')
  const cancelledCard = await until(ws, `(() => {
    const cards = [...document.querySelectorAll('aside [aria-label^="研究任务"]')]
    const c = cards.find(x => (x.getAttribute('aria-label') ?? '').includes('点停止'))
    const t = c?.innerText ?? ''
    return t.includes('任务已取消') && [...(c?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '再次研究') ? 'ok' : t.slice(0, 120)
  })()`, 20000, 400)
  const stoppedState = await taskState(ws, stopTask?.id)
  record('ac2-stop-cancels-terminal-visible', stoppedState === 'cancelled' && cancelledCard === 'ok', { stoppedState, cancelledCard })
  await sleep(2000)
  record('ac2-stop-freezes-external-calls', searchLog.length === searchesAtStop, { searchesAtStop, after: searchLog.length })
  reportGate = null
  await shot(ws, '02-research-stopped')

  // ---------- AC3 缺信息询问：clarify 卡一轮问答，答后续跑 ----------
  await askResearch(ws, '知识库同步方案对比，这个问题需要一个澄清后再继续')
  const clarifyTask = JSON.parse(await invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`) ?? '[]').find(t => t.question.includes('同步方案对比'))
  const clarifyShown = await until(ws, `(() => {
    const aside = document.querySelector('aside[aria-label="AI 坞"]')
    const t = aside?.innerText ?? ''
    return t.includes('等澄清') && t.includes('端到端加密还是冲突合并策略') && !!aside.querySelector('[aria-label="澄清回答"]')
  })()`, 60000, 500)
  record('ac3-clarify-card-shown', clarifyShown === true, { clarifyShown })
  const searchesBeforeClarify = searchLog.length
  record('ac3-clarify-parks-without-retrieval', searchLog.length === searchesBeforeClarify, { searches: searchLog.length })
  const clarifyState = await taskState(ws, clarifyTask?.id)
  record('ac3-clarify-state-in-six-machine', clarifyState === 'waiting_confirmation', { clarifyState })
  await shot(ws, '03-clarify-card')
  async function fillClarify(ws) {
    await evalJs(ws, `(() => {
      const input = document.querySelector('aside [aria-label="澄清回答"]')
      if (!input) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '更关心端到端加密与冲突合并')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await clickButton(ws, '继续研究')
  }
  await fillClarify(ws)
  const withAnswerLog = await new Promise(resolve => {
    const t = setInterval(() => {
      const hit = aiLog.filter(l => l.kind === 'breakdown' && l.withAnswer).at(-1)
      if (hit) { clearInterval(t); resolve(hit) }
    }, 300)
    setTimeout(() => { clearInterval(t); resolve(null) }, 30000)
  })
  record('ac3-answer-folded-into-breakdown', !!withAnswerLog && (withAnswerLog.promptTail ?? '').includes('更关心端到端加密与冲突合并'), withAnswerLog && { promptTail: withAnswerLog.promptTail })
  const clarifyGate = await until(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') })()`, 120000, 800)
  record('ac3-after-answer-reaches-report-gate', !!clarifyGate, { clarifyGate })
  const clarifySearched = searchLog.length > searchesBeforeClarify
  record('ac3-retrieval-ran-after-answer', clarifySearched === true, { searches: searchLog.length })
  // 收尾：取消到终态（按状态等，不按文案——旧终态卡也有同文案），腾出单实例位
  await cardButton(ws, '同步方案对比', '取消任务')
  await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.question.includes('同步方案对比'))?.state))`, 20000, 300).then(s => s === '"cancelled"')

  // ---------- AC3b 一轮为限：答后再澄清 → failed（可重试；重试又给澄清卡） ----------
  await askResearch(ws, '范围一直要澄清：始终无法界定的题目')
  const boundCreated = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.some(t => t.question.includes('一直要澄清'))))`, 20000, 300)
  if (boundCreated !== 'true') throw new Error('一直要澄清任务未创建（单实例未腾出？）')
  const boundTask = JSON.parse(await invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`) ?? '[]').find(t => t.question.includes('一直要澄清'))
  await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('等澄清') })()`, 60000, 500)
  await evalJs(ws, `(() => {
    const input = document.querySelector('aside [aria-label="澄清回答"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, '就以默认范围继续')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await clickButton(ws, '继续研究')
  const boundFailed = await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('已补充信息，模型仍要求澄清') && t.includes('重新执行') })()`, 60000, 500)
  const boundState = await taskState(ws, boundTask?.id)
  record('ac3b-second-clarify-fails-with-retry', boundState === 'failed' && !!boundFailed, { boundState })
  await shot(ws, '04-clarify-bound-failed')
  // failed 重新执行 → 新一轮拆解允许澄清（回到澄清卡）→ 取消收尾
  await cardButton(ws, '一直要澄清', '重新执行')
  const clarifyAgain = await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('等澄清') && t.includes('还是想再确认一下') })()`, 60000, 500)
  record('ac3b-retry-restarts-breakdown', clarifyAgain === true, { clarifyAgain })
  await cardButton(ws, '一直要澄清', '取消任务')
  await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.question.includes('一直要澄清'))?.state))`, 20000, 300).then(s => s === '"cancelled"')

  // ---------- AC5 研究 failed → 重新执行自最近阶段恢复 ----------
  await fetch(`http://127.0.0.1:${AI_PORT}/control?invalid=1`)
  await askResearch(ws, '拆解失败后重试的题目')
  const failTask = JSON.parse(await invoke(ws, `'research_list', { root: ${JSON.stringify(VAULT)} }`) ?? '[]').find(t => t.question.includes('拆解失败'))
  const failCard = await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('拆解结果不合格') && t.includes('重新执行') })()`, 90000, 500)
  const failState = await taskState(ws, failTask?.id)
  record('ac5-research-failure-card-visible', failState === 'failed' && !!failCard, { failState, errorSeen: failCard })
  await fetch(`http://127.0.0.1:${AI_PORT}/control?invalid=0`)
  await cardButton(ws, '拆解失败', '重新执行')
  const retryGate = await until(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') })()`, 120000, 800)
  record('ac5-research-retry-recovers', !!retryGate, { retryGate })
  await cardButton(ws, '拆解失败', '取消任务')
  await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.find(t => t.question.includes('拆解失败'))?.state))`, 20000, 300).then(s => s === '"cancelled"')

  // ---------- AC2b/AC4 chat 流式：增量可见 + composer 停止保留已收内容 ----------
  await askChat(ws, '流式测试：请详细介绍增量索引机制')
  const textLen = () => evalJs(ws, `document.querySelector('aside[aria-label="AI 坞"]')?.innerText.length ?? 0`)
  const b0 = await textLen()
  // 流式顺滑（Codex 口径④）：等流真正开始（prepare 有环境开销），随后两次采样必须可见增长
  const s1 = await until(ws, `(() => { const n = document.querySelector('aside[aria-label="AI 坞"]')?.innerText.length ?? 0; return n > ${b0 + 60} ? n : null })()`, 150000, 300)
  await sleep(600)
  const s2 = await textLen()
  const aiLogDump = await (await fetch(`http://127.0.0.1:${AI_PORT}/control`)).json()
  record('ac4-streaming-grows-visibly', typeof s1 === 'number' && s2 > s1, { s1, s2, b0, aiTail: aiLogDump.aiLog, asideHead: (await evalJs(ws, `(document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? '').slice(0, 300)`)) })
  const stopVisible = await evalJs(ws, `(() => {
    const aside = document.querySelector('aside[aria-label="AI 坞"]')
    return [...aside.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && !b.closest('[aria-label^="研究任务"]'))
  })()`)
  const stopHit = await composerStop(ws)
  const sendBack = await until(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...aside.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '发送') })()`, 20000, 300)
  await sleep(1500)
  const lenAfter = await textLen()
  const stopGone = await evalJs(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return ![...aside.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && !b.closest('[aria-label^="研究任务"]')) })()`)
  const chatCount = aiLog.filter(l => l.kind === 'chat').length
  record('ac2b-chat-stop-keeps-partial', stopVisible === true && stopHit === true && sendBack !== null && stopGone === true && lenAfter > b0 + 60 && chatCount >= 1, { b0, s1, lenAfter, stopGone, chatCount })
  await shot(ws, '05-chat-stopped-partial')

  // ---------- AC5 chat 失败卡：重试按钮恢复 ----------
  await fetch(`http://127.0.0.1:${AI_PORT}/control?failChat=1`)
  await askChat(ws, '注入一次模型失败后应当给出失败卡')
  const failUi = await until(ws, `(() => {
    const aside = document.querySelector('aside[aria-label="AI 坞"]')
    const t = aside?.innerText ?? ''
    return t.includes('模型调用失败') && [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '重试') && [...(aside?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '去完善配置')
  })()`, 150000, 500)
  record('ac5-chat-failure-card-with-actions', failUi === true, { failUi, asideTail: failUi ? null : await evalJs(ws, `(document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? '').slice(-400)`) })
  await shot(ws, '06-chat-failure-card')
  await fetch(`http://127.0.0.1:${AI_PORT}/control?failChat=0`)
  await evalJs(ws, `(() => { const aside = document.querySelector('aside[aria-label="AI 坞"]'); return [...aside.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '重试')?.click() ?? false })()`)
  const recovered = await until(ws, `(() => { const t = document.querySelector('aside[aria-label="AI 坞"]')?.innerText ?? ''; return t.includes('闲聊回复：收到了') })()`, 150000, 500)
  record('ac5-chat-retry-recovers', recovered === true, { recovered })
} catch (e) {
  record('crashed', false, String(e))
} finally {
  // 清理：摘测试 Key、杀进程树、关 mock 服务
  try { await invoke(ws, `'research_set_config', { patch: { clear_tavily_key: true, clear_brave_key: true } }`) } catch {}
  try { await evalJs(ws, `true`, 1500) } catch {}
  try { spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(4000)
  try { ws.close() } catch {}
  searchServer.close()
  aiServer.close()
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
