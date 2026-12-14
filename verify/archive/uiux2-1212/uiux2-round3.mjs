// UIUX 审查第三轮（收尾）：面3 webhook 工作流保存→复制→真触发→重放；面8 子任务折叠/到期红标/
// 拖拽/已取消列；面7 PropsBar 开关后投影。复用 run-uiux2-1212 home。运行：node verify/run-uiux2-1212/uiux2-round3.mjs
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
  fs.writeFileSync(path.join(runDir, 'measures-r3.json'), JSON.stringify(measures, null, 2))
  console.log('WATCHDOG fired; measures-r3 written')
  process.exit(3)
}, 420_000).unref()

const rail = () => page.locator('nav[aria-label="工作模式"]')
const railBtn = (label) => rail().locator(`button[aria-label^="${label}"]`).first()
const shot = async (name, opts) => { try { await page.screenshot({ path: path.join(OUT, `uiux2-${name}.png`), ...opts }) } catch (e) { note(`截图失败 ${name}: ${e.message}`) } }
const box = async (loc) => (await loc.count()) && (await loc.first().isVisible().catch(() => false)) ? await loc.first().boundingBox() : null

await page.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)

// ============ 面 3：webhook 工作流全链路 ============
try {
  await railBtn('定时任务').click()
  await sleep(1500)
  const view = page.locator('[aria-label="自动化视图"]')
  await view.getByRole('button', { name: '新建工作流' }).click()
  await page.locator('[aria-label="新建工作流"]').waitFor({ state: 'visible', timeout: 5000 })
  await page.locator('[aria-label="触发方式"]').selectOption('webhook')
  await page.locator('[aria-label="工作流名称"]').fill('评审流')
  await page.locator('[aria-label="节点参数-1-prompt"]').fill('总结这次触发的要点')
  await page.locator('[aria-label="节点参数-2-title"]').fill('评审跟进')
  await sleep(200)
  await view.getByRole('button', { name: '保存工作流' }).click()
  await sleep(1800)
  const row = view.locator('li', { hasText: '评审流' }).first()
  measures.faces.t28r3 = { rowVisible: await row.isVisible().catch(() => false) }
  const copyBtn = view.getByRole('button', { name: '复制 Webhook 调用' })
  measures.faces.t28r3.copyBtnVisible = await copyBtn.isVisible().catch(() => false)
  if (measures.faces.t28r3.copyBtnVisible) {
    measures.faces.t28r3.hookUrl = await copyBtn.getAttribute('title')
    await copyBtn.click()
    await sleep(400)
    await shot('28-webhook-row-saved')
  }
  // 真触发
  const curl = await electronApp.evaluate(({ clipboard }) => clipboard.readText()).catch(() => '')
  const m = /x-nova-token: ([^']+)/.exec(curl)
  if (m && measures.faces.t28r3.hookUrl) {
    const u = new URL(measures.faces.t28r3.hookUrl)
    const body = JSON.stringify({ hello: 'nova' })
    measures.faces.t28r3.postStatus = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { 'x-nova-token': m[1], 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
      req.on('error', () => resolve(0))
      req.end(body)
    })
    await sleep(3000)
    const events = view.locator('[aria-label="触发历史"]')
    measures.faces.t28r3.webhookEventRow = await events.locator('li', { hasText: 'Webhook' }).count()
    const runs = view.locator('[aria-label="执行历史"]')
    measures.faces.t28r3.runRows = await runs.locator('li').count()
    await runs.getByText('评审流').first().click().catch(() => {})
    await sleep(1500)
    await shot('28-history-webhook-run')
  } else note('剪贴板无 curl，跳过真触发')
} catch (e) { note('面3r3 异常: ' + e.message) }

// ============ 面 8：子任务折叠 / 已取消列 / 到期红标 / 拖拽 ============
try {
  await railBtn('项目').click()
  await sleep(1200)
  const rowSel = page.locator('li, [data-row], div.cursor-pointer').filter({ hasText: '评审项目' }).first()
  await rowSel.click({ timeout: 8000 })
  await sleep(1800)
  const tabs = page.locator('[role="tablist"][aria-label="项目分区"] [role="tab"]')
  const kanbanTab = tabs.filter({ hasText: '看板' }).first()
  await kanbanTab.click({ timeout: 8000 })
  await sleep(800)
  const kanban = page.locator('[aria-label="看板"]')
  // 折叠探针
  measures.faces.t57r3.foldBefore = await page.evaluate(() => {
    const kb = document.querySelector('[aria-label="看板"]')
    if (!kb) return 'no-kanban'
    const parent = [...kb.querySelectorAll('.group')].find((c) => c.textContent.includes('整理资料'))
    if (!parent) return 'no-parent'
    const btn = [...parent.querySelectorAll('button')].find((b) => /子任务 整理资料/.test(b.getAttribute('aria-label') ?? ''))
    const sibling = parent.parentElement?.textContent ?? ''
    return { label: btn?.getAttribute('aria-label') ?? null, childVisible: sibling.includes('收集参考文献') }
  })
  const foldBtn = kanban.locator('button[aria-label*="子任务 整理资料"]').first()
  if (await foldBtn.count()) {
    await foldBtn.click()
    await sleep(500)
    measures.faces.t57r3.foldAfter = await page.evaluate(() => {
      const kb = document.querySelector('[aria-label="看板"]')
      const parent = [...kb.querySelectorAll('.group')].find((c) => c.textContent.includes('整理资料'))
      const btn = [...parent.querySelectorAll('button')].find((b) => /子任务 整理资料/.test(b.getAttribute('aria-label') ?? ''))
      return { label: btn?.getAttribute('aria-label') ?? null, childVisible: (parent.parentElement?.textContent ?? '').includes('收集参考文献') }
    })
    await shot('57-fold-toggled')
    await foldBtn.click()
    await sleep(400)
  } else note('折叠钮不存在：' + JSON.stringify(measures.faces.t57r3.foldBefore))
  // 已取消列滚动可达性
  measures.faces.t57r3.cancelledBefore = await box(kanban.locator('[data-status="cancelled"]'))
  await kanban.locator('[data-status="cancelled"]').scrollIntoViewIfNeeded().catch(() => {})
  await sleep(500)
  measures.faces.t57r3.cancelledAfter = await box(kanban.locator('[data-status="cancelled"]'))
  await shot('57-cancelled-col')
  // 到期红标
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
  measures.faces.t57r3.overdueSeed = seed
  if (seed === 'ok') {
    await tabs.filter({ hasText: '清单' }).first().click()
    await sleep(1000)
    await shot('57-overdue-list')
    await kanbanTab.click()
    await sleep(1000)
    await shot('57-overdue-kanban')
  }
  // 拖拽排序
  measures.faces.t57r3.drag = await page.evaluate(async () => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const root = await invoke('vault_root').catch(() => null)
      const listTasks = async () => {
        const t = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
        return t.filter((x) => x.project_id && !x.parent_id).sort((a, b) => (a.sort_key ?? 0) - (b.sort_key ?? 0)).map((x) => x.title)
      }
      const before = await listTasks()
      const cards = [...document.querySelectorAll('[aria-label="看板"] .group[draggable="true"]')]
      const a = cards.find((c) => c.textContent.includes('整理资料'))
      const b = cards.find((c) => c.textContent.includes('写周报'))
      if (!a || !b) return 'cards-missing:' + before.join(',')
      const dt = new DataTransfer()
      a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      await new Promise((r) => setTimeout(r, 1500))
      const after = await listTasks()
      return { before, after, reordered: before.join('|') !== after.join('|') }
    } catch (e) { return 'err:' + (e?.message ?? e) }
  })
  await sleep(600)
  await shot('57-drag-result')
} catch (e) { note('面8r3 异常: ' + e.message) }

// ============ 面 7：PropsBar 开关 → 投影 ============
try {
  await railBtn('设置').click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('nav[aria-label="设置分组"] button', { hasText: '编辑器' }).click()
  await sleep(500)
  const row = dialog.getByText('在文档顶部显示属性').first()
  if (await row.count()) {
    await row.click()
    await sleep(400)
    measures.faces.t64r3.toggleOn = true
  } else note('编辑器组里仍未找到开关')
  await page.keyboard.press('Escape')
  await sleep(600)
  await page.locator('[data-row][data-path="属性靶.md"] [role="treeitem"]').first().click()
  await sleep(2000)
  const propsBar = page.locator('[aria-label="文档属性"]')
  measures.faces.t64r3.propsBarBox = await box(propsBar)
  measures.faces.t64r3.propsBarText = ((await propsBar.textContent().catch(() => '')) ?? '').slice(0, 120)
  await shot('64-propsbar-final')
} catch (e) { note('面7r3 异常: ' + e.message) }

fs.writeFileSync(path.join(runDir, 'measures-r3.json'), JSON.stringify(measures, null, 2))
console.log('DONE r3 measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
