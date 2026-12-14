// 批3 功能验收驱动（T-107 五渠道消息通道，FuncTest 2026-12-15）
// 运行：node verify/run-batch3-1215/b3.mjs   （实例端口 9450/9451，不越 UIUX 的 9460 段）
// AC-1 五渠道入口/卡片/徽标；AC-2 飞书+QQ 假长连接全链收发 + 无凭据零网络；AC-3 wecom/mp 仅发送驻留
// + 发送方向真往返（载荷断言）+ 无热循环；AC-4 假桥 ping/收/发 + 桥未运行利他引导；AC-5 凭据面。
// 假服务全部本地（HTTP + 最小 RFC6455 WS 假网关），零真网；AI 回复走本地假 OpenAI 端点。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const { chromium } = createRequire(path.join(repo, 'verify', 'e2e', 'package.json'))('playwright')
const ELECTRON = path.join(repo, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const DESKTOP_MAIN = path.join(repo, 'desktop', 'out', 'main', 'index.js')
const CORE = path.join(repo, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe')
const STAGE = path.join(repo, 'verify', 'run-review', 'e2e')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const notes = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + String(e).slice(0, 260) : ''}`) }
const j = x => JSON.stringify(x)
const now = () => Math.floor(Date.now() / 1000)

// ---------------- 假服务 ----------------
function fakeHttp(name, handler) {
  const log = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      const entry = { name, method: req.method, path: req.url, body, auth: req.headers.authorization ?? '', at: Date.now() }
      log.push(entry)
      const [status, out] = handler(req.method, req.url, body, req.headers.authorization ?? '')
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(out)
    })
  })
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    name, log,
    url: `http://127.0.0.1:${srv.address().port}`,
    hits: p => log.filter(e => e.path.startsWith(p)).length,
    srv,
  })))
}

/** 最小 RFC6455 WS 假网关（服务端不掩码；客户端帧解掩码；文本帧 JSON） */
function wsConn(socket) {
  const rawSend = opcode => payload => {
    const len = payload.length
    let head
    if (len < 126) head = Buffer.from([0x80 | opcode, len])
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2) }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2) }
    socket.write(Buffer.concat([head, payload]))
  }
  let buf = Buffer.alloc(0)
  const conn = {
    send: obj => rawSend(0x1)(Buffer.from(JSON.stringify(obj))),
    pong: rawSend(0xA),
    close: () => { try { rawSend(0x8)(Buffer.alloc(0)); socket.end() } catch {} },
    onText: null,
  }
  socket.on('data', d => {
    buf = Buffer.concat([buf, d])
    for (;;) {
      if (buf.length < 2) return
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
      let maskKey = null
      if (masked) { if (buf.length < off + 4) return; maskKey = buf.subarray(off, off + 4); off += 4 }
      if (buf.length < off + len) return
      let payload = buf.subarray(off, off + len)
      if (masked) payload = Buffer.from(payload.map((b, i) => b ^ maskKey[i % 4]))
      buf = buf.subarray(off + len)
      if (opcode === 0x1 && conn.onText) conn.onText(payload.toString('utf8'))
      else if (opcode === 0x9) conn.pong(payload)
      else if (opcode === 0x8) { try { socket.end() } catch {} }
    }
  })
  socket.on('error', () => {})
  return conn
}

function fakeWs(name, onConn) {
  const srv = http.createServer((_q, r) => { r.writeHead(426); r.end() })
  let cur = null
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.setNoDelay(true)
    cur = wsConn(socket)
    onConn?.(cur)
  })
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    name,
    url: `ws://127.0.0.1:${srv.address().port}`,
    get conn() { return cur },
    send: o => cur?.send(o),
    srv,
  })))
}

/** 假 OpenAI 端点（/embeddings /models 之外一律 SSE 流式回答） */
function mockAI(answer) {
  const calls = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      calls.push({ path: req.url, body })
      if (req.url.includes('embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      if (req.url.includes('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`)
      send({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.slice(0, 8) } }] })
      send({ choices: [{ index: 0, delta: { content: answer.slice(8) } }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({
    calls,
    url: `http://127.0.0.1:${srv.address().port}/v1`,
    srv,
  })))
}

// ---------------- Electron 实例驱动（沿 verify/e2e/helpers 口径） ----------------
const pids = []
const killPid = pid => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {} }
async function launchApp(port, home, userdata, extraEnv = {}) {
  const stderrLog = fs.openSync(path.join(here, `electron-stderr-${port}.log`), 'a')
  const child = spawn(ELECTRON, [`--remote-debugging-port=${port}`, `--user-data-dir=${userdata}`, DESKTOP_MAIN], {
    cwd: path.join(repo, 'desktop'), detached: true,
    stdio: ['ignore', stderrLog, stderrLog],
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: CORE, ...extraEnv },
  })
  pids.push(child.pid)
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      if (list.some(t => t.type === 'page')) {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        const ctx = browser.contexts()[0]
        const page = ctx.pages()[0] ?? (await ctx.newPage())
        return { child, browser, page, port, home, errors: [] }
      }
    } catch {}
    await sleep(1000)
  }
  killPid(child.pid)
  throw new Error(`CDP ${port} 90s 未就绪`)
}
async function stopApp(app) {
  try { await app.browser?.close() } catch {}
  killPid(app.child.pid)
  await sleep(3000)
}
async function until(app, expr, ms = 20000, step = 400) {
  for (let t = 0; t < ms; t += step) {
    const v = await app.page.evaluate(expr).catch(() => null)
    if (v) return v
    await sleep(step)
  }
  return null
}
/** 页面内 invoke：cmd + args 都经 JSON 序列化传入 */
const invokeCmd = (app, cmd, args = {}) => app.page.evaluate(`(async () => window.__TAURI_INTERNALS__.invoke(${j(cmd)}, ${j(args)}).then(r => JSON.parse(JSON.stringify(r)), e => { throw new Error('INV ' + String(e).slice(0, 200)) }))()`)
const evalJs = (app, expr) => app.page.evaluate(expr)
const clickText = (app, text) => evalJs(app, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === ${j(text)})?.click()`)
const rowBtn = (app, rowText, btnText) => evalJs(app, `(() => {
  const row = [...document.querySelectorAll('[aria-label="通道清单"] > div')].find(r => r.textContent.includes(${j(rowText)}))
  return [...(row?.querySelectorAll('button') ?? [])].find(b => b.textContent === ${j(btnText)})?.click()
})()`)
const setInput = (app, label, value) => evalJs(app, `(() => {
  const el = document.querySelector('[aria-label=${j(label)}]')
  if (!el) return false
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(el, ${j(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`)
const setSelect = (app, value) => evalJs(app, `(() => {
  const el = document.querySelector('[aria-label="渠道类型"]')
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
  set.call(el, ${j(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
const shot = (app, name) => app.page.screenshot({ path: path.join(here, `${name}.png`), timeout: 15000 }).catch(e => notes.push(`截图 ${name} 失败：${e.message}`))
async function dismissConsent(app) {
  await evalJs(app, `(() => {
    const d = document.querySelector('[aria-labelledby="nova-consent-title"]')
    if (!d) return false
    ;[...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()
    return true
  })()`)
  await sleep(600)
}
function stage(name) {
  const dir = path.join(STAGE, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, vault: `${dir}/vault` }
}
function writeHome(home, vault, extra = {}) {
  fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault', ...extra }))
}
const writeAi = (home, base) => fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ base_url: base, chat_model: 'mock-chat', embed_model: 'mock-embed', offline: false }))

// ---------------- AC 脚本 ----------------
const ANSWER = '收到你的消息了：这是批3验收内置模型的自动回复。'

async function instanceA() {
  console.log('=== 实例 A（9450）：AC-1 / AC-2 / AC-5 ===')
  const st = stage('b3-a')
  const VAULT = st.vault
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHome(st.home, VAULT, { channels: [{ id: 'nocred-b3', kind: 'feishu', name: '无凭据飞书', enabled: true, created_at: now() }] })

  const ai = await mockAI(ANSWER)
  writeAi(st.home, ai.url)

  // 假飞书：API（token+发消息）/ endpoint 申请 / WS 网关；假 QQ：token / API / WS 网关
  const feishuGw = await fakeWs('FEISHU-GW', conn => {
    conn.onText = raw => {
      let v; try { v = JSON.parse(raw) } catch { return }
      if (v.type === 'auth') conn.send({ type: 'auth', code: 0, message: 'ok' })
      else if (v.type === 'ping') conn.send({ type: 'pong', headers: { service_id: 12 } })
    }
  })
  const feishuWsBase = await fakeHttp('FEISHU-WSBASE', () => [200, JSON.stringify({ code: 0, data: { URL: feishuGw.url, ServiceID: 12 } })])
  const feishuApi = await fakeHttp('FEISHU-API', (_m, p, body) => {
    if (p.startsWith('/auth/v3/tenant_access_token/internal')) {
      const v = JSON.parse(body || '{}')
      if (v.app_id === 'feishu-app-b3') return [200, JSON.stringify({ code: 0, tenant_access_token: 'ftok-b3' })]
      return [200, JSON.stringify({ code: 99991663, msg: 'invalid app_id' })]
    }
    if (p.startsWith('/im/v1/messages')) return [200, JSON.stringify({ code: 0, msg: 'success' })]
    return [404, '{}']
  })
  const qqGw = await fakeWs('QQ-GW', conn => {
    conn.send({ op: 10, d: { heartbeat_interval: 30000 } })
    conn.onText = raw => {
      let v; try { v = JSON.parse(raw) } catch { return }
      if (v.op === 2) conn.send({ op: 0, s: 1, t: 'READY', d: { session_id: 'b3-qq' } })
    }
  })
  const qqToken = await fakeHttp('QQ-TOKEN', (_m, p, body) => {
    if (p.startsWith('/app/getAppAccessToken')) {
      const v = Object.fromEntries(new URLSearchParams(body))
      if (v.appId === 'qq-app-b3') return [200, JSON.stringify({ access_token: 'qtok-b3', expires_in: 7200 })]
      return [200, JSON.stringify({ message: 'invalid appid' })]
    }
    return [404, '{}']
  })
  const qqApi = await fakeHttp('QQ-API', (_m, p) => {
    if (p.startsWith('/v2/users/') || p.startsWith('/v2/groups/')) return [200, JSON.stringify({ code: 0 })]
    return [404, '{}']
  })

  const app = await launchApp(9450, st.home, st.userdata, {
    NOVA_MSG_FEISHU_API: feishuApi.url,
    NOVA_MSG_FEISHU_WS: feishuWsBase.url,
    NOVA_MSG_QQ_TOKEN: qqToken.url,
    NOVA_MSG_QQ_API: qqApi.url,
    NOVA_MSG_QQ_WS: qqGw.url,
  })
  app.page.on('pageerror', e => app.errors.push(String(e)))
  app.page.on('console', m => { if (m.type() === 'error') app.errors.push(m.text()) })
  try {
    await until(app, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(app)

    // ---- AC-1 顶栏入口 + 五渠道卡片 + 徽标 ----
    await evalJs(app, `document.querySelector('[aria-label="消息通道"]')?.click()`)
    ok('AC-1 消息通道入口打开插件视图', await until(app, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000))
    const kinds = await evalJs(app, `[...document.querySelectorAll('[aria-label="渠道类型"] option')].map(o => o.value)`)
    ok('AC-1 渠道类型恰五渠道', JSON.stringify(kinds) === JSON.stringify(['feishu', 'qq', 'wecom', 'mp', 'wxpersonal']), j(kinds))
    const badgeOf = async kind => {
      await setSelect(app, kind)
      await sleep(200)
      return evalJs(app, `(() => ({
        badge: !!document.querySelector('[aria-label="仅发送徽标"]'),
        guide: [...document.querySelectorAll('[aria-label="${kind}渠道说明"] p')].map(p => p.textContent).join(''),
        fields: [...document.querySelectorAll('[aria-label="添加消息通道"] input')].map(i => i.getAttribute('aria-label')).filter(Boolean),
      }))()`)
    }
    const wecom = await badgeOf('wecom')
    ok('AC-1 wecom 仅发送徽标+说明卡+三字段', wecom.badge && wecom.guide.includes('仅发送') && wecom.fields.includes('企业 ID') && wecom.fields.includes('AgentId'), j(wecom))
    const mp = await badgeOf('mp')
    ok('AC-1 mp 仅发送徽标+48h 说明', mp.badge && mp.guide.includes('48') && mp.fields.includes('AppID'), j(mp))
    const wx = await badgeOf('wxpersonal')
    ok('AC-1 wxpersonal 无徽标+桥字段', !wx.badge && wx.guide.includes('桥') && wx.fields.includes('桥地址'), j(wx))
    const fs1 = await badgeOf('feishu')
    const qq1 = await badgeOf('qq')
    ok('AC-1 feishu/qq 无徽标（双向渠道）', !fs1.badge && !qq1.badge && fs1.fields.includes('App ID') && qq1.fields.includes('AppID'), j(fs1) + j(qq1))
    await shot(app, 'b3-ac1-wecom-badge')

    // ---- AC-2 无凭据通道：状态文案明确（零网络由假服务陌生请求复核兜底）----
    const nocredStatus = (await invokeCmd(app, 'msg_channels')).channels.find(c => c.id === 'nocred-b3')?.status
    ok('AC-2 无凭据=状态文案明确（未配置凭据）', nocredStatus === '未配置凭据，填好后自动连接' || nocredStatus === '未配置凭据', j(nocredStatus))

    // ---- AC-2 飞书全链：保存 → detect 往返 → WS 已连接 → 入站 → AI 会话（默认 runtime）→ 回复出站 ----
    await setSelect(app, 'feishu')
    await setInput(app, '通道名称', '飞书验收')
    await setInput(app, 'App ID', 'feishu-app-b3')
    await setInput(app, 'App Secret', 'feishu-sec-b3')
    await clickText(app, '保存并连接')
    ok('AC-2 飞书保存即测连接成功', await until(app, `document.body.textContent.includes('「飞书验收」连接成功')`, 20000))
    ok('AC-2 飞书 WS 会话建立（status=已连接）', await until(app, `(async () => {
      const c = (await window.__TAURI_INTERNALS__.invoke('msg_channels', {})).channels.find(x => x.id !== 'nocred-b3' && x.kind === 'feishu') ?? {}
      return String(c.status ?? '').includes('已连接')
    })()`, 30000))
    // 入站事件（p2p 文本）→ ingest → msg-inbound 事件 → 前端 AI 环 → msg_reply 出站
    feishuGw.send({
      type: 'event', headers: { event_type: 'im.message.receive_v1' },
      payload: { event: {
        message: { chat_type: 'p2p', chat_id: 'oc-b3-1', message_id: 'feishu-m-1', message_type: 'text', content: JSON.stringify({ text: '你好，请介绍一下你自己' }) },
        sender: { sender_id: { open_id: 'ou-sender-b3' } },
      } },
    })
    ok('AC-2 入站入库（msg_peers 映射）', await until(app, `(async () => (await window.__TAURI_INTERNALS__.invoke('msg_inbound_list', { root: ${j(VAULT)}, limit: 20, offset: 0 })).some(p => p.peer === 'oc-b3-1'))()`, 30000))
    let feishuReply = null
    for (let i = 0; i < 60 && !feishuReply; i++) {
      feishuReply = feishuApi.log.find(e => e.path.startsWith('/im/v1/messages'))
      if (!feishuReply) await sleep(500)
    }
    ok('AC-2 AI 回复出站（飞书 /im/v1/messages 真往返）', !!feishuReply, feishuReply ? feishuReply.body.slice(0, 240) : '60s 未见出站')
    if (feishuReply) {
      let v = {}; try { v = JSON.parse(feishuReply.body) } catch {}
      ok('AC-2 出站载荷=receive_id+文本（零采集形状）', v.receive_id === 'oc-b3-1' && v.msg_type === 'text' && String(v.content ?? '').includes('批3验收内置模型'), j(v).slice(0, 220))
    }
    ok('AC-2 入站文本真到假模型（AI 环跑通）', ai.calls.some(c => c.body.includes('你好，请介绍一下你自己')), `AI 调用数=${ai.calls.length}`)
    const convs = await invokeCmd(app, 'ai_conversations_authed', { root: VAULT }).catch(e => ({ err: String(e).slice(0, 120) }))
    const feishuConv = Array.isArray(convs) ? convs.find(c => String(c.title).includes('ou-sender-b3')) : null
    ok('AC-2 会话跟随 Agents 默认 runtime（内置 pi-sdk）', !!feishuConv && (feishuConv.runtime === null || feishuConv.runtime === 'pi-sdk'), feishuConv ? j(feishuConv) : j(convs).slice(0, 160))
    await shot(app, 'b3-ac2-feishu-chain')

    // ---- AC-2 QQ 官方长连接全链 ----
    await setSelect(app, 'qq')
    await setInput(app, '通道名称', 'QQ验收')
    await setInput(app, 'AppID', 'qq-app-b3')
    await setInput(app, 'AppSecret', 'qq-sec-b3')
    await clickText(app, '保存并连接')
    ok('AC-2 QQ 保存即测连接成功', await until(app, `document.body.textContent.includes('「QQ验收」连接成功')`, 20000))
    ok('AC-2 QQ WS 网关 Identify 后已连接', await until(app, `(async () => {
      const c = (await window.__TAURI_INTERNALS__.invoke('msg_channels', {})).channels.find(x => x.kind === 'qq') ?? {}
      return String(c.status ?? '').includes('已连接')
    })()`, 30000))
    qqGw.send({ op: 0, s: 2, t: 'C2C_MESSAGE_CREATE', d: { id: 'qq-m-b3-1', author: { user_openid: 'qq-u-b3-1' }, content: 'QQ 入站验收消息' } })
    let qqReply = null
    for (let i = 0; i < 60 && !qqReply; i++) {
      qqReply = qqApi.log.find(e => e.path.startsWith('/v2/users/qq-u-b3-1/messages'))
      if (!qqReply) await sleep(500)
    }
    ok('AC-2 QQ 入站→AI→出站（/v2/users 往返）', !!qqReply, qqReply ? qqReply.body.slice(0, 240) : '60s 未见出站')
    if (qqReply) {
      let v = {}; try { v = JSON.parse(qqReply.body) } catch {}
      ok('AC-2 QQ 出站载荷（msg_id/msg_type/文本）', v.msg_id === 'qq-m-b3-1' && Number(v.msg_type) === 0 && String(v.content ?? '').includes('批3验收内置模型'), j(v).slice(0, 220))
    }
    ok('AC-2 QQ 入站文本真到假模型', ai.calls.some(c => c.body.includes('QQ 入站验收消息')), `AI 调用数=${ai.calls.length}`)

    // ---- AC-2 无凭据零网络复核：凭据类请求（token/endpoint 申请）必须全部来自 feishu-app-b3，
    //      无凭据通道连不出任何这类请求；出站回复走 Bearer token（无凭据拿不到 token，天然不可达）----
    const credReqs = [...feishuApi.log, ...feishuWsBase.log].filter(e => e.path.startsWith('/auth/v3/') || e.path.startsWith('/callback/ws/endpoint'))
    const strangers = credReqs.filter(e => !(e.body || '').includes('feishu-app-b3'))
    ok('AC-2 无凭据通道零网络（凭据类请求全来自 feishu-app-b3）', strangers.length === 0, `凭据类请求=${credReqs.length} 陌生=${j(strangers.slice(0, 3))}`)

    // ---- AC-5 凭据面 ----
    await rowBtn(app, '飞书验收', '更换凭据')
    await sleep(300)
    const editInputs = await evalJs(app, `(() => {
      const panel = document.querySelector('[aria-label="更换 飞书验收 的凭据"]')
      return panel ? [...panel.querySelectorAll('input')].map(i => ({ label: i.getAttribute('aria-label'), value: i.value, type: i.type })) : null
    })()`)
    // App ID 是标识符（text 框），App Secret 类必须是密码框；两者都不得回显已存值
    const secretsBlank = Array.isArray(editInputs) && editInputs.every(i => i.value === '') && editInputs.filter(i => /Secret|Token/.test(i.label)).every(i => i.type === 'password')
    ok('AC-5 已存凭据不回显明文（面板空+Secret 为密码框）', secretsBlank, j(editInputs))
    await shot(app, 'b3-ac5-creds-blank')
    await rowBtn(app, '飞书验收', '收起')
    const chanJson = JSON.stringify(await invokeCmd(app, 'msg_channels'))
    ok('AC-5 msg_channels 投影无凭据字段', !chanJson.includes('app_secret') && !chanJson.includes('secret"'), chanJson.slice(0, 300))
    // set_settings 不回抹 channels（A1 缺陷回归）：喂一份 channels 清空的设置
    const before = await invokeCmd(app, 'get_settings').catch(() => null)
    const wiped = { ...before, channels: [] }
    const setRes = await evalJs(app, `(async () => window.__TAURI_INTERNALS__.invoke('set_settings', { settings: ${j(wiped)} }).then(() => 'OK', e => 'ERR:' + String(e).slice(0, 120)))()`)
    const after = await invokeCmd(app, 'get_settings').catch(() => null)
    const stillListed = (await invokeCmd(app, 'msg_channels')).channels.map(c => c.id).sort()
    const disk = JSON.parse(fs.readFileSync(`${st.home}/settings.json`, 'utf8'))
    ok('AC-5 set_settings 不回抹 channels（回归 A1 缺陷）', setRes === 'OK' && before?.channels?.length === 3 && after?.channels?.length === 3 && stillListed.length === 3 && disk.channels?.length === 3,
      `set=${setRes} before=${before?.channels?.length} after=${after?.channels?.length} listed=${j(stillListed)} disk=${disk.channels?.length}`)

    ok('实例 A 页面零 JS 错误', app.errors.length === 0, j(app.errors.slice(0, 5)))
    await shot(app, 'b3-ac5-final-state-a')
  } finally {
    await stopApp(app)
  }
}

async function instanceB() {
  console.log('=== 实例 B（9451）：AC-3 / AC-4 / AC-5 补充 ===')
  const st = stage('b3-b')
  const VAULT = st.vault
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHome(st.home, VAULT)

  const ai = await mockAI(ANSWER)
  writeAi(st.home, ai.url)

  // 假企业微信 / 假公众号（载荷记录）/ 假微信桥（ping/messages/send）
  const wecomApi = await fakeHttp('WECOM', (_m, p) => {
    if (p.startsWith('/gettoken')) return [200, JSON.stringify({ access_token: 'wtok-b3', expires_in: 7200 })]
    if (p.startsWith('/message/send')) return [200, JSON.stringify({ errcode: 0, errmsg: 'ok' })]
    return [404, '{}']
  })
  const mpApi = await fakeHttp('MP', (_m, p) => {
    if (p.startsWith('/token')) return [200, JSON.stringify({ access_token: 'mtok-b3', expires_in: 7200 })]
    if (p.startsWith('/message/custom/send')) return [200, JSON.stringify({ errcode: 0, errmsg: 'ok' })]
    return [404, '{}']
  })
  const bridgeQueue = []
  const bridge = await fakeHttp('BRIDGE', (_m, p, _body, auth) => {
    if (p.startsWith('/ping')) return [200, JSON.stringify({ ok: true })]
    if (p.startsWith('/messages')) {
      const after = Number(p.split('after=')[1] ?? 0)
      const got = bridgeQueue.filter(m => m.id > after)
      return [200, JSON.stringify({ messages: got })]
    }
    if (p.startsWith('/send')) return [200, JSON.stringify({ ok: true })]
    return [404, '{}']
  })
  // 桥离线端口：绑了就关（保证无人监听）
  const gate = net.createServer().listen(0, '127.0.0.1')
  await new Promise(r => gate.on('listening', r))
  const deadPort = gate.address().port
  gate.close()

  const app = await launchApp(9451, st.home, st.userdata, {
    NOVA_MSG_WECOM_API: wecomApi.url,
    NOVA_MSG_MP_API: mpApi.url,
  })
  app.page.on('pageerror', e => app.errors.push(String(e)))
  app.page.on('console', m => { if (m.type() === 'error') app.errors.push(m.text()) })
  try {
    await until(app, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(app)
    await evalJs(app, `document.querySelector('[aria-label="消息通道"]')?.click()`)
    await until(app, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000)

    // ---- AC-3 企业微信：保存 → 仅发送驻留 → 测试连接真往返 ----
    await setSelect(app, 'wecom')
    await setInput(app, '通道名称', '企微验收')
    await setInput(app, '企业 ID', 'corp-b3')
    await setInput(app, '应用 Secret', 'sec-b3')
    await setInput(app, 'AgentId', '1000002')
    await clickText(app, '保存并连接')
    ok('AC-3 企微卡出现（仅发送徽标）', await until(app, `[...document.querySelectorAll('[aria-label="通道清单"] > div')].some(r => r.textContent.includes('企微验收') && r.textContent.includes('仅发送'))`, 20000))
    const wcStatus = (await invokeCmd(app, 'msg_channels')).channels.find(c => c.kind === 'wecom')?.status
    ok('AC-3 企微驻留文案利他（仅发送+回调说明）', String(wcStatus).includes('仅发送') && String(wcStatus).includes('回调'), j(wcStatus))
    await rowBtn(app, '企微验收', '测试连接')
    ok('AC-3 企微测试连接真往返假服务（env 缝）', await until(app, `document.body.textContent.includes('「企微验收」连接成功')`, 20000))
    ok('AC-3 企微 detect 请求落假服务（gettoken 带 corpid）', wecomApi.hits('/gettoken') >= 1 && wecomApi.log.some(e => e.path.includes('corpid=corp-b3')), `gettoken 命中=${wecomApi.hits('/gettoken')}`)

    // ---- AC-3 公众号：同形态（48h 口径）----
    await setSelect(app, 'mp')
    await setInput(app, '通道名称', '公众号验收')
    await setInput(app, 'AppID', 'mp-b3')
    await setInput(app, 'AppSecret', 'mp-sec-b3')
    await clickText(app, '保存并连接')
    ok('AC-3 公众号卡出现（仅发送徽标）', await until(app, `[...document.querySelectorAll('[aria-label="通道清单"] > div')].some(r => r.textContent.includes('公众号验收') && r.textContent.includes('仅发送'))`, 20000))
    const mpStatus = (await invokeCmd(app, 'msg_channels')).channels.find(c => c.kind === 'mp')?.status
    ok('AC-3 公众号驻留文案利他', String(mpStatus).includes('仅发送') && String(mpStatus).includes('公众号服务器'), j(mpStatus))
    await rowBtn(app, '公众号验收', '测试连接')
    ok('AC-3 公众号测试连接真往返', await until(app, `document.body.textContent.includes('「公众号验收」连接成功')`, 20000))
    await shot(app, 'b3-ac3-sendonly')

    // ---- AC-4 个人微信桥：ping → 已连接 → 入站轮询 → AI → /send 载荷+鉴权 ----
    await setSelect(app, 'wxpersonal')
    await setInput(app, '通道名称', '微信桥验收')
    await setInput(app, '桥地址', bridge.url)
    await setInput(app, 'Token（可选）', 'bridge-tok-b3')
    await clickText(app, '保存并连接')
    ok('AC-4 桥保存即测连接（ping 往返）成功', await until(app, `document.body.textContent.includes('「微信桥验收」连接成功')`, 20000))
    ok('AC-4 桥会话真跑（status=已连接微信桥）', await until(app, `(async () => {
      const c = (await window.__TAURI_INTERNALS__.invoke('msg_channels', {})).channels.find(x => x.kind === 'wxpersonal' && x.name === '微信桥验收') ?? {}
      return String(c.status ?? '').includes('已连接微信桥')
    })()`, 30000))
    ok('AC-4 ping 带可选 Token 鉴权头', bridge.log.some(e => e.path.startsWith('/ping') && e.auth === 'Bearer bridge-tok-b3'), j(bridge.log.filter(e => e.path.startsWith('/ping')).slice(0, 2)))

    // 假桥推送一条入站 → 2s 轮询捡到 → AI 环 → /send 回发
    bridgeQueue.push({ id: 7, from: 'wxid-b3', sender: '测试甲', text: '桥入站验收消息', group: false })
    ok('AC-4 桥入站入库（msg_peers 映射）', await until(app, `(async () => (await window.__TAURI_INTERNALS__.invoke('msg_inbound_list', { root: ${j(VAULT)}, limit: 20, offset: 0 })).some(p => p.peer === 'wxid-b3'))()`, 30000))
    let bridgeSend = null
    for (let i = 0; i < 60 && !bridgeSend; i++) {
      bridgeSend = bridge.log.find(e => e.path.startsWith('/send'))
      if (!bridgeSend) await sleep(500)
    }
    ok('AC-4 桥发送方向真往返（/send）', !!bridgeSend, bridgeSend ? bridgeSend.body.slice(0, 200) : '60s 未见出站')
    if (bridgeSend) {
      let v = {}; try { v = JSON.parse(bridgeSend.body) } catch {}
      ok('AC-4 桥出站载荷+鉴权（to=入站 peer）', v.to === 'wxid-b3' && String(v.text ?? '').includes('批3验收内置模型') && bridgeSend.auth === 'Bearer bridge-tok-b3', j(v).slice(0, 180))
    }
    ok('AC-4 桥入站文本真到假模型', ai.calls.some(c => c.body.includes('桥入站验收消息')), `AI 调用数=${ai.calls.length}`)
    await shot(app, 'b3-ac4-bridge')

    // ---- 发送方向载荷断言（wecom/mp）：桥入站建的会话 + msg_peers 两行映射 → msg_reply 真往返 ----
    const inbound = await invokeCmd(app, 'msg_inbound_list', { root: VAULT, limit: 5, offset: 0 })
    const convId = inbound[0]?.conversation_id
    const chanIds = await invokeCmd(app, 'msg_channels')
    const wcId = chanIds.channels.find(c => c.kind === 'wecom')?.id
    const mpId = chanIds.channels.find(c => c.kind === 'mp')?.id
    let dbInsert = 'skip'
    if (convId && wcId && mpId) {
      const db = new DatabaseSync(path.join(VAULT, '.nova', 'index.db'))
      const ins = db.prepare('INSERT OR REPLACE INTO msg_peers (channel_id, peer, conversation_id, sender, reply_json, last_at) VALUES (?, ?, ?, ?, ?, ?)')
      ins.run(wcId, 'member-b3', convId, '成员甲', JSON.stringify({ peer: 'member-b3', group: false, msg_id: '' }), now())
      ins.run(mpId, 'openid-b3', convId, '粉丝乙', JSON.stringify({ peer: 'openid-b3', group: false, msg_id: '' }), now())
      db.close()
      dbInsert = 'ok'
    }
    ok('发送方向前置：msg_peers 映射两行就位', dbInsert === 'ok', `conv=${convId} wc=${wcId} mp=${mpId}`)
    if (dbInsert === 'ok') {
      const r1 = await evalJs(app, `(async () => window.__TAURI_INTERNALS__.invoke('msg_reply', { root: ${j(VAULT)}, channelId: ${j(wcId)}, conversationId: ${convId}, text: '企微发送方向验收载荷' }).then(() => 'OK', e => 'ERR:' + String(e).slice(0, 140)))()`)
      const r2 = await evalJs(app, `(async () => window.__TAURI_INTERNALS__.invoke('msg_reply', { root: ${j(VAULT)}, channelId: ${j(mpId)}, conversationId: ${convId}, text: '公众号发送方向验收载荷' }).then(() => 'OK', e => 'ERR:' + String(e).slice(0, 140)))()`)
      const wcSend = wecomApi.log.find(e => e.path.startsWith('/message/send'))
      const mpSend = mpApi.log.find(e => e.path.startsWith('/message/custom/send'))
      let wv = {}, mv = {}
      try { wv = JSON.parse(wcSend?.body ?? '{}') } catch {}
      try { mv = JSON.parse(mpSend?.body ?? '{}') } catch {}
      ok('AC-3 企微发送方向真往返+载荷字段', r1 === 'OK' && wv.touser === 'member-b3' && wv.agentid === 1000002 && wv.msgtype === 'text' && wv.text?.content === '企微发送方向验收载荷', `reply=${r1} body=${j(wv).slice(0, 200)}`)
      ok('AC-3 公众号发送方向真往返+载荷字段', r2 === 'OK' && mv.touser === 'openid-b3' && mv.msgtype === 'text' && mv.text?.content === '公众号发送方向验收载荷', `reply=${r2} body=${j(mv).slice(0, 200)}`)
    }

    // ---- AC-4 桥未运行 = 利他安装引导 ----
    await setSelect(app, 'wxpersonal')
    await setInput(app, '通道名称', '微信桥离线')
    await setInput(app, '桥地址', `http://127.0.0.1:${deadPort}`)
    await clickText(app, '保存并连接')
    const deadToast = await until(app, `(() => {
      const t = [...document.querySelectorAll('div')].map(d => d.textContent).find(t => t && t.includes('微信桥离线') && t.includes('未通过'))
      return t ? (t.includes('WeChatFerry') || t.includes('运行微信客户端')) : false
    })()`, 20000)
    const deadStatus = (await invokeCmd(app, 'msg_channels')).channels.find(c => c.name === '微信桥离线')?.status
    ok('AC-4 桥未运行=安装引导不裸抛', !!deadToast || String(deadStatus).includes('WeChatFerry') || String(deadStatus).includes('运行微信客户端'), `toast=${!!deadToast} status=${j(deadStatus).slice(0, 200)}`)
    await shot(app, 'b3-ac4-bridge-dead')

    // ---- AC-5 补充：测试连接走 detect（桥 /ping 每次必真打，无缓存）----
    const ping0 = bridge.hits('/ping')
    await rowBtn(app, '微信桥验收', '测试连接')
    await until(app, `document.body.textContent.includes('「微信桥验收」连接成功')`, 15000)
    ok('AC-5 测试连接走 detect（桥 /ping 计数 +1）', bridge.hits('/ping') > ping0, `ping ${ping0} → ${bridge.hits('/ping')}`)
    await rowBtn(app, '企微验收', '更换凭据')
    await sleep(300)
    const wcEdit = await evalJs(app, `(() => {
      const panel = document.querySelector('[aria-label="更换 企微验收 的凭据"]')
      return panel ? [...panel.querySelectorAll('input')].map(i => i.value) : null
    })()`)
    ok('AC-5 企微凭据同样不回显', Array.isArray(wcEdit) && wcEdit.every(v => v === ''), j(wcEdit))

    // ---- AC-3 无热循环：25s 空窗 wecom/mp 假服务零新请求 ----
    const wc0 = wecomApi.hits('/gettoken') + wecomApi.hits('/message/send')
    const mp0 = mpApi.hits('/token') + mpApi.hits('/message/custom/send')
    await sleep(25000)
    const wc1 = wecomApi.hits('/gettoken') + wecomApi.hits('/message/send')
    const mp1 = mpApi.hits('/token') + mpApi.hits('/message/custom/send')
    ok('AC-3 仅发送驻留无热循环（25s 空窗零请求）', wc1 === wc0 && mp1 === mp0, `wecom Δ=${wc1 - wc0} mp Δ=${mp1 - mp0}`)
    const errLog = fs.readFileSync(path.join(here, 'electron-stderr-9451.log'), 'utf8')
    ok('AC-3 sidecar 无 MSG-DBG 错误日志', !errLog.includes('MSG-DBG'), `MSG-DBG 行数=${(errLog.match(/MSG-DBG/g) ?? []).length}`)

    ok('实例 B 页面零 JS 错误', app.errors.length === 0, j(app.errors.slice(0, 5)))
    await shot(app, 'b3-final-state-b')
  } finally {
    await stopApp(app)
  }
}

// ---------------- 汇总 ----------------
async function main() {
  const t0 = Date.now()
  let fatal = null
  try {
    await instanceA()
    await instanceB()
  } catch (e) {
    fatal = e
    console.log('FATAL | ' + (e?.stack ?? e))
  } finally {
    for (const pid of pids) killPid(pid)
    await sleep(3000)
  }
  const pass = results.filter(r => r.ok).length
  const fail = results.length - pass
  console.log(`\n===== 批3 驱动完成：${pass}/${results.length} PASS（${fail} FAIL），耗时 ${Math.round((Date.now() - t0) / 1000)}s =====`)
  fs.writeFileSync(path.join(here, 'b3-results.json'), JSON.stringify({ results, notes, fatal: fatal ? String(fatal) : null }, null, 2))
  if (fatal || fail > 0) process.exitCode = 1
  process.exit(process.exitCode || 0) // 假服务常驻监听会挂住事件循环，结果落盘后强退
}
main()
