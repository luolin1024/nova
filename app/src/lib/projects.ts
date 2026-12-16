// 项目卡前端纯函数（PRD docs/prd/2026-12-16-项目重设计.md）：AI 三命令的提示词与建议解析
// （对话流走 backend.aiStream，写盘闸门 = DiffView 确认，未确认零落盘）、看板任务树、
// 甘特布局、四象限映射与到期文案。全部无副作用，node --test 可测。

import type { CardTask, ProjectView, TaskStatus } from './backend'

// ---------- 展示名（看板列头 / 状态芯片） ----------

export const PROJECT_STATUS_LABELS: Record<string, string> = {
  planning: '规划中',
  active: '进行中',
  paused: '已暂停',
  done: '已完成',
  archived: '已归档',
}

export const TASK_STATUS_LABELS: Record<string, string> = {
  todo: '待办',
  doing: '进行中',
  done: '已完成',
  cancelled: '已取消',
}

export const PRIORITY_LABELS: Record<string, string> = { low: '低', medium: '中', high: '高' }

// ---------- AI 目标拆解（采纳 = DiffView 确认后写卡，未确认零落盘） ----------

/** 提示词里的「拆成 3 到 8 条」是拆解识别锚（与既有假模型/编排器同一约定） */
export function breakdownPrompt(project: ProjectView): string {
  const goal = project.goal.trim() || project.name.trim()
  return [
    `你是项目助手。请把下面的项目目标拆成 3 到 8 条可执行任务，只输出一个 JSON 数组，`,
    `每项是形如 {"title":"任务标题"} 的对象。`,
    `不要输出数组以外的任何文字。`,
    ``,
    `项目：${project.name}`,
    goal !== project.name ? `目标：${goal}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export interface Suggestion {
  title: string
}

/** 拆解项的标题剥取（模型产物形状宽容：字符串或 {title}）；其余形状 = 空 */
function suggestionTitle(item: unknown): string {
  if (typeof item === 'string') return item.trim()
  if (typeof item === 'object' && item !== null && 'title' in item) {
    const t = (item as Record<'title', unknown>).title
    if (typeof t === 'string') return t.trim()
  }
  return ''
}

/** 解析模型产出的建议任务集：JSON 数组（字符串或 {title}），剔空、去重保序、封顶。
 * 解析不了返回空数组（界面提示重试，不落盘）。 */
export function parseSuggestions(text: string, cap = 8): Suggestion[] {
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: Suggestion[] = []
  for (const item of raw) {
    const title = suggestionTitle(item)
    if (!title || seen.has(title)) continue
    seen.add(title)
    out.push({ title })
    if (out.length >= cap) break
  }
  return out
}

/** 采纳建议 = 「任务」节的 diff 文本（DiffView 确认后原样落节）。
 * before = 现节内容，after = 现内容 + 追加行（`- [ ] 标题`）。 */
export function breakdownDiff(before: string, titles: string[]): string {
  const lines = before.split('\n').filter(l => l.trim() !== '')
  for (const t of titles) lines.push(`- [ ] ${t}`)
  return lines.join('\n')
}

// ---------- AI 优先级建议（PRD §6：依赖建议随依赖表删，保留只读排序建议） ----------

export function priorityPrompt(project: ProjectView, tasks: CardTask[]): string {
  const lines = tasks
    .map(t => {
      const dep = t.due ? `，截止 ${t.due}` : ''
      const quad = t.important && t.urgent ? '重要×紧急' : t.important ? '重要' : t.urgent ? '紧急' : ''
      return `- [${t.state}] ${t.text}${quad ? `（${quad}）` : ''}${dep}${t.nested ? '（子任务）' : ''}`
    })
    .join('\n')
  return [
    '你是项目助手。下面是项目的任务清单。请指出：哪些任务的执行顺序建议调整、哪些该优先做（一句话理由）。',
    '这是只读建议，用户自行决定是否调整，不要输出 JSON，用中文短句列点。',
    '',
    `项目：${project.name}${project.goal ? `（目标：${project.goal}）` : ''}`,
    '任务清单：',
    lines || '（还没有任务）',
  ].join('\n')
}

// ---------- AI 进度总结（周报，PRD §6：产出 md → DiffView 确认 → 落盘归档） ----------

export function summaryPrompt(project: ProjectView, docs: string[]): string {
  const by = (s: string) => project.tasks.filter(t => t.state === s)
  const done = by('done')
  const doing = by('doing')
  const todo = by('todo')
  const list = (items: CardTask[]) => (items.length ? items.map(t => `- ${t.text}${t.due ? `（截止 ${t.due}）` : ''}`).join('\n') : '-（无）')
  return [
    '你是项目助手。请根据下面的项目信息写一份本周进度总结，Markdown 格式，',
    '包含「本周完成」「进行中」「待办」与「风险与下一步」四个小节，只写清单里真实存在的内容，不要编造。',
    '用户确认后会把这份总结另存为知识库笔记并关联到本项目。',
    '',
    `# 项目：${project.name}`,
    project.goal ? `目标：${project.goal}` : '',
    `状态：${PROJECT_STATUS_LABELS[project.status] ?? project.status}｜优先级：${PRIORITY_LABELS[project.priority] ?? project.priority}`,
    project.due ? `项目截止：${project.due}` : '',
    '',
    `## 已完成（${done.length}）`,
    list(done),
    '',
    `## 进行中（${doing.length}）`,
    list(doing),
    '',
    `## 待办（${todo.length}）`,
    list(todo),
    '',
    docs.length ? `已关联文档：${docs.join('、')}` : '（尚未关联文档）',
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------- 日历已删（PRD §6：与任务清单周·日视图重复）；周工具留给任务清单 ----------

/** 今天（本地时区）的 YYYY-MM-DD */
export function today(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** ISO 日期 ±n 天（本地时区安全：先拆字段再走 UTC 差值，避开夏令时跳变） */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
}

/** 两个 ISO 日期相差几天（to - from） */
export function diffDays(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number)
  const [ty, tm, td] = to.split('-').map(Number)
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000)
}

/** 周视图的 7 个格子（周一开头，anchor 所在周），与任务清单时间视图同一 ISO 口径 */
export function weekDays(anchor: string): string[] {
  const [y, m, d] = anchor.split('-').map(Number)
  const shift = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
  const monday = addDays(anchor, -shift)
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i))
}

// ---------- 到期 / 状态口径 ----------

/** 到期未清（提醒口径）：有截止、未完成未取消、due <= 今天 */
export function isDue(task: Pick<CardTask, 'due' | 'state'>, todayStr: string): boolean {
  return !!task.due && task.due <= todayStr && task.state !== 'done' && task.state !== 'cancelled'
}

/** 过期（行高亮口径）：due < 今天且未清 */
export function isOverdue(task: Pick<CardTask, 'due' | 'state'>, todayStr: string): boolean {
  return !!task.due && task.due < todayStr && task.state !== 'done' && task.state !== 'cancelled'
}

/** 看板的两层任务树：扁平列表（md 行序）→ 根序列；嵌套行（缩进一层）挂回父节点 */
export interface TaskNode {
  task: CardTask
  children: CardTask[]
}

export function taskTree(tasks: CardTask[]): TaskNode[] {
  const roots: TaskNode[] = []
  const byParent = new Map<CardTask, CardTask[]>()
  for (const t of tasks) {
    if (!t.nested) roots.push({ task: t, children: [] })
    else {
      const parent = roots.length ? roots[roots.length - 1].task : null
      if (parent) byParent.set(parent, [...(byParent.get(parent) ?? []), t])
      else roots.push({ task: t, children: [] })
    }
  }
  for (const r of roots) r.children = byParent.get(r.task) ?? []
  return roots
}

/** 内置项目模板（沿用 T-57）：模板 = 预置任务清单，新建项目时逐条落成勾选行 */
export interface ProjectTemplate {
  id: string
  name: string
  tasks: string[]
}

export const PROJECT_TEMPLATES: ProjectTemplate[] = [
  { id: 'weekly-report', name: '周报', tasks: ['收集本周进展与数据', '整理本周完成事项', '撰写周报正文', '发送周报并收集反馈'] },
  { id: 'reading-plan', name: '读书计划', tasks: ['选定书目并列阅读清单', '拆分每周阅读章节', '每周输出读书笔记', '读后写一篇总结'] },
  { id: 'project-retro', name: '项目复盘', tasks: ['回顾目标与实际结果', '收集过程数据与反馈', '总结做得好与待改进', '沉淀改进行动项'] },
]

// ---------- 甘特（保留：到期日可视化，只画条形不排程；卡内任务只有截止日，单日条） ----------

/** 甘特一行：条形落在截止日；late = 已过期未清 */
export interface GanttRow {
  task: CardTask
  offset: number
  span: number
  late: boolean
}

/** 甘特布局：有截止日的任务各一行；时间窗 = 最早日期前一天 … 最晚日期后一天 */
export function ganttRows(tasks: CardTask[], todayStr: string): { first: string; total: number; rows: GanttRow[] } {
  const dated = tasks.filter(t => t.due)
  if (dated.length === 0) return { first: todayStr, total: 3, rows: [] }
  let min = dated[0].due
  let max = dated[0].due
  for (const t of dated) {
    if (t.due < min) min = t.due
    if (t.due > max) max = t.due
  }
  const first = addDays(min, -1)
  const total = diffDays(first, addDays(max, 1)) + 1
  const rows = dated.map(t => ({
    task: t,
    offset: diffDays(first, t.due),
    span: 1,
    late: isOverdue(t, todayStr),
  }))
  return { first, total, rows }
}

// ---------- 到期提醒（项目任务进任务清单提醒链，同口径） ----------

/** 到期提醒文案：null = 不提醒。命中 = 已过期 / 今天到期（3 天窗与任务清单共用 dueReminderText 家族） */
export function dueReminderText(t: Pick<CardTask, 'due' | 'state' | 'text'>, todayStr: string): string | null {
  const open = t.state !== 'done' && t.state !== 'cancelled'
  if (!t.due || !open) return null
  if (t.due < todayStr) return `${t.text}（已过期 ${t.due}）`
  if (t.due === todayStr) return `${t.text}（今天到期）`
  return null
}

/** 无截止日每日扫的到点窗（分钟）：60s 轮询到点即响；2 分钟兜轮询/唤起抖动，错过 = 顺延次日 */
const REMINDER_SWEEP_WINDOW_MIN = 2

/** 任务清单提醒文案（T-153 时刻口径，TodosView 消费；T-162 沿旧约原样保留）：
 * 时刻 = 行上 `@HH:MM`（缺省 09:00）。有截止日 = 截止日该时刻响（逾期未清：今天该时刻补响，
 * 不落回过去；未来到期不到点不响）；无截止日 = 当天该时刻、已过顺延次日（窗口外不补响）。
 * done 不提醒。nowMin = 当天 0 点起的分钟数（调用方注入，纯函数可测）。 */
export function todoReminderText(t: { done: boolean; due: string; remind: string; text: string }, todayStr: string, nowMin: number): string | null {
  if (t.done) return null
  const hm = /^\d{2}:\d{2}$/.test(t.remind) ? t.remind : '09:00'
  const at = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))
  if (t.due === '') {
    if (nowMin < at || nowMin >= at + REMINDER_SWEEP_WINDOW_MIN) return null
    return `${t.text}（今天 ${hm}）`
  }
  if (t.due > todayStr || nowMin < at) return null
  return t.due < todayStr ? `${t.text}（已过期 ${t.due}）` : `${t.text}（今天到期）`
}

// ---------- 派活（T-57 语义沿旧约；agent_status 缓存按 (路径, 文本) 重连） ----------

/** todos.agent_status 的约定值：'' | '<state>:<agent_task_id>'，state ∈ running/done/failed/killed */
export function agentBadge(agentStatus: string): { state: 'running' | 'done' | 'failed' | 'killed'; id: string } | null {
  const i = agentStatus.indexOf(':')
  if (i <= 0) return null
  const state = agentStatus.slice(0, i)
  const id = agentStatus.slice(i + 1)
  return state === 'running' || state === 'done' || state === 'failed' || state === 'killed' ? { state, id } : null
}

/** 派活文本（cli 派活 rpc 的 task 参数）：标题 + 截止日 */
export function agentPrompt(t: Pick<CardTask, 'text' | 'due'>): string {
  return [`任务：${t.text}`, t.due && `到期：${t.due}`].filter(Boolean).join('\n')
}

/** 任务在状态机上的合法下一步（PRD §4：UI 只画合法按钮，非法拖拽 Rust 拒绝） */
export function nextTaskStatuses(status: TaskStatus): TaskStatus[] {
  switch (status) {
    case 'todo':
      return ['doing', 'cancelled']
    case 'doing':
      return ['todo', 'done', 'cancelled']
    case 'done':
      return ['doing', 'todo']
    case 'cancelled':
      return ['done', 'todo']
    default:
      return []
  }
}
