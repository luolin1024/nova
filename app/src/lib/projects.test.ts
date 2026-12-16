// 项目卡纯函数测试（PRD docs/prd/2026-12-16-项目重设计.md；T-162）：建议解析与
// 拆解 diff、任务树（嵌套=缩进一层）、甘特布局、到期口径与合法流转、派活徽标。
// node --test 直测；日历（月/年视图）已随 PRD §6 收敛删除，无对应断言。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PROJECT_TEMPLATES,
  PROJECT_STATUS_LABELS,
  TASK_STATUS_LABELS,
  addDays,
  agentBadge,
  agentPrompt,
  breakdownDiff,
  breakdownPrompt,
  diffDays,
  dueReminderText,
  ganttRows,
  isDue,
  isOverdue,
  nextTaskStatuses,
  parseSuggestions,
  priorityPrompt,
  summaryPrompt,
  taskTree,
  todoReminderText,
  today,
  weekDays,
  type CardTask,
  type ProjectView,
} from './projects.ts'

const card = (over: Partial<CardTask> = {}): CardTask => ({
  line: 0,
  text: '任务',
  state: 'todo',
  due: '',
  important: false,
  urgent: false,
  done_at: '',
  nested: false,
  agent_status: '',
  ...over,
})

const project = (over: Partial<ProjectView> = {}): ProjectView => ({
  path: 'projects/示例.md',
  name: '示例',
  status: 'active',
  priority: 'medium',
  start: '',
  due: '',
  tags: [],
  repo: '',
  goal: '目标一句话',
  docs: [],
  records: [],
  tasks: [],
  ...over,
})

test('parseSuggestions 只收 JSON 数组，剔空去重保序封顶', () => {
  assert.deepEqual(parseSuggestions('前言 ```json\n["甲","乙","甲","  ","丙"]\n``` 后记'), [{ title: '甲' }, { title: '乙' }, { title: '丙' }])
  assert.deepEqual(parseSuggestions('{"title":"x"} [{"title":"标题"},{"title":123},[1],"字符串标题"]'), [{ title: '标题' }, { title: '字符串标题' }])
  assert.deepEqual(parseSuggestions('模型说了一堆但没有数组'), [])
  assert.deepEqual(parseSuggestions('[1,2,3]'), [])
  // 封顶
  const many = Array.from({ length: 12 }, (_, i) => ({ title: `任务${i}` }))
  assert.equal(parseSuggestions(JSON.stringify(many)).length, 8)
})

test('breakdownPrompt 用目标做锚，breakdownDiff 追加勾选行', () => {
  const p = project({ name: '发射', goal: '把检索打通' })
  const prompt = breakdownPrompt(p)
  assert.ok(prompt.includes('拆成 3 到 8 条') && prompt.includes('项目：发射') && prompt.includes('目标：把检索打通'))
  const diff = breakdownDiff('- [x] 已有的', ['新甲', '新乙'])
  assert.equal(diff, '- [x] 已有的\n- [ ] 新甲\n- [ ] 新乙')
})

test('priorityPrompt 只读建议带四象限与截止', () => {
  const p = project({ tasks: [card({ text: '甲', important: true, urgent: true, due: '2026-03-01' }), card({ text: '乙', nested: true })] })
  const prompt = priorityPrompt(p, p.tasks)
  assert.ok(prompt.includes('甲（重要×紧急），截止 2026-03-01') && prompt.includes('乙') && prompt.includes('（子任务）'))
  assert.ok(!prompt.includes('依赖'), '依赖建议随依赖表删除（PRD §6）')
})

test('summaryPrompt 四小节只列真实任务', () => {
  const p = project({
    tasks: [card({ text: '完成甲', state: 'done' }), card({ text: '进行乙', state: 'doing' }), card({ text: '待办丙' })],
    docs: ['pages/规格'],
    due: '2026-12-31',
  })
  const prompt = summaryPrompt(p, p.docs)
  assert.ok(prompt.includes('## 已完成（1）') && prompt.includes('- 完成甲') && prompt.includes('## 进行中（1）') && prompt.includes('## 待办（1）'))
  assert.ok(prompt.includes('项目截止：2026-12-31') && prompt.includes('pages/规格'))
})

test('taskTree 缩进一层挂最近的根，无根的嵌套行按根展示', () => {
  const tree = taskTree([card({ text: '父' }), card({ text: '子', nested: true }), card({ text: '孙', nested: true }), card({ text: '孤' })])
  assert.deepEqual(
    tree.map(n => [n.task.text, n.children.map(c => c.text)]),
    [['父', ['子', '孙']], ['孤', []]],
    '渲染层一层封顶：所有嵌套行都挂在最近根下平铺',
  )
})

test('甘特布局：单日条落截止日，late = 过期未清', () => {
  const t0 = '2026-12-17'
  const rows = ganttRows([card({ text: '甲', due: '2026-12-18' }), card({ text: '乙', due: '2026-12-10' }), card({ text: '无期' })], t0)
  assert.equal(rows.first, '2026-12-09')
  assert.equal(rows.rows.find(r => r.task.text === '甲')?.offset, 9)
  assert.equal(rows.rows.find(r => r.task.text === '乙')?.late, true)
  assert.equal(rows.rows.some(r => r.task.text === '无期'), false)
})

test('到期口径：isDue/isOverdue/dueReminderText 只对未清生效', () => {
  assert.equal(isDue(card({ due: '2026-12-17' }), '2026-12-17'), true)
  assert.equal(isDue(card({ due: '2026-12-17', state: 'done' }), '2026-12-17'), false)
  assert.equal(isDue(card({ due: '2026-12-17', state: 'cancelled' }), '2026-12-17'), false)
  assert.equal(isOverdue(card({ due: '2026-12-16' }), '2026-12-17'), true)
  assert.equal(dueReminderText(card({ text: '甲', due: '2026-12-17' }), '2026-12-17'), '甲（今天到期）')
  assert.equal(dueReminderText(card({ text: '甲', due: '2026-12-16' }), '2026-12-17'), '甲（已过期 2026-12-16）')
  assert.equal(dueReminderText(card({ text: '甲', due: '2026-12-20' }), '2026-12-17'), null, '未来不到点不提醒')
  assert.equal(dueReminderText(card({ text: '甲', due: '2026-12-17', state: 'done' }), '2026-12-17'), null)
})

test('nextTaskStatuses 按 PRD §4 状态机只画合法按钮', () => {
  assert.deepEqual(nextTaskStatuses('todo'), ['doing', 'cancelled'])
  assert.deepEqual(nextTaskStatuses('doing'), ['todo', 'done', 'cancelled'])
  assert.deepEqual(nextTaskStatuses('done'), ['doing', 'todo'])
  assert.deepEqual(nextTaskStatuses('cancelled'), ['done', 'todo'])
})

test('agentBadge 与派活文本沿旧约', () => {
  assert.deepEqual(agentBadge('running:ag-1'), { state: 'running', id: 'ag-1' })
  assert.deepEqual(agentBadge('done:ag-1'), { state: 'done', id: 'ag-1' })
  assert.equal(agentBadge(''), null)
  assert.equal(agentBadge('bogus'), null)
  assert.equal(agentPrompt(card({ text: '写代码', due: '2026-12-20' })), '任务：写代码\n到期：2026-12-20')
})

test('日期工具与标签表（TodosView 同源）', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(addDays('2026-03-01', -1), '2026-02-28')
  assert.equal(diffDays('2026-12-17', '2026-12-20'), 3)
  assert.equal(weekDays('2026-12-17')[0], '2026-12-14', '周一开头')
  assert.equal(today().length, 10)
  assert.ok(PROJECT_TEMPLATES.length === 3, '三内置模板保留')
  assert.equal(PROJECT_STATUS_LABELS.active, '进行中')
  assert.equal(TASK_STATUS_LABELS.cancelled, '已取消')
})

test('todoReminderText 时刻口径沿 T-153 原样保留', () => {
  // 无截止日：当天时刻窗口内响，窗口外不响
  assert.equal(todoReminderText({ done: false, due: '', remind: '09:00', text: '甲' }, '2026-12-17', 9 * 60), '甲（今天 09:00）')
  assert.equal(todoReminderText({ done: false, due: '', remind: '09:00', text: '甲' }, '2026-12-17', 9 * 60 + 3), null)
  // 有截止日：截止日该时刻响；逾期今天补响
  assert.equal(todoReminderText({ done: false, due: '2026-12-17', remind: '09:00', text: '甲' }, '2026-12-17', 8 * 60), null)
  assert.equal(todoReminderText({ done: false, due: '2026-12-17', remind: '09:00', text: '甲' }, '2026-12-17', 9 * 60), '甲（今天到期）')
  assert.equal(todoReminderText({ done: false, due: '2026-12-16', remind: '09:00', text: '甲' }, '2026-12-17', 9 * 60), '甲（已过期 2026-12-16）')
  // done 不提醒
  assert.equal(todoReminderText({ done: true, due: '2026-12-17', remind: '09:00', text: '甲' }, '2026-12-17', 9 * 60), null)
})
