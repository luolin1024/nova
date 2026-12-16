// W6 UIUX 独立检查探针（规则 11 第二批 UI 面）：隔离 NOVA_HOME/WEBVIEW2/CDP，零真实凭据，
// nova-core = 本批重编副本（verify/run-w6uixx-1216/bin/），app/dist 已重编。
// 产物：本目录 shots/*.png + probe-out.json（各步观察结果）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { chromium } from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.mjs'

const ROOT = path.resolve('../..')
const DIR = path.resolve('.')
const SHOTS = `${DIR}/shots`
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---------- 自选 CDP 端口先探测 ----------
async function freePort(start) {
  for (let p = start; p < start + 12; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(400) }); } catch { return p }
  }
  throw new Error('94xx 段无空闲端口')
}
const CDP = await freePort(9437)
const AI_PORT = 18631
const SEARCH_PORT = 18681
const out = { cdp: CDP, steps: [] }
const note = (k, v) => { out.steps.push({ k, v }); console.log(`[${k}] ${JSON.stringify(v)}`) }

// ---------- 假模型（breakdown/clarify/report 按提示词识别） ----------
function startMockAI(port) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = c => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map(x => x?.text ?? JSON.stringify(x)).join('') : String(c ?? '')))
      const user = msgs.filter(m => m.role === 'user').map(m => flat(m.content)).join('\n')
      let answer
      if (user.includes('拆成 3 到 8 条')) {
        calls.push('breakdown')
        answer = user.includes('CLARIFYME') ? JSON.stringify({ clarify: '这次调研的时间范围是哪一年？聚焦哪个产品方向？' })
          : JSON.stringify(['本地优先知识库的索引机制是什么', '有哪些公开资料介绍双链与反链', '增量索引与全文检索如何配合'])
      } else if (user.includes('写一份研究报告')) {
        calls.push('report')
        answer = ['## 研究结论', '', '增量索引只重算变化的文件，未变化的不重新分词 [1]。', '', '双链与反链是本地知识库的基本连接方式 [2]。', '', '相关笔记见 [[索引原理]]。'].join('\n')
      } else {
        calls.push('chat')
        answer = '这是普通对话回答。'
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) { clearInterval(timer); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); res.end(); return }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
        i += 12
      }, 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ server, calls })))
}

// ---------- 假搜索（Tavily 形状 2 结果） ----------
function startSearchMock(port) {
  const queries = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      try { queries.push(JSON.parse(body || '{}').query ?? '') } catch { queries.push('') }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: [
        { title: '本地优先知识库的增量索引', url: 'https://example.com/', content: 'example.com 官方页面的占位正文。' },
        { title: '双链与反链的实践', url: 'https://www.iana.org/', content: 'IANA 官网首页占位正文。' },
      ] }))
    })
  })
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ server, queries })))
}

const ai = await startMockAI(AI_PORT)
const search = await startSearchMock(SEARCH_PORT)

// ---------- 库与设置 ----------
const home = `${DIR}/run/home`
const userdata = `${DIR}/run/userdata`
const vault = `${DIR}/run/vault`
for (const d of [home, userdata, `${vault}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件，双链连接笔记，短语检索用引号包住。\n')
fs.writeFileSync(`${vault}/pages/双链实践.md`, '# 双链实践\n\n反链面板展示双链与反链的用法，短语检索测试句。\n')
fs.writeFileSync(`${vault}/pages/检索策略.md`, '# 检索策略\n\n全文检索与向量检索配合。\n')
fs.writeFileSync(`${vault}/pages/任务示例.md`, '# 任务示例\n\n- [ ] 整理增量索引资料 @2026-12-20 @09:30\n- [ ] 过期任务示例 @2026-12-01\n- [x] 已完成示例 @done:2026-12-15\n- [ ] 无日期普通任务\n')
const settings = { last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault',
  ai_connections: [{ id: 'c1', name: 'E2E 连接', base_url: `http://127.0.0.1:${AI_PORT}/v1`, api_protocol: 'openai' }],
  ai_models: [
    { id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 },
    { id: 'm2', connection_id: 'c1', kind: 'embed', model: 'mock-embed', thinking: 'off', ctx_limit: 0 },
  ],
  active_chat_model_id: 'm1',
  active_embed_model_id: 'm2' }
fs.writeFileSync(`${home}/settings.json`, JSON.stringify(settings))
fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }))

// ---------- 启动（沿用 e2e helpers 的 launch 形状） ----------
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const MAIN = path.join(ROOT, 'desktop', 'out', 'main', 'index.js')
const errLog = fs.openSync(`${DIR}/run/electron-stderr.log`, 'a')
const child = spawn(ELECTRON, [`--remote-debugging-port=${CDP}`, `--user-data-dir=${userdata}`, MAIN], {
  cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', errLog, errLog],
  env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: `${DIR}/bin/nova-core.exe` },
})
let page = null
for (let i = 0; i < 90 && !page; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
    if (list.some(t => t.type === 'page')) {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP}`)
      const ctx = browser.contexts()[0]
      page = ctx.pages()[0] ?? (await ctx.newPage())
    }
  } catch {}
  if (!page) await sleep(1000)
}
if (!page) { child.pid && spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)]); throw new Error('CDP 90s 未就绪') }
note('boot', { cdp: CDP, pid: child.pid })

const shot = async name => { try { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ timeout: 15000 }).then(b => fs.writeFileSync(`${SHOTS}/${name}.png`, b)) } catch {} }
const until = async (expr, timeout = 20000, step = 300) => {
  for (let t = 0; t < timeout; t += step) {
    try { const v = await page.evaluate(expr); if (v) return v } catch {}
    await sleep(step)
  }
  return null
}
const invoke = cmd => page.evaluate(`window.__TAURI_INTERNALS__.invoke(...(${JSON.stringify(cmd)}))`)
const clickBtn = text => page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)} && b.offsetParent !== null); b?.click(); return !!b })()`)
const findBtn = text => `[...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)} && b.offsetParent !== null)`

try {
  await until(`!!document.querySelector('.ProseMirror')`, 60000, 500)
  // 遥测首启同意
  await page.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
  await sleep(600)

  // ---------- A. 研究卡 ----------
  await page.keyboard.press('Control+j')
  await until(`!!document.querySelector('aside textarea')`)
  await invoke(['research_set_config', { patch: { tavily_key: 'sk-e2e-smoke' } }])
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  for (let i = 0; i < 10; i++) {
    const checked = await page.evaluate(`(() => { const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button[role="switch"]')].find(b => b.textContent.trim() === '研究'); if (!b) return null; if (b.getAttribute('aria-checked') === 'true') return true; b.click(); return false })()`)
    if (checked === true) break
    await sleep(600)
  }
  const swOn = await page.evaluate(`(() => { const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button[role="switch"]')].find(b => b.textContent.trim() === '研究'); return b?.getAttribute('aria-checked') })()`)
  note('research-switch', swOn)

  const setterJs = text => `(() => { const ta = document.querySelector('aside textarea'); ta.focus(); const s = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; s.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`

  // A1 happy path：拆解→检索→报告闸→落盘
  await page.evaluate(setterJs('/knowledge-research 调研本地优先知识库的增量索引机制'))
  await clickBtn('开始研究')
  const running = await until(`!![...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label^="研究任务"]')].find(c => c.textContent.includes('进行中'))`, 120000, 500)
  note('research-running-card', !!running)
  await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('拆解')`, 30000, 300)
  await shot('research-running')
  const stopVisible = await until(findBtn('停止'), 15000, 300)
  note('stop-button-during-run', stopVisible)
  await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('检索「')`, 60000, 400)
  await shot('research-retrieval')
  const gate = await until(findBtn('报告预览，确认落盘'), 240000, 1000)
  note('report-gate', gate)
  const oldGateGone = !(await page.evaluate(`[...document.querySelectorAll('aside[aria-label="AI 坞"] button')].some(b => (b.textContent ?? '').includes('确认子问题'))`))
  note('breakdown-confirm-gate-absent', oldGateGone)
  await shot('research-report-gate')
  await clickBtn('报告预览，确认落盘')
  await until(`!!document.querySelector('[role="dialog"][aria-label^="研究报告"]')`, 15000, 300)
  await shot('research-diff')
  await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))?.click()`)
  const doneBtn = await until(findBtn('打开报告笔记'), 30000, 500)
  note('research-completed', doneBtn)
  await shot('research-completed')

  // A2 澄清一轮 → 答 → 续跑 → 停止 → 取消态
  await page.evaluate(setterJs('/knowledge-research CLARIFYME 调研时间范围与产品方向'))
  await clickBtn('开始研究')
  const clarify = await until(`(() => { const c = [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label^="研究任务"]')].find(x => x.textContent.includes('等澄清')); return c || null })()`, 120000, 500)
  note('clarify-card', !!clarify)
  const clarifyQ = clarify ? await page.evaluate(`[...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label^="研究任务"]')].find(x => x.textContent.includes('等澄清')).textContent.slice(0, 120)`) : null
  note('clarify-question-visible', clarifyQ)
  await shot('research-clarify')
  if (clarify) {
    await page.evaluate(`(() => { const i = document.querySelector('aside[aria-label="AI 坞"] input[aria-label="澄清回答"]'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '2025 年，聚焦本地优先笔记产品'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await clickBtn('继续研究')
    const resumed = await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('结合补充回答重新拆解子问题')`, 60000, 400)
    note('clarify-resume-step', resumed)
    await shot('research-clarify-resumed')
    // 检索期点停止 → cancelled
    await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('检索「')`, 60000, 400)
    await clickBtn('停止')
    const cancelled = await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('任务已取消')`, 20000, 400)
    note('cancel-works', cancelled)
    await shot('research-cancelled')
  }

  // A3 失败卡：搜索端点打死 → 检索失败
  await invoke(['research_set_config', { patch: { tavily_base_url: 'http://127.0.0.1:18699' } }])
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  await page.evaluate(setterJs('/knowledge-research 调研失败态的呈现'))
  await clickBtn('开始研究')
  const failed = await until(`(() => { const c = [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label^="研究任务"]')].find(x => x.textContent.includes('失败')); return c || null })()`, 90000, 800)
  note('failed-card', !!failed)
  if (failed) {
    const hasRetry = await page.evaluate(`(() => { const c = [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label^="研究任务"]')].find(x => x.textContent.includes('失败')); return !!c && [...c.querySelectorAll('button')].some(b => b.textContent.trim() === '重新执行') })()`)
    note('failed-retry-button', hasRetry)
    await shot('research-failed')
  }
  // A4 缺 Key 指引条（needsKey 提示为 span 假按钮的取证）
  await invoke(['research_set_config', { patch: { tavily_key: '' } }])
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  await page.evaluate(setterJs('/knowledge-research 调研缺密钥时的失败指引'))
  await clickBtn('开始研究')
  const keyFail = await until(`document.querySelector('aside[aria-label="AI 坞"]').textContent.includes('设置 → 智能体')`, 90000, 800)
  note('needskey-hint', keyFail)
  if (keyFail) await shot('research-failed-key')
  // 恢复配置（后续场景不再依赖）
  await invoke(['research_set_config', { patch: { tavily_key: 'sk-e2e-smoke', tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}` } }])

  // ---------- B. 命令面板 ----------
  await page.keyboard.press('Control+j') // 关坞
  await sleep(500)
  await page.keyboard.press('Control+k')
  const pal = await until(`!!document.querySelector('[role="dialog"][aria-label="命令面板"]')`, 10000, 200)
  note('palette-open-ctrlk', pal)
  await sleep(400)
  await shot('palette-empty')
  // 输入命中词
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '短语'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await until(`[...document.querySelectorAll('[role="dialog"] [role="group"]')].some(g => (g.getAttribute('aria-label')) === '笔记')`, 8000, 300)
  await sleep(600)
  const rowInfo = await page.evaluate(`(() => { const g = [...document.querySelectorAll('[role="dialog"] [role="group"]')].find(g => g.getAttribute('aria-label') === '笔记'); return g ? [...g.querySelectorAll('[role="option"]')].map(r => r.textContent.slice(0, 90)) : null })()`)
  note('palette-note-rows', rowInfo)
  await shot('palette-results')
  // ? 帮助
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '?'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await until(`document.querySelector('[role="dialog"]').textContent.includes('since:')`, 5000, 200)
  await shot('palette-help')
  const helpRows = await page.evaluate(`[...document.querySelectorAll('[role="dialog"] ul li')].map(li => li.textContent.slice(0, 40))`)
  note('palette-help-rows', helpRows)
  // 条件-only since:
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, 'since:2026-01-01'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(800)
  await shot('palette-since')
  // 无结果 + 新建提示
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, 'zzz不存在的词'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(900)
  await shot('palette-empty-query')
  // > 命令
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '>'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await sleep(500)
  await shot('palette-commands')
  // 命中定位：搜索词直达编辑器
  await page.evaluate(`(() => { const i = document.querySelector('[role="dialog"][aria-label="命令面板"] input'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '增量索引'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await until(`[...document.querySelectorAll('[role="dialog"] [role="group"]')].some(g => g.getAttribute('aria-label') === '笔记')`, 8000, 300)
  await sleep(400)
  await page.evaluate(`(() => { const g = [...document.querySelectorAll('[role="dialog"] [role="group"]')].find(g => g.getAttribute('aria-label') === '笔记'); g.querySelector('[role="option"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); g.querySelector('[role="option"]').click(); return true })()`)
  await sleep(1500)
  const located = await page.evaluate(`(() => { const sel = window.getSelection(); return { selText: sel && sel.toString().slice(0, 20), editorOpen: !!document.querySelector('.ProseMirror') } })()`)
  note('locate-after-open', located)
  await shot('palette-locate')
  await page.keyboard.press('Control+k'); await sleep(300) // 确保面板关了
  await page.keyboard.press('Escape')

  // ---------- C. 任务清单 ----------
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click()`)
  await until(`!!document.querySelector('[aria-label="任务清单"]')`, 15000, 300)
  await sleep(600)
  await shot('todos-list')
  const rows = await page.evaluate(`[...document.querySelectorAll('[aria-label="任务清单"] li')].map(li => li.textContent.replace(/\\s+/g, ' ').slice(0, 110))`)
  note('todo-rows', rows)
  // 编辑卡：快捷档 + 提醒 time
  await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('整理增量索引资料')); [...li.querySelectorAll('button')].find(b => b.textContent.trim() === '编辑')?.click(); return true })()`)
  await until(`!!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200)
  await sleep(400)
  const editInfo = await page.evaluate(`(() => { const c = document.querySelector('[aria-label="编辑任务"]'); return { presets: [...c.querySelectorAll('button')].map(b => ({ t: b.textContent.trim(), pressed: b.getAttribute('aria-pressed') })).filter(x => ['今天', '明天', '下周一'].includes(x.t)), time: c.querySelector('input[type="time"]')?.value ?? null, hasTime: !!c.querySelector('input[type="time"]') } })()`)
  note('todo-edit-card', editInfo)
  await shot('todo-edit')
  // 点「下周一」看选中态
  await page.evaluate(`(() => { const c = document.querySelector('[aria-label="编辑任务"]'); [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '下周一')?.click(); return true })()`)
  await sleep(300)
  await shot('todo-edit-preset')
  // 取消编辑（不落盘）
  await page.evaluate(`(() => { const c = document.querySelector('[aria-label="编辑任务"]'); [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '取消')?.click(); return true })()`)
  // 新建一行（走 create_bound 落当日日志）
  await page.evaluate(`(() => { const i = document.querySelector('[aria-label="任务清单"] input[aria-label="任务内容"]'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '探针新建任务'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await page.keyboard.press('Enter')
  await until(`[...document.querySelectorAll('[aria-label="任务清单"] li')].some(l => l.textContent.includes('探针新建任务'))`, 10000, 300)
  await sleep(400)
  await shot('todos-created')
  // 四象限 / 时间视图
  await page.evaluate(`(() => { [...document.querySelectorAll('[aria-label="任务清单"] [role="group"][aria-label="视图"] button')].find(b => b.textContent.trim() === '四象限')?.click(); return true })()`)
  await sleep(500)
  await shot('todos-quad')
  await page.evaluate(`(() => { [...document.querySelectorAll('[aria-label="任务清单"] [role="group"][aria-label="视图"] button')].find(b => b.textContent.trim() === '时间')?.click(); return true })()`)
  await sleep(500)
  await shot('todos-time')
  await page.evaluate(`(() => { [...document.querySelectorAll('[aria-label="任务清单"] [role="group"][aria-label="视图"] button')].find(b => b.textContent.trim() === '清单')?.click(); return true })()`)
  // 勾选翻转（探针新建任务）看 @done 落行 + UI 呈现
  await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('探针新建任务')); li.querySelector('input[type="checkbox"]').click(); return true })()`)
  await sleep(1500)
  const doneRow = await page.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('探针新建任务')); return li ? li.textContent.replace(/\\s+/g, ' ').slice(0, 110) : null })()`)
  const mdLine = fs.existsSync(`${vault}/日志`) ? '' : 'no-journal-dir'
  note('todo-done-row-ui', doneRow)
  // 落盘核对：找今天的 md
  const todayMd = findTodayMd(vault)
  note('todo-done-md', todayMd)
  note('journal-dir', mdLine)

  // ---------- D. StatusBar ----------
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click()`)
  await sleep(600)
  await shot('statusbar-doc')
  const barText = await page.evaluate(`(() => { const f = document.querySelector('footer[role="status"]'); return f ? f.textContent.replace(/\\s+/g, ' ') : null })()`)
  const barChildren = await page.evaluate(`(() => { const f = document.querySelector('footer[role="status"]'); if (!f) return null; const r = f.lastElementChild?.getBoundingClientRect(); const fr = f.getBoundingClientRect(); return { text: f.textContent, rightGap: fr.right - (r?.right ?? fr.right), hasCloud: f.textContent.includes('同步') } })()`)
  note('statusbar', barChildren)
  await shot('statusbar-zoom')
} catch (e) {
  note('ERROR', String(e && e.stack || e).slice(0, 500))
  await shot('error-last')
} finally {
  try { await page.context().browser()?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(2500)
  ai.server.close(); search.server.close()
  fs.writeFileSync(`${DIR}/probe-out.json`, JSON.stringify(out, null, 2))
  console.log('PROBE_DONE')
}

function findTodayMd(vault) {
  const today = new Date()
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const hits = []
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.md')) {
        const c = fs.readFileSync(p, 'utf8')
        if (c.includes('探针新建任务')) hits.push({ file: path.relative(vault, p), done: c.match(/^- \\[x\\].*探针新建任务.*$/m)?.[0] ?? null, line: c.split('\\n').find(l => l.includes('探针新建任务')) ?? null })
      }
    }
  }
  walk(vault)
  return hits
}
