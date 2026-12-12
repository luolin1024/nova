// 运行：node --test src/lib/projects.test.ts
// Projects 纯函数契约测试：拆解提示词锚点、建议解析（含噪声/去重/封顶/优先级兜底）、
// 优先级与总结提示词的内容契约、月视图格子。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PROJECT_TEMPLATES,
  breakdownPrompt,
  isDue,
  isOverdue,
  monthGrid,
  parseSuggestions,
  priorityPrompt,
  summaryPrompt,
  taskTree,
  today,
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
