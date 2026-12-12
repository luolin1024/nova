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

