// T-149 快捷键全量校验真机探针（R1-Q9 口径）：19 项注册表逐键 + 已知三项修复断言 + 编辑器冲突扫描。
// 隔离实例：本 worktree vite dev（独立端口）+ 独立 NOVA_HOME/WEBVIEW2/userdata + 自选 CDP 端口先探测。
// 运行：node verify/archive/keysaudit-1216/keysaudit-probe.mjs；产物 = verify/run-keysaudit-1216/results.json
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'

const WT = 'C:/Users/jasper.luo/.omp/wt/te311e24dc/m'
const MAIN = 'D:/Projects/2070/nova'
const require = createRequire(MAIN + '/app/package.json')
const { _electron } = require('playwright')

const runDir = path.join(WT, 'verify', 'run-keysaudit-1216')
const userData = path.join(runDir, 'userdata')
const novaHome = path.join(runDir, 'novahome')
const vault = path.join(novaHome, 'sample-library')
const novaCore = path.join(WT, 'app', 'src-tauri', 'target', 'release', 'nova-core.exe')
const results = { meta: {}, phase1: [], phase2: [], conflicts: [] }
const note = m => console.log('NOTE ' + m)
const sleep = ms => new Promise(r => setTimeout(r, ms))
setTimeout(() => { fs.writeFileSync(path.join(runDir, 'results.json'), JSON.stringify(results, null, 2)); console.log('WATCHDOG'); process.exit(3) }, 420_000).unref()

// ---- 端口先探测：CDP 与 vite 各挑一个当前空闲端口 ----
const freePort = start => new Promise(res => {
  let p = start
  const tryNext = () => {
    const srv = net.createServer()
    srv.once('error', () => { p++; tryNext() })
    srv.listen(p, '127.0.0.1', () => srv.close(() => res(p)))
  }
  tryNext()
})
const cdpPort = await freePort(9230)
const vitePort = await freePort(1430)
results.meta = { cdpPort, vitePort, novaCore }
// 确定性：每轮全新 NOVA_HOME / userData（残留的 mode、会话恢复签会让断言踩脏状态）
for (const d of [novaHome, userData, path.join(runDir, 'userdata2'), path.join(runDir, 'wv2')]) fs.rmSync(d, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
fs.mkdirSync(novaHome, { recursive: true })

// ---- 本 worktree vite dev（渲染层 = 含本次修复的代码）----
const viteLog = fs.openSync(path.join(runDir, 'vite.log'), 'a')
// 直启 vite bin（不走 npm shell 包装：shell:true 时 kill 只杀壳，node 子进程会带着 command-lock 变孤儿）
const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(vitePort), '--strictPort'], { cwd: path.join(WT, 'app'), stdio: ['ignore', viteLog, viteLog] })
const viteUp = await new Promise(res => {
  const end = Date.now() + 60_000
  const tick = () => {
    http.get({ host: '127.0.0.1', port: vitePort, path: '/' }, r => { r.resume(); res(true) }).on('error', () => Date.now() < end ? setTimeout(tick, 500) : res(false))
  }
  tick()
})
if (!viteUp) { console.log('FATAL vite dev not up'); process.exit(2) }

const LAUNCH_ENV = {
  ...process.env,
  ELECTRON_RENDERER_URL: 'http://127.0.0.1:' + vitePort,
  NOVA_CORE_CMD: novaCore,
  NOVA_HOME: novaHome,
  WEBVIEW2_USER_DATA_FOLDER: path.join(runDir, 'wv2'),
}
const launch = async () => _electron.launch({
  args: ['--remote-debugging-port=' + cdpPort, '--user-data-dir=' + userData, path.join(MAIN, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(MAIN, 'desktop'),
  executablePath: path.join(MAIN, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: LAUNCH_ENV,
})
const cdpProbe = (port = cdpPort) => new Promise(res => {
  http.get({ host: '127.0.0.1', port, path: '/json/version' }, r => { r.resume(); res(r.statusCode === 200) }).on('error', () => res(false))
})

const record = (phase, id, pass, detail) => { results[phase].push({ id, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} [${phase}] ${id} ${detail ?? ''}`) }

// ---- Phase 1：默认键位全量 ----
{
  const app = await launch()
  let page
  try {
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {})
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 })
    results.meta.cdp = await cdpProbe()
    await sleep(3000)
    const consent = await page.locator('button:has-text("继续")').count()
    if (consent) await page.locator('button:has-text("继续")').first().click({ timeout: 8000 }).catch(() => {})
    await sleep(1500)
    const sampleBtn = await page.getByText('没有笔记？载入示例库先逛逛').count()
    if (sampleBtn) await page.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 20000 }).catch(() => {})
    await page.waitForSelector('[data-row]', { timeout: 30000 }).catch(() => {})
    await sleep(3500)
    const diag = await page.evaluate(() => ({
      rows: document.querySelectorAll('[data-row]').length,
      paths: [...document.querySelectorAll('[data-row]')].slice(0, 6).map(el => el.getAttribute('data-path')),
      body: document.body.innerText.slice(0, 400),
    })).catch(e => ({ err: String(e) }))
    console.log('DIAG1 ' + JSON.stringify(diag))
    results.meta.boot1 = diag
    if (!diag.rows) await page.screenshot({ path: path.join(runDir, 'boot1.png') }).catch(() => {})
    // ---- 示例库落位后再预置两篇靶子笔记（先写会被示例库整目录复制冲掉；sync 会索引进树）----
    fs.writeFileSync(path.join(vault, '快捷键靶.md'), '# 快捷键靶\n\n_alpha bravo charlie_\n\n第二段正文。\n')
    fs.writeFileSync(path.join(vault, '第二篇.md'), '# 第二篇\n\n内容乙。\n')
    await page.waitForSelector('[data-row][data-path="快捷键靶.md"]', { timeout: 30000 })
    await sleep(1200)

    const palette = page.locator('[aria-label="命令面板"]')
    const paletteInput = palette.locator('input').first()
    const statusBarMode = () => page.locator('footer span, [class*="status"] span').filter({ hasText: /^(日志流|知识库)$/ }).first().textContent().catch(() => null)
    const toastWait = async (re, ms = 6000) => {
      const t = page.locator('[role="status"].fixed')
      const end = Date.now() + ms
      while (Date.now() < end) {
        if ((await t.count()) && re.test((await t.first().textContent().catch(() => '')) ?? '')) return (await t.first().textContent()) ?? ''
        await sleep(150)
      }
      return null
    }
    const focused = () => page.locator('.nova-focus').count().then(c => c > 0)
    const tabs = () => page.locator('[role="tab"]').count()
    const activeTab = () => page.locator('[role="tab"][aria-selected="true"]').first().getAttribute('title').catch(() => null)
    const col1Visible = () => page.locator('[data-row]').first().isVisible().catch(() => false)
    const openNote = async name => {
      const row = page.locator(`[data-row][data-path="${name}"] [role="treeitem"]`).first()
      await row.click({ timeout: 8000 })
      await sleep(1200)
    }

    // 编辑器就位（后续多数检查需要一篇打开的笔记）
    await openNote('快捷键靶.md')
    // T-77「三分钟上手」清单卡浮在编辑器上方：跳过，防拦后续点击
    await page.getByRole('button', { name: '跳过' }).click({ timeout: 4000 }).catch(() => {})
    await sleep(600)
    const baseTabs = await tabs()

    // col1（Ctrl+B）
    await page.keyboard.press('Control+KeyB'); await sleep(700)
    const colHidden = !(await col1Visible())
    await page.keyboard.press('Control+KeyB'); await sleep(700)
    record('phase1', 'col1 Ctrl+B', colHidden && (await col1Visible()), `收起=${colHidden} 复原=${await col1Visible()}`)

    // global-search（Ctrl+Shift+F）
    await page.keyboard.press('Control+Shift+KeyF'); await sleep(800)
    const gs = await palette.isVisible()
    await page.keyboard.press('Escape'); await sleep(500)
    record('phase1', 'global-search Ctrl+Shift+F', gs, '命令面板可见=' + gs)

    // search-modal（Ctrl+K）
    await page.keyboard.press('Control+KeyK'); await sleep(800)
    const km = await palette.isVisible()
    await page.keyboard.press('Escape'); await sleep(500)
    record('phase1', 'search-modal Ctrl+K', km, '命令面板可见=' + km)

    // command-mode（Ctrl+Shift+P：只看命令，输入以 > 起头）
    await page.keyboard.press('Control+Shift+KeyP'); await sleep(800)
    const cm = await palette.isVisible()
    const cmPrefix = cm ? ((await paletteInput.inputValue().catch(() => '')) ?? '').startsWith('>') : false
    await page.keyboard.press('Escape'); await sleep(500)
    record('phase1', 'command-mode Ctrl+Shift+P', cm && cmPrefix, `面板=${cm} 只看命令前缀=${cmPrefix}`)

    // quick-open（Ctrl+O：T-148 口径同开面板）
    await page.keyboard.press('Control+KeyO'); await sleep(800)
    const qo = await palette.isVisible()
    await page.keyboard.press('Escape'); await sleep(500)
    record('phase1', 'quick-open Ctrl+O', qo, '命令面板可见=' + qo)

    // doc-find（Ctrl+F）
    await page.keyboard.press('Control+KeyF'); await sleep(700)
    const df = await page.locator('[aria-label="文内查找"]').isVisible().catch(() => false)
    await page.keyboard.press('Escape'); await sleep(400)
    record('phase1', 'doc-find Ctrl+F', df, '文内查找条=' + df)

    // graph（Ctrl+G）→ 顺势用 Ctrl+W 关掉工具标签（close-tab 双证据）
    await page.keyboard.press('Control+KeyG'); await sleep(1500)
    const graphTab = page.locator('[role="tab"][title="全局图谱"]')
    const gOpen = await graphTab.count()
    await page.keyboard.press('Control+KeyW'); await sleep(900)
    const gClosed = (await graphTab.count()) === 0 && (await tabs()) === baseTabs
    record('phase1', 'graph Ctrl+G', gOpen > 0, '全局图谱标签打开=' + (gOpen > 0))
    record('phase1', 'close-tab Ctrl+W', gClosed, 'Ctrl+W 关掉全局图谱且回到基线签数=' + gClosed)

    // ai-panel（Ctrl+J：知识库模式 = AI 坞开合）
    await page.keyboard.press('Control+KeyJ'); await sleep(900)
    const aiOpen = await page.locator('aside[aria-label="AI 坞"]').first().isVisible().catch(() => false)
    await page.keyboard.press('Control+KeyJ'); await sleep(700)
    const aiClosed = !(await page.locator('aside[aria-label="AI 坞"]').first().isVisible().catch(() => false))
    record('phase1', 'ai-panel Ctrl+J', aiOpen && aiClosed, `坞开=${aiOpen} 再按收=${aiClosed}`)

    // mode（Ctrl+\：知识库 ↔ 日志流，状态栏文案为证）
    const modeBefore = await statusBarMode()
    await page.keyboard.press('Control+Backslash'); await sleep(900)
    const modeMid = await statusBarMode()
    await page.keyboard.press('Control+Backslash'); await sleep(900)
    const modeAfter = await statusBarMode()
    const modeOk = modeBefore !== modeMid && modeBefore === modeAfter && !!modeMid
    record('phase1', 'mode Ctrl+\\', modeOk, `状态栏 ${modeBefore}→${modeMid}→${modeAfter}`)

    // save（Ctrl+S：编辑器输入后落盘，读库内文件为证）
    await page.locator('.ProseMirror').first().click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' 落盘哨兵X', { delay: 30 })
    await page.keyboard.press('Control+KeyS')
    const saved = await (async () => {
      const end = Date.now() + 6000
      while (Date.now() < end) {
        try { if (fs.readFileSync(path.join(vault, '快捷键靶.md'), 'utf8').includes('落盘哨兵X')) return true } catch {}
        await sleep(200)
      }
      return false
    })()
    record('phase1', 'save Ctrl+S', saved, '文件落盘含哨兵=' + saved)

    // focus（Ctrl+Shift+Enter）+ Esc 链退出 + 专注下 Ctrl+D 反馈（fix3）
    await page.keyboard.press('Control+Shift+Enter'); await sleep(700)
    const fOn = await focused()
    const tabsInFocus = await tabs()
    await page.keyboard.press('Control+KeyD'); await sleep(500)
    const dToast = await toastWait(/专注模式下不可删除/, 4000)
    const stillOpen = (await tabs()) === tabsInFocus
    await page.keyboard.press('Escape'); await sleep(700)
    const fOffByEsc = !(await focused())
    record('phase1', 'focus Ctrl+Shift+Enter', fOn, '进入专注=' + fOn)
    record('phase1', 'delete-note 专注下反馈(fix3)', !!dToast && fOn, `toast="${dToast}"`)
    record('phase1', 'escape 退专注', fOffByEsc, 'Esc 链退出专注=' + fOffByEsc)

    // new-todo（Ctrl+Shift+T）：milkdown 渲染 bullet_list li（DOM 无字面 '- [ ]'），按 li 数增量为证
    await page.locator('.ProseMirror').first().click()
    const liBefore = await page.locator('.ProseMirror li').count()
    await page.keyboard.press('Control+Shift+KeyT'); await sleep(900)
    const liAfter = await page.locator('.ProseMirror li').count()
    record('phase1', 'new-todo Ctrl+Shift+T', liAfter === liBefore + 1, `li 数 ${liBefore}→${liAfter}`)

    // quick-new（Ctrl+N）
    const beforeN = await tabs()
    await page.keyboard.press('Control+KeyN'); await sleep(1200)
    record('phase1', 'quick-new Ctrl+N', (await tabs()) === beforeN + 1, `签数 ${beforeN}→${await tabs()}`)

    // new-sub（Ctrl+Shift+N）
    await openNote('快捷键靶.md')
    const beforeSub = await tabs()
    await page.keyboard.press('Control+Shift+KeyN'); await sleep(1200)
    record('phase1', 'new-sub Ctrl+Shift+N', (await tabs()) === beforeSub + 1, `签数 ${beforeSub}→${await tabs()}`)

    // new-journal（Ctrl+Shift+J：今日 2026-12-16）
    await page.keyboard.press('Control+Shift+KeyJ'); await sleep(1500)
    const journalTitle = await activeTab()
    record('phase1', 'new-journal Ctrl+Shift+J', /2026-12-16/.test(journalTitle ?? ''), '活动签=' + journalTitle)

    // reveal-file（Ctrl+Shift+R：树行高亮 2s 窗口）
    await openNote('快捷键靶.md')
    await page.keyboard.press('Control+Shift+KeyR'); await sleep(400)
    const revealRow = page.locator('[data-row][data-path="快捷键靶.md"].bg-accent-soft, [data-row][data-path="快捷键靶.md"] .bg-accent-soft')
    const revealed = (await revealRow.count()) > 0
    record('phase1', 'reveal-file Ctrl+Shift+R', revealed, '树行闪烁高亮=' + revealed)

    // 固定键：Ctrl+Alt+←（历史回退）。T-128② 后每签 history 恒单项（openPath 未开即新签，
    // 全仓无 history 推入点）→ go(±1) 永远越界 no-op：实按确认不崩、不换签，死绑定入清单
    await openNote('第二篇.md')
    const afterSecond = await activeTab()
    await page.keyboard.press('Control+Alt+ArrowLeft'); await sleep(900)
    const backTitle = await activeTab()
    record('phase1', 'history Ctrl+Alt+←（预期 no-op：死绑定）', backTitle === afterSecond, `按后仍=${backTitle}（注册表恒单项 history，go 永不触发）`)
    await openNote('第二篇.md')
    const cycFrom = await activeTab()
    await page.keyboard.press('Control+Tab'); await sleep(700)
    const cycTo = await activeTab()
    const cycChanged = cycTo !== cycFrom
    await page.keyboard.press('Control+PageDown'); await sleep(700)
    const pagedTo = await activeTab()
    record('phase1', 'cycle Ctrl+Tab', cycChanged, `${cycFrom}→${cycTo}`)
    record('phase1', 'cycle Ctrl+PageDown', pagedTo !== cycTo, `${cycTo}→${pagedTo}`)

    // settings（Ctrl+,）
    await page.keyboard.press('Control+Comma'); await sleep(900)
    const setOn = await page.locator('nav[aria-label="设置分组"]').isVisible().catch(() => false)
    await page.keyboard.press('Escape'); await sleep(500)
    record('phase1', 'settings Ctrl+,', setOn, '设置分组导航可见=' + setOn)

    // 编辑器冲突扫描：选中文本 Ctrl+B —— 粗体与 col1 是否同发（新冲突只列不改）
    if (!(await col1Visible())) { await page.keyboard.press('Control+KeyB'); await sleep(500) }
    const para = page.locator('.ProseMirror p').first()
    await para.click()
    const strongBefore = await page.locator('.ProseMirror strong').count()
    await page.keyboard.press('Home'); await sleep(200)
    await page.keyboard.press('Shift+End'); await sleep(200)
    await page.keyboard.press('Control+KeyB'); await sleep(800)
    const strongAfter = await page.locator('.ProseMirror strong').count()
    const col1AfterBold = await col1Visible()
    results.conflicts.push({
      id: 'Ctrl+B 编辑器内', editorBoldApplied: strongAfter > strongBefore, col1FiredToo: !col1AfterBold,
      verdict: strongAfter > strongBefore && !col1AfterBold ? '冲突：粗体生效且 col1 被收起（一键两发）' : strongAfter > strongBefore ? '仅粗体（编辑器拦截了全局，无冲突）' : '粗体未见效，需人工复核',
    })
    console.log('CONFLICT ' + JSON.stringify(results.conflicts[0]))
    if (!(await col1Visible())) { await page.keyboard.press('Control+KeyB'); await sleep(500) }

    // delete-note 正常态（fix3 对照组）：Ctrl+D 直接删（按删除方式=trash），签关 + 树行消失 + 落 .trash
    await openNote('第二篇.md')
    await page.keyboard.press('Control+KeyD'); await sleep(1500)
    const goneFromTree = (await page.locator('[data-row][data-path="第二篇.md"]').count()) === 0
    const trashed = fs.existsSync(path.join(vault, '.trash', '第二篇.md'))
    record('phase1', 'delete-note Ctrl+D 正常态', goneFromTree && trashed, `树行消失=${goneFromTree} 入.trash=${trashed}`)
  } catch (e) {
    console.log('ERR phase1 ' + ((e && e.message) || e))
    await page?.screenshot?.({ path: path.join(runDir, 'phase1-debug.png') }).catch(() => {})
  } finally {
    await Promise.race([app.close(), sleep(8000)])
  }
  await sleep(2500)
}

// ---- Phase 2：改绑生效路径（fix1 单通道证明）——focus 改绑 Ctrl+Y（全新 userData/CDP 口避免上实例锁）----
fs.writeFileSync(path.join(novaHome, 'settings.json'), JSON.stringify({
  ...(fs.existsSync(path.join(novaHome, 'settings.json')) ? JSON.parse(fs.readFileSync(path.join(novaHome, 'settings.json'), 'utf8')) : {}),
  shortcuts: { focus: 'Ctrl+Y' },
}))
{
  const cdpPort2 = await freePort(9250)
  const userData2 = path.join(runDir, 'userdata2')
  fs.mkdirSync(userData2, { recursive: true })
  const app = await _electron.launch({
    args: ['--remote-debugging-port=' + cdpPort2, '--user-data-dir=' + userData2, path.join(MAIN, 'desktop', 'out', 'main', 'index.js')],
    cwd: path.join(MAIN, 'desktop'),
    executablePath: path.join(MAIN, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
    env: LAUNCH_ENV,
  })
  results.meta.cdpPort2 = cdpPort2
  let page
  try {
    page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 })
    results.meta.cdp2 = await cdpProbe(cdpPort2)
    await sleep(4000)
    await page.locator('button:has-text("继续")').first().click({ timeout: 6000 }).catch(() => {})
    await sleep(1500)
    await page.waitForSelector('[data-row]', { timeout: 30000 }).catch(() => {})
    await sleep(2500)
    await page.locator('[data-row][data-path="快捷键靶.md"] [role="treeitem"]').first().click().catch(() => {})
    await sleep(1500)
    const focused = () => page.locator('.nova-focus').count().then(c => c > 0)
    // 旧键已死（单通道）：Ctrl+Shift+Enter 不再进专注
    await page.keyboard.press('Control+Shift+Enter'); await sleep(900)
    const oldDead = !(await focused())
    // 新键生效
    await page.keyboard.press('Control+KeyY'); await sleep(900)
    const newY = await focused()
    await page.keyboard.press('Escape'); await sleep(600)
    record('phase2', 'fix1 旧键 Ctrl+Shift+Enter 已死', oldDead, '改绑后旧键不触发=' + oldDead)
    record('phase2', 'fix1 新键 Ctrl+Y 生效', newY, '改绑键进专注=' + newY)
    // 设置页展示改绑键
    await page.keyboard.press('Control+Comma'); await sleep(900)
    const grp = page.locator('nav[aria-label="设置分组"] button:has-text("快捷键")')
    if (await grp.count()) await grp.first().click()
    await sleep(800)
    const row = page.locator('text=专注模式').first()
    const rowBox = row && (await row.isVisible().catch(() => false)) ? await row.boundingBox() : null
    let showsBinding = null
    if (rowBox) {
      const near = page.locator('text=Ctrl+Y').first()
      const nearBox = (await near.count()) ? await near.boundingBox() : null
      showsBinding = !!nearBox && Math.abs((nearBox?.y ?? 9e9) - rowBox.y) < 80
    }
    await page.keyboard.press('Escape'); await sleep(400)
    record('phase2', '设置页改绑生效路径', !!showsBinding, '快捷键行显示 Ctrl+Y=' + showsBinding)
  } catch (e) {
    console.log('ERR phase2 ' + ((e && e.message) || e))
    await page?.screenshot?.({ path: path.join(runDir, 'phase2-debug.png') }).catch(() => {})
  } finally {
    await Promise.race([app.close(), sleep(8000)])
  }
}

fs.writeFileSync(path.join(runDir, 'results.json'), JSON.stringify(results, null, 2))
const fails = [...results.phase1, ...results.phase2].filter(r => !r.pass)
console.log('SUMMARY pass=' + (results.phase1.length + results.phase2.length - fails.length) + '/' + (results.phase1.length + results.phase2.length) + ' conflicts=' + results.conflicts.length)
vite.kill()
process.exit(0)
