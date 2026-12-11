// W2 内置技能 6 个 真机冒烟：隔离实例（NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER 前缀，铁律）+ CDP + 本地假模型/假搜索端点。
// 链路：启动 → skills::autostart 把随包 resources/skills 六技能补进 skills/（默认启用）→ `/` 补全面板 6 项可见
// → 4 个 prompt 技能经 / 唤起真跑一轮（假端点回显 system，断言技能模板已注入且 CHAT_PROMPT 口径仍在）
// → /knowledge-research 唤起（选中即入研究模式，按钮变「开始研究」）→ 发送转入 W1 流程（research 任务六态真跑：拆解到 waiting_confirmation）
// → 触发词转交：不选技能时问「调研…」自动建研究任务；普通问题不误入。
// 用法：先 cargo build（debug exe）并起 pnpm dev（1420），再 node verify/w2-check.mjs
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'

const ROOT = 'D:/Projects/2070/navo'
// 铁律：负责人 dev 实例跑的是 app/src-tauri/target 下的 exe，默认目标一律用隔离构建目录（CARGO_TARGET_DIR=D:/navo-target-qa）
const EXE = process.env.NOVA_W2_EXE ?? 'D:/navo-target-qa/debug/app.exe'
const RUN = `${ROOT}/verify/run-review/w2`
const PORT = 9352
const AI_PORT = 18093
const SEARCH_PORT = 18094
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

// ---------- 合成语料 ----------
const VAULT = `${RUN}/vault`
fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/增量索引.md`, '# 增量索引\n\n增量索引只重算变化的文件，未变化文件不重新分词。\n')
fs.writeFileSync(`${VAULT}/pages/双链实践.md`, '# 双链实践\n\n双链把相关笔记连成网，反链自动回指。\n')

// ---------- 假搜索端点（Tavily 形状，研究检索阶段才会用到） ----------
const searchLog = []
const searchServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    searchLog.push({ auth: req.headers.authorization ?? null })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: '增量索引的外部资料', url: 'https://example.com/', content: 'example.com 占位正文，说明增量索引的公开说法。' }] }))
  })
})

// ---------- 假模型：研究拆解按提示词形状识别；其余请求回显 system 供断言 ----------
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
    const system = msgs.filter(m => m.role === 'system').map(m => String(m.content ?? '')).join('\n')
    const user = msgs.filter(m => m.role === 'user').map(m => String(m.content ?? '')).join('\n')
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

/** 本地轮询：等假模型的请求日志涨到 n 条 */
const waitAi = async (n, ms = 60000) => {
  for (let t = 0; t < ms && aiLog.length < n; t += 300) await sleep(300)
  return aiLog.length >= n
}

// ---------- 隔离环境与配置 ----------
const home = `${RUN}/home`
const wudf = `${RUN}/userdata`
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages' }))
fs.writeFileSync(
  `${home}/ai.json`,
  JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }),
)

// ---------- CDP 基础（与 w1-check 同一套） ----------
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

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 240)}`) }

/** `/` 唤起选中技能（skills 交互重做 PRD）：输入 /id → 补全面板 → mousedown 选中（剥掉 /词，技能本轮生效） */
const slashPick = async (ws, id) => {
  await evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '/' + ${JSON.stringify(id)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  const hit = await until(ws, `[...document.querySelectorAll('[role="option"]')].map(b => b.textContent).join('|')`, 8000, 300)
  if (!hit || !hit.includes(id)) throw new Error(`slash 面板没有 ${id}：${hit}`)
  await evalJs(ws, `[...document.querySelectorAll('[role="option"]')].find(b => b.textContent.includes(${JSON.stringify(id)}))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
  const stripped = await until(ws, `document.querySelector('aside textarea')?.value === '' ? 'ok' : null`, 5000, 200)
  if (!stripped) throw new Error(`选中 ${id} 后 /词 没被剥掉`)
}

/** 输入问题并点发送/开始研究（按钮文案随研究模式切换） */
const ask = async (ws, question, button = '发送') => {
  await evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(question)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await clickButton(ws, button)
}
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
  // skills 交互重做 AC3：技能下拉移除（DOM 无 #nova-ai-skill），唤起走 `/` 补全
  const dropdownGone = await evalJs(ws, `document.querySelector('#nova-ai-skill') === null`)
  record('skill-dropdown-removed', dropdownGone === true, { dropdownGone })

  // ---------- 1. 六技能自动装进用户目录并启用（启动缺失即复制） ----------
  const listed = JSON.parse((await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_list', {}).then(r => JSON.stringify(r))`)) ?? '{}')
  const ids = (listed.skills ?? []).map(s => s.id).sort()
  const expectIds = ['knowledge-link', 'knowledge-organize', 'knowledge-research', 'knowledge-review', 'knowledge-summary', 'knowledge-writing']
  record('builtin-six-installed-enabled', ids.join() === expectIds.join() && (listed.errors ?? []).length === 0 && listed.skills.every(s => s.enabled && s.version === '1.0.0' && s.origin === 'builtin'), { ids, errors: listed.errors, sample: listed.skills.map(s => [s.id, s.enabled, s.version, s.origin]) })
  record('allowlist-minimal-read-only', listed.skills.every(s => s.tool_allowlist.join() === 'search_notes'), listed.skills.map(s => [s.id, s.tool_allowlist]))
  const copied = expectIds.every(id => fs.existsSync(`${home}/skills/${id}/manifest.json`) && fs.existsSync(`${home}/skills/${id}/prompts/main.md`))
  record('builtin-copied-into-user-dir', copied, { dir: `${home}/skills` })

  // ---------- 2. `/` 补全面板 6 项可见，描述一行看懂 ----------
  await evalJs(ws, `(() => {
    const ta = document.querySelector('aside textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '/knowledge')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  const optsRaw = await until(ws, `[...document.querySelectorAll('[role="option"]')].map(b => JSON.stringify({ t: b.textContent, sel: b.getAttribute('aria-selected') }))`, 10000)
  if (!optsRaw) throw new Error('/knowledge 补全面板未出现')
  const opts = JSON.parse(`[${optsRaw}]`)
  const knowledge = opts.filter(o => o.t.includes('knowledge-'))
  record('slash-panel-six-visible-with-desc', knowledge.length === 6 && opts.some(o => o.sel === 'true') && knowledge.every(o => o.t.length > 'knowledge-x'.length), opts)
  await shot(ws, '01-slash-panel-six')
  // Esc 收起（AC1 取消口径）：面板就地关闭、输入保留
  await evalJs(ws, `document.querySelector('aside textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  const closed = await until(ws, `document.querySelector('[aria-label="技能补全"]') === null ? 'ok' : null`, 5000, 200)
  record('slash-panel-esc-closes', closed === 'ok', { closed })
  await evalJs(ws, `(() => { const ta = document.querySelector('aside textarea'); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, ''); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)

  // ---------- 3. 四个 prompt 技能经 / 唤起真跑一轮：模板注入 + CHAT_PROMPT 口径仍在 ----------
  const runSkill = async (id, question, fragment) => {
    const before = aiLog.length
    await slashPick(ws, id)
    await ask(ws, question)
    const responded = await waitAi(before + 1)
    const entry = aiLog[before] ?? { system: '' }
    return { responded, hasFragment: entry.system.includes(fragment), hasChatPrompt: entry.system.includes('不要输出 [[双链]] 语法'), hasQuery: entry.system.includes(question) }
  }
  const summary = await runSkill('knowledge-summary', '总结一下这篇笔记的内容', '只作为回复展示')
  record('knowledge-summary-real-run', summary.responded && summary.hasFragment && summary.hasChatPrompt && summary.hasQuery, summary)
  const review = await runSkill('knowledge-review', '帮我审阅这篇笔记', '不改动原文')
  record('knowledge-review-real-run', review.responded && review.hasFragment && review.hasChatPrompt, review)
  const organize = await runSkill('knowledge-organize', '给这篇笔记一个结构优化建议', '不代写内容')
  record('knowledge-organize-real-run', organize.responded && organize.hasFragment && organize.hasChatPrompt, organize)
  const writing = await runSkill('knowledge-writing', '帮我写一段开头', '划线改写')
  record('knowledge-writing-real-run', writing.responded && writing.hasFragment && writing.hasChatPrompt, writing)
  await shot(ws, '02-skill-runs')

  // ---------- 4. 不选技能：普通问题走普通对话（system 不带技能模板；上一轮技能已被消费，回答结束即失效） ----------
  const before = aiLog.length
  await ask(ws, '今天天气怎么样')
  const plainOk = await waitAi(before + 1)
  const plain = aiLog[before] ?? { system: '' }
  record('no-skill-no-template', plainOk && !plain.system.includes('不改动原文') && !plain.system.includes('只作为回复展示') && plain.system.includes('不要输出 [[双链]] 语法'), { sys: plain.system.slice(0, 80) })

  // ---------- 5. /knowledge-research 唤起即入研究模式，发送转入 W1 流程 ----------
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-w2-smoke' } }).then(r => JSON.stringify(r))`)
  await evalJs(ws, `window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  const researchReady = await until(ws, `(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return sw && !sw.className.includes('text-faint')
  })()`, 15000, 400)
  record('research-ready-after-key', !!researchReady, {})
  await slashPick(ws, 'knowledge-research')
  const researchUi = await until(ws, `(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    const btn = [...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '开始研究')
    return sw && btn && sw.getAttribute('aria-checked') === 'true'
  })()`, 10000, 300)
  record('research-skill-enters-research-mode', researchUi === true, {})
  await ask(ws, '本地优先知识库的增量索引与双链机制，外部资料怎么看？', '开始研究')
  const task1 = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r[0] ?? null))`, 15000, 400)
  const t1 = JSON.parse(task1 ?? 'null')
  record('research-skill-routes-to-w1-task', !!t1 && t1.provider === 'tavily', t1 && { id: t1.id, state: t1.state })
  const waiting1 = await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'waiting_confirmation')`, 120000, 800)
  record('w1-orchestration-breakdown-ran', waiting1 === true, {})
  await shot(ws, '03-research-routed')

  // ---------- 6. 触发词转交：不选技能时「调研…」自动进研究流程；普通问题不误入 ----------
  // 先收尾任务 1：Rust 单实例把 waiting_confirmation 也算进行中（w1 单实例口径），取消后才能测转交
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_cancel', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(t1?.id)} }).then(() => true)`)
  await until(ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'cancelled')`, 15000, 400)
  const countTasks = async () => JSON.parse((await researchList(ws)) ?? '[]').length
  const n1 = await countTasks()
  await ask(ws, '帮我调研一下双链笔记工具的现状')
  let n2 = n1
  for (let t = 0; t < 15000 && n2 === n1; t += 400) { n2 = await countTasks(); await sleep(400) }
  record('trigger-word-routes-to-research', n2 === n1 + 1, { n1, n2 })
  const n3 = await countTasks()
  await ask(ws, '总结一下今天的安排')
  await waitAi(aiLog.length + 1)
  const n4 = await countTasks()
  record('non-research-question-not-hijacked', n4 === n3, { n3, n4 })

  // ---------- 7. 内置技能管理口径：不可卸载、可停用（选择器列表随挂载刷新，这里断言后端状态） ----------
  const uninstallErr = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_uninstall', { id: 'knowledge-summary' }).then(() => 'NO_ERROR').catch(e => String(e))`)
  record('builtin-uninstall-refused', !!uninstallErr && uninstallErr.includes('不可卸载'), { uninstallErr })
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_set_enabled', { id: 'knowledge-summary', enabled: false }).then(() => true)`)
  const disabled = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_list', {}).then(r => JSON.stringify(r.skills.find(s => s.id === 'knowledge-summary')?.enabled))`)
  record('builtin-can-be-disabled', disabled === 'false', { disabled })
  await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_set_enabled', { id: 'knowledge-summary', enabled: true }).then(() => true)`)
  const reEnabled = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_list', {}).then(r => JSON.stringify(r.skills.find(s => s.id === 'knowledge-summary')?.enabled))`)
  record('builtin-re-enabled', reEnabled === 'true', { reEnabled })
  await shot(ws, '04-management')
} catch (e) {
  record('crashed', false, String(e))
} finally {
  try {
    await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { clear_tavily_key: true, clear_brave_key: true } }).then(() => true)`, 10000)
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
