// T-174 去 Tauri 独立功能实测（规则 10：不以实现方描述为准）
// 跑法：node verify/run-t174-functest-1217/t174-check.mjs
// 证据：verify/run-t174-functest-1217/{shots/, console-sessionN.log, RESULT.md}
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const ROOT = path.resolve(import.meta.dirname, '../..')
const RUN = path.join(ROOT, 'verify/run-t174-functest-1217')
const SHOTS = path.join(RUN, 'shots')
fs.mkdirSync(SHOTS, { recursive: true })
const req = createRequire(path.join(ROOT, 'verify/e2e/package.json'))
const { _electron, chromium } = req('@playwright/test')

const CORE = process.env.NOVA_E2E_CORE ?? path.join(ROOT, 'app/core/target/debug/nova-core.exe')
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const DESKTOP_MAIN = path.join(ROOT, 'desktop', 'out', 'main', 'index.js')
const sleep = ms => new Promise(r => setTimeout(r, ms))

const lines = []
const report = (s, ...rest) => { lines.push(s, ...rest); console.log(s, ...rest) }
const flushReport = () => fs.writeFileSync(path.join(RUN, 'RESULT.md'), lines.join('\n'))
const shot = async (page, name) => {
  try { fs.writeFileSync(path.join(SHOTS, `${name}.png`), await page.screenshot({ timeout: 15000 })) } catch {}
}
const until = async (page, expr, ms = 20000, step = 300) => {
  for (let t = 0; t < ms; t += step) {
    const v = await page.evaluate(expr).catch(() => null)
    if (v) return v
    await sleep(step)
  }
  return null
}
const poll = async (fn, ms = 20000, step = 400) => {
  for (let t = 0; t < ms; t += step) {
    const v = await fn()
    if (v) return v
    await sleep(step)
  }
  return null
}

// ---------- 场景目录：独立 NOVA_HOME + 真实 vault ----------
const stage = path.join(RUN, 'stage')
fs.rmSync(stage, { recursive: true, force: true })
const home = path.join(stage, 'home')
const userdata = path.join(stage, 'userdata')
const vault = path.join(stage, 'vault')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(userdata, { recursive: true })
fs.mkdirSync(vault, { recursive: true })
fs.writeFileSync(path.join(vault, '首页.md'), '# 首页\n\n起点笔记，见 [[侧链笔记]]。\n')
fs.writeFileSync(path.join(vault, '侧链笔记.md'), '# 侧链笔记\n\n侧链正文 ABC。\n')
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
  last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault',
}))

const consoleLog = []
const consoleErrs = []
async function launchSession(n) {
  const app = await _electron.launch({
    args: ['--user-data-dir=' + userdata, DESKTOP_MAIN],
    cwd: path.join(ROOT, 'desktop'),
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: CORE },
    executablePath: ELECTRON,
  })
  const win = await app.firstWindow()
  const logStream = []
  win.on('console', m => {
    const line = `[${m.type()}] ${m.text()}`
    logStream.push(line)
    consoleLog.push(`s${n}: ${line}`)
    if (m.type() === 'error') consoleErrs.push(`s${n}: ${line}`)
  })
  win.on('pageerror', e => {
    const line = `[pageerror] ${e.message}`
    logStream.push(line)
    consoleLog.push(`s${n}: ${line}`)
    consoleErrs.push(`s${n}: ${line}`)
  })
  await win.waitForLoadState('domcontentloaded')
  const mounted = await until(win, `!!document.querySelector('[aria-label="工作模式"]')`, 30000, 250)
  if (!mounted) throw new Error(`s${n} 应用 30s 未挂载`)
  // 遥测同意弹窗：国内口径不弹，3s 内出现才点「继续」
  const consent = await until(win, `[...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '继续')`, 3000, 300)
  if (consent) {
    await win.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
    report(`s${n}: 遥测同意弹窗出现并已点「继续」`)
  }
  fs.writeFileSync(path.join(RUN, `console-session${n}.log`), logStream.join('\n'))
  return { app, win }
}

const winEval = (page, expr) => page.evaluate(expr)
const chromeBtn = label => `document.querySelector('[aria-label="窗口控制"] button[aria-label="${label}"]')`

// ================================================================
// Session 1：三键 + 拖拽区 + 知识库编辑落盘
// ================================================================
report(`# T-174 独立功能实测 ${new Date().toISOString()}`)
report(`CORE = ${CORE}`)
report(`DESKTOP_MAIN = ${DESKTOP_MAIN}`)
report('')

let s1
try {
  s1 = await launchSession(1)
  const { app, win } = s1

  // ---- 项1：三键 + nova://resize ----
  const btns = await winEval(win, `[...document.querySelectorAll('[aria-label="窗口控制"] button')].map(b => b.getAttribute('aria-label'))`)
  const hasMin = btns.includes('最小化'); const hasClose = btns.includes('关闭'); const hasMax0 = btns.includes('最大化')
  report(`项1 三键渲染: [${btns.join(', ')}] 最小化=${hasMin} 最大化=${hasMax0} 关闭=${hasClose}`)

  // nova://resize 订阅计数（与 WindowChrome 同一事件面）
  await winEval(win, `(async () => {
    window.__rsz = 0
    const cbid = window.nova.transformCallback(() => { window.__rsz++ })
    await window.nova.invoke('plugin:event|listen', { event: 'nova://resize', target: { kind: 'Any' }, handler: cbid })
  })()`)
  const w0 = await winEval(win, `window.innerWidth`)
  const maximized0 = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.isMaximized()))

  await winEval(win, `${chromeBtn('最大化')}?.click()`)
  const labelAfterMax = await until(win, `(() => { const b = document.querySelector('[aria-label="窗口控制"] button[aria-label="还原"]'); return b ? '还原' : null })()`, 10000, 250)
  const isMax1 = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.isVisible()).map(w => w.isMaximized()))
  await shot(win, '01-maximized')
  report(`项1 最大化: 按钮 label→'还原'=${JSON.stringify(labelAfterMax)} isMaximized=${JSON.stringify(isMax1)}（点击前=${JSON.stringify(maximized0.filter(Boolean).length > 0 ? '混合' : maximized0)}）`)

  // resize 拖缩放：壳 setSize → nova://resize 广播 → UI 计数
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows().find(w => w.isVisible()); w.setSize(960, 640) })
  const resized = await until(win, `window.__rsz >= 1`, 8000, 200)
  const w1 = await winEval(win, `window.innerWidth`)
  report(`项1 resize 驱动: nova://resize 收到=${!!resized}（计数=${await winEval(win, 'window.__rsz')}） innerWidth ${w0}→${w1}`)

  await winEval(win, `${chromeBtn('还原')}?.click()`)
  const labelAfterRestore = await until(win, `(() => { const b = document.querySelector('[aria-label="窗口控制"] button[aria-label="最大化"]'); return b ? '最大化' : null })()`, 10000, 250)
  const isMax2 = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.isVisible()).map(w => w.isMaximized()))
  report(`项1 还原: 按钮 label→'最大化'=${JSON.stringify(labelAfterRestore)} isMaximized=${JSON.stringify(isMax2)}`)

  await winEval(win, `${chromeBtn('最小化')}?.click()`)
  await sleep(800)
  const isMin = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => true).map(w => w.isMinimized()))
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().forEach(w => { if (w.isMinimized()) w.restore() }) })
  await sleep(800)
  const isMin2 = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.isMinimized()))
  report(`项1 最小化: isMinimized=${JSON.stringify(isMin)} → restore 后=${JSON.stringify(isMin2)}`)

  // ---- 项2：拖拽区 ----
  const drag = await winEval(win, `(() => {
    const els = [...document.querySelectorAll('[data-nova-drag-region]')]
    const vis = els.filter(e => e.offsetParent !== null)
    if (!vis.length) return { count: els.length, visible: 0 }
    const el = vis[0]
    const cs = getComputedStyle(el)
    const kid = [...el.querySelectorAll('*')].find(k => k.offsetParent !== null)
    return {
      count: els.length, visible: vis.length,
      region: cs.webkitAppRegion ?? cs.appRegion,
      childRegion: kid ? (getComputedStyle(kid).webkitAppRegion ?? getComputedStyle(kid).appRegion) : null,
      sample: el.getAttribute('class')?.slice(0, 80),
    }
  })()`)
  await shot(win, '02-drag-region-titlebar')
  report(`项2 拖拽区: data-nova-drag-region 总数=${drag.count} 可见=${drag.visible} 首个 region=${JSON.stringify(drag.region)} 子元素=${JSON.stringify(drag.childRegion)} class=${JSON.stringify(drag.sample)}`)

  // ---- 项3：知识库 ----
  const tree = await until(win, `(() => { const t = document.querySelector('[aria-label="知识库目录"]'); return !!t && t.offsetParent !== null })()`, 20000, 300)
  const items = await until(win, `(() => { const ts = [...document.querySelectorAll('[aria-label="知识库目录"] [role="treeitem"]')].map(t => t.title); return ts.length ? ts : null })()`, 20000, 300)
  report(`项3 FileTree 读真库: 目录树可见=${!!tree} 条目=${JSON.stringify(items)}`)

  await winEval(win, `(() => { const it = [...document.querySelectorAll('[aria-label="知识库目录"] [role="treeitem"]')].find(t => (t.title ?? '').includes('首页')); it?.click() })()`)
  const home1 = await until(win, `(() => { const e = document.querySelector('.ProseMirror'); return e && e.textContent.includes('起点笔记') ? true : null })()`, 15000, 300)
  const pill = await until(win, `(() => { const p = document.querySelector('.ProseMirror .wiki-pill'); return p ? p.textContent : null })()`, 8000, 300)
  report(`项3 打开首页: 正文装载=${!!home1} 双链 pill=${JSON.stringify(pill)}`)
  await shot(win, '03-home-opened')

  // 双链点击 → 打开 侧链笔记
  await win.locator('.ProseMirror .wiki-pill').first().click()
  const sideLoaded = await until(win, `(() => { const e = document.querySelector('.ProseMirror'); return e && e.textContent.includes('侧链正文 ABC') ? true : null })()`, 15000, 300)
  const activeTab = await until(win, `(() => { const t = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => t.getAttribute('aria-selected') === 'true'); return t ? (t.textContent ?? '').trim() : null })()`, 8000, 300)
  await shot(win, '04-wikilink-opened-side')
  report(`项3 双链点击打开: 侧链正文装载=${!!sideLoaded} 激活签=${JSON.stringify(activeTab)}`)

  // 编辑 → 落盘
  await win.locator('.ProseMirror').click()
  await win.keyboard.press('Control+End')
  const NEEDLE = 'T174落盘验证'
  await win.keyboard.type(NEEDLE, { delay: 30 })
  const saved = await poll(() => fs.readFileSync(path.join(vault, '侧链笔记.md'), 'utf8').includes(NEEDLE), 30000, 500)
  await sleep(1200) // 等编辑器保存态收口（debounce 后 clean），再走关窗链
  const diskAfter = fs.readFileSync(path.join(vault, '侧链笔记.md'), 'utf8')
  await shot(win, '05-edited-saved')
  report(`项3 编辑落盘: 磁盘含新文本=${!!saved}（30s 轮询）文件字节=${diskAfter.length}`)
  report(`项3 落盘内容: ${JSON.stringify(diskAfter.slice(0, 120))}`)

  // 关闭守卫链（点击关闭 → flush → 壳拦截 nova://close-requested → renderer approve → 真 close）
  const exitP = new Promise(r => { try { app.process().once('exit', c => r(c)) } catch { r('no-proc') } })
  await winEval(win, `${chromeBtn('关闭')}?.click()`)
  const exitCode = await Promise.race([exitP, sleep(20000).then(() => 'TIMEOUT')])
  report(`项1/3 关闭守卫链: 点击关闭 → 进程退出 code=${JSON.stringify(exitCode)}`)

  // ================================================================
  // Session 2：重开还原 + 设置对话框
  // ================================================================
  const s2 = await launchSession(2)
  const win2 = s2.win
  const tree2 = await until(win2, `(() => { const ts = [...document.querySelectorAll('[aria-label="知识库目录"] [role="treeitem"]')].map(t => t.title); return ts.some(t => t.includes('侧链笔记')) ? ts : null })()`, 20000, 300)
  report(`项3 重开: 库目录条目=${JSON.stringify(tree2)}`)
  // 库可能自动恢复上次的签，未恢复则点开
  const alreadyOpen = await win2.evaluate(`(() => { const e = document.querySelector('.ProseMirror'); return e && e.textContent.includes('${NEEDLE}') ? true : null })()`)
  if (!alreadyOpen) {
    await win2.evaluate(`(() => { const it = [...document.querySelectorAll('[aria-label="知识库目录"] [role="treeitem"]')].find(t => (t.title ?? '').includes('侧链笔记')); it?.click() })()`)
  }
  const restored = await until(win2, `(() => { const e = document.querySelector('.ProseMirror'); return e && e.textContent.includes('${NEEDLE}') ? true : null })()`, 15000, 300)
  await shot(win2, '06-reopen-restored')
  report(`项3 重开还原: 编辑器含上次编辑文本=${!!restored}`)

  // ---- 项4：设置对话框 ----
  await win2.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
  const settingsOpen = await until(win2, `(() => { const d = document.querySelector('[aria-label="设置分组"]'); return !!d && d.offsetParent !== null })()`, 10000, 300)
  await shot(win2, '07-settings-open')
  report(`项4 设置对话框: 打开=${!!settingsOpen}`)
  if (settingsOpen) {
    await win2.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    const closed = await until(win2, `!document.querySelector('[aria-label="设置分组"]')`, 5000, 200)
    report(`项4 设置对话框关闭: ${!!closed}`)
  }
  await win2.evaluate(`${chromeBtn('关闭')}?.click()`)
  const exit2P = new Promise(r => { try { s2.app.process().once('exit', c => r(c)) } catch { r('no-proc') } })
  const exit2 = await Promise.race([exit2P, sleep(20000).then(() => 'TIMEOUT')])
  report(`s2 关闭守卫链复验: 进程退出 code=${JSON.stringify(exit2)}`)
} catch (e) {
  report(`!! 会话内失败: ${e.message}`)
  if (s1?.win) await shot(s1.win, '90-error-session1')
}

// ---- 项6：控制台 ----
const ipcBad = consoleErrs.filter(t => /window\.nova|__TAURI|tauri/i.test(t))
const uncaught = consoleErrs.filter(t => /\[pageerror\]|Uncaught/i.test(t))
report('')
report(`项6 控制台: error/pageerror 总数=${consoleErrs.length}；IPC 相关（window.nova/__TAURI/tauri）=${ipcBad.length}；未捕获异常=${uncaught.length}`)
consoleErrs.slice(0, 10).forEach(t => report(`  console-error: ${t.slice(0, 200)}`))
flushReport()

// ================================================================
// 项5：stale-editor 回归（vite dev :1420 + 真浏览器）
// ================================================================
consoleErrs.length = 0 // session 已收口，避免混入项5/7
let viteProc = null
try {
  const { spawn } = await import('node:child_process')
  viteProc = spawn('pnpm', ['--dir', path.join(ROOT, 'app'), 'exec', 'vite'], { shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    try { const r = await fetch('http://localhost:1420/'); up = r.ok } catch {}
    if (!up) await sleep(1000)
  }
  if (!up) throw new Error('vite :1420 60s 未就绪')
  const browser = await chromium.launch()
  const page = await browser.newPage()
  const errs5 = []
  page.on('pageerror', e => errs5.push(e.message))
  await page.goto('http://localhost:1420/tests/stale-editor.html', { waitUntil: 'domcontentloaded' })
  const title = await poll(async () => {
    const t = await page.title()
    return t.startsWith('PASS') || t.startsWith('FAIL') ? t : null
  }, 180000, 1000)
  await shot(page, '08-stale-editor')
  report('')
  report(`项5 stale-editor: 标题=${JSON.stringify(title)} 页面错误=${errs5.length}`)
  errs5.slice(0, 5).forEach(t => report(`  pageerror: ${t.slice(0, 200)}`))
  await browser.close()
} catch (e) {
  report(`项5 stale-editor: 失败 ${e.message}`)
} finally {
  if (viteProc) { try { spawn('taskkill', ['/pid', String(viteProc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {} }
  await sleep(1500)
}
flushReport()
report('VITE_DONE')
