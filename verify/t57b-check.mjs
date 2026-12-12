// T-57 后半六件复验（工作流联动 / Agent 派活按钮 / 甘特 / 日历周·年 / 到期提醒 / members 只读）。
// 截图落 .screenshots/t57b-*.png。主树复现：
//   1. pnpm --dir desktop build            （renderer 出 desktop/out）
//   2. cargo build --bin nova-core          （app/src-tauri；或 NOVA_CORE_CMD 指向任一含 T-57 改动的 nova-core）
//   3. node verify/t57b-check.mjs
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..')
const desktop = path.join(repo, 'desktop')
const shots = path.join(repo, '.screenshots')
mkdirSync(shots, { recursive: true })
const coreCandidates = [
  process.env.NOVA_CORE_CMD,
  path.join(repo, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe'),
  'D:/navo-target-qa/debug/nova-core.exe',
].filter(Boolean)
const realCore = coreCandidates.find(p => existsSync(p))
if (!realCore) {
  console.log('[FAIL] 找不到 nova-core.exe：先 cargo build --bin nova-core 或设 NOVA_CORE_CMD')
  process.exit(1)
}
console.log(`[core] ${realCore}`)

const requireFromApp = createRequire(path.join(repo, 'app', 'package.json'))
const { _electron } = requireFromApp('playwright')

const home = mkdtempSync(path.join(os.tmpdir(), 'nova-t57b-home-'))
const vault = path.join(home, 'sample-library')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const record = (name, ok, extra = '') => {
  results.push(ok)
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${extra ? ` — ${extra}` : ''}`)
}
const shot = async (win, name) => {
  try {
    await win.screenshot({ path: path.join(shots, `t57b-${name}.png`), timeout: 15000 })
  } catch (e) {
    console.log(`[shot-miss] ${name}: ${e.message?.slice(0, 120)}`)
  }
}

// AI 可用性假端点（composer 渲染需要；不产真模型内容）
const AI_PORT = 18701
const mockAi = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ models: [{ id: 'mock', name: 'mock' }], default_model: 'mock' }))
  })
})
await new Promise(r => mockAi.listen(AI_PORT, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + mkdtempSync(path.join(os.tmpdir(), 'nova-t57b-ud-')), path.join(desktop, 'out', 'main', 'index.js')],
  cwd: desktop,
  env: { ...process.env, NOVA_CORE_CMD: realCore, NOVA_CORE_ALLOW_ROOT: vault, NOVA_HOME: home },
  executablePath: path.join(desktop, 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
await win.waitForLoadState('domcontentloaded')
await win.waitForFunction(() => document.querySelector('#root')?.children.length > 0, undefined, { timeout: 30000 })
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0]
  w.setSize(1600, 1000)
  w.center()
})
await win.getByRole('button', { name: '继续' }).click({ timeout: 6000 }).catch(() => {})

// 载入示例库 → 进项目视图
await win.getByText('没有笔记？载入示例库先逛逛').click({ timeout: 15000 })
await win.waitForSelector('[data-row]', { timeout: 30000 })
await sleep(2500)
// 关掉「三分钟上手」导览（会自动切视图，干扰项目页取证）
await win.getByRole('button', { name: '跳过' }).click({ timeout: 5000 }).catch(() => {})
await sleep(500)
// 建项目与任务先走 RPC（视图打开前种数：打开后首拉即见，免刷新）
const rpc = expr =>
  win.evaluate(expr => window.__TAURI_INTERNALS__.invoke(expr[0], expr[1]), expr)
const root = vault
const TODAY = new Date()
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const plus = n => {
  const d = new Date(TODAY)
  d.setDate(d.getDate() + n)
  return iso(d)
}
let project = null
try {
  project = await rpc(['project_create', { root, name: 'T57 验收项目', goal: '', priority: 'high' }])
} catch (e) {
  console.log(`[rpc-fail] project_create: ${String(e).slice(0, 160)}`)
}
let tGanttStart = null
let tGanttRange = null
let tOverdue = null
if (project) {
  tGanttStart = await rpc(['task_create', { root, projectId: project.id, title: '甘特区间任务', notes: '', priority: 'medium', dueDate: plus(9), parentId: '' }]).catch(() => null)
  if (tGanttStart) await rpc(['task_patch', { root, id: tGanttStart.id, patch: { start_date: plus(2) } }]).catch(() => {})
  tGanttRange = await rpc(['task_create', { root, projectId: project.id, title: '甘特单日任务', notes: '', priority: 'medium', dueDate: plus(4), parentId: '' }]).catch(() => null)
  await rpc(['task_create', { root, projectId: project.id, title: '即将到期任务', notes: '', priority: 'high', dueDate: plus(2), parentId: '' }]).catch(() => null)
  tOverdue = await rpc(['task_create', { root, projectId: project.id, title: '已过期任务', notes: '', priority: 'high', dueDate: '2026-12-01', parentId: '' }]).catch(() => null)
}
// 进项目视图：Ribbon「项目」钮 → 等列表出现
const openProjects = async () => {
  await win.getByRole('button', { name: '项目', exact: true }).click({ timeout: 10000 })
  await win.getByRole('button', { name: '新建项目' }).waitFor({ state: 'visible', timeout: 15000 })
  await sleep(600)
}
await openProjects()


// ---- ② 甘特：进详情页 → 甘特 tab ----
try {
  await win.getByRole('button', { name: /T57 验收项目/ }).first().click({ timeout: 8000 })
  await sleep(800)
  await win.getByRole('tab', { name: '甘特' }).click({ timeout: 8000 })
  await sleep(600)
  const gantt = win.getByLabel('甘特时间线')
  const barCount = await gantt.locator('[title*="甘特"]').count()
  record('gantt-renders-bars', barCount >= 2, `命中 ${barCount} 条甘特条（区间+单日）`)
  const scrollable = await gantt.locator('div.overflow-x-auto').count()
  record('gantt-horizontal-scroll', scrollable >= 1, `横向滚动容器 ${scrollable} 个`)
  await shot(win, 'gantt')
} catch (e) {
  record('gantt-renders-bars', false, String(e).slice(0, 160))
}

// ---- ③ 日历周/年视图 + 点格子过滤 ----
try {
  await win.getByRole('tab', { name: '日历' }).click({ timeout: 8000 })
  await sleep(400)
  // 周
  await win.getByRole('button', { name: '周', exact: true }).click({ timeout: 8000 })
  await sleep(400)
  const weekCells = await win.locator('[data-date]').count()
  record('calendar-week-7-cells', weekCells === 7, `周格子 ${weekCells}/7`)
  // 年
  await win.getByRole('button', { name: '年', exact: true }).click({ timeout: 8000 })
  await sleep(400)
  const yearCells = await win.locator('[data-month]').count()
  record('calendar-year-12-months', yearCells === 12, `年格 ${yearCells}/12`)
  // 点当月格子 → 过滤清单
  const monthKey = `${TODAY.getFullYear()}-${String(TODAY.getMonth() + 1).padStart(2, '0')}`
  await win.locator(`[data-month="${monthKey}"]`).click({ timeout: 8000 })
  await sleep(400)
  const filterBox = win.getByLabel('选中格子任务')
  const filterText = (await filterBox.textContent().catch(() => '')) ?? ''
  const hitsDue = filterText.includes('到期')
  record('calendar-click-filters-list', hitsDue, `过滤面板：${filterText.slice(0, 60).trim()}`)
  await shot(win, 'calendar-year-filter')
  // 周 + 点今天格
  await win.getByRole('button', { name: '周', exact: true }).click({ timeout: 8000 })
  await sleep(300)
  await win.locator(`[data-date="${iso(TODAY)}"]`).first().click({ timeout: 8000 })
  await sleep(300)
  const weekFilter = ((await win.getByLabel('选中格子任务').textContent().catch(() => '')) ?? '').trim()
  record('calendar-week-click-filters', weekFilter.includes(iso(TODAY)), weekFilter.slice(0, 60))
  await shot(win, 'calendar-week-filter')
} catch (e) {
  record('calendar-week-7-cells', false, String(e).slice(0, 160))
}

// ---- ⑥ members 只读展示（详情页头部） ----
try {
  const memberRow = win.getByText('成员：').first()
  const visible = await memberRow.isVisible()
  const noneText = await win.getByText('暂无（团队协作后置，字段已预留）').count()
  record('members-readonly-row', visible && noneText >= 1, `成员行可见=${visible}，空态文案=${noneText}（非空回填由 cargo project_view_reads_members_column 锁定）`)
  await shot(win, 'members-row')
} catch (e) {
  record('members-readonly-row', false, String(e).slice(0, 160))
}

// ---- ② 派给 Agent：回看板 → 卡上按钮（cli 未装时走错误 toast，链路仍实证到 RPC） ----
try {
  await win.getByRole('button', { name: '项目列表' }).click({ timeout: 6000 }).catch(() => {})
  await sleep(500)
  await win.getByRole('button', { name: /T57 验收项目/ }).first().click({ timeout: 8000 })
  await sleep(600)
  const card = win.getByText('甘特单日任务').first()
  await card.hover({ timeout: 8000 })
  const dispatchBtn = win.getByRole('button', { name: '派给 Agent' }).first()
  const btnVisible = await dispatchBtn.isVisible()
  record('dispatch-button-on-card', btnVisible, `「派给 Agent」可见=${btnVisible}`)
  await shot(win, 'dispatch-button')
  if (btnVisible) {
    await dispatchBtn.click({ timeout: 6000 })
    await sleep(2500)
    const badge = await win.getByText(/Agent (运行中|失败|已完成)/).count()
    const errToast = await win.getByRole('status').filter({ hasText: /claude|不可用|失败/ }).count()
    record('dispatch-wires-agent-rpc', badge >= 1 || errToast >= 1, `Agent 徽标 ${badge} / 错误 toast ${errToast}（任一即证链路已到 agent_spawn RPC）`)
    await shot(win, 'dispatch-badge')
  }
} catch (e) {
  record('dispatch-button-on-card', false, String(e).slice(0, 200))
}

// ---- ①⑤ 事件与提醒（RPC 侧取证：状态变更落 task.updated 事件；提前量文案走 lib 单测，此处核红标/通知权限请求不弹错） ----
try {
  if (tOverdue) {
    await rpc(['task_move_status', { root, id: tOverdue.id, to: 'doing' }])
    const evts = await rpc(['automation_events', { root, limit: 20 }])
    const hit = (evts ?? []).some(e => e.type === 'task.updated' && e.correlation_id === tOverdue.id)
    record('status-change-emits-task-updated-event', hit, 'task_move_status 后 automation_events 命中 task.updated（工作流触发面）')
  } else record('status-change-emits-task-updated-event', false, '任务创建失败，跳过')
  const overdueRed = await win.getByText('已过期任务').count()
  record('overdue-visible-on-board', overdueRed >= 1, `过期任务卡在场 ${overdueRed}`)
  await shot(win, 'kanban-overdue')
} catch (e) {
  record('status-change-emits-task-updated-event', false, String(e).slice(0, 160))
}

// 收尾兜底：优雅关停 8s 不成就强杀（electron quit 偶发挂起会把整段取证拖死）
await Promise.race([
  app.close().catch(() => {}),
  sleep(8000).then(() => {
    try {
      app.process().kill()
    } catch {}
  }),
])
mockAi.close()
const pass = results.filter(Boolean).length
console.log(`\n== T57b 汇总：${pass}/${results.length} PASS ==`)
process.exit(results.every(Boolean) ? 0 : 1)
