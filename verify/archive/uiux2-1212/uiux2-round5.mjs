// UIUX 审查第五轮（终）：面7 PropsBar（点 checkbox 本体）/面3 webhook 行+复制钮/面8 折叠结构转储+
// 到期红标+拖拽（root 用 settings 绝对路径）。运行：node verify/run-uiux2-1212/uiux2-round5.mjs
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
const ROOT = path.join(novaHome, 'sample-library')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const measures = { faces: { t28r5: {}, t57r5: {}, t64r5: {} }, notes: [] }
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
  fs.writeFileSync(path.join(runDir, 'measures-r5.json'), JSON.stringify(measures, null, 2))
  console.log('WATCHDOG fired; measures-r5 written')
  process.exit(3)
}, 420_000).unref()

const rail = () => page.locator('nav[aria-label="工作模式"]')
const railBtn = (label) => rail().locator(`button[aria-label^="${label}"]`).first()
const shot = async (name, opts) => { try { await page.screenshot({ path: path.join(OUT, `uiux2-${name}.png`), ...opts }) } catch (e) { note(`截图失败 ${name}: ${e.message}`) } }
const box = async (loc) => (await loc.count()) && (await loc.first().isVisible().catch(() => false)) ? await loc.first().boundingBox() : null
const toRoot = () => JSON.stringify(ROOT)

await page.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)

// ============ 面 7：PropsBar 投影（点 checkbox 本体） ============
try {
  await page.locator('[data-row][data-path="属性靶.md"] [role="treeitem"]').first().click()
  await sleep(1500)
  await railBtn('设置').click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  await page.locator('nav[aria-label="设置分组"] button', { hasText: '编辑器' }).click()
  await sleep(500)
  const cb = dialog.locator('input[type="checkbox"]').first()
  const before = await cb.isChecked().catch(() => null)
  await cb.click({ force: true })
  await sleep(800)
  const after = await cb.isChecked().catch(() => null)
  measures.faces.t64r5.checkbox = { before, after }
  await page.keyboard.press('Escape')
  await sleep(800)
  measures.faces.t64r5.settingsPersisted = JSON.parse(fs.readFileSync(path.join(novaHome, 'settings.json'), 'utf8')).show_props_top
  await page.locator('[data-row][data-path="属性靶.md"] [role="treeitem"]').first().click()
  await sleep(2000)
  const propsBar = page.locator('[aria-label="文档属性"]')
  measures.faces.t64r5.propsBarBox = await box(propsBar)
  measures.faces.t64r5.propsBarText = ((await propsBar.textContent().catch(() => '')) ?? '').slice(0, 120)
  await shot('64-propsbar-final')
} catch (e) { note('面7r5 异常: ' + e.message) }

// ============ 面 3：webhook 行 + 复制钮 + 全链路 ============
try {
  await railBtn('定时任务').click()
  await sleep(1800)
  const view = page.locator('[aria-label="自动化视图"]')
  const wfRows = await view.locator('[aria-label="工作流列表"] li, li').filter({ hasText: '评审流' }).count()
  measures.faces.t28r5.wfRow = wfRows
  const copyBtn = view.getByRole('button', { name: '复制 Webhook 调用' })
  measures.faces.t28r5.copyBtnVisible = await copyBtn.isVisible().catch(() => false)
  // workflow_list 直查（root 绝对路径）
  const wf = await page.evaluate(async (root) => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const list = await invoke('workflow_list', { root })
      return list.map((w) => ({ name: w.name, type: w.definition?.trigger?.type, hasToken: !!w.definition?.trigger?.token }))
    } catch (e) { return 'reject:' + (e?.message ?? e) }
  }, ROOT)
  measures.faces.t28r5.workflowList = wf
  const target = Array.isArray(wf) ? wf.find((w) => w.name === '评审流') : null
  if (target?.hasToken) {
    const token = (await page.evaluate(async (root) => {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const list = await invoke('workflow_list', { root })
      return list.find((w) => w.name === '评审流')?.definition?.trigger?.token ?? ''
    }, ROOT))
    const info = await page.evaluate(async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke
      return await invoke('automation_webhook_info')
    })
    const u = new URL(info.url)
    const body = JSON.stringify({ hello: 'nova' })
    measures.faces.t28r5.postStatus = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { 'x-nova-token': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
      req.on('error', () => resolve(0))
      req.end(body)
    })
    await sleep(3000)
    const events = view.locator('[aria-label="触发历史"]')
    measures.faces.t28r5.webhookEventRow = await events.locator('li', { hasText: 'Webhook' }).count()
    const runs = view.locator('[aria-label="执行历史"]')
    measures.faces.t28r5.runRows = await runs.locator('li').count()
    await runs.getByText('评审流').first().click().catch(() => {})
    await sleep(1500)
    await shot('28-webhook-full')
  } else note('评审流 token 缺失: ' + JSON.stringify(wf))
} catch (e) { note('面3r5 异常: ' + e.message) }

// ============ 面 8：折叠结构转储 / 已取消列 / 到期红标 / 拖拽 ============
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
  measures.faces.t57r5.structure = await page.evaluate(() => {
    const kb = document.querySelector('[aria-label="看板"]')
    if (!kb) return 'no-kanban'
    const cards = [...kb.querySelectorAll('.group')]
    const parent = cards.find((c) => c.textContent.includes('整理资料'))
    const child = cards.find((c) => c.textContent.includes('收集参考文献'))
    return {
      parentFound: !!parent,
      childFound: !!child,
      childDashed: child?.className?.includes('border-dashed') ?? null,
      sameWrapper: !!parent && !!child && parent.parentElement === child.parentElement,
      parentButtons: parent ? [...parent.querySelectorAll(':scope > div > button, :scope button')].slice(0, 6).map((b) => b.getAttribute('aria-label') ?? b.textContent.trim()) : null,
    }
  })
  const foldBtn = kanban.locator('button[aria-label*="子任务 整理资料"]').first()
  if (await foldBtn.count()) {
    await foldBtn.click()
    await sleep(500)
    measures.faces.t57r5.foldAfter = await page.evaluate(() => {
      const kb = document.querySelector('[aria-label="看板"]')
      const child = [...kb.querySelectorAll('.group')].find((c) => c.textContent.includes('收集参考文献'))
      const parent = [...kb.querySelectorAll('.group')].find((c) => c.textContent.includes('整理资料'))
      return { childStillInDom: !!child, parentToggleLabel: [...(parent?.querySelectorAll('button') ?? [])].map((b) => b.getAttribute('aria-label')).find((l) => l?.includes('子任务')) ?? null }
    })
    await shot('57-fold-toggled')
    await foldBtn.click()
    await sleep(400)
  } else note('折叠钮不存在，结构: ' + JSON.stringify(measures.faces.t57r5.structure))
  measures.faces.t57r5.cancelledBefore = await box(kanban.locator('[data-status="cancelled"]'))
  await kanban.locator('[data-status="cancelled"]').scrollIntoViewIfNeeded().catch(() => {})
  await sleep(500)
  measures.faces.t57r5.cancelledAfter = await box(kanban.locator('[data-status="cancelled"]'))
  await shot('57-cancelled-col')
  const seed = await page.evaluate(async (root) => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const list = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
      const proj = list.find((t) => t.title === '整理资料')
      if (!proj) return 'no-parent'
      await invoke('task_create', { root, projectId: proj.project_id, title: '过期检查任务', notes: '', priority: 'medium', dueDate: '2026-12-01', parentId: '' })
      return 'ok'
    } catch (e) { return 'err:' + (e?.message ?? e) }
  }, ROOT)
  measures.faces.t57r5.overdueSeed = seed
  if (seed === 'ok') {
    await tabs.filter({ hasText: '清单' }).first().click()
    await sleep(1000)
    await shot('57-overdue-list')
    await kanbanTab.click()
    await sleep(1000)
    await shot('57-overdue-kanban')
  }
  measures.faces.t57r5.drag = await page.evaluate(async (root) => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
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
  }, ROOT)
  await sleep(600)
  await shot('57-drag-result')
} catch (e) { note('面8r5 异常: ' + e.message) }

fs.writeFileSync(path.join(runDir, 'measures-r5.json'), JSON.stringify(measures, null, 2))
console.log('DONE r5 measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
