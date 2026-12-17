// T-170 0.1.5 QA exe 冒烟（沿 T-164 口径 13 项 + pkg-w8 增补 + 版本行核心验收）
// QA 运行时 = 仓库壳 out/ + 仓库 renderer app/dist + QA 常驻 core（D:/navo-target-qa/debug，helpers.ts 同款缺省 NOVA_CORE_CMD）
// V15 旧 fixture 库 → 迁移链（15→36 + legacy 五表 DROP + 项目卡导出）+ 新 renderer（W7 项目面 + T-169 两开关 + 版本行 v0.1.5）
// 成功清场 smoke-qa/；失败保留现场。收尾定点杀，真实 Nova（D:\Application\Nova）零触碰。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-pkg-015-1218')
const STAGE = path.join(RUN, 'smoke-qa')
const ELECTRON = path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe')
const MAIN = path.join(ROOT, 'desktop/out/main/index.js')
const PORT = 9421

const ok = []
const bad = []
const A = (name, cond, detail = '') => { (cond ? ok : bad).push(`${name}${detail ? ' — ' + detail : ''}`) }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

fs.rmSync(STAGE, { recursive: true, force: true })
const home = path.join(STAGE, 'home')
const userdata = path.join(STAGE, 'userdata')
const vault = path.join(STAGE, 'vault')
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(userdata, { recursive: true })
fs.mkdirSync(path.join(vault, 'pages'), { recursive: true })
fs.writeFileSync(path.join(vault, 'pages/主页.md'), '# 主页\n\nT-170 0.1.5 QA 冒烟默认笔记。\n')
const LEGACY_DDL = fs.readFileSync(path.join(ROOT, 'verify/e2e/fixtures/legacy-v15-schema.sql'), 'utf8')
fs.mkdirSync(path.join(vault, '.nova'), { recursive: true })
const seed = new DatabaseSync(path.join(vault, '.nova/index.db'))
seed.exec(LEGACY_DDL)
const ts = Math.floor(new Date('2026-12-10T12:00:00').getTime() / 1000)
const q = (s) => `'${s.replaceAll("'", "''")}'`
seed.exec(`INSERT INTO projects (id, vault_root, name, goal, description, status, priority, start_date, due_date, repo_path, created_at, updated_at)
  VALUES ('pj-1', ${q(vault)}, '旧项目', '冒烟迁移验证', '0.1.5 重打冒烟', 'active', 'high', '2026-12-01', '2026-12-31', '', ${ts}, ${ts})`)
seed.exec(`INSERT INTO project_docs (project_id, doc_path, vault_root) VALUES ('pj-1', 'pages/主页.md', ${q(vault)})`)
seed.close()
const preVer = new DatabaseSync(path.join(vault, '.nova/index.db')).prepare('PRAGMA user_version').get()
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const env = { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' }
delete env.NOVA_E2E_CORE
A('① NOVA_E2E_CORE 未设（无绕过）；NOVA_CORE_CMD=QA 常驻 core（helpers.ts 缺省契约）', !process.env.NOVA_E2E_CORE)
const stderrPath = path.join(STAGE, 'electron-stderr.log')
const stderr = fs.openSync(stderrPath, 'a')
const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userdata}`, '.'], { cwd: path.join(ROOT, 'desktop'), stdio: ['ignore', stderr, stderr], env })

const treePids = () => {
  const out = spawn('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath && ($_.ExecutablePath.ToLower().Contains('node_modules') -or $_.ExecutablePath.ToLower().Contains('navo-target-qa')) } | Select-Object -ExpandProperty ProcessId`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let s = ''
  out.stdout.on('data', d => { s += d })
  return new Promise(r => out.on('close', () => r(s.split(/\r?\n/).filter(Boolean).map(Number))))
}

let page = null
try {
  let ready = false
  for (let i = 0; i < 90; i++) {
    try { const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (list.some(t => t.type === 'page')) { ready = true; break } } catch {}
    await sleep(1000)
  }
  A('① CDP 90s 内出 page target', ready, `port=${PORT}`)
  if (!ready) throw new Error('CDP 未就绪')
  const { chromium } = createRequire(path.join(ROOT, 'verify/e2e/package.json'))('playwright')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  const ctx = browser.contexts()[0]
  page = ctx.pages()[0] ?? await ctx.newPage()

  let mounted = false
  for (let i = 0; i < 40; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"]')`)) { mounted = true; break } } catch {} await sleep(500) }
  A('① 应用挂载（工作模式栏出现）', mounted)
  let opened = false
  for (let i = 0; i < 60; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="知识库目录"]')`)) { opened = true; break } } catch {} await sleep(500) }
  A('① 库自动打开（知识库目录出现 → QA core 已服务）', opened)

  try {
    const btn = await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '继续')`)
    if (btn) await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '继续').click()`)
    await sleep(500)
  } catch {}

  const errOverlay = await page.evaluate(() => [...document.querySelectorAll('body *')].some(el => /崩溃|crashed|出错了|failed to load/i.test(el.textContent || '') && el.children.length === 0))
  A('① 无报错屏', !errOverlay)
  await page.screenshot({ path: path.join(RUN, 'shot-qa-1-home.png') })
  const text = await page.evaluate(() => document.body.innerText)
  A('② StatusBar 无「Ctrl+K 搜索」提示条（T-150 新版标记）', !text.includes('Ctrl+K 搜索'))
  A('② StatusBar 挂载（footer[role=status]）', await page.evaluate(`!!document.querySelector('footer[role="status"]')`))

  // T-164 口径：HomeView 项目卡 + 项目 tab + 命令面板直达（W7 面随 HEAD 回归护栏）
  let homeBtn = false, card = false
  for (let i = 0; i < 10; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]')`)) { homeBtn = true; break } } catch {} await sleep(500) }
  A('② 工作模式栏有「主页」钮（T-137 栏首）', homeBtn)
  if (homeBtn) {
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="主页"]').click()`)
    for (let i = 0; i < 20; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="打开项目旧项目"]')`)) { card = true; break } } catch {} await sleep(500) }
  }
  A('② HomeView 有「旧项目」项目卡（W7 widget，数据来自迁移导出）', card)
  let projTab = false
  try {
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="项目"]').click()`)
    for (let i = 0; i < 20; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="项目视图"]')`)) { projTab = true; break } } catch {} await sleep(500) }
  } catch {}
  A('② 项目 tab 存在且可开（项目视图出现）', projTab)
  await page.screenshot({ path: path.join(RUN, 'shot-qa-3-projects.png') })

  // 设置 → 关于：版本行（核心验收）+ T-169 两开关
  await page.keyboard.press('Control+,'); await sleep(1200)
  let dlg = false
  for (let i = 0; i < 10; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="设置分组"]')`)) { dlg = true; break } } catch {} await sleep(500) }
  A('② 设置对话框可开（Ctrl+, → 设置分组导航出现）', dlg)
  if (dlg) {
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => b.textContent.trim() === '关于')?.click()`)
    await sleep(800)
    const ver = await page.evaluate(`(() => {
      const lbl = [...document.querySelectorAll('p[id]')].find(p => p.textContent.trim() === '版本')
      const row = lbl && lbl.parentElement && lbl.parentElement.parentElement ? lbl.parentElement.parentElement : null
      return { row: row ? row.textContent.replace(/\\s+/g, ' ').trim() : 'NO-ROW', dlgOld: /v0\\.1\\.0/.test(document.body.innerText) }
    })()`)
    A('核心验收：关于页版本行显示 v0.1.5（app_version 直答，QA 态实证）', /v0\.1\.5/.test(ver.row) && !ver.dlgOld, `row=${ver.row}`)
    const sw = await page.evaluate(`(() => {
      const g = (label) => [...document.querySelectorAll('[role="radiogroup"]')].find(rg => { const el = rg.getAttribute('aria-labelledby') && document.getElementById(rg.getAttribute('aria-labelledby')); return el && el.textContent.trim() === label })
      const pick = (label) => { const rg = g(label); if (!rg) return 'MISSING'; const on = [...rg.querySelectorAll('[role="radio"]')].find(r => r.textContent.trim() === '开启'); return on && on.getAttribute('aria-checked') === 'true' ? 'ON' : (on ? 'OFF' : 'NORADIO') }
      return { upd: pick('自动更新'), inst: pick('自动安装') }
    })()`)
    A('② 设置·关于「自动更新」开关默认开启（T-169）', sw.upd === 'ON', String(sw.upd))
    A('② 设置·关于「自动安装」开关默认开启（T-169）', sw.inst === 'ON', String(sw.inst))
    await page.screenshot({ path: path.join(RUN, 'shot-qa-2-settings-about.png') })
    await page.keyboard.press('Escape'); await sleep(600)
  }
  await page.keyboard.press('Control+k'); await sleep(1200)
  await page.keyboard.type('旧项目'); await sleep(1200)
  const palText = await page.evaluate(() => document.body.innerText)
  A('② 命令面板有「项目：旧项目」直达项', palText.includes('项目：旧项目'))
  await page.screenshot({ path: path.join(RUN, 'shot-qa-4-palette.png') })
  await page.keyboard.press('Escape'); await sleep(400)
} catch (e) {
  bad.push(`流程异常 — ${e.message}`)
  try { await page?.screenshot({ path: path.join(RUN, 'shot-qa-debug.png') }) } catch {}
} finally {
  const before = new Set(await treePids())
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  let residualWait = 0
  let after = before
  while (residualWait < 10) { await sleep(1000); after = new Set(await treePids()); if ([...after].length === 0) break; residualWait++ }
  A('④ 进程树定点杀后零残留（electron 壳 + QA core）', [...after].length === 0, `残留=${[...after].join(',') || '0'}`)
  try {
    const db = new DatabaseSync(path.join(vault, '.nova/index.db'))
    const ver = db.prepare('PRAGMA user_version').get()
    const legacy = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('projects','tasks','task_deps','project_docs','project_activity')").get()
    db.close()
    A('③ QA core V36：旧 V15 库迁移后 user_version=36', ver.user_version === 36, `实际=${ver.user_version}（迁移前=${preVer.user_version}）`)
    A('③ 五张 legacy 表已 DROP', legacy.n === 0, `残留=${legacy.n}`)
    const cardPath = path.join(vault, 'projects', '旧项目.md')
    const cardMd = fs.existsSync(cardPath) ? fs.readFileSync(cardPath, 'utf8') : ''
    A('③ legacy 项目已导出为项目卡 md（projects/旧项目.md，type: project）', cardMd.includes('type: project') && cardMd.includes('# 旧项目'), cardPath)
  } catch (e) { bad.push(`③ 库校验异常 — ${e.message}`) }
  const sig = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : ''
  A('③ stderr 无崩溃签名（reload/render-gone/OOM/absent/destroyed）', !/reload|Render process gone|out of memory|\[nova-core\] absent|Object has been destroyed/i.test(sig), `${sig.length}B`)
  console.log('PASS:\n' + (ok.map(s => '  ✓ ' + s).join('\n') || '  (none)'))
  console.log(bad.length ? 'FAIL:\n' + bad.map(s => '  ✗ ' + s).join('\n') : 'ALL GREEN')
  if (bad.length) {
    fs.writeFileSync(path.join(RUN, 'smoke-qa-fail-dump.txt'), sig + '\n=== tree ===\n' + [...after].join('\n'))
    console.log('FAIL — 现场保留 ' + STAGE)
  } else fs.rmSync(STAGE, { recursive: true, force: true })
  process.exit(bad.length ? 1 : 0)
}
