// UIUX 九面审查第二轮：补 面3(定时任务=Automation)/面7(DocPanel 属性+PropsBar 开关+校验红字)/
// 面8(子任务折叠态探针/到期红标/拖拽排序/第4列滚动)/面9(时间滑杆等待+Esc 双责探针)。
// 复用 run-uiux2-1212 的 home/userdata（示例库与数据已在）。运行：node verify/run-uiux2-1212/uiux2-round2.mjs
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
const require = createRequire('D:/Projects/2070/nova/app/package.json')
const { _electron } = require('playwright')

const repo = 'D:/Projects/2070/nova'
const desktop = path.join(repo, 'desktop')
const OUT = path.join(repo, '.screenshots')
const runDir = path.join(repo, 'verify', 'run-uiux2-1212')
const userData = path.join(runDir, 'userdata')
const novaHome = path.join(runDir, 'novahome')
const vault = path.join(novaHome, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const measures = { faces: {}, notes: [] }
const note = (msg) => { measures.notes.push(msg); console.log('NOTE ' + msg) }

const electronApp = await _electron.launch({
  args: ['--user-data-dir=' + userData, path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
  env: { ...process.env, ELECTRON_RENDERER_URL: 'http://localhost:1420', NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', NOVA_HOME: novaHome },
})
const page = await electronApp.firstWindow()
await electronApp.evaluate(({ BrowserWindow }) => {
  BrowserWindow.getAllWindows()[0].setBounds({ x: 40, y: 20, width: 1600, height: 900 })
})
await page.waitForLoadState('domcontentloaded')
await sleep(3000)
setTimeout(() => {
  fs.writeFileSync(path.join(runDir, 'measures-r2.json'), JSON.stringify(measures, null, 2))
  console.log('WATCHDOG fired; measures-r2 written')
  process.exit(3)
}, 420_000).unref()

const rail = () => page.locator('nav[aria-label="工作模式"]')
const railBtn = (label) => rail().locator(`button[aria-label^="${label}"]`).first()
const shot = async (name, opts) => { try { await page.screenshot({ path: path.join(OUT, `uiux2-${name}.png`), ...opts }) } catch (e) { note(`截图失败 ${name}: ${e.message}`) } }
const box = async (loc) => (await loc.count()) && (await loc.first().isVisible().catch(() => false)) ? await loc.first().boundingBox() : null

// 启动直达：库已开（持久化），等树就绪
await page.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)

// ============ 面 3：T-28/T-58 Automation（定时任务模式） ============
try {
  await railBtn('定时任务').click()
  await sleep(1500)
  const view = page.locator('[aria-label="自动化视图"]')
  const viewPresent = await view.count()
  measures.faces.t28r2 = { viewPresent }
  await shot('28-timers-view')
  if (!viewPresent) throw new Error('定时任务模式无自动化视图')
  await view.getByRole('button', { name: '新建工作流' }).click()
  await page.locator('[aria-label="新建工作流"]').waitFor({ state: 'visible', timeout: 5000 })
  // 定时触发参数行
  await page.locator('[aria-label="触发方式"]').selectOption('schedule')
  await sleep(300)
  await shot('28-form-schedule')
  // webhook 工作流落库
  await page.locator('[aria-label="触发方式"]').selectOption('webhook')
  await page.locator('[aria-label="工作流名称"]').fill('评审流')
  await sleep(200)
  await shot('28-form-webhook')
  await view.getByRole('button', { name: '保存工作流' }).click()
  await sleep(1500)
  const copyBtn = view.getByRole('button', { name: '复制 Webhook 调用' })
  measures.faces.t28r2.copyBtnVisible = await copyBtn.isVisible().catch(() => false)
  if (measures.faces.t28r2.copyBtnVisible) {
    measures.faces.t28r2.hookUrl = await copyBtn.getAttribute('title')
    await copyBtn.click()
    await sleep(400)
    await shot('28-webhook-row')
  }
  // 手动运行 → 失败历史 + 节点日志（loopback AI 不可达 → ai_analysis 节点失败）
  await view.getByRole('button', { name: '运行', exact: true }).first().click()
  await sleep(3500)
  const hist = view.locator('[aria-label="执行历史"]')
  await hist.getByText('评审流').first().click()
  await sleep(1500)
  measures.faces.t28r2.historyRows = await hist.locator('li').count()
  await shot('28-history')
  // webhook 真触发 → 触发历史 + 重放
  const curl = await electronApp.evaluate(({ clipboard }) => clipboard.readText()).catch(() => '')
  const m = /x-nova-token: ([^']+)/.exec(curl)
  if (m && measures.faces.t28r2.hookUrl) {
    const u = new URL(measures.faces.t28r2.hookUrl)
    const body = JSON.stringify({ hello: 'nova' })
    measures.faces.t28r2.webhookPostStatus = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { 'x-nova-token': m[1], 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
      req.on('error', () => resolve(0))
      req.end(body)
    })
    await sleep(2500)
    const events = view.locator('[aria-label="触发历史"]')
    measures.faces.t28r2.eventRows = await events.locator('li').count()
    await shot('28-events')
    const replay = events.getByRole('button', { name: '重放' }).first()
    if (await replay.count()) { await replay.click(); await sleep(1500) }
    await shot('28-events-after-replay')
  } else note('剪贴板无 curl / 无 hookUrl，跳过 webhook 触发')
} catch (e) { note('面3r2 异常: ' + e.message) }

// ============ 面 7：T-64 PropsBar 开关 + DocPanel 属性 + 校验红字 ============
try {
  // 开「在文档顶部显示属性」
  await railBtn('设置').click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  const toggle = dialog.getByText('在文档顶部显示属性').first()
  if (await toggle.count()) {
    await toggle.click()
    await sleep(400)
    measures.faces.t64r2 = { toggleFound: true, toggled: (await toggle.getAttribute('aria-checked') ?? '') || 'clicked' }
  } else {
    note('设置里未找到「在文档顶部显示属性」')
    measures.faces.t64r2 = { toggleFound: false }
  }
  await page.keyboard.press('Escape')
  await sleep(600)
  // 打开属性靶（frontmatter 已带 tags/date/status）
  await page.locator('[data-row][data-path="属性靶.md"] [role="treeitem"]').first().click()
  await sleep(2500)
  const propsBar = page.locator('[aria-label="文档属性"]')
  measures.faces.t64r2.propsBarBox = await box(propsBar)
  measures.faces.t64r2.propsBarText = (await propsBar.textContent().catch(() => '')) ?? ''
  await shot('64-propsbar-on')
  // DocPanel 属性面板：右栏切「属性」
  await page.locator('button[aria-label="属性"][title="属性"], button[aria-label="属性"]').first().click()
  await sleep(1200)
  const addBtn = page.getByRole('button', { name: '＋ 添加属性' }).first()
  if (await addBtn.count()) {
    await addBtn.click()
    await sleep(300)
    await page.locator('[aria-label="属性 1 名称"]').last().fill('date')
    await sleep(300)
    measures.faces.t64r2.datePicker = (await page.locator('[aria-label="属性 1 值"]').last().getAttribute('type')) === 'date'
    await shot('64-props-date-picker')
    // status 候选 datalist
    await page.locator('[aria-label="属性 1 名称"]').last().fill('status')
    await sleep(300)
    measures.faces.t64r2.statusList = await page.locator('datalist option').count()
    await shot('64-props-status-list')
    // 校验红字：文件只读 → 应用失败
    const target = path.join(vault, '属性靶.md')
    fs.chmodSync(target, 0o444)
    await page.getByRole('button', { name: '应用', exact: true }).last().click()
    await sleep(1500)
    measures.faces.t64r2.errorMsg = await page.locator('[role="status"]', { hasText: '没有写入' }).last().textContent().catch(() => null)
    await shot('64-props-error')
    fs.chmodSync(target, 0o644)
  } else note('DocPanel 属性面板仍不可达')
} catch (e) { note('面7r2 异常: ' + e.message) }

// ============ 面 8：T-57 子任务折叠探针 / 到期红标 / 拖拽 / 第4列 ============
try {
  await railBtn('项目').click()
  await sleep(1200)
  const detail = page.locator('[aria-label="项目详情"]')
  if (!(await detail.count())) {
    await page.locator('button', { hasText: '评审项目' }).first().click().catch(() => {})
    await sleep(1500)
  }
  const tabs = page.locator('[role="tablist"][aria-label="项目分区"] [role="tab"]')
  const kanbanTab = tabs.filter({ hasText: '看板' }).first()
  await kanbanTab.click()
  await sleep(800)
  const kanban = page.locator('[aria-label="看板"]')
  // 折叠态探针：读 aria-label 真值 → 点 → 再读
  measures.faces.t57r2.foldProbe = await page.evaluate(() => {
    const kanban = document.querySelector('[aria-label="看板"]')
    if (!kanban) return 'no-kanban'
    const cards = [...kanban.querySelectorAll('.group')]
    const parent = cards.find((c) => c.textContent.includes('整理资料'))
    if (!parent) return 'no-parent-card'
    const btn = [...parent.querySelectorAll('button')].find((b) => /子任务 整理资料/.test(b.getAttribute('aria-label') ?? ''))
    return { label: btn?.getAttribute('aria-label') ?? null, text: btn?.textContent ?? null, childVisible: parent.parentElement?.textContent?.includes('收集参考文献') ?? false }
  })
  const foldBtn = kanban.locator('button[aria-label*="子任务 整理资料"]').first()
  if (await foldBtn.count()) {
    await foldBtn.click()
    await sleep(500)
    measures.faces.t57r2.afterFoldClick = await page.evaluate(() => {
      const kanban = document.querySelector('[aria-label="看板"]')
      const cards = [...kanban.querySelectorAll('.group')]
      const parent = cards.find((c) => c.textContent.includes('整理资料'))
      const btn = [...parent.querySelectorAll('button')].find((b) => /子任务 整理资料/.test(b.getAttribute('aria-label') ?? ''))
      return { label: btn?.getAttribute('aria-label') ?? null, childVisible: parent.parentElement?.textContent?.includes('收集参考文献') ?? false }
    })
    await shot('57-fold-toggled')
    await foldBtn.click()
    await sleep(400)
  }
  // 第4列（已取消）滚动可达性
  measures.faces.t57r2.cancelledVisibleBeforeScroll = await kanban.getByText('拖任务到这里').count()
  await kanban.locator('[data-status="cancelled"]').scrollIntoViewIfNeeded().catch(() => {})
  await sleep(400)
  measures.faces.t57r2.cancelledAfterScroll = await box(kanban.locator('[data-status="cancelled"]'))
  await shot('57-cancelled-col')
  // 到期红标（UI 无到期入口 → IPC 建，视为发现）
  const seed = await page.evaluate(async () => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const root = await invoke('vault_root').catch(() => null)
      const list = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
      const proj = list.find((t) => t.title === '整理资料')
      if (!proj) return 'no-parent'
      await invoke('task_create', { root, projectId: proj.project_id, title: '过期检查任务', notes: '', priority: 'medium', dueDate: '2026-12-01', parentId: '' })
      return 'ok'
    } catch (e) { return 'err:' + (e?.message ?? e) }
  })
  measures.faces.t57r2.overdueSeed = seed
  if (seed === 'ok') {
    await tabs.filter({ hasText: '清单' }).first().click()
    await sleep(1000)
    await shot('57-overdue-list')
    await kanbanTab.click()
    await sleep(1000)
    await shot('57-overdue-kanban')
  }
  // 同列拖拽排序（合成 DnD：整理资料 → 写周报 之前）
  measures.faces.t57r2.drag = await page.evaluate(async () => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const root = await invoke('vault_root').catch(() => null)
      const listTasks = async () => {
        const t = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
        return t.filter((x) => x.project_id).sort((a, b) => (a.sort_key ?? 0) - (b.sort_key ?? 0)).map((x) => x.title)
      }
      const before = await listTasks()
      const cards = [...document.querySelectorAll('[aria-label="看板"] .group[draggable="true"]')]
      const a = cards.find((c) => c.textContent.includes('整理资料') && !c.textContent.includes('收集参考文献'))
      const b = cards.find((c) => c.textContent.includes('写周报'))
      if (!a || !b) return 'cards-missing:' + before.join(',')
      const dt = new DataTransfer()
      a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      await new Promise((r) => setTimeout(r, 1500))
      const after = await listTasks()
      return { before, after, movedBeforeTarget: after.indexOf('整理资料') < after.indexOf('写周报') && before.indexOf('整理资料') > before.indexOf('写周报') }
    } catch (e) { return 'err:' + (e?.message ?? e) }
  })
  await sleep(600)
  await shot('57-drag-result')
} catch (e) { note('面8r2 异常: ' + e.message) }

// ============ 面 9：T-63 时间滑杆 + Esc 双责探针 ============
try {
  await railBtn('全局图谱').click()
  await sleep(1200)
  const gview = page.locator('[aria-label="知识图谱"]')
  const slider = gview.locator('[aria-label="时间轴生长"]')
  await slider.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
  measures.faces.t63r2 = { sliderVisible: await slider.isVisible().catch(() => false) }
  if (measures.faces.t63r2.sliderVisible) {
    const min = Number(await slider.getAttribute('min'))
    const max = Number(await slider.getAttribute('max'))
    measures.faces.t63r2.slider = { min, max }
    await slider.fill(String(Math.round((min + max) / 2)))
    await sleep(1800)
    await shot('63-growth-mid')
    const stats = await gview.locator('header span.tabular-nums').first().textContent().catch(() => '')
    measures.faces.t63r2.statsAtMid = stats
    await slider.fill(String(max))
    await sleep(1200)
  } else note('T-63 时间滑杆 15s 内未出现')
  // Esc 双责：开「筛选」菜单 → Esc → 菜单关了吗？视图也退了吗？
  const dirBtn = gview.locator('header').getByRole('button', { name: /^筛选/ }).first()
  if (await dirBtn.count()) {
    await dirBtn.click()
    await sleep(400)
    const menu = page.locator('[aria-label="其余目录筛选"]')
    const menuOpen = await menu.isVisible().catch(() => false)
    await page.keyboard.press('Escape')
    await sleep(600)
    const menuAfter = await menu.isVisible().catch(() => false)
    const graphAfter = await gview.isVisible().catch(() => false)
    measures.faces.t63r2.escProbe = { menuOpen, menuAfter, graphAfter }
    await shot('63-after-esc')
  }
} catch (e) { note('面9r2 异常: ' + e.message) }

fs.writeFileSync(path.join(runDir, 'measures-r2.json'), JSON.stringify(measures, null, 2))
console.log('DONE r2 measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
