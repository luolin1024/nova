// UIUX 审查第六轮（终）：面8 看板折叠（aria-label=折叠子任务）/到期红标（重开项目刷新）/拖拽排序。
// 运行：node verify/run-uiux2-1212/uiux2-round6.mjs
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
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
const measures = { faces: { t57r6: {} }, notes: [] }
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
  fs.writeFileSync(path.join(runDir, 'measures-r6.json'), JSON.stringify(measures, null, 2))
  console.log('WATCHDOG fired; measures-r6 written')
  process.exit(3)
}, 300_000).unref()

const rail = () => page.locator('nav[aria-label="工作模式"]')
const railBtn = (label) => rail().locator(`button[aria-label^="${label}"]`).first()
const shot = async (name) => { try { await page.screenshot({ path: path.join(OUT, `uiux2-${name}.png`) }) } catch (e) { note(`截图失败 ${name}: ${e.message}`) } }

await page.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)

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
  // 到期红标（上一轮已种 overdue 任务；重开项目强制刷新数据）
  await page.getByRole('button', { name: /返回|项目列表/ }).first().click().catch(() => {})
  await sleep(1000)
  await page.locator('li, [data-row], div.cursor-pointer').filter({ hasText: '评审项目' }).first().click({ timeout: 8000 })
  await sleep(1800)
  await kanbanTab.click()
  await sleep(1000)
  measures.faces.t57r6.overdueVisible = await kanban.getByText('过期检查任务').isVisible().catch(() => false)
  measures.faces.t57r6.overdueRedDate = await page.evaluate(() => {
    const kb = document.querySelector('[aria-label="看板"]')
    const card = [...kb.querySelectorAll('.group')].find((c) => c.textContent.includes('过期检查任务'))
    if (!card) return 'no-card'
    const red = card.querySelector('.text-danger')
    return { redText: red?.textContent ?? null, rowBg: card.className.includes('bg-danger') || (red != null) }
  })
  await shot('57-overdue-kanban')
  // 日历红标
  const calTab = tabs.filter({ hasText: '日历' }).first()
  if (await calTab.count()) {
    await calTab.click()
    await sleep(800)
    await shot('57-overdue-calendar')
    await kanbanTab.click()
    await sleep(600)
  }
  // 折叠（看板钮 aria-label 无任务名后缀）
  const foldBtn = kanban.getByRole('button', { name: '折叠子任务', exact: true }).first()
  if (await foldBtn.count()) {
    await foldBtn.click()
    await sleep(500)
    measures.faces.t57r6.folded = await page.evaluate(() => {
      const kb = document.querySelector('[aria-label="看板"]')
      return !(kb?.textContent ?? '').includes('收集参考文献')
    })
    await shot('57-fold-collapsed')
    await kanban.getByRole('button', { name: '展开子任务', exact: true }).first().click()
    await sleep(400)
    measures.faces.t57r6.unfolded = await page.evaluate(() => {
      const kb = document.querySelector('[aria-label="看板"]')
      return (kb?.textContent ?? '').includes('收集参考文献')
    })
  } else note('看板折叠钮不存在')
  // 拖拽排序
  measures.faces.t57r6.drag = await page.evaluate(async (root) => {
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
} catch (e) { note('面8r6 异常: ' + e.message) }

fs.writeFileSync(path.join(runDir, 'measures-r6.json'), JSON.stringify(measures, null, 2))
console.log('DONE r6 measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
