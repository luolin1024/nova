// 运行：node --test src/lib/projects.test.ts
// Projects 纯函数契约测试：拆解提示词锚点、建议解析（含噪声/去重/封顶/优先级兜底）、
// 优先级与总结提示词的内容契约、月视图格子。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROJECT_TEMPLATES,
  addDays,
  agentBadge,
  agentPrompt,
  breakdownPrompt,
  diffDays,
  dueReminderText,
  todoReminderText,
  ganttRows,
  isDue,
  isOverdue,
  monthCounts,
  monthGrid,
  parseSuggestions,
  priorityPrompt,
  summaryPrompt,
  taskTree,
  today,
  weekDays,
  type Suggestion,
} from './projects.ts'
import type { ProjectView, TaskView } from './backend.ts'

const proj = (over: Partial<ProjectView> = {}): ProjectView => ({
  id: 'pj-1',
  name: '索引重构',
  goal: '让大库打开更快',
  description: '',
  status: 'active',
  priority: 'high',
  start_date: '',
  due_date: '2026-12-31',
  tags: [],
  created_at: 1_765_000_000,
  updated_at: 1_765_000_000,
  ...over,
  members: [],
})

const task = (title: string, over: Partial<TaskView> = {}): TaskView => ({
  id: `tk-${title}`,
  project_id: 'pj-1',
  title,
  notes: '',
  status: 'todo',
  priority: 'medium',
  start_date: '',
  due_date: '',
  parent_id: '',
  sort_order: 0,
  created_at: 0,
  agent_status: '',
  updated_at: 0,
  ...over,
})

// ---------- 拆解提示词 ----------

test('breakdown prompt keeps the mock anchor and asks for json only', () => {
  const p = breakdownPrompt(proj())
  assert.ok(p.includes('拆成 3 到 8 条'), '假模型/编排器识别锚必须在')
  assert.ok(p.includes('JSON 数组'))
  assert.ok(p.includes('索引重构') && p.includes('让大库打开更快'))
  // 没写目标时回落项目名
  const noGoal = breakdownPrompt(proj({ goal: '' }))
  assert.ok(noGoal.includes('项目：索引重构'))
})

// ---------- 建议解析 ----------

test('parseSuggestions reads strings and objects with defaults', () => {
  const out = parseSuggestions('["拆分索引器",{"title":"迁移读取路径","priority":"high"},{"title":"压测","priority":"low"}]')
  assert.deepEqual(
    out,
    [
      { title: '拆分索引器', priority: 'medium' },
      { title: '迁移读取路径', priority: 'high' },
      { title: '压测', priority: 'low' },
    ] satisfies Suggestion[],
  )
})

test('parseSuggestions strips noise dedupes caps and rejects garbage', () => {
  // 前后噪声 + 围栏
  const noisy = '好的，拆解如下：\n```json\n["甲","甲","乙"]\n```\n以上。'
  assert.deepEqual(parseSuggestions(noisy).map(s => s.title), ['甲', '乙'], '去重保序')
  assert.equal(parseSuggestions('我不是 JSON').length, 0)
  assert.equal(parseSuggestions('{"a":1}').length, 0)
  assert.equal(parseSuggestions('["残', ).length, 0)
  assert.deepEqual(parseSuggestions('[{"question":"没有标题"}]').length, 0, '对象缺 title 剔除')
  assert.deepEqual(parseSuggestions('["  ", ""]', ).length, 0, '空白剔除')
  assert.equal(parseSuggestions('["1","2","3","4","5","6","7","8","9"]').length, 8, '封顶 8 条')
  // 未知优先级兜底 medium
  assert.deepEqual(parseSuggestions('[{"title":"x","priority":"urgent"}]'), [{ title: 'x', priority: 'medium' }])
})

// ---------- 优先级建议提示词 ----------

test('priority prompt lists statuses and stays read-only', () => {
  const p = priorityPrompt(proj(), [
    task('A', { status: 'doing', priority: 'low', due_date: '2026-12-10' }),
    task('B', { priority: 'medium', parent_id: 'tk-A' }),
  ])
  assert.ok(p.includes('[doing] A（优先级 低，截止 2026-12-10）'))
  assert.ok(p.includes('（子任务）'))
  assert.ok(p.includes('只读建议'), '零写闸门口径写进提示词')
  const empty = priorityPrompt(proj(), [])
  assert.ok(empty.includes('（还没有任务）'))
})

// ---------- 总结提示词 ----------

test('summary prompt buckets tasks by status and lists docs', () => {
  const p = summaryPrompt(proj(), [
    task('已完成任务', { status: 'done' }),
    task('进行中任务', { status: 'doing', due_date: '2026-12-20' }),
    task('待办任务'),
  ], ['pages/笔记.md'])
  assert.ok(p.includes('## 已完成（1）'))
  assert.ok(p.includes('- 已完成任务'))
  assert.ok(p.includes('## 进行中（1）'))
  assert.ok(p.includes('- 进行中任务（截止 2026-12-20）'))
  assert.ok(p.includes('已关联文档：pages/笔记.md'))
  assert.ok(p.includes('项目截止：2026-12-31'))
  const noDocs = summaryPrompt(proj(), [], [])
  assert.ok(noDocs.includes('（尚未关联文档）'))
})

// ---------- 日历月视图 ----------

test('monthGrid yields a 6x7 monday-first grid of iso dates', () => {
  const grid = monthGrid(2026, 12)
  assert.equal(grid.length, 42)
  // 2026-12-01 是周二：第一格是 11-30（周一）
  assert.equal(grid[0], '2026-11-30')
  assert.equal(grid[1], '2026-12-01')
  assert.ok(grid.includes('2026-12-31'))
  assert.ok(grid.includes('2027-01-04'), '月末补齐到满 42 格')
  // 每周首格都是周一（第 0 格 11-30、第 7 格 12-07、第 28 格 12-28）
  assert.equal(grid[7], '2026-12-07')
  assert.equal(grid[28], '2026-12-28')
})

test('today is the local iso date', () => {
  assert.match(today(), /^\d{4}-\d{2}-\d{2}$/)
})

// ---------- T-57：到期提醒 / 任务树 / 项目模板 ----------

test('isDue counts due-today and overdue open tasks only', () => {
  const t0 = '2026-12-12'
  assert.equal(isDue(task('A', { due_date: '2026-12-12' }), t0), true, '当天到期')
  assert.equal(isDue(task('A', { due_date: '2026-12-10' }), t0), true, '已过期')
  assert.equal(isDue(task('A', { due_date: '2026-12-13' }), t0), false, '未到')
  assert.equal(isDue(task('A'), t0), false, '没设到期日')
  assert.equal(isDue(task('A', { due_date: '2026-12-10', status: 'done' }), t0), false, '已清不算')
  assert.equal(isDue(task('A', { due_date: '2026-12-10', status: 'cancelled' }), t0), false, '已取消不算')
})

test('isOverdue is strictly past due', () => {
  const t0 = '2026-12-12'
  assert.equal(isOverdue(task('A', { due_date: '2026-12-12' }), t0), false, '当天到期不算过期')
  assert.equal(isOverdue(task('A', { due_date: '2026-12-11' }), t0), true)
  assert.equal(isOverdue(task('A', { due_date: '2026-12-11', status: 'doing' }), t0), true, '进行中也过期')
  assert.equal(isOverdue(task('A', { due_date: '2026-12-11', status: 'done' }), t0), false)
})

test('taskTree nests children in flat order and shows orphans as roots', () => {
  const parent = task('父')
  const c1 = task('子一', { parent_id: 'tk-父' })
  const c2 = task('子二', { parent_id: 'tk-父' })
  const sibling = task('邻')
  const orphan = task('孤', { parent_id: 'tk-已删' })
  const tree = taskTree([parent, c1, c2, sibling, orphan])
  assert.deepEqual(
    tree.map(n => [n.task.title, n.children.map(c => c.title)]),
    [
      ['父', ['子一', '子二']],
      ['邻', []],
      ['孤', []],
    ],
  )
})

test('project templates have unique ids and non-empty task lists', () => {
  const ids = PROJECT_TEMPLATES.map(t => t.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const t of PROJECT_TEMPLATES) {
    assert.ok(t.name.length > 0)
    assert.ok(t.tasks.length >= 2, `${t.id} 至少两条预置任务`)
    assert.ok(t.tasks.every(s => s.trim().length > 0))
  }
})

// ---------- T-57 后半：周·年视图 / 甘特 / 到期前提醒 / Agent 派活 ----------

test('addDays and diffDays are calendar-exact across month boundaries', () => {
  assert.equal(addDays('2026-01-31', 1), '2026-02-01')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(addDays('2026-03-01', -1), '2026-02-28')
  assert.equal(diffDays('2026-12-01', '2026-12-31'), 30)
  assert.equal(diffDays('2026-12-31', '2026-12-01'), -30)
})

test('weekDays returns the monday-first week containing the anchor', () => {
  const week = weekDays('2026-12-09') // 周三
  assert.equal(week.length, 7)
  assert.equal(week[0], '2026-12-07') // 周一
  assert.equal(week[6], '2026-12-13') // 周日
  assert.ok(week.includes('2026-12-09'))
  // 周一锚点 = 自身开头
  assert.deepEqual(weekDays('2026-12-07'), week)
})

test('monthCounts buckets due dates by month for the year heat grid', () => {
  const tasks = [task('a', { due_date: '2026-01-05' }), task('b', { due_date: '2026-01-20' }), task('c', { due_date: '2026-03-02' }), task('d', { due_date: '2025-12-31' })]
  const counts = monthCounts(tasks, 2026)
  assert.deepEqual(counts, [2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(monthCounts([], 2026), new Array(12).fill(0))
})

test('ganttRows lays out bars in a padded window and skips undated tasks', () => {
  const rows = ganttRows(
    [task('p', { due_date: '2026-12-10', status: 'done' }), task('q', { start_date: '2026-12-05', due_date: '2026-12-09' }), task('r', { due_date: '2026-12-20', priority: 'high' }), task('s', {})],
    '2026-12-12',
  )
  assert.equal(rows.first, '2026-12-04') // 最早 12-05 前一天
  assert.equal(rows.total, 18) // 12-04 … 12-21（最晚 12-20 后一天）
  assert.equal(rows.rows.length, 3, '无日期任务不画')
  const p = rows.rows.find(r => r.task.title === 'p')!
  assert.deepEqual([p.offset, p.span], [6, 1], '只带到期日 = 当天一格')
  assert.equal(p.late, false, 'done 不算过期')
  const q = rows.rows.find(r => r.task.title === 'q')!
  assert.deepEqual([q.offset, q.span], [1, 5], '开始→到期 = 区间条')
  assert.equal(q.late, true, '过期未清 = late')
  const r = rows.rows.find(r => r.task.title === 'r')!
  assert.equal(r.late, false, '未到期')
  // 过期未清 = late
  const late = ganttRows([task('x', { due_date: '2026-12-01' })], '2026-12-12').rows[0]
  assert.equal(late.late, true)
})

test('dueReminderText covers advance window due-day and overdue', () => {
  const open = (due: string) => task('x', { due_date: due })
  assert.equal(dueReminderText(open('2026-12-16'), '2026-12-12'), null, '3 天窗外不提醒')
  assert.equal(dueReminderText(open('2026-12-15'), '2026-12-12'), 'x（3 天后到期）', '窗沿正好 3 天')
  assert.equal(dueReminderText(open('2026-12-14'), '2026-12-12'), 'x（2 天后到期）')
  assert.equal(dueReminderText(open('2026-12-13'), '2026-12-12'), 'x（1 天后到期）')
  assert.equal(dueReminderText(open('2026-12-01'), '2026-12-12'), 'x（已过期 2026-12-01）')
  assert.equal(dueReminderText(task('y', { due_date: '2026-12-10', status: 'done' }), '2026-12-12'), null, '已清不提醒')
  assert.equal(dueReminderText(task('z', { due_date: '' }), '2026-12-12'), null, '无到期日不提醒')
})

test('todoReminderText fires at line HH:MM (default 09:00): due-day, overdue sweep, undated deferral (T-153)', () => {
  const t = (over: Partial<{ done: boolean; due: string; remind: string; text: string }> = {}) => ({
    done: false,
    due: '',
    remind: '',
    text: 'x',
    ...over,
  })
  // 时刻未到不响；到点即响（截止日该时刻）
  assert.equal(todoReminderText(t({ due: '2026-12-16' }), '2026-12-16', 539), null, '今天 09:00 前')
  assert.equal(todoReminderText(t({ due: '2026-12-16' }), '2026-12-16', 540), 'x（今天到期）', '到点')
  // 自定义 @HH:MM
  assert.equal(todoReminderText(t({ due: '2026-12-16', remind: '17:30' }), '2026-12-16', 600), null, '10:00 未到 17:30')
  assert.equal(todoReminderText(t({ due: '2026-12-16', remind: '17:30' }), '2026-12-16', 1050), 'x（今天到期）')
  // 未来到期：截止日该时刻才响；逾期未清：今天该时刻补响
  assert.equal(todoReminderText(t({ due: '2026-12-20' }), '2026-12-16', 600), null, '未到期不提醒')
  assert.equal(todoReminderText(t({ due: '2026-12-10' }), '2026-12-16', 539), null, '逾期补响也在时刻之后')
  assert.equal(todoReminderText(t({ due: '2026-12-10' }), '2026-12-16', 541), 'x（已过期 2026-12-10）')
  // 无截止日：当天该时刻扫一遍，已过顺延次日（窗口外不补响）
  assert.equal(todoReminderText(t(), '2026-12-16', 539), null)
  assert.equal(todoReminderText(t(), '2026-12-16', 540), 'x（今天 09:00）')
  assert.equal(todoReminderText(t(), '2026-12-16', 543), null, '已过窗口 = 顺延次日')
  // 已完成不提醒；非法时刻串回落缺省 09:00
  assert.equal(todoReminderText(t({ done: true, due: '2026-12-16' }), '2026-12-16', 540), null)
  assert.equal(todoReminderText(t({ remind: '9:00', due: '2026-12-16' }), '2026-12-16', 540), 'x（今天到期）')
})

test('agentBadge parses state id pairs and agentPrompt builds the dispatch text', () => {
  assert.equal(agentBadge(''), null)
  assert.equal(agentBadge('garbage'), null)
  assert.equal(agentBadge('nope:agt-1'), null)
  assert.deepEqual(agentBadge('running:agt-9'), { state: 'running', id: 'agt-9' })
  assert.deepEqual(agentBadge('done:agt-9'), { state: 'done', id: 'agt-9' })
  const t = task('重构索引', { notes: '先跑基准', due_date: '2026-12-20' })
  assert.equal(agentPrompt(t), '任务：重构索引\n到期：2026-12-20\n备注：先跑基准')
  assert.equal(agentPrompt(task('裸任务')), '任务：裸任务')
})
