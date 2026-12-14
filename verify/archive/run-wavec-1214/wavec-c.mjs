// Wave C 功能验收 Phase 2（FuncTestWaveC 2026-12-14）：T-115 右键集成回归（AC-C1/C2/C3）
// 真链路：prod 形态 electron 直跑 out/main/index.js（nova:// + app/dist，无 ELECTRON_RENDERER_URL）
// + QA sidecar；单实例锁经 --user-data-dir 隔离到本目录（不碰已装 Nova / 用户会话）。
// CDP :9421 计窗口；第二实例 = 直接 spawn electron.exe（锁失败自退）。
// 运行：node verify/run-wavec-1214/wavec-c.mjs
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import { spawn, execSync } from 'node:child_process'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
// 主脚本用相对路径（AC 口径 `electron out/main/index.js`）：绝对路径会被 openPathsFromArgv
// 误判成「要打开的文件」，每次第二实例路由都会多开一个垃圾窗（2026-12-14 首轮实测）
const MAIN_JS = 'out/main/index.js'
const ELECTRON = path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe')
const QA_CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const HOME = path.join(here, 'home-c')
const USERDATA = path.join(here, 'electron-userdata-c')
const VAULT_C = path.join(here, 'vault-c').replaceAll('\\', '/')
const VAULT_D = path.join(here, 'vault-d').replaceAll('\\', '/')
const CDP = 9421
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `${name}.png`) }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// ---------- 环境：home-c（隔离 home，无 MCP server）、库种子、userData 清零 ----------
fs.rmSync(HOME, { recursive: true, force: true })
fs.cpSync(path.join(repo, 'verify', 'archive', 'run-waveb-1214', 'home'), HOME, { recursive: true })
const settingsPath = path.join(HOME, 'settings.json')
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
settings.recent_vaults = [VAULT_C]
settings.last_vault = VAULT_C
delete settings.last_doc
delete settings.tab_layout
settings.mcp = { servers: [] }
fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
fs.rmSync(USERDATA, { recursive: true, force: true })

const seed = (vault, rel, text) => {
  fs.mkdirSync(path.join(vault, path.dirname(rel)), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), text)
}
seed(VAULT_C, 'pages/指路牌-vault-c.md', '# 指路牌 vault-c\n\n主实例带目录参数启动后应切到本库。')
seed(VAULT_C, 'pages/second-file.md', '# 第二实例路由的文件\n\n正文标记：右键单实例回归 AC-C1。')
seed(VAULT_C, 'pages/重复目录-其一.md', '# 同目录其一\n\nAC-C2 同窗回归第一文件。')
seed(VAULT_C, 'pages/重复目录-其二.md', '# 同目录其二\n\nAC-C2 同窗回归第二文件。')
seed(VAULT_D, 'pages/另一库文件.md', '# 不同目录文件\n\nAC-C2 新窗回归，库= vault-d 指路牌。')

const ENV = { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: QA_CORE }
const cdpPages = async () => {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()
    return list.filter(t => t.type === 'page')
  } catch { return [] }
}
const countElectron = () => {
  try { return parseInt(execSync('tasklist /FI "IMAGENAME eq electron.exe" /FO CSV | find /c /v ""').toString().trim(), 10) || 0 } catch { return 0 }
}
/** 第二实例：spawn → 等退出（锁失败自退），返回 {code, ms} */
const spawnSecond = async (target, timeoutMs = 25000) => {
  const t0 = Date.now()
  const child = spawn(ELECTRON, [`--user-data-dir=${USERDATA}`, MAIN_JS, target], { cwd: desktop, env: ENV, stdio: 'ignore' })
  const code = await new Promise(resolve => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs)
    child.on('exit', c => { clearTimeout(timer); resolve(c) })
  })
  return { code, ms: Date.now() - t0 }
}
const waitForBody = async (win, marker, timeoutMs = 30000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if ((await win.evaluate('document.body.innerText').catch(() => '')).includes(marker)) return true
    await sleep(400)
  }
  return false
}

let app = null
try {
  // ===== AC-C1：带目录参数启动 → 窗口打开且切到该库 =====
  const nBefore = countElectron()
  app = await _electron.launch({
    args: [`--remote-debugging-port=${CDP}`, `--user-data-dir=${USERDATA}`, MAIN_JS, VAULT_C],
    cwd: desktop,
    executablePath: ELECTRON,
    env: ENV,
    stdout: 'pipe',
  })
  app.process().stdout?.on('data', c => { const t = c.toString(); if (t.includes('[wavec-probe]')) console.log(t.trim()) })
  const win = await app.firstWindow()
  win.on('pageerror', e => console.log(`[pageerror] ${e}`))
  await win.locator('.ProseMirror, [role="tree"][aria-label="知识库目录"]').first().waitFor({ state: 'visible', timeout: 90000 })
  const cont = win.getByRole('button', { name: '继续' })
  if (await cont.isVisible().catch(() => false)) await cont.click()
  await sleep(1200)
  ok('AC-C1a 窗口打开（prod 壳，nova:// renderer）', !!win)
  const bridgeInfo = await win.evaluate(`({ shell: typeof window.__NOVA_SHELL__, tauri: typeof window.__TAURI_INTERNALS__ })`).catch(() => 'eval失败')
  console.log(`[c1-bridge] __NOVA_SHELL__=${JSON.stringify(bridgeInfo)}`)
  const switched = await waitForBody(win, '指路牌-vault-c')
  ok('AC-C1b 已切到参数指定库（库目录出现 vault-c 笔记）', switched)
  await shot(win, 'c1-window')

  // ===== AC-C1：带文件参数第二实例 → 单实例锁，文件在首窗打开 =====
  const beforeSpawn = countElectron()
  const second = await spawnSecond(path.join(VAULT_C, 'pages', 'second-file.md'))
  await sleep(1500)
  const afterSpawn = countElectron()
  ok('AC-C1c 第二实例单实例锁自退', second.code === 0 && second.ms < 20000, `code=${second.code} 耗时=${second.ms}ms`)
  ok('AC-C1d 进程数不增（首实例独占）', afterSpawn <= beforeSpawn + 1, `前=${beforeSpawn} 后=${afterSpawn}（含首实例子进程）`)
  const pages1 = await cdpPages()
  ok('AC-C1e CDP 页目标仍 1 个', pages1.length === 1, `pages=${pages1.length}`)
  const opened = await waitForBody(win, '右键单实例回归 AC-C1', 30000)
  ok('AC-C1f 文件在最后聚焦窗口打开', opened)
  await shot(win, 'c1-second-routed')

  // ===== AC-C2：同目录两文件先后 → 同窗；不同目录 → 新窗 =====
  const s1 = await spawnSecond(path.join(VAULT_C, 'pages', '重复目录-其一.md'))
  const same1 = await waitForBody(win, 'AC-C2 同窗回归第一文件', 30000)
  if (!same1) {
    const snap = await win.evaluate('document.body.innerText.slice(0, 400)').catch(e => `eval失败:${String(e).slice(0, 80)}`)
    console.log(`[c2a-debug] s1=${JSON.stringify(s1)} 正文快照=${JSON.stringify(snap)}`)
  }
  ok('AC-C2a 同目录文件一：路由到既有窗', s1.code === 0 && same1)
  const s2 = await spawnSecond(path.join(VAULT_C, 'pages', '重复目录-其二.md'))
  const same2 = await waitForBody(win, 'AC-C2 同窗回归第二文件', 30000)
  const winCount1 = app.windows().length
  const pages2 = (await cdpPages()).length
  ok('AC-C2b 同目录文件二：同窗（窗口数=1，CDP 页=1）', s2.code === 0 && same2 && winCount1 === 1 && pages2 === 1, `windows=${winCount1} pages=${pages2}`)
  await shot(win, 'c2-same-window')

  const s3 = await spawnSecond(path.join(VAULT_D, 'pages', '另一库文件.md'))
  await sleep(1500)
  let winCount2 = app.windows().length
  for (let i = 0; i < 40 && winCount2 < 2; i++) { await sleep(500); winCount2 = app.windows().length }
  const newWin = app.windows().find(w => w !== win) ?? null
  const newWinOk = newWin ? await waitForBody(newWin, 'vault-d 指路牌', 30000) : false
  const pages3 = (await cdpPages()).length
  ok('AC-C2c 不同目录：新窗打开（窗口数=2，CDP 页=2，新窗切到 vault-d）', s3.code === 0 && winCount2 === 2 && newWinOk && pages3 === 2, `windows=${winCount2} pages=${pages3} newWin=${!!newWin}`)
  if (newWin) await shot(newWin, 'c2-new-window')

  // ===== AC-C3：installer.nsh 静态核（不重打安装包） =====
  const nsh = fs.readFileSync(path.join(desktop, 'build', 'installer.nsh'), 'utf8')
  const checks = {
    '文件右键 HKCU\\Software\\Classes\\*\\shell': nsh.includes('Software\\Classes\\*\\shell\\NovaOpen'),
    '目录右键 HKCU\\Software\\Classes\\Directory\\shell': nsh.includes('Software\\Classes\\Directory\\shell\\NovaOpenDir'),
    '安装段 %1 带引号': nsh.includes('"$INSTDIR\\Nova.exe" "%1"'),
    '卸载段 DeleteRegKey 清两键': (nsh.match(/DeleteRegKey HKCU/g) ?? []).length === 2 && nsh.includes('DeleteRegKey HKCU "Software\\Classes\\*\\shell\\NovaOpen"') && nsh.includes('DeleteRegKey HKCU "Software\\Classes\\Directory\\shell\\NovaOpenDir"'),
  }
  ok('AC-C3 installer.nsh 静态核（reg 键/卸载清理/%1 引号）', Object.values(checks).every(Boolean), JSON.stringify(checks))
} catch (e) {
  console.log(`FATAL | ${e.stack ?? e.message ?? e}`)
  results.push({ n: 'FATAL-异常中断', ok: false, e: String(e).slice(0, 300) })
} finally {
  if (app) {
    await Promise.race([app.close().catch(() => {}), sleep(15000)])
  }
  try { execSync('taskkill /IM electron.exe /T /F', { stdio: 'ignore' }) } catch {}
  console.log('[phase2] closed')
}

const pass = results.filter(r => r.ok).length
fs.writeFileSync(path.join(here, 'report-phase2.json'), JSON.stringify(results, null, 2))
console.log(`\n==== Phase2 ${pass}/${results.length} PASS ====`)
process.exit(0)
