// N3b 真机冒烟（skills + @ 引用 + AI 面板集成）：隔离实例（NOVA_HOME/WUDF 前缀）+ CDP 9346
// 链路：装技能（走 skills_install 真命令）→ 面板选技能 → @ 引用《每周回顾》→ 提问 →
// 断言 mock AI 收到的 prompt 带技能模板（变量已替换）、工具块只暴露白名单内的 echo。
// 用法：node verify/n3b-check.mjs
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import http from 'node:http'
import readline from 'node:readline'

const ROOT = 'D:/Projects/2070/navo'
const RUN = `${ROOT}/verify/run-review/n3b`
const HOME = `${RUN}/home`
const WUDF = `${RUN}/userdata`
const VAULT = `${RUN}/vault/sample-library`
// 铁律：负责人 dev 实例跑的是 app/src-tauri/target 下的 exe，默认目标一律用隔离构建目录（CARGO_TARGET_DIR=D:/navo-target-qa）
const EXE = process.env.NOVA_N3B_EXE ?? 'D:/navo-target-qa/debug/app.exe'
const PORT = 9346
const AI_PORT = 18082
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------- 隔离环境 ----------
fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(WUDF, { recursive: true })
fs.cpSync(`${ROOT}/app/src-tauri/resources/sample-library`, VAULT, { recursive: true })

// 测试技能源目录（导入走真 skills_install：校验 + 复制）
const SKILL_SRC = `${RUN}/skill-src/weekly-review`
fs.mkdirSync(`${SKILL_SRC}/prompts`, { recursive: true })
fs.writeFileSync(`${SKILL_SRC}/SKILL.md`, '---\nname: Weekly Review\ndescription: 按周报模板整理内容\ntriggers:\n  - 周报\n---\n\n# Weekly Review\n')
fs.writeFileSync(`${SKILL_SRC}/prompts/main.md`, '【周报模板·NOVA_SKILL】任务=【问】{{query}}【/问】 引用=【引】{{citations}}【/引】 请按周报格式整理。')
fs.writeFileSync(
  `${SKILL_SRC}/manifest.json`,
  JSON.stringify({ schemaVersion: '1.0', id: 'weekly-review', name: 'Weekly Review', version: '1.0.0', entry: { type: 'prompt', file: 'prompts/main.md' }, tool_allowlist: ['echo'] }),
)

// settings.json：预置库 + MCP echo-mock（4 工具，echo 只读 / write_note 写）——技能白名单应把工具块收窄到 echo
fs.writeFileSync(
  `${HOME}/settings.json`,
  JSON.stringify({
    last_vault: VAULT,
    recent_vaults: [VAULT],
    theme: 'light',
    mcp: {
      servers: [{
        name: 'echo-mock', transport: 'stdio', command: 'node', args: [`${ROOT}/app/src-tauri/tests/fixtures/mcp-echo.mjs`],
        enabled: true, allowed_tools: { echo: 'read', slow_echo: 'read', write_note: 'write', flood_note: 'read' },
      }],
    },
  }),
)
fs.writeFileSync(`${HOME}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))

// ---------- mock AI（echo 型）：把收到的 system 消息检查结果作为回答回传 ----------
const DIM = 16
const vec = t => { const v = new Array(DIM).fill(0); for (let i = 0; i < t.length; i++) v[(t.charCodeAt(i) + i) % DIM] += 1; const n = Math.hypot(...v) || 1; return v.map(x => x / n) }
const lastReport = { body: null }
const allReports = []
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
    if (req.url.endsWith('/chat/completions')) {
      const payload = JSON.parse(body || '{}')
      const msgs = payload.messages || []
      const flat = c => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x?.text ?? JSON.stringify(x)).join('') : String(c ?? '')))
      const sys = msgs.filter(m => m.role === 'system').map(m => flat(m.content))
      const skill = sys.find(s => s.includes('NOVA_SKILL')) ?? ''
      // ADR-053：工具走 OpenAI 原生 function calling（请求体 tools），不再有 system 文本协议块
      const toolNames = (payload.tools ?? []).map(t => t.function?.name ?? t.name)
      const report = {
        user: flat(msgs.filter(m => m.role === 'user').at(-1)?.content).slice(0, 60) ?? '',
        nSystem: sys.length,
        hasSkill: !!skill,
        query: skill.match(/【问】([\s\S]*?)【\/问】/)?.[1] ?? null,
        cites: skill.match(/【引】([\s\S]*?)【\/引】/)?.[1] ?? null,
        tools: toolNames,
      }
      lastReport.body = report
      allReports.push(report)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const answer = JSON.stringify(report)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 8) } }] })}\n\n`)
        i += 8
      }, 15)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
    res.writeHead(404).end()
  })
})
await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r))
console.log(`mock-ai-echo on ${AI_PORT}`)

// ---------- 启动 app（隔离前缀，铁律：NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER 必带） ----------
const child = spawn(EXE, [], {
  cwd: EXE.replace(/[^/\\]+$/, ''),
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: HOME, WEBVIEW2_USER_DATA_FOLDER: WUDF, NOVA_CDP_PORT: String(PORT) },
})
console.log('app pid', child.pid)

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

let page = null
for (let i = 0; i < 45 && !page; i++) {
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
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail)?.slice(0, 300)}`) }

try {
  // 1. 库打开（顺手关掉首启遥测同意框，截图干净）
  const opened = await until(ws, `!!document.querySelector('.ProseMirror')`)
  record('vault-opened', !!opened, {})
  if (!opened) throw new Error('库未打开')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)

  // 2. 装技能（走真 skills_install：SKILL.md/manifest 校验 + 整目录复制；成功即广播 skills-changed）
  const installed = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_install', { path: '${SKILL_SRC}' })`)
  record('skill-installed', !!installed && installed.id === 'weekly-review' && installed.enabled === true && installed.origin === 'installed', installed)
  const list = await evalJs(ws, `window.__TAURI_INTERNALS__.invoke('skills_list', {})`)
  const weekly = list?.skills?.find(s => s.id === 'weekly-review') ?? null
  record('skill-listed', !!weekly && weekly.enabled === true && (list.errors ?? []).length === 0, { weekly, errors: list?.errors })

  // 3. MCP 已连：面板徽标（连接是后台异步的，徽标只反映面板打开时刻的快照，宽松断言）
  // 4. 打开 AI 面板
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  const panel = await until(ws, `!!document.querySelector('textarea[placeholder*="@"]')`)
  record('ai-panel-opened', !!panel, {})

  // 5. 第一轮（不选技能）：工具块应暴露全部 4 个工具（差异基线）
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '第一轮：请直接回答')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
  await until(ws, `document.body.innerText.includes('"tools"')`, 30000)
  const baselineBubble = await evalJs(ws, `(() => {
    const bubbles = document.querySelectorAll('aside [class*="whitespace-pre-wrap"]')
    return bubbles.length ? bubbles[bubbles.length - 1].textContent : null
  })()`)
  let baseline = null
  try { baseline = JSON.parse(baselineBubble) } catch {}
  if (!baseline && lastReport.body) baseline = lastReport.body
  const echoTools = of => (Array.isArray(of?.tools) ? of.tools.filter(n => String(n).startsWith('echo-mock__')).map(n => String(n).split('__')[1]) : [])
  record('no-skill-round-exposes-all-4-tools', echoTools(baseline).length === 4, baseline?.tools)

  // 6. 技能经 / 唤起并选中（skills 交互重做 PRD：输入 /weekly-review → 补全面板 → mousedown 选中，剥掉 /词）
  const noSelect = await evalJs(ws, `document.querySelector('#nova-ai-skill') === null`)
  record('skill-dropdown-removed', noSelect === true, { noSelect })
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '/weekly-review')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  const slashOptions = await until(ws, `[...document.querySelectorAll('[role="option"]')].map(b => b.textContent).join('|')`)
  record('slash-panel-weekly-review', typeof slashOptions === 'string' && slashOptions.includes('weekly-review'), slashOptions)
  await evalJs(ws, `[...document.querySelectorAll('[role="option"]')].find(b => b.textContent.includes('weekly-review'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
  const selectState = await until(ws, `document.querySelector('textarea[placeholder*="@"]')?.value === '' ? 'weekly-review' : null`, 5000, 200)
  record('slash-pick-strips-token', selectState === 'weekly-review', selectState)

  // 6. @ 引用：键入 @每周 → 候选出现 → 选中《每周回顾》
  await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '@每周')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return ta.value
  })()`)
  const optionHit = await until(ws, `[...document.querySelectorAll('[role="option"]')].map(b => b.textContent).join('|')`)
  record('mention-candidates', typeof optionHit === 'string' && optionHit.includes('每周回顾'), optionHit)
  await shot(ws, '01-mention-popup')
  await evalJs(ws, `[...document.querySelectorAll('[role="option"]')].find(b => b.textContent.includes('每周回顾'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`)
  const afterPick = await until(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    const chip = [...document.querySelectorAll('[aria-label="引用文档"] span')].some(s => s.textContent.includes('每周回顾'))
    return ta.value === '' && chip ? 'ok' : JSON.stringify({ value: ta.value, chip })
  })()`)
  record('mention-picked-token-removed-chip-added', afterPick === 'ok', afterPick)

  // 7. 输入问题并发送（逐步探针：值为哪般）
  const qState = await evalJs(ws, `(() => {
    const ta = document.querySelector('textarea[placeholder*="@"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, '帮我按模板写一篇本周周报')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return JSON.stringify({ value: ta.value, chips: document.querySelectorAll('[aria-label="引用文档"] span').length })
  })()`)
  record('round2-input-state', true, qState)
  await shot(ws, '02-panel-with-skill-and-citation')
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送')?.click()`)
  await sleep(3000)
  const midState = await evalJs(ws, `JSON.stringify({
    stopShown: document.body.innerText.includes('停止'),
    bubbles: document.querySelectorAll('aside [class*="whitespace-pre-wrap"]').length,
    textarea: document.querySelector('textarea[placeholder*="@"]')?.value ?? null,
  })`)
  record('round2-3s-after-click', true, midState)
  // 等流式结束：轮 1 的回答里也有 "tools"，只看文本会读错轮次；以「停止」消失为准
  const streamDone = await until(ws, `!document.body.innerText.includes('停止')`, 60000, 500)
  record('stream-finished', !!streamDone, { stuck: !streamDone })
  // 技能没生效时的排查面：Rust 查不到技能会发 Notice（role=status），失败走 Error（role=alert）
  const domDiag = await evalJs(ws, `JSON.stringify({
    status: [...document.querySelectorAll('[role="status"]')].map(n => n.textContent).join('|').slice(0, 160),
    alert: [...document.querySelectorAll('[role="alert"]')].map(n => n.textContent).join('|').slice(0, 160),
    bubbles: document.querySelectorAll('aside [class*="whitespace-pre-wrap"]').length,
  })`)
  record('dom-after-round2', true, domDiag)
  record('chat-requests', true, allReports)
  if (!streamDone) {
    const diag = await evalJs(ws, `JSON.stringify({
      chatRequests: ${JSON.stringify(allReports)},
      bubbles: document.querySelectorAll('aside [class*="whitespace-pre-wrap"]').length,
      notice: [...document.querySelectorAll('[role="status"]')].map(n => n.textContent).join('|').slice(0, 200),
    })`)
    record('stuck-diagnostic', false, diag)
  }

  // 8. 断言 prompt：技能模板注入（变量已替换）+ 工具只暴露白名单内的 echo
  const bubbleText = await evalJs(ws, `(() => {
    const bubbles = document.querySelectorAll('aside [class*="whitespace-pre-wrap"]')
    return bubbles.length ? bubbles[bubbles.length - 1].textContent : null
  })()`)
  let report = null
  try { report = JSON.parse(bubbleText) } catch {}
  if (!report && lastReport.body) report = lastReport.body
  record('skill-prompt-injected', report?.hasSkill === true, report)
  record('skill-query-variable-replaced', report?.query === '帮我按模板写一篇本周周报', report?.query)
  record('skill-citations-variable-replaced', report?.cites === '每周回顾', report?.cites)
  record('tool-allowlist-narrows-to-echo', JSON.stringify(echoTools(report)) === '["echo"]', report?.tools)
  await shot(ws, '03-panel-answer')
} catch (e) {
  record('smoke-crashed', false, String(e))
} finally {
  fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
  // Windows：detached 子进程按 pid 结束（负 pid 是 POSIX 进程组语义，Windows 不认）
  try { spawn('taskkill', ['/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  ai.close()
  const fails = results.filter(r => !r.ok)
  console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
  process.exit(fails.length ? 1 : 0)
}
