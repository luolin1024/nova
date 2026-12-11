// 客户端权益感知三态 CDP（PRD 2026-12-05 验收 2/3）：①未登录静默（行不渲染、零打扰）
// ②登录有数据（三行逐字段等于 GET /v1/entitlements 响应的展示映射）③停 server 后打开设置
// 三行全 `--` 静默（无弹窗；accMsg 如出现只来自既有设备清单拉取路径，权益路径零新增）
// ④恢复 server 重开设置 → 真值复现（PRD 验收 3 尾）。集成冒烟复用同一真登录真拉取链路。
// 隔离铁律：独立 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER / CDP 端口；只杀本脚本 spawn 的 pid。
// 用法：先 pnpm dev（vite 1420 必须存活）、navo-pg@54329 存活；node verify/ent-check.mjs
import fs from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'

const ROOT = 'D:/Projects/2070/navo'
const EXE = `${ROOT}/app/src-tauri/target/debug/app.exe`
const SERVER_EXE = `${ROOT}/server/target/debug/navo-server.exe`
const RUN = `${ROOT}/verify/run-review/ent`
const SERVER_PORT = 8787
const PG_URL = 'postgres://postgres@localhost:54329/navo_ent'
const CDP_PORT = 9381
const EMAIL = 'ent@nova.test'
const PASSWORD = 'ent-pass-1234'
const sleep = ms => new Promise(r => setTimeout(r, ms))

fs.rmSync(RUN, { recursive: true, force: true })
fs.mkdirSync(`${RUN}/home`, { recursive: true })
fs.mkdirSync(`${RUN}/userdata`, { recursive: true })

const VAULT = `${RUN}/vault`
fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/首页.md`, '# 首页\n\n权益面板检查用空库。\n')
fs.writeFileSync(`${RUN}/home/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', account: { api_base: `http://127.0.0.1:${SERVER_PORT}` } }))
fs.writeFileSync(`${RUN}/home/ai.json`, JSON.stringify({ base_url: 'http://127.0.0.1:1/v1', chat_model: 'x', embed_model: 'x', offline: true }))

// ---------- 起 server（独立库 navo_ent，sqlx 迁移自跑） ----------
const psql = `${ROOT}/server/.pg/pgsql/bin/psql.exe`
const psqlRun = args => execFileSync(psql, ['-h', 'localhost', '-p', '54329', '-U', 'postgres', '-d', 'postgres', '-c', args], { stdio: 'pipe' })
psqlRun('DROP DATABASE IF EXISTS navo_ent')
psqlRun('CREATE DATABASE navo_ent')
let serverProc = spawn(SERVER_EXE, [], { cwd: `${ROOT}/server`, stdio: 'ignore', env: { ...process.env, HOST: '127.0.0.1', PORT: String(SERVER_PORT), DATABASE_URL: PG_URL } })
const pids = [serverProc.pid]
const waitServer = async up => {
  for (let t = 0; t < 60000; t += 500) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/health`)
      if (r.ok === up) return true
    } catch {
      if (!up) return true
    }
    await sleep(500)
  }
  return false
}
console.log('server up:', await waitServer(true))

const killPid = pid => { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {} }

// ---------- app 实例（CDP） ----------
const spawnApp = async () => {
  const child = spawn(EXE, [], {
    cwd: EXE.replace(/[^/\\]+$/, ''),
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, NOVA_HOME: `${RUN}/home`, WEBVIEW2_USER_DATA_FOLDER: `${RUN}/userdata`, NOVA_CDP_PORT: String(CDP_PORT) },
  })
  pids.push(child.pid)
  let page = null
  for (let i = 0; i < 60 && !page; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      page = list.find(t => t.type === 'page') ?? null
    } catch {}
    if (!page) await sleep(1000)
  }
  if (!page) throw new Error(`CDP ${CDP_PORT} 未就绪`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  ws._nextId = 1
  return { child, ws }
}

function evalJs(ws, expression, timeoutMs = 8000) {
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

const openSettingsAccount = async ws => {
  await evalJs(ws, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置（Ctrl+,）'))?.click()`)
  await until(ws, `!!document.querySelector('nav[aria-label="设置分组"]')`, 15000)
  await evalJs(ws, `[...document.querySelectorAll('nav[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '账号')?.click()`)
  return until(ws, `!!document.querySelector('nav[aria-label="设置分组"] button[aria-current="true"]') && [...document.querySelectorAll('nav[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '账号')?.getAttribute('aria-current') === 'true'`, 10000)
}
const closeSettings = async ws => {
  // 只点设置对话框自己的关闭钮（TitleBar 也有 aria-label="关闭"，点错会把整个应用关掉）
  await evalJs(ws, `(() => { const b = document.querySelector('[role="dialog"] button[aria-label="关闭"]'); b?.click(); return !!b })()`)
  await until(ws, `!document.querySelector('nav[aria-label="设置分组"]')`, 10000)
}
const entRows = ws => evalJs(ws, `JSON.stringify([...document.querySelectorAll('[data-ent]')].map(x => x.textContent.trim()))`)
// accMsg 等提示只在设置对话框内：role=status/alert 的全文档查询会扫到编辑器状态栏（恒非空，误报）
const alerts = ws => evalJs(ws, `JSON.stringify([...document.querySelectorAll('[role="dialog"] [role="alert"],[role="dialog"] [role="status"]')].map(x => x.textContent.trim()).filter(Boolean))`)

// 服务端响应 → 三行展示映射（与 app/src/lib/account.ts entitlementRows 同口径，逐字段比对用）
const mapRows = e => [
  e?.plan === 'pro' ? 'Pro' : e?.plan === 'free' ? 'Free' : '--',
  typeof e?.hosted_ai?.enabled === 'boolean' ? (e.hosted_ai.enabled ? '可用' : e.hosted_ai.reason || '--') : '--',
  Number.isFinite(e?.credits?.balance) && Number.isFinite(e?.credits?.used) ? `余 ${e.credits.balance}（本期已用 ${e.credits.used}）` : '--',
]
const apiEntitlements = async () => {
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD, device_id: 'ent-check-http', platform: 'windows' }) })
  const token = (await login.json()).access_token
  const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/entitlements`, { headers: { authorization: `Bearer ${token}` } })
  return r.json()
}

const results = []
const record = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(detail ?? '')?.slice(0, 240)}`) }

const app = await spawnApp()
try {
  const opened = await until(app.ws, `!!document.querySelector('.ProseMirror')`, 60000)
  record('s0-vault-opened', !!opened, {})

  // ---------- 态一：未登录开设置（PRD 验收 1） ----------
  record('s1-account-group-opened', (await openSettingsAccount(app.ws)) === true, {})
  const s1rows = JSON.parse((await entRows(app.ws)) ?? '[]')
  record('s1-not-logged-in-rows-hidden', s1rows.length === 0, { rows: s1rows })
  const s1loginForm = await evalJs(app.ws, `!!document.querySelector('input[type="email"]')`)
  record('s1-login-form-intact', s1loginForm === true, {})
  const s1alerts = JSON.parse((await alerts(app.ws)) ?? '[]')
  record('s1-silent-no-accmsg-no-dialog', s1alerts.length === 0, { alerts: s1alerts })
  await shot(app.ws, 'ent-1-not-logged-in')

  // ---------- 态二：登录有数据（PRD 验收 2，真登录真拉取） ----------
  const reg = await fetch(`http://127.0.0.1:${SERVER_PORT}/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) })
  record('s2-account-registered', reg.ok || reg.status === 409, { status: reg.status })
  const login = await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('account_login', { email: ${JSON.stringify(EMAIL)}, password: ${JSON.stringify(PASSWORD)} }).then(() => 'ok').catch(e => String(e))`)
  record('s2-login-ok', login === 'ok', { login })
  await closeSettings(app.ws)
  record('s2b-account-group-reopened', (await openSettingsAccount(app.ws)) === true, {})
  // 等挂载 effect 的拉取落定（行渲染先于异步 syncAcc/拉取，直接读会抢跑）
  const s2ok = await until(app.ws, `[...document.querySelectorAll('[data-ent]')].length === 3 && [...document.querySelectorAll('[data-ent]')].some(x => x.textContent.trim() !== '--') ? 'ready' : ''`, 20000, 300)
  const s2rows = JSON.parse(s2ok ? (await entRows(app.ws)) ?? '[]' : '[]')
  const expect2 = mapRows(await apiEntitlements())
  record('s2-rows-match-api-field-by-field', s2rows.length === 3 && JSON.stringify(s2rows) === JSON.stringify(expect2), { dom: s2rows, api: expect2 })
  const s2alerts = JSON.parse((await alerts(app.ws)) ?? '[]')
  record('s2-silent-success-no-accmsg', s2alerts.length === 0, { alerts: s2alerts })
  await shot(app.ws, 'ent-2-logged-in-data')

  // ---------- 态三：停 server 后打开设置（PRD 验收 3） ----------
  killPid(serverProc.pid)
  record('s3-server-stopped', await waitServer(false), {})
  await closeSettings(app.ws)
  record('s3b-account-group-reopened-offline', (await openSettingsAccount(app.ws)) === true, {})
  // 离线：本地镜像仍 logged_in → 三行渲染并稳为 `--`（先等行出现，抢跑会读到登录表单）
  const s3ok = await until(app.ws, `[...document.querySelectorAll('[data-ent]')].length === 3 ? 'ready' : ''`, 15000, 300)
  await sleep(1200) // 拉取必然失败（连接拒绝），留出 setEnt(null) 落定窗口
  const s3rows = JSON.parse(s3ok ? (await entRows(app.ws)) ?? '[]' : '[]')
  record('s3-offline-rows-all-dash', s3rows.length === 3 && s3rows.every(v => v === '--'), { rows: s3rows })
  const s3state = await evalJs(app.ws, `window.__TAURI_INTERNALS__.invoke('account_get_state').then(s => s.state).catch(() => 'ERR')`)
  record('s3-offline-session-kept', s3state === 'logged_in', { state: s3state })
  const s3alerts = JSON.parse((await alerts(app.ws)) ?? '[]')
  // 权益路径零新增：若出现条目，只允许是既有设备清单拉取的 NETWORK 文案（W3a 现状，非本批路径）
  record('s3-no-new-accmsg-from-entitlements', s3alerts.every(t => t === '无法连接服务器，请检查网络后重试。'), { alerts: s3alerts })
  await shot(app.ws, 'ent-3-offline-dash')

  // ---------- 态四：恢复 server 重开设置 → 真值复现（PRD 验收 3 尾） ----------
  serverProc = spawn(SERVER_EXE, [], { cwd: `${ROOT}/server`, stdio: 'ignore', env: { ...process.env, HOST: '127.0.0.1', PORT: String(SERVER_PORT), DATABASE_URL: PG_URL } })
  pids.push(serverProc.pid)
  record('s4-server-restarted', await waitServer(true), {})
  await closeSettings(app.ws)
  record('s4b-account-group-reopened', (await openSettingsAccount(app.ws)) === true, {})
  const s4ok = await until(app.ws, `[...document.querySelectorAll('[data-ent]')].length === 3 && [...document.querySelectorAll('[data-ent]')].some(x => x.textContent.trim() !== '--') ? 'ready' : ''`, 20000, 300)
  const s4rows = JSON.parse(s4ok ? (await entRows(app.ws)) ?? '[]' : '[]')
  const expect4 = mapRows(await apiEntitlements())
  record('s4-recovery-rows-match-api', s4rows.length === 3 && JSON.stringify(s4rows) === JSON.stringify(expect4), { dom: s4rows, api: expect4 })
  await shot(app.ws, 'ent-4-recovery-data')
} catch (e) {
  record('crashed', false, String(e))
} finally {
  for (const pid of pids) killPid(pid)
  await sleep(3000)
}

fs.writeFileSync(`${RUN}/results.json`, JSON.stringify(results, null, 2))
const fails = results.filter(r => !r.ok)
console.log(`DONE ${results.length - fails.length}/${results.length} PASS`)
process.exit(fails.length ? 1 : 0)
