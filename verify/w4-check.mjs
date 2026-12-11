// W4 异常恢复套件（四场景全真机）：①research 运行中强杀→重启→清扫 failed(interrupted)+重新执行可点
// ②AI 流式中强杀→重启→无半截落库、无卡死 UI，会话可继续 ③云同步 push 中强杀→重启→重同步跑平、
// 设备2拉回逐字节一致、零冲突副本（W3c 语义）④V12 bak 存在时启动→保留；V11 残库+bak→重迁移成功。
// 隔离铁律：每实例独立 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER / CDP 端口；只杀本脚本 spawn 的 pid。
// 用法：先 pnpm dev（debug exe 的 devUrl 指向 vite 1420，必须存活）、起 server（脚本自起 navo_w4 库）；node verify/w4-check.mjs
import fs from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import http from 'node:http'
import crypto from 'node:crypto'

const ROOT = 'D:/Projects/2070/navo'
const EXE = process.env.NOVA_W4_EXE ?? `${ROOT}/app/src-tauri/target/debug/app.exe`
const SERVER_EXE = process.env.NOVA_W4_SERVER ?? `${ROOT}/server/target/debug/navo-server.exe`
const RUN = `${ROOT}/verify/run-review/w4`
const AI_PORT = 18101
const SEARCH_PORT = 18102
const PROXY_PORT = 18103
const SERVER_PORT = 8787
const PG_URL = 'postgres://postgres@localhost:54329/navo_w4'
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata-a`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata-b`, { recursive: true })
fs.mkdirSync(`${RUN}/home2`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata-c`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata-e`, { recursive: true })
fs.mkdirSync(`${RUN}/blobs`, { recursive: true })

// ---------- 库与语料 ----------
const VAULT = `${RUN}/vault`
const VAULT2 = `${RUN}/vault2`
const seedNote = (dir, name, body) => {
  fs.mkdirSync(`${dir}/pages`, { recursive: true })
  fs.writeFileSync(`${dir}/pages/${name}.md`, body)
}
for (let i = 1; i <= 20; i++) {
  seedNote(VAULT, `云同步笔记${String(i).padStart(2, '0')}`, `# 云同步笔记${i}\n\n初始内容 ${i}，用于首同步对账。\n\n相关：[[云同步笔记${String((i % 20) + 1).padStart(2, '0')}]]\n`)
}
seedNote(VAULT, '研究素材', '# 研究素材\n\n增量索引是研究里要检索的概念。\n')

// ---------- python 小工具（sqlite/哈希；node 无 sqlite 栈） ----------
fs.writeFileSync(`${RUN}/w4-dbop.py`, `import sys, json, sqlite3, hashlib
cmd, db, arg = sys.argv[1], sys.argv[2], sys.argv[3]
c = sqlite3.connect(db)
if cmd == 'ver':
    print(c.execute('PRAGMA user_version').fetchone()[0])
elif cmd == 'scalar':
    print(c.execute(arg).fetchone()[0])
elif cmd == 'rows':
    print(json.dumps([list(map(str, r)) for r in c.execute(arg).fetchall()], ensure_ascii=False))
elif cmd == 'sql':
    c.executescript(arg)
    c.commit()
    print('ok')
`)
const dbop = (cmd, db, arg = '') => execFileSync('python', [`${RUN}/w4-dbop.py`, cmd, db, arg], { encoding: 'utf8' }).trim()
const sha256 = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

// ---------- 假 AI / 假搜索：mode 控制慢流与慢拆解 ----------
const mode = { breakdownDelayMs: 0, streamDelayMs: 0, streamChars: 0, streamAnswer: 'W4 恢复检查：这一轮回答应当完整落库，不允许半截状态。'.repeat(40) }
const aiLog = []
const aiServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/embeddings')) {
      const n = (() => { try { return JSON.parse(body).input.length } catch { return 1 } })()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: [1, 0] })) }))
      return
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }))
      return
    }
    const msgs = JSON.parse(body || '{}').messages ?? []
    const user = msgs.filter(m => m.role === 'user').map(m => String(m.content ?? '')).join('\n')
    let answer = mode.streamAnswer
    if (user.includes('拆成 3 到 8 条')) {
      if (mode.breakdownDelayMs > 0) {
        // 慢拆解：任务停在 running 期间脚本强杀进程
        setTimeout(() => {
          try {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(['问题甲的公开说法', '问题乙的研究现状', '两者如何结合']) } }] })}\n\ndata: [DONE]\n\n`)
          } catch {}
        }, mode.breakdownDelayMs)
        return
      }
      answer = JSON.stringify(['问题甲的公开说法', '问题乙的研究现状', '两者如何结合'])
    } else {
      aiLog.push({ user })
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
      mode.streamChars = i
    }, mode.streamDelayMs > 0 ? mode.streamDelayMs : 8)
    res.on('close', () => clearInterval(timer))
  })
})
const searchServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: '增量索引的外部资料', url: 'https://example.com/', content: 'example.com 占位正文。' }] }))
  })
})

// ---------- 云同步代理：hold 时挂起 /v1/sync/push（制造「push 中强杀」窗口），其余直通 8787 ----------
const proxyState = { pushSeen: 0, pushDone: 0, holding: false }
const proxy = http.createServer((req, res) => {
  if (req.url === '/__w4/status') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(proxyState))
    return
  }
  const isPush = req.url.startsWith('/v1/sync/push')
  const forward = () => {
    const up = http.request({ host: '127.0.0.1', port: SERVER_PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${SERVER_PORT}` } }, up2 => {
      res.writeHead(up2.statusCode, up2.headers)
      up2.pipe(res)
      if (isPush) proxyState.pushDone++
    })
    req.pipe(up)
    up.on('error', () => { try { res.writeHead(502); res.end() } catch {} })
  }
  if (isPush) {
    proxyState.pushSeen++
    if (proxyState.holding) return // 挂起：不响应也不转发，客户端请求悬在途中
    forward()
  } else forward()
})

await new Promise(r => aiServer.listen(AI_PORT, '127.0.0.1', r))
await new Promise(r => searchServer.listen(SEARCH_PORT, '127.0.0.1', r))
await new Promise(r => proxy.listen(PROXY_PORT, '127.0.0.1', r))
console.log(`mock ai ${AI_PORT}, search ${SEARCH_PORT}, proxy ${PROXY_PORT} -> ${SERVER_PORT}`)

// ---------- 起 server（独立库 navo_w4，sqlx 迁移自跑） ----------
const psql = `${ROOT}/server/.pg/pgsql/bin/psql.exe`
execFileSync(psql, ['-h', 'localhost', '-p', '54329', '-U', 'postgres', '-d', 'postgres', '-c', 'DROP DATABASE IF EXISTS navo_w4'], { stdio: 'pipe' })
execFileSync(psql, ['-h', 'localhost', '-p', '54329', '-U', 'postgres', '-d', 'postgres', '-c', 'CREATE DATABASE navo_w4'], { stdio: 'pipe' })
const serverProc = spawn(SERVER_EXE, [], { cwd: `${ROOT}/server`, stdio: 'ignore', env: { ...process.env, HOST: '127.0.0.1', PORT: String(SERVER_PORT), DATABASE_URL: PG_URL, SYNC_BLOB_DIR: `${RUN}/blobs` } })
const pids = [serverProc.pid]
let serverUp = false
for (let i = 0; i < 60 && !serverUp; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/health`)
    serverUp = r.ok
  } catch {}
  if (!serverUp) await sleep(500)
}
console.log('server up:', serverUp)

// ---------- 通用设置/启动 ----------
const settings = (home, vault, apiBase) => {
  fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', account: { api_base: apiBase } }))
  fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false, research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: `http://127.0.0.1:${SEARCH_PORT}`, brave_base_url: '' } }))
}
const spawnApp = async (port, home, userdata) => {
  const child = spawn(EXE, [], {
    cwd: EXE.replace(/[^/\\]+$/, ''),
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(port) },
  })
  pids.push(child.pid)
  let page = null
  for (let i = 0; i < 60 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      page = list.find(t => t.type === 'page') ?? null
    } catch {}
    if (!page) await sleep(1000)
  }
  if (!page) throw new Error(`CDP ${port} 未就绪`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  ws._nextId = 1
  return { child, ws }
}
const killPid = pid => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {} }
const stopApp = async ({ child, ws }) => {
  try { ws.close() } catch {}
  killPid(child.pid)
  await sleep(3000)
}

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
const clickButton = (ws, text, contains = false) =>
  evalJs(ws, `[...document.querySelectorAll('button')].find(b => { const t = (b.textContent ?? '').trim(); return ${contains} ? t.includes(${JSON.stringify(text)}) : t === ${JSON.stringify(text)} })?.click()`)
const openDock = async ws => {
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('AI 助手（Ctrl+J）'))?.click()`)
  return until(ws, `!!document.querySelector('aside textarea')`, 20000)
}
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
const waitProxyPush = async (pred, ms = 30000) => {
  for (let t = 0; t < ms; t += 400) {
    const s = JSON.parse(await (await fetch(`http://127.0.0.1:${PROXY_PORT}/__w4/status`)).text())
    if (pred(s)) return s
    await sleep(400)
  }
  return null
}

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail ?? '')?.slice(0, 220)}`) }

// 场景一：research 运行中强杀
await (async () => {
  settings(`${RUN}/home`, VAULT, `http://127.0.0.1:${PROXY_PORT}`)
  const app = await spawnApp(9361, `${RUN}/home`, `${RUN}/userdata-a`)
  try {
    const opened = await until(app.ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record('s1-vault-opened', !!opened, {})
    record('s1-dock-opened', !!(await openDock(app.ws)), {})
    // skills 交互重做后下拉已删：先键入 `/` 等补全面板出现（=技能清单异步装载完成），
    // 再清空后用 `/knowledge-research` 前缀直发（PRD 裁定1：直发=选中生效）
    const slashReady = await until(app.ws, `(() => {
      const ta = document.querySelector('aside textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '/'); ta.dispatchEvent(new Event('input', { bubbles: true })); return true
    })() && [...document.querySelectorAll('[aria-label="技能补全"] [role="option"]')].some(el => el.textContent?.includes('knowledge-research'))`, 15000, 300)
    record('s1-slash-candidate-ready', slashReady === true, {})
    // 研究密钥必须在坞打开之后写入并广播：AI 面板的 nova:ai-config-changed 监听随坞 active 才挂载
    //（ skills-slash-check 同序），先于开坞广播会留下 stale status，researchAsk 按未配 Key 短路
    await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-w4-smoke' } }).then(() => true)`)
    await evalJs(app.ws, `window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
    // 研究开关就绪（沿 skills-slash-check 的门控等待：config 应用后开关才亮）
    const swReady = await until(app.ws, `(() => {
      const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
      return sw && !sw.className.includes('text-faint') ? 'ok' : null
    })()`, 15000, 400)
    record('s1-research-switch-ready', swReady === 'ok', {})
    await ask(app.ws, '/knowledge-research 调研一下本地优先知识库的增量索引机制', '发送')
    // 任务在途即可杀（pending→running→waiting_confirmation 任一态强杀都会被启动清扫为 failed(interrupted)）
    const running = await until(app.ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => ['pending', 'running', 'waiting_confirmation'].includes(r[0]?.state))`, 20000, 300)
    record('s1-task-running-before-kill', running === true, {})
    await shot(app.ws, '01-research-running')
    killPid(app.child.pid) // 运行中强杀
    await sleep(4000)

    // 重启：清扫 + 重新执行入口
    mode.breakdownDelayMs = 0
    const app2 = await spawnApp(9362, `${RUN}/home`, `${RUN}/userdata-b`)
    try {
      await until(app2.ws, `!!document.querySelector('.ProseMirror')`, 60000)
      record('s1b-dock-opened', !!(await openDock(app2.ws)), {})
      const swept = await until(app2.ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => r[0]?.state === 'failed' && r[0]?.interrupted === true)`, 20000, 400)
      record('s1-sweep-failed-interrupted', swept === true, {})
      const db = `${VAULT}/.nova/index.db`
      const row = JSON.parse(dbop('rows', db, "SELECT state, interrupted, error FROM research_tasks") ?? '[]')
      record('s1-db-row-failed-interrupted', row.length === 1 && row[0][0] === 'failed' && row[0][1] === '1', row)
      const btn = await until(app2.ws, `(() => { const b = [...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '重新执行'); return b && !b.disabled ? 'clickable' : null })()`, 15000, 300)
      record('s1-reexecute-entry-clickable', btn === 'clickable', {})
      await shot(app2.ws, '02-research-after-restart')
      await clickButton(app2.ws, '重新执行')
      const reran = await until(app2.ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => ['running', 'waiting_confirmation'].includes(r[0]?.state))`, 30000, 400)
      record('s1-reexecute-restarts-task', reran === true, {})
      const t = JSON.parse((await researchList(app2.ws)) ?? '[]')[0]
      if (t && ['running', 'waiting_confirmation'].includes(t.state)) {
        await evalJs(app2.ws, `window.__TAURI_INTERNALS__.invoke('research_cancel', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(t.id)} }).then(() => true)`)
      }
      await evalJs(app2.ws, `window.__TAURI_INTERNALS__.invoke('research_cancel', { root: ${JSON.stringify(VAULT)}, id: ${JSON.stringify(t.id)} }).then(() => true)`)
      await shot(app2.ws, '03-research-rerun')
      await stopApp(app2)
    } catch (e) {
      record('s1-restart-crashed', false, String(e))
      await stopApp(app2)
    }
  } catch (e) {
    record('s1-crashed', false, String(e))
    await stopApp(app)
  }
})()

// 场景二：AI 流式中强杀
await (async () => {
  mode.streamDelayMs = 25
  const app = await spawnApp(9363, `${RUN}/home`, `${RUN}/userdata-a`)
  try {
    await until(app.ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record('s2-dock-opened', !!(await openDock(app.ws)), {})
    const dbBase = `${VAULT}/.nova/index.db`
    const baseline = JSON.parse(dbop('rows', dbBase, 'SELECT (SELECT COUNT(*) FROM ai_conversations), (SELECT COUNT(*) FROM ai_messages)') ?? '[[0,0]]')[0]
    mode.streamChars = 0
    await ask(app.ws, '流式中断恢复检查：请回答一段完整的话')
    // 流式中（按假端点已发字节数判定，简易模式 UI 不渲染增量）：若干增量在途时强杀
    let sent = 0
    for (let t = 0; t < 30000 && sent < 240; t += 200) { sent = mode.streamChars; await sleep(200) }
    record('s2-stream-started', sent >= 240, { sent })
    await sleep(600) // 流仍在途中（总长 1120 字符，25ms/12 字符 ≈ 2.3s，此刻必然未完）
    killPid(app.child.pid)
    await sleep(4000)
    mode.streamDelayMs = 0

    const app2 = await spawnApp(9364, `${RUN}/home`, `${RUN}/userdata-b`)
    try {
      await until(app2.ws, `!!document.querySelector('.ProseMirror')`, 60000)
      const db = `${VAULT}/.nova/index.db`
      const counts = JSON.parse(dbop('rows', db, 'SELECT (SELECT COUNT(*) FROM ai_conversations), (SELECT COUNT(*) FROM ai_messages)') ?? '[[0,0]]')[0]
      record('s2-no-half-row-in-db', counts[0] === baseline[0] && counts[1] === baseline[1], { baseline, counts })
      record('s2b-dock-opened', !!(await openDock(app2.ws)), {})
      const stuck = await evalJs(app2.ws, `(() => { const a = document.querySelector('aside'); return a && [...a.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止') ? 'stuck' : 'clean' })()`)
      record('s2-no-stuck-streaming-ui', stuck === 'clean', { stuck })
      await shot(app2.ws, '04-stream-after-restart')
      // 会话可继续：完整一轮问答落库（重启后首发送可能撞上状态未就绪，失败则补一发）
      let after = []
      for (let round = 0; round < 2; round++) {
        const n1 = aiLog.length
        await ask(app2.ws, round === 0 ? '中断之后的新问题：正常回答' : '补发：正常回答这个问题')
        for (let t = 0; t < 30000 && aiLog.length < n1 + 1; t += 300) await sleep(300)
        after = JSON.parse(dbop('rows', db, "SELECT role, content FROM ai_messages ORDER BY id") ?? '[]')
        if (after.length > Number(baseline[1])) break
      }
      const tail = after.slice(Number(baseline[1]))
      // 落库为流结束后的单事务；回答可能随后被「引用装饰」二次保存（变长）——以含完整答案原文为准
      const okOf = rows => {
        const lastUser = rows.map((r, i) => [i, r]).filter(([i, r]) => r[0] === 'user').pop()
        return !!lastUser && rows[lastUser[0] + 1]?.[0] === 'assistant' && rows[lastUser[0] + 1][1].includes(mode.streamAnswer)
      }
      let okTurn = okOf(after)
      for (let t = 0; t < 30000 && !okTurn; t += 2000) {
        await sleep(2000)
        after = JSON.parse(dbop('rows', db, "SELECT role, content FROM ai_messages ORDER BY id") ?? '[]')
        okTurn = okOf(after)
      }
      record('s2-new-turn-persisted-complete', okTurn, { rows: after.slice(Number(baseline[1])).map(r => [r[0], r[1].length]) })
      await shot(app2.ws, '05-stream-new-turn')
      await stopApp(app2)
    } catch (e) {
      record('s2-restart-crashed', false, String(e))
      await stopApp(app2)
    }
  } catch (e) {
    record('s2-crashed', false, String(e))
    await stopApp(app)
  }
})()

// 场景三：云同步 push 中强杀（真实 server + 挂起代理）
await (async () => {
  // 账号（HTTP 直注册）+ A 实例经代理登录
  const reg = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'w4@nova.test', password: 'w4-pass-1234' }) })
  record('s3-account-registered', reg.ok || reg.status === 409, { status: reg.status })
  fs.mkdirSync(`${VAULT}/.nova`, { recursive: true })
  fs.writeFileSync(`${VAULT}/.nova/cloud-sync.json`, JSON.stringify({ enabled: true, auto_sync: true, cursor: null, last_sync_at: null, entries: {}, tombstones: {}, conflicts: [] }))
  seedNote(VAULT2, '设备2占位', '# 设备2占位\n\n空库也要有一个可保存的文档，用来触发防抖自动同步。\n')
  const app = await spawnApp(9365, `${RUN}/home`, `${RUN}/userdata-a`)
  try {
    await until(app.ws, `!!document.querySelector('.ProseMirror')`, 60000)
    const login = await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('account_login', { email: 'w4@nova.test', password: 'w4-pass-1234' }).then(() => 'ok').catch(e => String(e))`)
    record('s3-login-ok', login === 'ok', { login })
    // 首同步（全量 push，代理直通）：编辑器保存触发防抖自动同步
    await evalJs(app.ws, `(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, ' '); return true })()`)
    await sleep(12000)
    let cursor = null
    for (let t = 0; t < 60000 && !cursor; t += 1000) {
      cursor = await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(VAULT)} }).then(l => l && l.cursor ? 'set' : null)`)
      await sleep(1000)
    }
    record('s3-first-sync-cursor-set', cursor === 'set', { cursor })
    await shot(app.ws, '06-sync-first-done')

    // 增量：外部落 8 个新文件（notify 进 metas），挂起 push，编辑保存触发防抖自动同步 → push 途中强杀
    for (let i = 1; i <= 8; i++) fs.writeFileSync(`${VAULT}/pages/push中断增量${i}.md`, `# push 中断增量 ${i}\n\n强杀前写入的内容 ${i}，重启后必须原样上云，不允许静默覆盖。\n`)
    await sleep(6000)
    proxyState.holding = true
    await evalJs(app.ws, `(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '改'); return true })()`)
    const held = await waitProxyPush(s => s.pushSeen > s.pushDone, 90000)
    record('s3-push-held-in-flight', !!held, held)
    if (held) {
      await shot(app.ws, '07-sync-push-held')
      killPid(app.child.pid) // push 中强杀
      await sleep(4000)
    }
    proxyState.holding = false

    // 重启 B（同 home/vault）：重同步跑平
    const app2 = await spawnApp(9366, `${RUN}/home`, `${RUN}/userdata-b`)
    try {
      await until(app2.ws, `!!document.querySelector('.ProseMirror')`, 60000)
      const resumed = await until(app2.ws, `window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(VAULT)} }).then(l => l && l.enabled ? 'enabled' : null)`, 15000)
      record('s3b-ledger-survives-kill', resumed === 'enabled', {})
      // 静默会话恢复与自动同步存在时序窗：先显式刷新会话再触发同步
      const refreshed = await evalJs(app2.ws, `window.__TAURI_INTERNALS__.invoke('account_refresh', {}).then(() => 'ok').catch(e => String(e))`)
      record('s3b-session-refreshed', refreshed === 'ok', { refreshed })
      // 编辑保存触发防抖自动同步（10s 窗口）；首次防抖可能撞上会话恢复的静默静默窗口，
      // 每 14s 再补一刀保存直到代理看到完整 push（最多 8 轮）
      let pushed = null
      for (let round = 0; round < 8 && !pushed; round++) {
        await evalJs(app2.ws, `(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '追'); return true })()`)
        const seen0 = (await waitProxyPush(s => s.pushSeen >= 0, 200)).pushSeen
        pushed = await waitProxyPush(s => s.pushSeen > seen0 && s.pushSeen === s.pushDone, 16000)
      }
      const seen = JSON.parse(await (await fetch(`http://127.0.0.1:${PROXY_PORT}/__w4/status`)).text())
      // push 可能在最后一轮防抖后异步行进：以账本落地为准再等一段
      const landed = await until(app2.ws, `window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(VAULT)} }).then(l => Object.keys(l.entries || {}).filter(p => p.includes('push中断增量')).length >= 8 ? 'landed' : null)`, 90000, 2000)
      record('s3b-resync-push-completed', (!!pushed && seen.pushSeen === seen.pushDone) || landed === 'landed', { seen, landed })
      const ledger = JSON.parse(await evalJs(app2.ws, `window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(VAULT)} }).then(l => JSON.stringify(l))`) ?? '{}')
      const newPaths = Object.keys(ledger.entries ?? {}).filter(p => p.includes('push中断增量'))
      record('s3b-ledger-has-8-new-files', newPaths.length === 8, { count: newPaths.length })
      record('s3b-no-conflicts', (ledger.conflicts ?? []).length === 0, { conflicts: ledger.conflicts })
      await shot(app2.ws, '08-sync-resync-done')

      // 设备 C：全新实例拉回，逐字节一致
      settings(`${RUN}/home2`, VAULT2, `http://127.0.0.1:${SERVER_PORT}`)
      fs.mkdirSync(`${VAULT2}/.nova`, { recursive: true })
      fs.writeFileSync(`${VAULT2}/.nova/cloud-sync.json`, JSON.stringify({ enabled: true, auto_sync: true, cursor: null, last_sync_at: null, entries: {}, tombstones: {}, conflicts: [] }))
      const app3 = await spawnApp(9367, `${RUN}/home2`, `${RUN}/userdata-c`)
      try {
        await until(app3.ws, `!!document.querySelector('.ProseMirror')`, 60000)
        const login2 = await evalJs(app3.ws, `window.__TAURI_INTERNALS__.invoke('account_login', { email: 'w4@nova.test', password: 'w4-pass-1234' }).then(() => 'ok').catch(e => String(e))`)
        record('s3c-device2-login', login2 === 'ok', { login2 })
        await evalJs(app3.ws, `window.__TAURI_INTERNALS__.invoke('account_refresh', {}).then(() => true).catch(() => true)`)
        await evalJs(app3.ws, `(() => { const pm = document.querySelector('.ProseMirror'); if (pm) { pm.focus(); document.execCommand('insertText', false, '拉') } return true })()`)
        let pulled = false
        for (let round = 0; round < 10 && !pulled; round++) {
          if (round > 0) {
            await evalJs(app3.ws, `(() => { const pm = document.querySelector('.ProseMirror'); if (pm) { pm.focus(); document.execCommand('insertText', false, '拉') } return true })()`)
          }
          for (let t = 0; t < 16000 && !pulled; t += 2000) {
            const names = fs.existsSync(`${VAULT2}/pages`) ? fs.readdirSync(`${VAULT2}/pages`).filter(f => f.includes('push中断增量')) : []
            pulled = names.length === 8
            if (!pulled) await sleep(2000)
          }
        }
        record('s3c-device2-pulled-8-files', pulled, {})
        let same = 0
        for (let i = 1; i <= 8; i++) {
          const a = `${VAULT}/pages/push中断增量${i}.md`
          const b = `${VAULT2}/pages/push中断增量${i}.md`
          if (fs.existsSync(a) && fs.existsSync(b) && sha256(a) === sha256(b)) same++
        }
        record('s3c-byte-identical-after-kill', same === 8, { same })
        const ledgerC = JSON.parse((await evalJs(app3.ws, `window.__TAURI_INTERNALS__.invoke('cloud_ledger_get', { root: ${JSON.stringify(VAULT2)} }).then(l => JSON.stringify(l))`)) ?? '{}')
        record('s3c-device2-no-conflicts', (ledgerC.conflicts ?? []).length === 0, { conflicts: ledgerC.conflicts })
        await shot(app3.ws, '09-device2-pulled')
        await stopApp(app3)
      } catch (e) {
        record('s3c-crashed', false, String(e))
        await stopApp(app3)
      }
      await stopApp(app2)
    } catch (e) {
      record('s3b-crashed', false, String(e))
      await stopApp(app2)
    }
  } catch (e) {
    record('s3-crashed', false, String(e))
    await stopApp(app)
  }
})()

// 场景四：迁移中断 / bak 语义
await (async () => {
  const db = `${VAULT}/.nova/index.db`
  const bak = `${VAULT}/.nova/index.db.bak`
  const ver0 = dbop('ver', db)
  record('s4-vault-at-latest', ver0 === '12', { ver0 })
  // (a) V12 + 残留 bak：启动正常，bak 原样保留（回退可用）
  fs.copyFileSync(db, bak)
  const bakHash0 = sha256(bak)
  const app = await spawnApp(9368, `${RUN}/home`, `${RUN}/userdata-e`)
  try {
    const opened = await until(app.ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record('s4a-opens-with-stale-bak', !!opened, {})
    const research = await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => 'ok').catch(e => String(e))`)
    record('s4a-research-table-usable', research === 'ok', { research })
    await shot(app.ws, '10-migration-stale-bak')
    await stopApp(app)
  } catch (e) {
    record('s4a-crashed', false, String(e))
    await stopApp(app)
  }
  record('s4a-bak-untouched', sha256(bak) === bakHash0, {})

  // (b) 模拟迁移中断：库退回 V11（research_tasks 尚不存在）+ bak 在 → 启动重备份 + 重迁移成功
  dbop('sql', db, 'DROP INDEX IF EXISTS idx_research_vault; DROP TABLE IF EXISTS research_tasks; PRAGMA user_version=11;')
  const preBakMtime = fs.statSync(bak).mtimeMs
  const app2 = await spawnApp(9369, `${RUN}/home`, `${RUN}/userdata-e`)
  try {
    const opened = await until(app2.ws, `!!document.querySelector('.ProseMirror')`, 60000)
    record('s4b-opens-after-interrupted-migration', !!opened, {})
    const ver = dbop('ver', db)
    const hasTable = dbop('scalar', db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='research_tasks'")
    record('s4b-remigrated-to-v12', ver === '12' && hasTable === '1', { ver, hasTable })
    const research = await evalJs(app2.ws, `window.__TAURI_INTERNALS__.invoke('research_list', { root: ${JSON.stringify(VAULT)} }).then(r => JSON.stringify(r.length ?? 0)).catch(e => String(e))`)
    record('s4b-research-list-works', research === '0', { research })
    await shot(app2.ws, '11-migration-remigrated')
    await stopApp(app2)
  } catch (e) {
    record('s4b-crashed', false, String(e))
    await stopApp(app2)
  }
  const st = fs.statSync(bak)
  record('s4b-bak-refreshed-on-migration', st.mtimeMs > preBakMtime && dbop('ver', bak) === '11', { mtime: st.mtimeMs })
})()

// ---------- 收尾：只杀本脚本自启的进程 ----------
for (const pid of pids) killPid(pid)
await sleep(4000)
aiServer.close()
searchServer.close()
proxy.close()
fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
