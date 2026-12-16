// Projects/Tasks 前端纯函数（PRD docs/prd/2026-12-06-Projects-Tasks-MVP-PRD.md）：
// AI 三命令的提示词与建议解析（对话流走 backend.aiStream，确认闸门在本文件之外——
// 未确认零落库），以及日历月视图的格子计算。全部无副作用，node --test 可测。

import type { Priority, ProjectView, TaskView } from './backend'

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

// ---------- AI 目标拆解（PRD §6-1） ----------

/** 提示词里的「拆成 3 到 8 条」是拆解识别锚（与既有假模型/编排器同一约定） */
export function breakdownPrompt(project: ProjectView): string {
  const goal = project.goal.trim() || project.name.trim()
  return [
    `你是项目助手。请把下面的项目目标拆成 3 到 8 条可执行任务，只输出一个 JSON 数组，`,
    `每项是形如 {"title":"任务标题","priority":"low|medium|high"} 的对象（priority 可省略，默认 medium）。`,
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
  priority: Priority
}

/** 解析模型产出的建议任务集：JSON 数组（字符串或 {title, priority?}），剔空、去重保序、封顶。
 * 解析不了返回空数组（界面提示重试，不落库）。 */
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
    const title = typeof item === 'string' ? item.trim() : typeof (item as { title?: unknown })?.title === 'string' ? (item as { title: string }).title.trim() : ''
    if (!title || seen.has(title)) continue
    seen.add(title)
    const p = typeof item === 'object' && item !== null ? (item as { priority?: unknown }).priority : undefined
    const priority: Priority = p === 'low' || p === 'high' ? p : 'medium'
    out.push({ title, priority })
    if (out.length >= cap) break
  }
  return out
}

// ---------- AI 优先级/依赖建议（PRD §6-2，只读展示，采纳才 patch） ----------

export function priorityPrompt(project: ProjectView, tasks: TaskView[]): string {
  const lines = tasks
    .map(t => {
      const dep = t.due_date ? `，截止 ${t.due_date}` : ''
      const parent = t.parent_id ? '（子任务）' : ''
      return `- [${t.status}] ${t.title}（优先级 ${PRIORITY_LABELS[t.priority] ?? t.priority}${dep}）${parent}`
    })
    .join('\n')
  return [
    '你是项目助手。下面是项目的任务清单。请指出：1) 哪些任务的优先级建议调整（当前值 → 建议值，一句话理由）；',
    '2) 哪些任务之间存在建议的执行先后依赖（A 应在 B 之前完成）。没有建议就直说没有。',
    '这是只读建议，用户逐条确认后才会生效，不要输出 JSON，用中文短句列点。',
    '',
    `项目：${project.name}${project.goal ? `（目标：${project.goal}）` : ''}`,
    '任务清单：',
    lines || '（还没有任务）',
  ].join('\n')
}

// ---------- AI 进度总结（PRD §6-3，产出 md → 用户确认 → 落盘） ----------

const fmtDay = (secs: number) => new Date(secs * 1000).toISOString().slice(0, 10)

export function summaryPrompt(project: ProjectView, tasks: TaskView[], docs: string[]): string {
  const by = (s: string) => tasks.filter(t => t.status === s)
  const done = by('done')
  const doing = by('doing')
  const todo = by('todo')
  const list = (items: TaskView[]) => (items.length ? items.map(t => `- ${t.title}${t.due_date ? `（截止 ${t.due_date}）` : ''}`).join('\n') : '-（无）')
  return [
    '你是项目助手。请根据下面的项目信息写一份本周进度总结，Markdown 格式，',
    '包含「本周完成」「进行中」「待办」与「风险与下一步」四个小节，只写清单里真实存在的内容，不要编造。',
    '用户确认后会把这份总结另存为知识库笔记并关联到本项目。',
    '',
    `# 项目：${project.name}`,
    project.goal ? `目标：${project.goal}` : '',
    `状态：${PROJECT_STATUS_LABELS[project.status] ?? project.status}｜优先级：${PRIORITY_LABELS[project.priority] ?? project.priority}｜创建于 ${fmtDay(project.created_at)}`,
    project.due_date ? `项目截止：${project.due_date}` : '',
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

// ---------- 日历月视图（自绘，复用无新依赖） ----------

/** 一个月的 6×7 格子（周一开头）。月初补齐上周的尾部日期，月末补齐下周的开头日期。
 * 格子是本地时区的 YYYY-MM-DD 串，与任务的 due_date 直接比对。 */
export function monthGrid(year: number, month: number): string[] {
  const pad = (n: number) => String(n).padStart(2, '0')
  const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const first = new Date(year, month - 1, 1)
  // 周一=0 … 周日=6
  const lead = (first.getDay() + 6) % 7
  const start = new Date(year, month - 1, 1 - lead)
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    return iso(d)
  })
}

/** 今天（本地时区）的 YYYY-MM-DD */
export function today(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// ---------- T-57：到期提醒 / 子任务两层 / 项目模板 ----------

/** 到期未清（提醒口径）：有到期日、未完成未取消、due_date <= 今天——当天到期与已过期都算 */
export function isDue(task: Pick<TaskView, 'due_date' | 'status'>, today: string): boolean {
  return !!task.due_date && task.due_date <= today && task.status !== 'done' && task.status !== 'cancelled'
}

/** 过期（行高亮口径）：due_date < 今天且未清 */
export function isOverdue(task: Pick<TaskView, 'due_date' | 'status'>, today: string): boolean {
  return !!task.due_date && task.due_date < today && task.status !== 'done' && task.status !== 'cancelled'
}

/** 看板/清单的两层任务树：扁平列表（后端序）→ 根序列；子任务挂回父节点（父已删的孤儿按根展示，仍是虚线卡） */
export interface TaskNode {
  task: TaskView
  children: TaskView[]
}

export function taskTree(tasks: TaskView[]): TaskNode[] {
  const roots: TaskNode[] = []
  const byParent = new Map<string, TaskView[]>()
  const ids = new Set(tasks.map(t => t.id))
  const orphans: TaskView[] = []
  for (const t of tasks) {
    if (!t.parent_id) roots.push({ task: t, children: [] })
    else if (ids.has(t.parent_id)) byParent.set(t.parent_id, [...(byParent.get(t.parent_id) ?? []), t])
    else orphans.push(t)
  }
  for (const r of roots) r.children = byParent.get(r.task.id) ?? []
  return [...roots, ...orphans.map(t => ({ task: t, children: [] }))]
}

/** 内置项目模板（T-57）：模板 = 预置任务清单，新建项目时逐条建任务 */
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


// ---------- T-57 后半：周·年视图 / 甘特 / 到期前提醒 / Agent 派活 ----------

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

/** 周视图的 7 个格子（周一开头，anchor 所在周），与 monthGrid 同一 ISO 口径 */
export function weekDays(anchor: string): string[] {
  const [y, m, d] = anchor.split('-').map(Number)
  const shift = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
  const monday = addDays(anchor, -shift)
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i))
}

/** 年视图热力（T-57）：某年 12 个月各自的到期任务数（下标 0..11 = 1..12 月） */
export function monthCounts(tasks: Pick<TaskView, 'due_date'>[], year: number): number[] {
  const counts: number[] = new Array(12).fill(0)
  const prefix = String(year)
  for (const t of tasks) {
    if (t.due_date?.startsWith(prefix)) counts[Number(t.due_date.slice(5, 7)) - 1]++
  }
  return counts
}

/** 甘特一行：条形从 offset 天起画 span 天；late = 有到期日且已过期未清 */
export interface GanttRow {
  task: TaskView
  offset: number
  span: number
  late: boolean
}

/** 甘特布局：有开始日或到期日的任务各一行；时间窗 = 最早日期前一天 … 最晚日期后一天。
 * 只画条形不排程（PRD：甘特 = 到期日可视化，不是排期工具）。 */
export function ganttRows(tasks: TaskView[], todayStr: string): { first: string; total: number; rows: GanttRow[] } {
  const dated = tasks
    .filter(t => t.start_date || t.due_date)
    .map(t => {
      const begin = t.start_date || t.due_date!
      const end = t.due_date || t.start_date!
      return { t, begin, end }
    })
  if (dated.length === 0) return { first: todayStr, total: 3, rows: [] }
  let min = dated[0].begin
  let max = dated[0].end
  for (const r of dated) {
    if (r.begin < min) min = r.begin
    if (r.end > max) max = r.end
  }
  const first = addDays(min, -1)
  const total = diffDays(first, addDays(max, 1)) + 1
  const rows = dated.map(({ t, begin, end }) => ({
    task: t,
    offset: diffDays(first, begin),
    span: diffDays(begin, end) + 1,
    late: isOverdue(t, todayStr),
  }))
  return { first, total, rows }
}

/** 到期前提醒的天数窗：提前 3 天起，到期当天与过期未清持续算（每会话每任务一条） */
export const REMINDER_ADVANCE_DAYS = 3

/** 到期提醒文案（T-57）：null = 不提醒。命中 = 3 天内将到期 / 今天到期 / 已过期，均未清。 */
export function dueReminderText(t: Pick<TaskView, 'due_date' | 'status' | 'title'>, todayStr: string): string | null {
  if (!isDue(t, todayStr)) {
    const open = t.status !== 'done' && t.status !== 'cancelled'
    const left = t.due_date && open ? diffDays(todayStr, t.due_date) : 0
    if (left < 1 || left > REMINDER_ADVANCE_DAYS) return null
    return `${t.title}（${left} 天后到期）`
  }
  return t.due_date < todayStr ? `${t.title}（已过期 ${t.due_date}）` : `${t.title}（今天到期）`
}

/** 无截止日每日扫的到点窗（分钟）：60s 轮询到点即响；2 分钟兜轮询/唤起抖动，错过 = 顺延次日 */
const REMINDER_SWEEP_WINDOW_MIN = 2

/** 任务清单提醒文案（T-153，时刻口径）：时刻 = 行上 `@HH:MM`（缺省 09:00）。有截止日 = 截止日
 * 该时刻响（逾期未清：今天该时刻补响，不落回过去；未来到期不到点不响）；无截止日 = 当天该
 * 时刻、已过顺延次日（窗口外不补响）。done 不提醒。null = 现在不到提醒时刻。
 * nowMin = 当天 0 点起的分钟数（调用方注入，纯函数可测）。 */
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

/** tasks.agent_status 的约定值（T-57 Agent 执行联动）：'' | '<state>:<agent_task_id>'，state ∈ running/done/failed/killed */
export function agentBadge(agentStatus: string): { state: 'running' | 'done' | 'failed' | 'killed'; id: string } | null {
  const i = agentStatus.indexOf(':')
  if (i <= 0) return null
  const state = agentStatus.slice(0, i)
  const id = agentStatus.slice(i + 1)
  return state === 'running' || state === 'done' || state === 'failed' || state === 'killed' ? { state, id } : null
}

/** 派活文本（现有 cli 派活 rpc 的 task 参数）：标题 + 到期日 + 备注；只读红线由网关白名单兜底 */
export function agentPrompt(t: Pick<TaskView, 'title' | 'notes' | 'due_date'>): string {
  return [`任务：${t.title}`, t.due_date && `到期：${t.due_date}`, t.notes && `备注：${t.notes}`].filter(Boolean).join('\n')
}
