// T-123 活体探针：真壳内复现 AC4a「立即同步」，全程观测（按钮态/响应性/console/pageerror/sidecar 存活/stderr）。
// 隔离：fresh HOME2/VAULT2/electron-userdata + 钥匙串 backup→delete→restore + 独立测试账号 t123b。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { execSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const T123 = here
const HOME2 = path.join(T123, 'home2').replaceAll('\\', '/')
const VAULT2 = path.join(T123, 'vault2').replaceAll('\\', '/')
const QA_CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const API = 'http://127.0.0.1:8787'
const EMAIL = 't123b@nova.test'
const PASSWORD = 'Nova123Func!'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const sh = (c) => { try { return execSync(c, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch { return '' } }
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`)

// ---- 钥匙串守护 ----
const KEYRING = 'D:/Projects/2070/nova/verify/run-functest-1215/plugins/keyring.ps1'
const KEYBAK = path.join(T123, 'keyring.b64')
sh(`powershell -NoProfile -ExecutionPolicy Bypass -File "${KEYRING}" backup "${KEYBAK}"`)
sh(`powershell -NoProfile -ExecutionPolicy Bypass -File "${KEYRING}" delete`)
log('keyring backed up + cleared')

// ---- 测试账号（409=已存在继续） ----
try {
  const r = await fetch(`${API}/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) })
  log(`register ${r.status}`)
} catch (e) { log(`register net err ${e.message}`) }

// ---- fresh home/vault/userdata ----
fs.rmSync(HOME2, { recursive: true, force: true }); fs.rmSync(VAULT2, { recursive: true, force: true })
fs.mkdirSync(HOME2, { recursive: true }); fs.mkdirSync(path.join(VAULT2, 'pages'), { recursive: true })
fs.writeFileSync(path.join(VAULT2, 'pages', '探针笔记.md'), '# 探针笔记\n\nT-123 AC4a 活体复现。\n')
fs.writeFileSync(path.join(VAULT2, 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
fs.writeFileSync(path.join(HOME2, 'settings.json'), JSON.stringify({ recent_vaults: [VAULT2], last_vault: VAULT2, account: { api_base: API } }, null, 2))
const UD = path.join(T123, 'electron-userdata'); fs.rmSync(UD, { recursive: true, force: true })

// ---- vite :1432（未起则起） ----
let viteProc = null
try { await fetch('http://localhost:1432', { signal: AbortSignal.timeout(1500) }) } catch {
  viteProc = spawn('npm', ['run', 'dev', '--', '--port', '1432', '--strictPort'], { cwd: path.join(repo, 'app'), shell: true, stdio: 'ignore', detached: false })
  for (let i = 0; i < 40; i++) { try { await fetch('http://localhost:1432', { signal: AbortSignal.timeout(1000) }); log('vite up'); break } catch { await sleep(500) } }
}

// ---- launch ----
let app = await _electron.launch({
  args: [`--user-data-dir=${UD}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME2, NOVA_CORE_CMD: QA_CORE, ELECTRON_RENDERER_URL: 'http://localhost:1432' },
})
const shellPid = app.process()?.pid
app.process().on('exit', (code, sig) => log(`[shell-exit] pid=${shellPid} code=${code} sig=${sig}`))
process.on('exit', () => { try { sh(`powershell -NoProfile -ExecutionPolicy Bypass -File "${KEYRING}" restore "${KEYBAK}"`) } catch {} })
let win = await app.firstWindow()
win.on('pageerror', e => log(`[pageerror] ${e.message.slice(0, 200)}`))
win.on('console', m => { if (m.type() === 'error' && !/favicon|autofill/i.test(m.text())) log(`[console-err] ${m.text().slice(0, 160)}`) })
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(4000)
log('boot ok')

const settingsDlg = () => win.locator('[aria-modal="true"]').filter({ has: win.locator('nav[aria-label="设置分组"]') })
const openSettings = async () => { await win.keyboard.press('Control+Comma'); await settingsDlg().waitFor({ state: 'visible', timeout: 8000 }); await sleep(500) }
const group = async (label) => { await settingsDlg().getByRole('button', { name: label, exact: true }).click(); await sleep(700) }

await openSettings()
await group('账号')
const emailInput = settingsDlg().locator('input[type="email"]')
if (!(await emailInput.isVisible().catch(() => false))) log('!! 邮箱输入框不可见（可能已登录态）')
else {
  await emailInput.fill(EMAIL)
  await settingsDlg().locator('input[type="password"]').fill(PASSWORD)
  await settingsDlg().getByRole('button', { name: '登录', exact: true }).click()
  await sleep(3000)
}
const loggedIn = (await settingsDlg().innerText()).includes('退出登录')
log(`login state: loggedIn=${loggedIn}`)

// 云同步区（并入账号组）：找「立即同步」按钮与启用开关
const syncBtn = settingsDlg().getByRole('button', { name: '立即同步' })
const btnVisible = await syncBtn.isVisible().catch(() => false)
const btnEnabled = btnVisible ? await syncBtn.isEnabled().catch(() => false) : false
log(`sync button: visible=${btnVisible} enabled=${btnEnabled}`)
const dlgText = await settingsDlg().innerText()
log(`cloud area snippet: ${dlgText.match(/.{0,40}(云同步|明文|立即同步).{0,60}/g)?.join(' | ')?.slice(0, 400) ?? '(no cloud text)'}`)

if (btnVisible && !btnEnabled) {
  // 云同步区并入「账号」组；开关 = Segmented radiogroup（启用/暂停）
  const en = settingsDlg().getByRole('radio', { name: '启用', exact: true })
  const enVisible = await en.isVisible().catch(() => false)
  log(`启用 radio visible=${enVisible}`)
  if (enVisible) { await en.click(); await sleep(3000); log('clicked 启用') }
  log(`after enable: syncEnabled=${await syncBtn.isEnabled().catch(() => false)}`)
}

// ---- 响应性探针 + 点击 ----
const respProbe = async (label) => {
  const t0 = Date.now()
  try { await win.evaluate('1+1', { timeout: 5000 }); log(`responsive[${label}] ${Date.now() - t0}ms`) }
  catch (e) { log(`!! NOT RESPONSIVE[${label}]: ${String(e.message).slice(0, 80)}`) }
}
const sidecarAlive = () => sh(`powershell -NoProfile -Command "(Get-Process nova-core -ErrorAction SilentlyContinue | Measure-Object).Count"`)

await respProbe('pre-click')
if (await syncBtn.isEnabled().catch(() => false)) {
  const clickP = syncBtn.click({ timeout: 10000 }).then(() => 'clicked').catch(e => `click-failed: ${String(e.message).slice(0, 100)}`)
  const verdict = await clickP
  log(`click -> ${verdict}`)
  let receipt = ''
  for (let i = 0; i < 30; i++) {
    await sleep(1000)
    if (i % 5 === 4) await respProbe(`t+${i + 1}s`)
    receipt = (await settingsDlg().locator('p[role="status"], p[role="alert"]').filter({ hasText: '同步|上传|失败' }).first().textContent().catch(() => '')) ?? ''
    if (receipt) { log(`receipt at t+${i + 1}s: ${receipt}`); break }
  }
  if (!receipt) log('!! NO RECEIPT in 30s')
  log(`sidecar procs: ${sidecarAlive()}`)
  await respProbe('post')
} else {
  log('!! sync button NOT enabled — AC4a would have hung on click for functest2 (root cause candidate)')
}
const shot = async (name) => { try { await win.screenshot({ path: path.join(T123, `${name}.png`), timeout: 15000 }) } catch (e) { log(`shot fail ${e.message}`) } }
await shot('t123-final')

// cleanup
const pid = app.process()?.pid
await Promise.race([app.close().catch(() => {}), sleep(8000)])
if (pid) sh(`taskkill /PID ${pid} /T /F`)
if (viteProc) { try { viteProc.kill() } catch {} }
sh(`powershell -NoProfile -ExecutionPolicy Bypass -File "${KEYRING}" restore "${KEYBAK}"`)
log('done (keyring restored)')
