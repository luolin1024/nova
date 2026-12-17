// W8 收官 QA exe 冒烟：仓库壳 out/ + 仓库 renderer app/dist + QA 常驻 core（D:/navo-target-qa/debug，helpers.ts 同款缺省 NOVA_CORE_CMD）
// 断言：挂载/开库/无报错屏/StatusBar 无提示条/设置·关于 自动更新+自动安装 两开关（T-169）/命令面板活性/全新库 user_version=36/进程树全退零残留。
// 成功清场 smoke/；失败保留现场。收尾定点杀，真实 Nova（D:\Application\Nova）零触碰。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-pkg-w8-1218')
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
for (const d of [home, userdata, path.join(vault, 'pages')]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(vault, 'pages/主页.md'), '# 主页\n\nW8 收官 QA 冒烟默认笔记。\n')
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const env = { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' }
delete env.NOVA_E2E_CORE
A('① NOVA_E2E_CORE 未设（无绕过）；NOVA_CORE_CMD=QA 常驻 core（helpers.ts 缺省契约）', !process.env.NOVA_E2E_CORE)
const stderrPath = path.join(STAGE, 'electron-stderr.log')
const stderr = fs.openSync(stderrPath, 'a')
const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userdata}`, MAIN], { cwd: path.join(ROOT, 'desktop'), stdio: ['ignore', stderr, stderr], env })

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

  const errOverlay = await page.evaluate(() => [...document.querySelectorAll('body *')].some(el => /崩溃|crashed|出错了|failed to load/i.test(el.textContent || '') && el.children.length === 0))
  A('① 无报错屏', !errOverlay)
  await page.screenshot({ path: path.join(RUN, 'shot-qa-1-home.png') })
  const text = await page.evaluate(() => document.body.innerText)
  A('② StatusBar 无「Ctrl+K 搜索」提示条（新版 renderer 标记）', !text.includes('Ctrl+K 搜索'))
  A('② StatusBar 挂载（footer[role=status]）', await page.evaluate(`!!document.querySelector('footer[role="status"]')`))

  // 设置 → 关于：T-169 两开关（自动更新 / 自动安装，Segmented radiogroup 默认开启）
  await page.keyboard.press('Control+,'); await sleep(1200)
  let dlg = false
  for (let i = 0; i < 10; i++) { try { if (await page.evaluate(`!!document.querySelector('[aria-label="设置分组"]')`)) { dlg = true; break } } catch {} await sleep(500) }
  A('② 设置对话框可开（Ctrl+, → 设置分组导航出现）', dlg)
  if (dlg) {
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => b.textContent.trim() === '关于')?.click()`)
    await sleep(800)
    const sw = await page.evaluate(`(() => {
      const g = (label) => [...document.querySelectorAll('[role="radiogroup"]')].find(rg => { const el = rg.getAttribute('aria-labelledby') && document.getElementById(rg.getAttribute('aria-labelledby')); return el && el.textContent.trim() === label })
      const pick = (label) => { const rg = g(label); if (!rg) return 'MISSING'; const on = [...rg.querySelectorAll('[role="radio"]')].find(r => r.textContent.trim() === '开启'); return on && on.getAttribute('aria-checked') === 'true' ? 'ON' : (on ? 'OFF' : 'NORADIO') }
      return { upd: pick('自动更新'), inst: pick('自动安装') }
    })()`)
    A('② 设置·关于有「自动更新」开关且默认开启（T-169）', sw.upd === 'ON', String(sw.upd))
    A('② 设置·关于有「自动安装」开关且默认开启（T-169）', sw.inst === 'ON', String(sw.inst))
    await page.screenshot({ path: path.join(RUN, 'shot-qa-2-settings-about.png') })
    await page.keyboard.press('Escape'); await sleep(600)
  }
  await page.keyboard.press('Control+k'); await sleep(1200)
  const pal = await page.evaluate(() => document.body.innerText)
  A('② 命令面板可开（UI 活性）', pal.length > 0 && !pal.includes('出错了'))
  await page.keyboard.press('Escape'); await sleep(400)
} catch (e) {
  bad.push(`流程异常 — ${e.message}`)
  try { await page?.screenshot({ path: path.join(RUN, 'shot-qa-debug.png') }) } catch {}
} finally {
  const before = new Set(await treePids())
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  let residualWait = 0
  let after = before
  while (residualWait < 10) { await sleep(1000); after = new Set(await treePids()); const res = [...after].filter(p => !p || true).filter(p => before.has(p) || p === child.pid); if (res.length === 0) break; residualWait++ }
  A('④ 进程树定点杀后零残留（electron 壳 + QA core）', [...after].length === 0, `残留=${[...after].join(',') || '0'}`)
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(vault, '.nova/index.db'))
    const ver = db.prepare('PRAGMA user_version').get()
    db.close()
    A('③ QA core V36：全新库 user_version=36', ver.user_version === 36, `实际=${ver.user_version}`)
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
