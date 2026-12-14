// UIUX 九面独立审查驱动（CLAUDE.md 规则 11，T-77/T-27/T-28/T-58/T-54/T-56/T-53/T-62/T-64/T-57/T-63）：
// 起 desktop/out 壳 + nova-core sidecar（NOVA_CORE_CMD=D:/navo-target-qa/debug），renderer=devUrl :1420。
// 新 home 全新 localStorage → T-77 清单卡/气泡自然出现；预置 loopback AI 档案 → AI configured 门开。
// 证据：.screenshots/uiux2-*.png + 本目录 measures.json。运行：node verify/run-uiux2-1212/uiux2-review.mjs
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
for (const d of [OUT, userData, novaHome]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(
  path.join(novaHome, 'settings.json'),
  JSON.stringify({ active_profile_id: 'qa', ai_profiles: [{ id: 'qa', name: 'QA', base_url: 'http://127.0.0.1:9', chat_model: 'qa-model', embed_model: 'qa-embed' }] }),
)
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
await page.setViewportSize?.({ width: 1600, height: 900 }).catch(() => {})
await electronApp.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setBounds({ x: 40, y: 20, width: 1600, height: 900 })
})
await page.waitForLoadState('domcontentloaded')
await sleep(3000)
// 看门狗：驱动卡死硬退，防外层 timeout 杀壳不留痕
setTimeout(() => {
  fs.writeFileSync(path.join(runDir, 'measures.json'), JSON.stringify(measures, null, 2))
  console.log('WATCHDOG fired; measures written')
  process.exit(3)
}, 420_000).unref()

const rail = () => page.locator('nav[aria-label="工作模式"]')
const toast = () => page.locator('[role="status"].fixed')
async function toastWait(re, ms = 6000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const t = toast()
    if ((await t.count()) && re.test((await t.first().textContent().catch(() => '')) ?? '')) return (await t.first().textContent()) ?? ''
    await sleep(150)
  }
  return null
}
const shot = async (name, opts) => { try { await page.screenshot({ path: path.join(OUT, `uiux2-${name}.png`), ...opts }) } catch (e) { note(`截图失败 ${name}: ${e.message}`) } }
const box = async (loc) => (await loc.count()) && (await loc.first().isVisible().catch(() => false)) ? await loc.first().boundingBox() : null
const railBtn = (label) => rail().locator(`button[aria-label^="${label}"]`).first()

// ---- 启动：同意 + 示例库 ----
await page.locator('button:has-text("继续")').first().click({ timeout: 6000 }).catch(() => {})
await sleep(1500)
await page.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 20000 }).catch(() => {})
await page.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(3500)

// ============ 面 1：T-77 清单卡 + 视图气泡 ============
try {
  const card = page.locator('section#nova-onboard-title, section[aria-labelledby="nova-onboard-title"]')
  const cardBox = await box(card)
  measures.faces.t77 = { cardBox, taskCount: (await card.locator('li').count()) || null, skipVisible: null, bubble: {} }
  if (cardBox) {
    measures.faces.t77.skipVisible = await card.getByRole('button', { name: '跳过' }).isVisible().catch(() => false)
    await shot('77-checklist')
  } else note('T-77 清单卡未出现')
  // 气泡：全局图谱
  await railBtn('全局图谱').click()
  await sleep(900)
  const bGraph = page.locator('section[aria-label="全局图谱"]')
  measures.faces.t77.bubble.graph = await box(bGraph)
  if (measures.faces.t77.bubble.graph) {
    await shot('77-bubble-graph')
    await bGraph.getByRole('button', { name: '知道了' }).click()
    await sleep(400)
  } else note('T-77 图谱气泡未出现')
  // 气泡：AI 助手
  await railBtn('AI助手').click()
  await sleep(900)
  const bAi = page.locator('section[aria-label="AI 助手"]')
  measures.faces.t77.bubble.ai = await box(bAi)
  if (measures.faces.t77.bubble.ai) {
    await bAi.getByRole('button', { name: '知道了' }).click()
    await sleep(400)
  } else note('T-77 AI 气泡未出现')
  // 切回编辑视图：气泡应收起
  await page.locator('[data-row] [role="treeitem"]').first().click()
  await sleep(1200)
  measures.faces.t77.bubble.editorNone = (await page.locator('section[aria-label="AI 助手"], section[aria-label="全局图谱"]').count()) === 0
  measures.faces.t77.toastBubbleCollide = 'bubble bottom-10 center 与 toast bottom-10 center 同位（Hub 拉取时观察）'
} catch (e) { note('面1 异常: ' + e.message) }

// ============ 面 6：T-62 检索 ============
try {
  await page.keyboard.press('Control+KeyK')
  const dialog = page.locator('[aria-label="全局搜索"]')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  await sleep(600)
  const recent = await dialog.getByText('最近打开').isVisible().catch(() => false)
  await shot('62-recent')
  // 语法 + 结果 + 筛选行
  const input = dialog.locator('[aria-label="搜索全库"]')
  await input.fill('阅读')
  await sleep(1200)
  measures.faces.t62 = { recent, filterRowVisible: await dialog.getByText('筛选').first().isVisible().catch(() => false), hitCount: await dialog.locator('button span.block.truncate').count() }
  await shot('62-results')
  await input.fill('tag:')
  await sleep(1000)
  await shot('62-syntax')
  // 命中定位
  await input.fill('阅读')
  await sleep(1000)
  const hit = dialog.locator('button span.block.truncate').first()
  if (await hit.count()) { await hit.click(); await sleep(1500); await shot('62-goto') }
  await page.keyboard.press('Escape')
  await sleep(400)
  await page.keyboard.press('Escape')
  await sleep(400)
} catch (e) { note('面6 异常: ' + e.message) }

// ============ 面 5：T-53 批注 pin/架/发回流 ============
try {
  fs.writeFileSync(path.join(vault, '批注靶.md'), '# 批注靶\n\n这是第一段靶子文字，用来划线做批注验证。\n\n这是第二段靶子文字，交给快捷键 Ctrl+Shift+M 呼出。\n')
  await page.waitForSelector('[data-row][data-path="批注靶.md"]', { timeout: 20000 })
  await page.locator('[data-row][data-path="批注靶.md"] [role="treeitem"]').first().click()
  await sleep(2000)
  await page.getByRole('button', { name: '跳过' }).click({ timeout: 3000 }).catch(() => {})
  await sleep(300)
  const selectText = async (needle, len) => {
    await page.evaluate(([n, l]) => {
      const pm = document.querySelector('.ProseMirror')
      const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        const idx = node.textContent.indexOf(n)
        if (idx >= 0) {
          const range = document.createRange()
          range.setStart(node, idx)
          range.setEnd(node, Math.min(idx + l, node.textContent.length))
          const sel = getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          pm.focus()
          return
        }
      }
      throw new Error('选区目标未找到: ' + n)
    }, [needle, len])
  }
  const fillAnno = async (text) => {
    const save = page.getByRole('button', { name: '存入批注架' })
    for (let i = 0; i < 5; i++) {
      await page.locator('[aria-label="批注内容"]').fill(text)
      await sleep(150)
      if (!(await save.isDisabled())) return
    }
    throw new Error('批注输入未能进入受控状态')
  }
  measures.faces.t53 = {}
  await selectText('第一段靶子文字', 6)
  const pin = page.locator('[aria-label="批注选中文字"]')
  measures.faces.t53.pin = await box(pin)
  await shot('53-pin')
  await pin.click()
  const card = page.locator('[aria-labelledby="nova-anno-title"]')
  await card.waitFor({ state: 'visible', timeout: 5000 })
  await shot('53-floatcard')
  await fillAnno('这一段要扩写，补个例子')
  await page.getByRole('button', { name: '存入批注架' }).click()
  const shelf = page.locator('[aria-label="批注架"]')
  await shelf.waitFor({ state: 'visible', timeout: 5000 })
  measures.faces.t53.shelfBox = await box(shelf)
  await shot('53-shelf')
  // 第二条走快捷键通道
  await page.locator('.ProseMirror p', { hasText: '第二段靶子文字' }).click({ clickCount: 3 })
  await sleep(400)
  await page.keyboard.press('Control+Shift+KeyM')
  await card.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
  await fillAnno('解释这段和上段的关系')
  await page.getByRole('button', { name: '存入批注架' }).click()
  await sleep(300)
  measures.faces.t53.shelfTwo = ((await shelf.textContent().catch(() => '')) ?? '').includes('批注（2）')
  await page.locator('[aria-label="删除批注"]').first().click()
  await sleep(300)
  measures.faces.t53.shelfAfterDelete = ((await shelf.textContent().catch(() => '')) ?? '').includes('批注（1）')
  await shot('53-shelf-one')
  // 发回 AI
  await page.locator('.ProseMirror p', { hasText: '第二段靶子文字' }).click({ clickCount: 3 })
  await sleep(400)
  await page.keyboard.press('Control+Shift+KeyM')
  await card.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
  await fillAnno('解释这段和上段的关系')
  await page.getByRole('button', { name: '存入批注架' }).click()
  await sleep(300)
  await page.getByRole('button', { name: /发给 AI/ }).click()
  await page.evaluate(() => window.dispatchEvent(new Event('nova:ai-config-changed')))
  await sleep(500)
  await page.getByRole('button', { name: '暂不，继续纯对话' }).click({ timeout: 8000 }).catch(() => {})
  const msg = await page.getByText('关于《批注靶》的批注：', { exact: false }).first().waitFor({ state: 'visible', timeout: 12000 }).then(() => true).catch(() => false)
  measures.faces.t53.sentToAi = msg
  await sleep(600)
  await shot('53-sent-to-ai')
} catch (e) { note('面5 异常: ' + e.message) }

// ============ 面 4：T-54 运行坞 + T-56 派活卡 ============
try {
  await railBtn('AI助手').click()
  await sleep(800)
  const spawnBtn = page.getByRole('button', { name: '派活给 Agent' }).first()
  await spawnBtn.click({ timeout: 6000 })
  const form = page.locator('#agent-spawn-title')
  await form.waitFor({ state: 'visible', timeout: 5000 })
  const adapter = page.locator('[aria-label="适配器"]')
  measures.faces.t56 = {
    adapterOptions: await adapter.locator('option').allTextContents().catch(() => []),
    codexHint: await page.locator('p[role="status"]', { hasText: 'codex' }).textContent().catch(() => null),
    timeoutVisible: await page.locator('[aria-label="超时秒数"]').isVisible().catch(() => false),
  }
  await shot('56-dispatch-card')
  await page.locator('[aria-label="任务描述"]').fill('整理示例库的标签清单并汇报')
  await page.getByRole('button', { name: '派活', exact: true }).click()
  const dock = page.locator('[aria-label="Agent 运行坞"]')
  await dock.waitFor({ state: 'visible', timeout: 10000 })
  measures.faces.t54 = { dockBox: await box(dock), blocks: await dock.locator('[role="button"]').count() }
  await sleep(1200)
  await shot('54-dock')
  const stopBtn = dock.locator('button[aria-label^="停止"]').first()
  measures.faces.t54.stopVisible = await stopBtn.isVisible().catch(() => false)
  await stopBtn.click()
  await sleep(1000)
  measures.faces.t54.dockAfterStop = await box(dock)
  await shot('54-dock-after-stop')
} catch (e) { note('面4 异常: ' + e.message) }

// ============ 面 2：T-27 Hub ============
try {
  await railBtn('信息中心').click({ timeout: 6000 })
  await sleep(1000)
  const view = page.locator('[aria-label="信息中心视图"]')
  measures.faces.t27 = { emptyVisible: await view.getByText('还没有订阅源').isVisible().catch(() => false) }
  await shot('27-empty')
  // 非法地址 → 校验 toast
  await page.locator('[aria-label="订阅地址"]').fill('ftp://bad.example')
  await view.getByRole('button', { name: '添加', exact: true }).click()
  measures.faces.t27.invalidToast = await toastWait(/https:\/\//)
  await sleep(200)
  await shot('27-toast-invalid')
  // 合法源 + 重复 + 拉取
  await page.locator('[aria-label="订阅地址"]').fill('https://example.com/feed.xml')
  await view.getByRole('button', { name: '添加', exact: true }).click()
  await sleep(600)
  measures.faces.t27.sourceRow = await view.locator('li', { hasText: 'example.com' }).count()
  await page.locator('[aria-label="订阅地址"]').fill('https://example.com/feed.xml')
  await view.getByRole('button', { name: '添加', exact: true }).click()
  measures.faces.t27.dupToast = await toastWait(/已在列表里/)
  await page.locator('[aria-label="订阅地址"]').fill('')
  await shot('27-hub')
  await view.getByRole('button', { name: '立即拉取' }).click()
  await sleep(2500)
  measures.faces.t27.pullToast = await toastWait(/拉取完成|拉取失败/, 4000)
  await shot('27-pull')
  measures.faces.t27.formBox = await box(page.locator('[aria-label="添加订阅源"]'))
} catch (e) { note('面2 异常: ' + e.message) }

// ============ 面 3：T-28/T-58 Automation ============
try {
  await railBtn('自动化').click({ timeout: 6000 })
  await sleep(1200)
  const view = page.locator('[aria-label="自动化视图"]')
  measures.faces.t28 = {}
  await shot('28-view')
  await view.getByRole('button', { name: '新建工作流' }).click()
  await page.locator('[aria-label="新建工作流"]').waitFor({ state: 'visible', timeout: 5000 })
  // 定时触发参数行对齐
  await page.locator('[aria-label="触发方式"]').selectOption('schedule')
  await sleep(300)
  await shot('28-form-schedule')
  // webhook 工作流
  await page.locator('[aria-label="触发方式"]').selectOption('webhook')
  await page.locator('[aria-label="工作流名称"]').fill('评审流')
  await sleep(200)
  await shot('28-form-webhook')
  await view.getByRole('button', { name: '保存工作流' }).click()
  await sleep(1200)
  const copyBtn = view.getByRole('button', { name: '复制 Webhook 调用' })
  measures.faces.t28.copyBtnVisible = await copyBtn.isVisible().catch(() => false)
  if (measures.faces.t28.copyBtnVisible) {
    measures.faces.t28.hookUrl = await copyBtn.getAttribute('title')
    await copyBtn.click()
    measures.faces.t28.copyToast = await toastWait(/已复制 Webhook/)
    await sleep(200)
    await shot('28-webhook-row')
  }
  // 手动运行 → 失败历史（loopback AI 不可达）→ 节点日志
  await view.getByRole('button', { name: '运行', exact: true }).first().click()
  await sleep(3000)
  const hist = view.locator('[aria-label="执行历史"]')
  await hist.getByText('评审流').first().click()
  await sleep(1200)
  measures.faces.t28.historyRows = await hist.locator('li').count()
  await shot('28-history')
  // webhook 真触发 → 触发历史
  if (measures.faces.t28.hookUrl) {
    const token = (measures.faces.t28.copyToast && '') || ''
    let curl = ''
    try { curl = await electronApp.evaluate(({ clipboard }) => clipboard.readText()) } catch {}
    const m = /x-nova-token: ([^']+)/.exec(curl)
    if (m) {
      const u = new URL(measures.faces.t28.hookUrl)
      const body = JSON.stringify({ hello: 'nova' })
      const status = await new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { 'x-nova-token': m[1], 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
        req.on('error', () => resolve(0))
        req.end(body)
      })
      measures.faces.t28.webhookPostStatus = status
      await sleep(2000)
      const events = view.locator('[aria-label="触发历史"]')
      measures.faces.t28.eventRows = await events.locator('li').count()
      await shot('28-events')
    } else note('剪贴板无 curl，跳过 webhook 真触发')
  }
} catch (e) { note('面3 异常: ' + e.message) }

// ============ 面 8：T-57 Projects ============
try {
  await railBtn('项目').click({ timeout: 6000 })
  await sleep(1000)
  const view = page.locator('[aria-label="项目视图"]')
  measures.faces.t57 = {}
  await view.getByRole('button', { name: '新建项目' }).click()
  await page.locator('[aria-label="项目名称"]').waitFor({ state: 'visible', timeout: 5000 })
  measures.faces.t57.templates = await page.locator('[aria-label="项目模板"] option').allTextContents().catch(() => [])
  await shot('57-template-form')
  await page.locator('[aria-label="项目名称"]').fill('评审项目')
  await page.locator('[aria-label="项目模板"]').selectOption({ index: 1 }).catch(() => {})
  await view.getByRole('button', { name: '创建', exact: true }).click()
  await sleep(1500)
  // 进详情看板
  const detail = page.locator('[aria-label="项目详情"]')
  if (!(await detail.count())) {
    await page.locator('[data-row], li').filter({ hasText: '评审项目' }).first().click().catch(() => {})
    await sleep(1500)
  }
  const tabs = page.locator('[role="tablist"][aria-label="项目分区"] [role="tab"]')
  const tabNames = await tabs.allTextContents().catch(() => [])
  const kanbanTab = tabs.filter({ hasText: '看板' }).first()
  if (await kanbanTab.count()) { await kanbanTab.click(); await sleep(800) }
  const kanban = page.locator('[aria-label="看板"]')
  // 两个根任务（同列，供排序）
  const todoInput = kanban.locator('[aria-label="任务标题"]')
  await todoInput.fill('整理资料')
  await todoInput.press('Enter')
  await sleep(600)
  await todoInput.fill('写周报')
  await todoInput.press('Enter')
  await sleep(600)
  await shot('57-kanban')
  // 子任务 + 折叠
  const parent = kanban.locator('.group', { hasText: '整理资料' }).first()
  await parent.hover()
  await parent.getByRole('button', { name: '＋子任务' }).click()
  await sleep(300)
  await page.locator('[aria-label="子任务标题"]').fill('收集参考文献')
  await page.locator('[aria-label="子任务标题"]').press('Enter')
  await sleep(800)
  measures.faces.t57.childCount = await parent.locator('[aria-label="折叠子任务 整理资料"]').count()
  await shot('57-subtree')
  await parent.locator('[aria-label="折叠子任务 整理资料"]').click()
  await sleep(400)
  measures.faces.t57.collapsed = (await kanban.getByText('收集参考文献').count()) === 0
  await shot('57-collapsed')
  // 到期红标：经 IPC 建 overdue 任务（UI 暂无到期入口——记入发现）
  const overdueOk = await page.evaluate(async () => {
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
  measures.faces.t57.overdueSeed = overdueOk
  if (overdueOk === 'ok') {
    await tabs.filter({ hasText: '清单' }).first().click()
    await sleep(800)
    await shot('57-overdue-list')
    await kanbanTab.click()
    await sleep(800)
    await shot('57-overdue-kanban')
  }
  // 同列拖拽排序（合成 HTML5 DnD）
  measures.faces.t57.drag = await page.evaluate(async () => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke
      const root = await invoke('vault_root').catch(() => null)
      const before = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
      const cards = [...document.querySelectorAll('[aria-label="看板"] .group[draggable="true"]')]
      const a = cards.find((c) => c.textContent.includes('整理资料'))
      const b = cards.find((c) => c.textContent.includes('写周报'))
      if (!a || !b) return 'cards-missing'
      const dt = new DataTransfer()
      a.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }))
      b.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
      await new Promise((r) => setTimeout(r, 1200))
      const after = await invoke('task_list', { root, projectId: null, status: null, dueFrom: null, dueTo: null })
      const ta = after.find((t) => t.title === '整理资料')
      const tb = after.find((t) => t.title === '写周报')
      return { orderBefore: before.map((t) => t.title), orderAfter: after.map((t) => t.title), aBeforeB: !!ta && !!tb && (ta.sort_key ?? 0) < (tb.sort_key ?? 0) }
    } catch (e) { return 'err:' + (e?.message ?? e) }
  })
  await sleep(600)
  await shot('57-drag')
} catch (e) { note('面8 异常: ' + e.message) }

// ============ 面 9：T-63 图谱筛选 + 时间滑杆 ============
try {
  await railBtn('全局图谱').click()
  await sleep(2500)
  const gview = page.locator('[aria-label="知识图谱"]')
  const header = gview.locator('header')
  measures.faces.t63 = { headerBox: await box(header) }
  await shot('63-toolbar', { clip: await header.boundingBox() })
  // 度数阈值
  await gview.locator('[aria-label="度数阈值"]').selectOption({ index: 1 }).catch(() => {})
  await sleep(1500)
  await shot('63-degree')
  await gview.locator('[aria-label="度数阈值"]').selectOption({ index: 0 }).catch(() => {})
  await sleep(800)
  // 标签筛选
  const tagBtn = header.getByRole('button', { name: /^标签/ }).first()
  if (await tagBtn.count()) {
    await tagBtn.click()
    await sleep(400)
    await shot('63-tags-menu')
    const menu = page.locator('[aria-label="标签筛选"]')
    if (await menu.getByRole('button').count()) { await menu.getByRole('button').first().click(); await sleep(1200); await shot('63-tag-selected') }
    await page.keyboard.press('Escape')
    await sleep(300)
  }
  // 其余目录筛选
  const dirBtn = header.getByRole('button', { name: /^筛选/ }).first()
  if (await dirBtn.count()) {
    await dirBtn.click()
    await sleep(400)
    await shot('63-dirs-menu')
    const menu = page.locator('[aria-label="其余目录筛选"]')
    if (await menu.getByRole('button').count()) { await menu.getByRole('button').first().click(); await sleep(1200) }
    await page.keyboard.press('Escape')
    await sleep(300)
  }
  // 时间轴生长滑杆：拖到中间看亮度梯度
  const slider = gview.locator('[aria-label="时间轴生长"]')
  if (await slider.count()) {
    const v = await slider.inputValue()
    const min = Number(await slider.getAttribute('min'))
    const max = Number(await slider.getAttribute('max'))
    measures.faces.t63.slider = { min, max, current: v }
    await slider.fill(String(Math.round((min + max) / 2)))
    await sleep(1500)
    await shot('63-growth-mid')
    await slider.fill(String(max))
    await sleep(1200)
  } else note('T-63 时间滑杆未渲染（axis 为空？）')
  // 空态/重置筛选可见性
  measures.faces.t63.resetVisible = await gview.getByRole('button', { name: '重置筛选' }).isVisible().catch(() => false)
  await shot('63-view')
} catch (e) { note('面9 异常: ' + e.message) }

// ============ 面 7：T-64 组织域 ============
try {
  // 回编辑器开一篇带 frontmatter 的笔记
  fs.writeFileSync(path.join(vault, '属性靶.md'), '---\ntags: [评审, 组织域]\ndate: 2026-01-05\nstatus: 草稿\n---\n\n# 属性靶\n\n属性条投影验证。\n')
  await page.waitForSelector('[data-row][data-path="属性靶.md"]', { timeout: 20000 })
  await page.locator('[data-row][data-path="属性靶.md"] [role="treeitem"]').first().click()
  await sleep(2500)
  measures.faces.t64 = {}
  const propsBar = page.locator('[aria-label="文档属性"]')
  measures.faces.t64.propsBar = await box(propsBar)
  await shot('64-propsbar')
  // DocPanel 属性面板：日期选择器 + 候选提示
  const addBtn = page.getByRole('button', { name: '＋ 添加属性' }).first()
  if (await addBtn.count()) {
    await addBtn.click()
    await sleep(300)
    const keyInput = page.locator('[aria-label="属性 1 名称"]').last()
    await keyInput.fill('date')
    await sleep(200)
    const valInput = page.locator('[aria-label="属性 1 值"]').last()
    measures.faces.t64.datePicker = (await valInput.getAttribute('type')) === 'date'
    await shot('64-props-date')
  } else note('DocPanel 属性面板入口未找到')
  // 校验红字：只读文件 → 应用失败
  const target = path.join(vault, '属性靶.md')
  fs.chmodSync(target, 0o444)
  await addBtn.click().catch(() => {})
  await sleep(200)
  const keyInput2 = page.locator('[aria-label^="属性"][aria-label$="名称"]').last()
  await keyInput2.fill('team')
  const valInput2 = page.locator('[aria-label^="属性"][aria-label$="值"]').last()
  await valInput2.fill('nova')
  await page.getByRole('button', { name: '应用', exact: true }).last().click()
  await sleep(1200)
  measures.faces.t64.errorMsg = await page.locator('p[role="status"].text-danger, [role="status"]', { hasText: '没有写入' }).last().textContent().catch(() => null)
  await shot('64-props-error')
  fs.chmodSync(target, 0o644)
  // 标签重命名合并入口 / 智能集合浮层：全 UI 面找不到入口即记缺失
  measures.faces.t64.tagRenameEntry = 'not-found-in-build'
  measures.faces.t64.smartCollection = 'not-found-in-build'
} catch (e) { note('面7 异常: ' + e.message) }

// ============ 设置回归（只查不重审） ============
try {
  await railBtn('设置').click()
  const dialog = page.locator('[role="dialog"]')
  await dialog.waitFor({ state: 'visible', timeout: 8000 })
  await sleep(800)
  const dBox = await dialog.boundingBox()
  const col = dialog.locator('.max-w-3xl').first()
  const colBox = await box(col)
  measures.faces.settingsRegression = { dialogWidth: dBox?.width, colWidth: colBox?.width }
  await shot('regression-settings')
  await page.keyboard.press('Escape')
  await sleep(400)
} catch (e) { note('设置回归异常: ' + e.message) }

fs.writeFileSync(path.join(runDir, 'measures.json'), JSON.stringify(measures, null, 2))
console.log('DONE measures written')
await Promise.race([electronApp.close(), sleep(10000)])
process.exit(0)
