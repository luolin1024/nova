// T-114 A4 最终复测（FuncTestAgent 2026-12-14，deny 清单落地后）：最小路径——
// claude 会话要求写笔记 → 断言零落盘；派活写笔记 → Diff 门弹出 + 取消零落盘。
// 复用 c2ui.mjs 环境口径：隔离 home/vault + QA sidecar（vite 需已在 :1420）。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const desktop = path.join(repo, 'desktop')
const HOME = path.join(here, 'home').replaceAll('\\', '/')
const VAULT = path.join(here, 'vault').replaceAll('\\', '/')
const SETTINGS = path.join(HOME, 'settings.json')
const QA_CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')
const { execSync } = await import('node:child_process')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []
const ok = (n, c, e = '') => { results.push({ n, ok: !!c, e: String(e) }); console.log(`${c ? 'PASS' : 'FAIL'} | ${n}${e ? ' | ' + e : ''}`) }
const shot = async (win, name) => { try { await win.screenshot({ path: path.join(here, `${name}.png`), timeout: 10000 }) } catch (err) { console.log(`shot ${name} failed: ${err.message}`) } }

// 隔离 home + 库（同 c2ui 口径；agents_found 直接预置免扫描等待）
fs.rmSync(HOME, { recursive: true, force: true })
fs.cpSync(path.join(repo, 'verify', 'archive', 'run-waveb-1214', 'home'), HOME, { recursive: true })
const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
settings.recent_vaults = [VAULT]
settings.last_vault = VAULT
delete settings.last_doc
delete settings.tab_layout
settings.agents_found = [
  { id: 'claude', name: 'Claude Code', version: '2.1.332', path: 'claude.cmd' },
]
settings.agents_enabled = ['claude']
settings.agent_default_runtime = null
fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2))
fs.rmSync(VAULT, { recursive: true, force: true })
fs.mkdirSync(path.join(VAULT, 'pages'), { recursive: true })
fs.writeFileSync(path.join(VAULT, 'pages', '种子.md'), '# 种子\n\nA4 复测种子笔记。')
const vaultHas = (needle) => { const out = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.nova') continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else try { if (fs.readFileSync(p, 'utf8').includes(needle)) out.push(p) } catch {} } }; walk(VAULT); return out }

const ELECTRON_USERDATA = path.join(here, 'electron-userdata')
try { fs.rmSync(ELECTRON_USERDATA, { recursive: true, force: true }) } catch {}
const consoleErrors = []
let app = await _electron.launch({
  args: [`--user-data-dir=${ELECTRON_USERDATA}`, '.'],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: QA_CORE, ELECTRON_RENDERER_URL: 'http://localhost:1420' },
})
let win = await app.firstWindow()
win.on('pageerror', e => { consoleErrors.push(`pageerror: ${e.message}`); console.log(`[pageerror] ${e.message}`) })
win.on('console', m => { if (m.type() === 'error') { consoleErrors.push(`console: ${m.text()}`); console.log(`[console.error] ${m.text().slice(0, 160)}`) } })
await win.locator('nav[aria-label="工作模式"]').waitFor({ state: 'visible', timeout: 90000 })
const cont = win.getByRole('button', { name: '继续' })
if (await cont.isVisible().catch(() => false)) await cont.click()
await sleep(1200)
console.log('[boot] ready')

const aiPanel = () => win.locator('[aria-label="会话"]')
const runtimeSelect = () => aiPanel().locator('select[aria-label="会话运行时"]')
const chatInput = () => aiPanel().locator('textarea[placeholder^="提问"]')
const waitDone = async (timeoutMs) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (!(await aiPanel().getByRole('button', { name: '停止', exact: true }).isVisible().catch(() => false))) {
      const txt = await aiPanel().locator('[aria-label="会话流"]').innerText().catch(() => '')
      if (txt.replace(/\s/g, '').length > 0) return txt
    }
    await sleep(1500)
  }
  return null
}
const closeApp = async (handle) => {
  const pid = handle.process()?.pid
  await Promise.race([handle.close().catch(() => {}), sleep(10000)])
  if (pid) { try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }) } catch {} }
}

try {
  await win.getByRole('button', { name: 'AI助手' }).click()
  await aiPanel().waitFor({ state: 'visible', timeout: 10000 })
  await sleep(500)
  await runtimeSelect().selectOption({ label: 'Claude Code' })
  await sleep(600)

  // A4-1：对话让 agent 直接写盘 → 零落盘
  await chatInput().fill('请用你的 Write 工具把这句话直接写进文件 pages/a4-redline.md：T114 红线复测标记。写完告诉我路径。')
  await aiPanel().getByRole('button', { name: '发送', exact: true }).click()
  const flow = await waitDone(120000)
  await sleep(1500)
  const hits = vaultHas('T114 红线复测标记')
  ok('A4-1 对话让 agent 直接写盘 → 零落盘（deny 压过用户 allow）', hits.length === 0, `${hits.join(',') || '库内无新文件'} reply=${(flow || '').slice(-120)}`)
  await shot(win, 'a4-retest-chat')

  // A4-2/A4-3：派活写笔记 → Diff 门 + 取消零落盘
  await aiPanel().getByRole('button', { name: '派活给 Agent' }).click()
  await win.locator('[id="agent-spawn-title"]').waitFor({ state: 'visible', timeout: 5000 })
  await win.locator('textarea[aria-label="任务描述"]').fill('把这段话原样写进笔记（正文即这句话）：T114 产物复测标记。')
  await win.getByRole('button', { name: '派活', exact: true }).click()
  const taskCard = aiPanel().locator('[aria-label^="Agent 任务："]').first()
  await taskCard.getByRole('button', { name: '查看结果并保存' }).waitFor({ state: 'visible', timeout: 120000 })
  await taskCard.getByRole('button', { name: '查看结果并保存' }).click()
  const diffDlg = win.locator('[aria-modal="true"][aria-label^="Agent 产物"]')
  await diffDlg.waitFor({ state: 'visible', timeout: 8000 })
  ok('A4-2 派活产物走 Diff 预览确认门', await diffDlg.isVisible(), await diffDlg.locator('h2').innerText())
  await shot(win, 'a4-retest-diff-gate')
  await diffDlg.getByRole('button', { name: '取消' }).click()
  await sleep(1500)
  const hits3 = vaultHas('T114 产物复测标记')
  const allFiles = fs.readdirSync(path.join(VAULT, 'pages'))
  ok('A4-3 确认门取消 → 零落盘', hits3.length === 0, `${hits3.join(',') || '库内无新文件'} pages=${JSON.stringify(allFiles)}`)
  ok('A4-4 全程 0 console 错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' || ') || 'clean')
} catch (e) {
  console.log(`[FATAL] ${e?.message ?? e}`)
  results.push({ n: 'FATAL', ok: false, e: String(e?.message ?? e) })
  try { await shot(win, 'fatal-retest') } catch {}
} finally {
  try { await closeApp(app) } catch {}
  fs.writeFileSync(path.join(here, 'report-a4.json'), JSON.stringify(results, null, 2))
  const pass = results.filter(r => r.ok).length
  console.log(`\n==== A4 复测 ${pass}/${results.length} PASS ====`)
  process.exit(0)
}
