// T-164 QA exe 冒烟 v2：隔离 Electron 实例（QA core 缺省路径，无 NOVA_E2E_CORE），
// V15 旧 fixture 库 → 验 V35 迁移链 + 新 renderer。失败保留现场供诊断，成功清场。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-qaexe-1217')
const STAGE = path.join(RUN, 'smoke')
const ELECTRON = path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe')
const MAIN = path.join(ROOT, 'desktop/out/main/index.js')
const PORT = 9417

const ok = []
const bad = []
const assert = (name, cond, detail = '') => { (cond ? ok : bad).push(`${name}${detail ? ' — ' + detail : ''}`) }

fs.rmSync(STAGE, { recursive: true, force: true })
const home = path.join(STAGE, 'home')
const userdata = path.join(STAGE, 'userdata')
const vault = path.join(STAGE, 'vault')
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(userdata, { recursive: true })

fs.mkdirSync(path.join(vault, 'pages'), { recursive: true })
fs.writeFileSync(path.join(vault, 'pages/主页.md'), '# 主页\n\n启动默认打开的笔记。\n')
const LEGACY_DDL = fs.readFileSync(path.join(ROOT, 'verify/e2e/fixtures/legacy-v15-schema.sql'), 'utf8')
fs.mkdirSync(path.join(vault, '.nova'), { recursive: true })
const seed = new DatabaseSync(path.join(vault, '.nova/index.db'))
seed.exec(LEGACY_DDL)
const ts = Math.floor(new Date('2026-12-10T12:00:00').getTime() / 1000)
const q = (s) => `'${s.replaceAll("'", "''")}'`
seed.exec(`INSERT INTO projects (id, vault_root, name, goal, description, status, priority, start_date, due_date, repo_path, created_at, updated_at)
  VALUES ('pj-1', ${q(vault)}, '旧项目', '冒烟迁移验证', 'QA exe 重打冒烟', 'active', 'high', '2026-12-01', '2026-12-31', '', ${ts}, ${ts})`)
seed.exec(`INSERT INTO project_docs (project_id, doc_path, vault_root) VALUES ('pj-1', 'pages/主页.md', ${q(vault)})`)
seed.close()
const preVer = new DatabaseSync(path.join(vault, '.nova/index.db')).prepare('PRAGMA user_version').get()
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const env = { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' }
delete env.NOVA_E2E_CORE
assert('NOVA_E2E_CORE 未设置（无绕过）；NOVA_CORE_CMD=D:/navo-target-qa/debug/nova-core.exe（QA 常驻口径，helpers.ts 同款缺省）', !process.env.NOVA_E2E_CORE)
const stderrPath = path.join(STAGE, 'electron-stderr.log')
const stderr = fs.openSync(stderrPath, 'a')
const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userdata}`, MAIN], { cwd: path.join(ROOT, 'desktop'), stdio: ['ignore', stderr, stderr], env })
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

let page = null
try {
  let ready = false
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) { ready = true; break }
    } catch {}
    await sleep(1000)
  }
  assert('① CDP 90s 内出 page target', ready, `port=${PORT}`)
  if (!ready) throw new Error('CDP 未就绪')
  const { chromium } = createRequire(path.join(ROOT, 'verify/e2e/package.json'))('playwright')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  const ctx = browser.contexts()[0]
  page = ctx.pages()[0] ?? await ctx.newPage()

  // 挂载：工作模式栏（helpers.waitMounted 同款）
  let mounted = false
  for (let i = 0; i < 40; i++) {
    try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`)) { mounted = true; break } } catch {}
    await sleep(500)
  }
  assert('① 应用挂载（工作模式栏出现）', mounted)

  // 库已打开：知识库目录（FileTree）出现
  let opened = false
  for (let i = 0; i < 60; i++) {
    try { if (await page.evaluate(`!!document.querySelector('[aria-label="知识库目录"]')`)) { opened = true; break } } catch {}
    await sleep(500)
  }
  assert('① 库自动打开（知识库目录出现）', opened)

  // 兜底关遥测同意弹窗（现口径不弹；出现即点继续）
  try {
    const btn = await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '继续')`)
    if (btn) await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '继续').click()`)
    await sleep(500)
  } catch {}

  const text = await page.evaluate(() => document.body.innerText)
  assert('② StatusBar 无快捷键提示条（无「Ctrl+K 搜索」）', !text.includes('Ctrl+K 搜索'))
  // ② HomeView 项目卡直达（W7 新 widget）：工作模式栏「主页」→ 项目卡在列
  let homeBtn = false, card = false
  for (let i = 0; i < 10; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')`)) { homeBtn = true; break } } catch {} await sleep(500) }
  assert('② 工作模式栏有「主页」钮（T-137 栏首）', homeBtn)
  if (homeBtn) {
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]').click()`)
    for (let i = 0; i < 20; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="打开项目旧项目"]')`)) { card = true; break } } catch {} await sleep(500) }
  }
  assert('② HomeView 有「旧项目」项目卡（W7 widget，数据来自迁移导出）', card)
  let projTab = false
  try {
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]').click()`)
    for (let i = 0; i < 20; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]')`)) { projTab = true; break } } catch {} await sleep(500) }
  } catch {}
  assert('② 项目 tab 存在且可开（项目视图出现）', projTab)
  await page.screenshot({ path: path.join(RUN, 'shot-3-projects.png'), fullPage: false })

  // ② 命令面板「项目：」直达组
  await page.keyboard.press('Control+k'); await sleep(1200)
  await page.keyboard.type('旧项目'); await sleep(1200)
  const palText = await page.evaluate(() => document.body.innerText)
  assert('② 命令面板有「项目：旧项目」直达项', palText.includes('项目：旧项目'))
  await page.screenshot({ path: path.join(RUN, 'shot-2-palette.png'), fullPage: false })
  await page.keyboard.press('Escape'); await sleep(400)
} catch (e) {
  bad.push(`流程异常 — ${e.message}`)
  try { await page?.screenshot({ path: path.join(RUN, 'shot-debug.png') } ) } catch {}
} finally {
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3500)
  try {
    const db = new DatabaseSync(path.join(vault, '.nova/index.db'))
    const ver = db.prepare('PRAGMA user_version').get()
    const legacy = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')").get()
    db.close()
    assert('③ core V35：旧 V15 库迁移后 user_version=35', ver.user_version === 35, `实际=${ver.user_version}（迁移前=${preVer.user_version}）`)
    assert('③ 五张 legacy 表已 DROP', legacy.n === 0, `残留=${legacy.n}`)
    const cardPath = path.join(vault, 'projects', '旧项目.md')
    const cardMd = fs.existsSync(cardPath) ? fs.readFileSync(cardPath, 'utf8') : ''
    assert('③ legacy 项目已导出为项目卡 md（projects/旧项目.md，type: project）', cardMd.includes('type: project') && cardMd.includes('# 旧项目'), cardPath)
  } catch (e) { bad.push(`③ 库校验异常 — ${e.message}`) }
  const sig = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : ''
  assert('stderr 无崩溃签名（reload/render-gone/OOM）', !/reload|Render process gone|out of memory/i.test(sig), `${sig.length}B`)
  console.log('PASS:\n' + (ok.map(s => '  ✓ ' + s).join('\n') || '  (none)'))
  console.log(bad.length ? 'FAIL:\n' + bad.map(s => '  ✗ ' + s).join('\n') : 'ALL GREEN')
  if (bad.length) {
    fs.writeFileSync(path.join(RUN, 'smoke-fail-dump.txt'), `=== innerText n/a; stderr ===\n${sig}\n=== vault tree ===\n` + (() => { const out = []; const walk = (d, pre) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }) } catch { return }; for (const f of es) { out.push(pre + f.name + (f.isDirectory() ? '/' : '')); if (f.isDirectory()) walk(path.join(d, f.name), pre + '  ') } }; walk(STAGE, ''); return out.join('\n') })())
    console.log('FAIL — 现场保留于 ' + STAGE + '（含 ' + path.basename(stderrPath) + ' / smoke-fail-dump.txt）')
  } else {
    fs.rmSync(STAGE, { recursive: true, force: true })
  }
  process.exit(bad.length ? 1 : 0)
}
