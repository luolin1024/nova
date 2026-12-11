// Skills 交互重做 真机冒烟（PRD docs/prd/2026-12-05-skills交互重做-PRD.md）：隔离实例（NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER 前缀，铁律）+ CDP + 本地假模型/假搜索端点。
// 链路：库级 .pi/.agent + 全局 .pi 目录发现（无 manifest 即装）→ `/` 补全面板（全部启用技能 / 过滤 / 遮蔽标注 / 无匹配 / Esc 取消）
// → 选中 demo（库级遮蔽全局，AC5 面板口径）→ 发送注入 SKILL.md 正文（{{query}}/{{citations}} 替换 + 引用 chips 仍在，AC4/AC8）
// → 一轮生效即失效（下一轮零技能注入）→ 未知 /nope 直发按普通对话 + notice 文案
// → 目录删除 → vault-fs-changed 后面板消失；目录放入 → 面板出现（免重启，AC4）
// → /knowledge-research 直发转 W1 流程 + 触发词转交（AC2 回归）。
// 用法：先 cargo build（debug exe，CARGO_TARGET_DIR 隔离）并起 pnpm dev（1420），再 node verify/skills-slash-check.mjs
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_SLASH_EXE ?? 'D:/navo-target-qa/debug/app.exe'
const RUN = `${ROOT}/verify/run-review/skills-slash`
const PORT = 9355
const AI_PORT = 18095
const SEARCH_PORT = 18096
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 合成语料与目录发现技能 ----------
const VAULT = `${RUN}/vault`
const HOME = `${RUN}/home`
fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/每周回顾.md`, '# 每周回顾\n\n本周把周报流程跑通了一遍。\n')
fs.writeFileSync(`${VAULT}/pages/增量索引.md`, '# 增量索引\n\n增量索引只重算变化的文件。\n')

/** 目录发现技能：仅 SKILL.md（无 manifest，正文即模板） */
const discovered = (dir, id, name, body) => {
  fs.mkdirSync(`${dir}/${id}`, { recursive: true })
  fs.writeFileSync(`${dir}/${id}/SKILL.md`, `---\nname: ${name}\ndescription: 目录发现技能 ${id}\ntriggers:\n  - 周报\n---\n\n${body}`)
}
// 同名 id 两处并存：库级 .pi 生效，.agent 被遮蔽（PRD 裁定 4：同层 .pi 先于 .agent）
discovered(`${VAULT}/.pi/skills`, 'demo', 'Demo', '【PI_DEMO】问={{query}} 引用={{citations}}')
discovered(`${VAULT}/.agent/skills`, 'demo', 'Demo', '【AGENT_DEMO】问={{query}}')
// .agent 目录的 manifest 形状（既有 loader 语义）：SKILL.md + manifest.json + prompts/main.md
const agentManifested = `${VAULT}/.agent/skills/agent-only`
fs.mkdirSync(`${agentManifested}/prompts`, { recursive: true })
fs.writeFileSync(`${agentManifested}/SKILL.md`, '---\nname: Agent Manifested\ndescription: 带 manifest 的目录技能\n---\n正文不重要')
fs.writeFileSync(`${agentManifested}/prompts/main.md`, '【AGENT_MANIFEST】{{query}}')
fs.writeFileSync(`${agentManifested}/manifest.json`, JSON.stringify({ schemaVersion: '1.0', id: 'agent-only', name: 'Agent Manifested', version: '2.0.0', entry: { type: 'prompt', file: 'prompts/main.md' }, tool_allowlist: [] }))
// 全局发现根
discovered(`${HOME}/.pi/skills`, 'global-skill', 'Global Skill', '【GLOBAL_DEMO】{{query}}')

// ---------- 假搜索端点（Tavily 形状） ----------
const searchServer = http.createServer((req, res) => {
  req.on('data', () => {})
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: '增量索引的外部资料', url: 'https://example.com/', content: 'example.com 占位正文。' }] }))
  })
})

// ---------- 假模型：回显 system 供断言；研究拆解按提示词形状识别 ----------
const aiLog = []
const aiServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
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
    const msgs = JSON.parse(body || '{}').messages ?? []
    const flat = c => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x?.text ?? JSON.stringify(x)).join('') : String(c ?? '')))
    const system = msgs.filter(m => m.role === 'system').map(m => flat(m.content)).join('\n')
    const user = msgs.filter(m => m.role === 'user').map(m => flat(m.content)).join('\n')
    let answer
    if (user.includes('拆成 3 到 8 条')) {
      answer = JSON.stringify(['增量索引的公开资料怎么说', '双链工具的研究现状如何', '两者如何结合成报告'])
    } else {
      aiLog.push({ system, user })
      answer = '这是技能回答正文，只作回复展示。'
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
const waitAi = async (n, ms = 60000) => {
  for (let t = 0; t < ms && aiLog.length < n; t += 300) await sleep(300)
  return aiLog.length >= n
}

// ---------- 隔离环境与配置 ----------
fs.writeFileSync(`${HOME}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages' }))
fs.writeFileSync(
  `${HOME}/ai.json`,
  JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }),
)

// ---------- CDP 基础（与 w2-check 同一套） ----------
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
const clickButton = (ws, text) =>
  evalJs(ws, `[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click()`)
/** 输入文本（React setter + input 事件） */
const typeText = (ws, text) =>
  evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(text)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
const slashOptions = ws => evalJs(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent)`)

const child = spawn(EXE, [], {
  cwd: EXE.replace(/[^/\\]+$/, ''),
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: HOME, WEBVIEW2_USER_DATA_FOLDER: `${RUN}/userdata`, NOVA_CDP_PORT: String(PORT) },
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

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 240)}`) }

const researchList = ws => evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r))`)

try {
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`, 60000)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
  await sleep(1500)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  const dock = await until(ws, `!!document.querySelector('aside textarea')`, 20000)
  record('ai-dock-opened', !!dock, {})
  record('skill-dropdown-removed', await evalJs(ws, `document.querySelector('#nova-ai-skill') === null`) === true, {})

  // ---------- 1. `/` 弹面板：全部启用技能（目录发现 .pi/.agent/全局 + 内置 6） ----------
  await typeText(ws, '/')
  const allOptions = await until(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent).join('|')`, 10000)
  const want = ['demo', 'agent-only', 'global-skill', 'knowledge-research', 'knowledge-writing', 'knowledge-summary']
  record('slash-panel-lists-all-sources', !!allOptions && want.every(w => allOptions.includes(w)), { got: allOptions })
  await shot(ws, '01-slash-panel-all')

  // ---------- 2. 过滤：/dem 命中 demo 两份（库级 + 被遮蔽的 .agent），标注「被同名覆盖」 ----------
  await typeText(ws, '/dem')
  const demOptions = await until(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent).join('#')`, 8000)
  const rows = typeof demOptions === 'string' ? demOptions.split('#') : []
  record('slash-filter-by-substring', rows.length === 2 && rows.every(r => r.includes('demo')), { rows })
  record('shadowed-annotated', rows[0]?.includes('被同名覆盖') === false && rows[1]?.includes('被同名覆盖') === true, { rows })

  // ---------- 3. 无匹配文案 + Esc 取消 ----------
  await typeText(ws, '/zzz')
  const noMatchText = await until(ws, `(() => { const p = document.querySelector('[aria-label="技能补全"] p'); return p?.textContent ?? null })()`, 8000, 300)
  record('slash-no-match-copy', noMatchText === '没有匹配「zzz」的技能。', { noMatchText })
  await evalJs(ws, `document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  const escClosed = await until(ws, `document.querySelector('[aria-label="技能补全"]') === null ? 'ok' : null`, 5000, 200)
  record('slash-esc-closes', escClosed === 'ok', { escClosed })

  // ---------- 4. 键盘：↑↓ 移动 + Enter 选中 → 剥掉 /词，技能本轮生效（AC1） ----------
  await typeText(ws, '/dem')
  await until(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].length === 2 ? 'ok' : null`, 8000, 300)
  const ta0 = `document.querySelector('aside textarea')`
  await evalJs(ws, `${ta0}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`)
  const secondSelected = await until(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')][1]?.getAttribute('aria-selected') === 'true' ? 'ok' : null`, 5000, 200)
  record('slash-arrow-moves-selection', secondSelected === 'ok', { secondSelected })
  await evalJs(ws, `${ta0}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`)
  await evalJs(ws, `${ta0}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  const picked = await until(ws, `(() => { const ta = ${ta0}; const chip = [...document.querySelectorAll('aside span')].some(s => s.textContent === '/Demo'); return ta.value === '' && chip ? 'ok' : JSON.stringify({ v: ta.value, chip }) })()`, 5000, 200)
  record('slash-enter-picks-and-strips', picked === 'ok', { picked })
  await shot(ws, '02-slash-picked')

  // ---------- 5. 发送：SKILL.md 正文注入（无 manifest）+ 变量替换 + @ 引用 chips 照常（AC4/AC8） ----------
  await typeText(ws, '@每周')
  const mention = await until(ws, `[...document.querySelectorAll('[role="option"]')].map(b => b.textContent).join('|')`, 8000, 300)
  await evalJs(ws, `[...document.querySelectorAll('[role="option"]')].find(b => b.textContent.includes('每周回顾'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
  const chip = await until(ws, `[...document.querySelectorAll('[aria-label="引用文档"] span')].some(s => s.textContent.includes('每周回顾')) ? 'ok' : null`, 5000, 200)
  record('mention-citation-chip', !!mention && chip === 'ok', { mention: String(mention).slice(0, 60), chip })
  const q1 = '请整理这段话：本周完成了三件事'
  const before1 = aiLog.length
  await typeText(ws, q1)
  await clickButton(ws, '发送')
  record('round1-responded', await waitAi(before1 + 1), {})
  const r1 = aiLog[before1] ?? { system: '', user: '' }
  record('skill-md-body-injected', r1.system.includes('【PI_DEMO】') && !r1.system.includes('AGENT_DEMO'), { sys: r1.system.slice(0, 120) })
  record('query-variable-replaced', r1.system.includes(`问=${q1} 引用=每周回顾`), { sys: r1.system.match(/【PI_DEMO】[^】]*】?/)?.[0] })
  record('chat-prompt-still-present', r1.system.includes('不要输出 [[双链]] 语法'), {})

  // ---------- 6. 一轮生效即失效（PRD 状态流转）：下一轮零技能注入 ----------
  const before2 = aiLog.length
  await typeText(ws, '今天天气怎么样')
  await clickButton(ws, '发送')
  record('round2-responded', await waitAi(before2 + 1), {})
  const r2 = aiLog[before2] ?? { system: '' }
  record('one-round-then-expired', !r2.system.includes('【PI_DEMO】') && r2.system.includes('不要输出 [[双链]] 语法'), { sys: r2.system.slice(0, 80) })
  record('pending-chip-cleared', await evalJs(ws, `[...document.querySelectorAll('aside span')].every(s => s.textContent !== '/Demo')`) === true, {})

  // ---------- 7. 未知 /nope 直发：整段原文按普通对话发送 + notice（PRD 报错文案表） ----------
  const before3 = aiLog.length
  await typeText(ws, '/nope 你好')
  await clickButton(ws, '发送')
  const notice = await until(ws, `[...document.querySelectorAll('[role="status"]')].map(n => n.textContent).join('|')`, 8000, 300)
  record('unknown-slash-notice-copy', !!notice && notice.includes('技能「nope」不可用，本轮按普通对话发送。'), { notice: String(notice).slice(0, 80) })
  record('unknown-slash-plain-round', await waitAi(before3 + 1) && (aiLog[before3]?.user ?? '').includes('/nope 你好'), { user: aiLog[before3]?.user })

  // ---------- 8. 目录删除 → vault-fs-changed 后面板消失（AC4，免重启） ----------
  fs.rmSync(`${VAULT}/.pi/skills/demo`, { recursive: true, force: true })
  fs.rmSync(`${VAULT}/.agent/skills/demo`, { recursive: true, force: true })
  await sleep(1200)
  await typeText(ws, '/dem')
  const goneText = await until(ws, `(() => { const p = document.querySelector('[aria-label="技能补全"] p'); return p?.textContent ?? null })()`, 15000, 500)
  record('dir-removed-panel-refreshes', goneText === '没有匹配「dem」的技能。', { goneText })

  // ---------- 9. 目录放入 → 面板即出现，发送注入正文（AC4 即装即用） ----------
  fs.mkdirSync(`${VAULT}/.pi/skills/fresh`, { recursive: true })
  fs.writeFileSync(`${VAULT}/.pi/skills/fresh/SKILL.md`, '---\nname: Fresh\ndescription: 刚放进去的\n---\n【FRESH_DEMO】{{query}}')
  await sleep(1200)
  await typeText(ws, '/fre')
  const freshOptions = await until(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].map(b => b.textContent).join('|')`, 15000, 500)
  record('dir-added-panel-refreshes', !!freshOptions && freshOptions.includes('fresh'), { got: freshOptions })
  await evalJs(ws, `[...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].find(b => b.textContent.includes('fresh'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
  const q3 = '再来一轮确认新技能生效'
  const before4 = aiLog.length
  await typeText(ws, q3)
  await clickButton(ws, '发送')
  record('fresh-round-responded', await waitAi(before4 + 1), {})
  record('fresh-skill-injected', (aiLog[before4]?.system ?? '').includes(`【FRESH_DEMO】${q3}`), { sys: aiLog[before4]?.system.slice(0, 90) })
  await shot(ws, '03-fresh-skill-round')

  // ---------- 10. research 回归（AC2）：/knowledge-research 直发转 W1；触发词命中同样转交 ----------
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-slash-smoke' } }).then(r => JSON.stringify(r))`)
  await evalJs(ws, `window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  await until(ws, `(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return sw && !sw.className.includes('text-faint') ? 'ok' : null
  })()`, 15000, 400)
  const countTasks = async () => JSON.parse((await researchList(ws)) ?? '[]').length
  const n1 = await countTasks()
  await typeText(ws, '/knowledge-research 本地优先知识库的增量索引与双链机制，外部资料怎么看？')
  await clickButton(ws, '发送')
  let n2 = n1
  for (let t = 0; t < 15000 && n2 === n1; t += 400) { n2 = await countTasks(); await sleep(400) }
  const t1 = JSON.parse((await researchList(ws)) ?? '[]')[0] ?? null
  record('slash-research-routes-to-w1', n2 === n1 + 1 && !!t1 && t1.provider === 'tavily', { n1, n2, id: t1?.id })
  const waiting = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'waiting_confirmation')`, 120000, 800)
  record('w1-breakdown-ran', waiting === true, {})
  await shot(ws, '04-research-routed')
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_cancel', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(t1?.id)} }).then(() => true)`)
  await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'cancelled')`, 15000, 400)
  const n3 = await countTasks()
  await typeText(ws, '帮我调研一下双链笔记工具的现状')
  await clickButton(ws, '发送')
  let n4 = n3
  for (let t = 0; t < 15000 && n4 === n3; t += 400) { n4 = await countTasks(); await sleep(400) }
  record('trigger-word-routes-to-research', n4 === n3 + 1, { n3, n4 })
  const n5 = await countTasks()
  await typeText(ws, '总结一下今天的安排')
  const before5 = aiLog.length
  await clickButton(ws, '发送')
  await waitAi(before5 + 1)
  record('non-research-question-not-hijacked', (await countTasks()) === n5, {})
  await shot(ws, '05-final')
} catch (e) {
  record('smoke-crashed', false, String(e))
} finally {
  fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
  try {
    await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { clear_tavily_key: true, clear_brave_key: true } }).then(() => true)`, 10000)
  } catch {}
  try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(4000)
  searchServer.close()
  aiServer.close()
  const fails = results.filter(r => !r.ok)
  console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
  process.exit(fails.length ? 1 : 0)
}
