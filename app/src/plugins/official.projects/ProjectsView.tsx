import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { backend, onAgentTask, type ActivityView, type ProjectView, type Priority, type TaskStatus, type TaskView } from '../../lib/backend'
import { cls, toast } from '../../lib/store'
import {
  PROJECT_TEMPLATES,
  PRIORITY_LABELS,
  PROJECT_STATUS_LABELS,
  TASK_STATUS_LABELS,
  addDays,
  agentBadge,
  agentPrompt,
  breakdownPrompt,
  diffDays,
  dueReminderText,
  ganttRows,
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
  type TaskNode,
} from '../../lib/projects'
import { RunPanel } from './RunPanel'

/** 项目视图顶层正交字段（PRD 2026-12-06）：项目列表页 + 项目详情页（看板/日历/时间线/文档/AI 助手）。
 * 全部数据经 projects.rs 命令面；活动时间线由 Rust 在状态变更时写入，这里只读。 */

interface Props {
  root: string
  /** 知识库笔记清单（文档关联区数据源） */
  metas: { path: string; title: string }[]
  /** 打开关联文档：切回知识库视图并打开该篇 */
  onOpenDoc(path: string): void
}

/** 一次突变后的共同收尾：拉一遍项目与任务。刷新期间保留旧数据（详情页不闪回列表） */
function useProjectData(root: string) {
  const [projects, setProjects] = useState<ProjectView[] | null>(null)
  const [tasks, setTasks] = useState<TaskView[] | null>(null)
  const [listError, setListError] = useState<string[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let alive = true
    // 病类 C（docs/error-handling.md）：逐项容错——单项失败不拖垮整页，失败项标错可重试（FileTree 口径）
    void Promise.allSettled([backend.projectList(root), backend.taskList(root)]).then(([p, t]) => {
      if (!alive) return
      const errs: string[] = []
      const settle = <T,>(res: PromiseSettledResult<T[]>, set: (v: T[]) => void, label: string) => {
        if (res.status === 'fulfilled') set(res.value)
        else {
          set([]) // 失败项收缩：空态 + 错误横幅
          errs.push(`${label}读取失败：${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
        }
      }
      settle(p, setProjects, '项目列表')
      settle(t, setTasks, '任务列表')
      setListError(errs)
    })
    return () => {
      alive = false
    }
  }, [root, tick])
  const refresh = useCallback(() => setTick(t => t + 1), [])
  return { projects, tasks, listError, refresh }
}

/** T-57 到期提醒：3 天内将到期 / 今天到期 / 已过期未清 → 系统通知（渲染层 HTML5 Notification，Electron 壳直达原生气泡）。
 * 每任务每文案每会话最多一条；权限未询问时在有到期任务那天申请。 */
function useDueReminders(tasks: TaskView[] | null) {
  const seen = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!tasks) return
    const t0 = today()
    const due = tasks
      .map(t => ({ t, body: dueReminderText(t, t0) }))
      .filter((x): x is { t: TaskView; body: string } => !!x.body && !seen.current.has(`${x.t.id}|${x.body}`))
    if (due.length === 0) return
    for (const x of due) seen.current.add(`${x.t.id}|${x.body}`)
    if (!('Notification' in window)) return
    const fire = () => {
      if (Notification.permission !== 'granted') return
      // ponytail: 提醒仅在应用开着时触发（无后台轮询）；跨会话静默，够用再上主进程常驻
      for (const x of due.slice(0, 5)) {
        const n = new Notification('任务到期', { body: x.body })
        n.onclick = () => window.focus()
      }
    }
    if (Notification.permission === 'default') void Notification.requestPermission().then(fire)
    else fire()
  }, [tasks])
}

const STATUS_DOT: Record<string, string> = {
  planning: 'bg-faint',
  active: 'bg-ok',
  paused: 'bg-warning',
  done: 'bg-accent',
  archived: 'bg-line',
}
const TASK_DOT: Record<string, string> = {
  todo: 'bg-faint',
  doing: 'bg-ok',
  done: 'bg-accent',
  cancelled: 'bg-line',
}

/** Agent 回填徽标（T-57）：tasks.agent_status 的展示名 */
const AGENT_BADGE_LABELS: Record<string, string> = { running: 'Agent 运行中', done: 'Agent 已完成', failed: 'Agent 失败', killed: 'Agent 已停止' }

function StatusChip({ status }: { status: string }) {
  const labels = status in TASK_STATUS_LABELS ? TASK_STATUS_LABELS : PROJECT_STATUS_LABELS
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
      <span className={cls('h-1.5 w-1.5 rounded-full', (TASK_DOT[status] ?? STATUS_DOT[status]) ?? 'bg-faint')} />
      {labels[status] ?? status}
    </span>
  )
}

function PriorityChip({ priority }: { priority: Priority }) {
  return (
    <span
      className={cls(
        'rounded-full px-2 py-0.5 text-caption',
        priority === 'high' ? 'bg-danger-soft text-danger' : priority === 'low' ? 'bg-line-soft text-faint' : 'bg-accent-soft text-accent-ink',
      )}
    >
      {PRIORITY_LABELS[priority] ?? priority}
    </span>
  )
}

/** T-98③（T-57 补 UI 入口）：到期日行内编辑。有日期 = 文本（点改，逾期红沿用 isOverdue）；
 * 无日期 = 悬停「＋到期」。原生 date input，选定即存（选空 = 清除）；通知链路 useDueReminders 不动。 */
function DueDateEdit({ root, task, onChanged, overdue = false }: { root: string; task: TaskView; onChanged(): void; overdue?: boolean }) {
  const [editing, setEditing] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) ref.current?.showPicker?.()
  }, [editing])
  const commit = (v: string) => {
    setEditing(false)
    if (v === task.due_date) return
    void backend.taskPatch(root, task.id, { due_date: v }).then(onChanged).catch(e => toast(e instanceof Error ? e.message : String(e)))
  }
  if (editing) {
    return (
      <input
        ref={ref}
        type="date"
        autoFocus
        defaultValue={task.due_date}
        aria-label={`到期日：${task.title}`}
        onChange={e => commit(e.target.value)}
        onBlur={() => setEditing(false)}
        className="flex-none rounded-sm border border-line bg-panel px-1 text-caption text-ink outline-none focus:border-accent"
      />
    )
  }
  if (task.due_date) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        title="点击修改到期日"
        className={cls(
          'flex-none text-caption transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink',
          overdue ? 'font-medium text-danger' : 'text-faint',
        )}
      >
        {task.due_date}
      </button>
    )
  }
  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      aria-label={`设置到期日：${task.title}`}
      className="flex-none text-caption text-faint opacity-0 transition-opacity duration-(--nova-duration-fast) ease-standard group-hover:opacity-100 hover:text-accent-ink"
    >
      ＋到期
    </button>
  )
}

/** PRD §3 状态流转：给定当前状态，列出允许去的下一步（详情页的一排小按钮） */
function nextProjectStatuses(status: string): string[] {
  switch (status) {
    case 'planning':
      return ['active', 'archived']
    case 'active':
      return ['paused', 'done', 'archived']
    case 'paused':
      return ['active', 'done', 'archived']
    case 'done':
      return ['archived']
    case 'archived':
      return ['active']
    default:
      return []
  }
}

/** 任务的合法流转表（PRD §3）：UI 只画合法按钮，非法拖拽由 Rust 拒绝 */
function nextTaskStatuses(status: string): string[] {
  switch (status) {
    case 'todo':
      return ['doing']
    case 'doing':
      return ['todo', 'done', 'cancelled']
    case 'done':
      return ['doing']
    case 'cancelled':
      return ['todo']
    default:
      return []
  }
}

/** 项目列表页 + 详情页的顶层切换 */
export function ProjectsView({ root, metas, onOpenDoc }: Props) {
  const { projects, tasks, listError, refresh } = useProjectData(root)
  const [openId, setOpenId] = useState<string | null>(null)
  useDueReminders(tasks)
  /** T-57 Agent 执行联动：订阅 `agent-task` 终态事件，把结果回填派过活的任务卡（只读现有命令结果） */
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onAgentTask(p => {
      if (p.type !== 'done' && p.type !== 'failed' && p.type !== 'killed') return
      const hit = (tasksRef.current ?? []).find(t => t.agent_status === `running:${p.task_id}`)
      if (!hit) return
      backend
        .taskPatch(root, hit.id, { agent_status: `${p.type}:${p.task_id}` })
        .then(() => {
          refresh()
          toast(p.type === 'done' ? `Agent 已完成：${hit.title}` : `Agent ${p.type === 'failed' ? '失败' : '已停止'}：${hit.title}`)
        })
        .catch(e => toast(e instanceof Error ? e.message : String(e)))
    }).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [root, refresh])
  /** 新建项目的模板选择（T-57：模板 = 预置任务清单） */
  const [tplId, setTplId] = useState('')
  /** 新建项目的行内输入（不用 window.prompt：WebView2 脚本对话框不可靠，行内即达也更符合 2 秒直达） */
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const project = projects?.find(p => p.id === openId) ?? null
  const projectTasks = useMemo(() => (tasks ?? []).filter(t => t.project_id === openId), [tasks, openId])

  const createProject = useCallback(() => {
    const name = newName.trim()
    if (!name) return
    setNewName('')
    setCreating(false)
    const template = PROJECT_TEMPLATES.find(t => t.id === tplId)
    backend
      .projectCreate(root, name)
      .then(async p => {
        if (template) for (const title of template.tasks) await backend.taskCreate(root, p.id, title)
        refresh()
        setOpenId(p.id)
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }, [root, newName, tplId, refresh])

  if (project && projects && tasks) {
    return (
      <ProjectDetail
        root={root}
        project={project}
        tasks={projectTasks}
        metas={metas}
        onBack={() => setOpenId(null)}
        onChanged={refresh}
        onOpenDoc={onOpenDoc}
      />
    )
  }

  const myTasks = (tasks ?? []).filter(t => t.project_id === '')
  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="项目视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">项目</h2>
        {projects && <span className="text-small text-faint">{projects.length} 个</span>}
        <button
          type="button"
          onClick={() => setCreating(v => !v)}
          className="ml-auto rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          新建项目
        </button>
      </div>
      {creating && (
        <div className="mb-4 flex gap-2">
          <input
            autoFocus
            value={newName}
            aria-label="项目名称"
            placeholder="项目名称，回车创建…"
            onChange={e => setNewName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') createProject()
              if (e.key === 'Escape') setCreating(false)
            }}
            className="min-w-0 flex-1 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
          <select
            value={tplId}
            aria-label="项目模板"
            onChange={e => setTplId(e.target.value)}
            className="flex-none rounded-sm border border-line bg-panel px-2 py-1 text-small text-muted outline-none focus:border-accent"
          >
            <option value="">空白项目</option>
            {PROJECT_TEMPLATES.map(t => (
              <option key={t.id} value={t.id}>
                模板：{t.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={createProject}
            className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink"
          >
            创建
          </button>
        </div>
      )}

      {listError.length > 0 && (
        <div className="mb-4 rounded-sm border border-warning/40 bg-panel px-3 py-2" aria-label="列表读取失败">
          {listError.map(msg => (
            <p key={msg} className="text-small text-warning">{msg}</p>
          ))}
          <button type="button" onClick={refresh} className="mt-1 rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink">
            重试
          </button>
        </div>
      )}

      {!root ? null : projects === null || tasks === null ? (
        <p className="text-small text-faint">加载中…</p>
      ) : projects.length === 0 ? (
        <p className="text-small text-faint">还没有项目。目标、任务、进度总结都在这里管理，点「新建项目」开始。</p>
      ) : (
        <ul className="space-y-2">
          {projects.map(p => {
            const own = tasks.filter(t => t.project_id === p.id)
            const done = own.filter(t => t.status === 'done').length
            return (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => setOpenId(p.id)}
                  className="block w-full rounded-md border border-line bg-panel px-3.5 py-2.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent"
                >
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{p.name}</span>
                    <StatusChip status={p.status} />
                    <PriorityChip priority={p.priority} />
                  </div>
                  <div className="mt-1 flex items-center gap-3 text-caption text-faint">
                    {p.goal && <span className="min-w-0 truncate">{p.goal}</span>}
                    {p.due_date && <span>截止 {p.due_date}</span>}
                    <span className="tabular-nums">
                      任务 {done}/{own.length}
                    </span>
                  </div>
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {/* 我的任务：聚合未归属任何项目的任务（PRD 验收 10） */}
      <div className="mt-8">
        <div className="mb-2 flex items-baseline gap-3">
          <h3 className="text-title font-semibold text-ink">我的任务</h3>
          {tasks && <span className="text-small text-faint">{myTasks.length} 条</span>}
        </div>
        <MyTasks root={root} tasks={myTasks} onChanged={refresh} />
      </div>
    </div>
  )
}

/** 我的任务（project_id=''）：一行一条，行内完成/删除 */
function MyTasks({ root, tasks, onChanged }: { root: string; tasks: TaskView[]; onChanged(): void }) {
  const [title, setTitle] = useState('')
  /** 折叠的父任务（T-57 子任务两层：清单行缩进两层，父行可折叠） */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const toggle = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const todayStr = today()
  const tree = useMemo(() => taskTree(tasks), [tasks])
  const create = async () => {
    const t = title.trim()
    if (!t) {
      toast('名称不能为空')
      return
    }
    try {
      await backend.taskCreate(root, '', t)
      setTitle('')
      onChanged()
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }
  /** 两层清单：根行 + 缩进的子行（子行无孙，DB 一层封顶） */
  const renderItem = (node: TaskNode, depth: number) => {
    const t = node.task
    const overdue = isOverdue(t, todayStr)
    const folded = collapsed.has(t.id)
    return (
      <Fragment key={t.id}>
        <li
          className={cls('group flex items-center gap-2 border-b border-line-soft py-1.5', overdue && 'rounded-sm bg-danger-soft/40 pr-1.5')}
          style={{ marginLeft: depth * 16 }}
        >
          {node.children.length > 0 ? (
            <button
              type="button"
              aria-label={folded ? `展开子任务 ${t.title}` : `折叠子任务 ${t.title}`}
              onClick={() => toggle(t.id)}
              className="flex-none w-3.5 text-caption text-faint hover:text-accent-ink"
            >
              {folded ? '▸' : '▾'}
            </button>
          ) : (
            <span className="flex-none w-3.5" />
          )}
          <button
            type="button"
            title={t.status === 'done' ? '重新打开' : '完成'}
            onClick={() =>
              void backend
                .taskMoveStatus(root, t.id, t.status === 'done' ? 'doing' : 'done')
                .then(onChanged)
                .catch(e => toast(e instanceof Error ? e.message : String(e)))
            }
            className={cls(
              'flex h-4 w-4 flex-none items-center justify-center rounded-full border',
              t.status === 'done' ? 'border-accent bg-accent text-inverse' : 'border-line hover:border-accent',
            )}
          >
            {t.status === 'done' && (
              <svg className="h-2.5 w-2.5" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 8.5l3.5 3.5L13 5" fill="none" stroke="currentColor" strokeWidth="2" />
              </svg>
            )}
          </button>
          <span className={cls('min-w-0 flex-1 truncate text-small text-ink', t.status === 'done' && 'text-faint line-through')}>{t.title}</span>
          <DueDateEdit root={root} task={t} onChanged={onChanged} overdue={overdue} />
          <button
            type="button"
            aria-label={`删除任务 ${t.title}`}
            onClick={() => void backend.taskDelete(root, t.id).then(onChanged).catch(() => {})}
            className="flex-none text-caption text-faint hover:text-danger"
          >
            删除
          </button>
        </li>
        {!folded && node.children.map(c => renderItem({ task: c, children: [] }, depth + 1))}
      </Fragment>
    )
  }
  return (
    <div>
      <div className="mb-2 flex gap-2">
        <input
          value={title}
          aria-label="我的任务标题"
          placeholder="加一条只属于你的任务…"
          onChange={e => setTitle(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') void create()
          }}
          className="min-w-0 flex-1 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => void create()}
          className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          添加
        </button>
      </div>
      {tasks.length === 0 ? <p className="text-small text-faint">没有未归属的任务。</p> : <ul>{tree.map(n => renderItem(n, 0))}</ul>}
    </div>
  )
}

// ---------- 项目详情页 ----------

const TABS = ['看板', '甘特', '日历', '时间线', '文档', 'AI 助手', '运行'] as const
type Tab = (typeof TABS)[number]

function ProjectDetail({
  root,
  project,
  tasks,
  metas,
  onBack,
  onChanged,
  onOpenDoc,
}: {
  root: string
  project: ProjectView
  tasks: TaskView[]
  metas: { path: string; title: string }[]
  onBack(): void
  onChanged(): void
  onOpenDoc(path: string): void
}) {
  const [tab, setTab] = useState<Tab>('看板')
  /** 运行面板的当前任务（看板卡片的「运行」按钮直达时设置） */
  const [runTaskId, setRunTaskId] = useState<string | null>(null)
  /** 删除的两步确认（不用 window.confirm：行内二次点击即达） */
  const [confirmDelete, setConfirmDelete] = useState(false)
  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))

  const patch = async (fields: Parameters<typeof backend.projectPatch>[2]) => {
    try {
      await backend.projectPatch(root, project.id, fields)
      onChanged()
    } catch (e) {
      err(e)
    }
  }
  const removeProject = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    try {
      await backend.projectDelete(root, project.id)
      toast('项目已删除，任务保留')
      onBack()
      onChanged()
    } catch (e) {
      err(e)
    }
  }

  return (
    <div className="mx-auto max-w-measure-focus px-7.5 pb-30 pt-8.5" aria-label="项目详情">
      <div className="mb-1 flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
        >
          <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3L5 8l5 5" />
          </svg>
          项目列表
        </button>
        <div className="ml-auto flex items-center gap-1.5">
          {nextProjectStatuses(project.status).map(s => (
            <button
              key={s}
              type="button"
              onClick={() => void patch({ status: s as ProjectView['status'] })}
              className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
            >
              → {PROJECT_STATUS_LABELS[s] ?? s}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void removeProject()}
            onBlur={() => setConfirmDelete(false)}
            className={cls('rounded-sm px-1.5 py-0.5 text-caption', confirmDelete ? 'bg-danger text-inverse font-medium' : 'text-faint hover:text-danger')}
          >
            {confirmDelete ? '确认删除？任务将落入我的任务' : '删除项目'}
          </button>
        </div>
      </div>

      <h2
        contentEditable
        suppressContentEditableWarning
        aria-label="项目名称"
        className="text-headline font-semibold text-ink outline-none focus:underline"
        onBlur={e => {
          const name = e.currentTarget.textContent?.trim() ?? ''
          if (name && name !== project.name) void patch({ name })
          else e.currentTarget.textContent = project.name
        }}
      >
        {project.name}
      </h2>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-small text-muted">
        <StatusChip status={project.status} />
        <PriorityChip priority={project.priority} />
        {project.due_date && <span className="text-faint">截止 {project.due_date}</span>}
        <span className="text-faint tabular-nums">任务 {tasks.filter(t => t.status === 'done').length}/{tasks.length}</span>
      </div>
      <p
        contentEditable
        suppressContentEditableWarning
        aria-label="项目目标"
        className="mt-2 text-small text-muted outline-none empty:before:content-['点这里写下目标一句话…'] empty:text-faint focus:underline"
        onBlur={e => {
          const goal = e.currentTarget.textContent?.trim() ?? ''
          if (goal !== project.goal) void patch({ goal })
        }}
      >
        {project.goal}
      </p>

      {/* 仓库关联（Agent Gateway PRD §1）：claude 运行时的执行目录；置空即解绑 */}
      <div className="mt-1.5 flex items-center gap-2 text-caption">
        <span className="flex-none text-faint">仓库：</span>
        {project.repo_path ? (
          <span className="min-w-0 truncate text-muted" title={project.repo_path}>
            {project.repo_path}
          </span>
        ) : (
          <span className="text-faint">未关联（claude 运行时需要）</span>
        )}
        <button
          type="button"
          aria-label="关联仓库"
          onClick={async () => {
            const dir = await backend.pickFolder('选择项目关联的代码仓库目录')
            if (dir) await patch({ repo_path: dir })
          }}
          className="flex-none rounded-sm border border-line px-2 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          {project.repo_path ? '更换' : '关联仓库'}
        </button>
        {project.repo_path && (
          <button type="button" onClick={() => void patch({ repo_path: '' })} className="flex-none rounded-sm px-1.5 py-0.5 text-faint hover:text-danger">
            解除
          </button>
        )}
      </div>

      {/* 成员（T-57 只读预留）：真协作后置，先看得到名单 */}
      <div className="mt-1.5 flex items-center gap-2 text-caption">
        <span className="flex-none text-faint">成员：</span>
        {project.members.length === 0 ? (
          <span className="text-faint">暂无（团队协作后置，字段已预留）</span>
        ) : (
          project.members.map(m => (
            <span key={m} className="rounded-full border border-line bg-panel px-2 py-0.5 text-muted">
              {m}
            </span>
          ))
        )}
      </div>

      <div role="tablist" aria-label="项目分区" className="mt-5 flex gap-1 border-b border-line-soft">
        {TABS.map(t => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cls(
              'rounded-t-md px-3 py-1.5 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
              tab === t ? 'border-b-2 border-accent font-medium text-accent-ink' : 'text-muted hover:text-ink',
            )}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === '看板' && <Kanban root={root} project={project} tasks={tasks} onChanged={onChanged} onRun={id => { setRunTaskId(id); setTab('运行') }} />}
      {tab === '日历' && <CalendarView tasks={tasks} />}
      {tab === '时间线' && <Timeline root={root} project={project} />}
      {tab === '文档' && <DocsArea root={root} project={project} metas={metas} onChanged={onChanged} onOpenDoc={onOpenDoc} />}
      {tab === '甘特' && <GanttView tasks={tasks} />}
      {tab === 'AI 助手' && <AiAssistant root={root} project={project} tasks={tasks} onChanged={onChanged} />}
      {tab === '运行' && (
        <RunPanel root={root} project={project} tasks={tasks} taskId={runTaskId} onTaskIdChange={setRunTaskId} onChanged={onChanged} onOpenDoc={onOpenDoc} />
      )}
    </div>
  )
}

// ---------- 看板（原生 HTML5 DnD：拖拽语义 = 改状态，非法拖拽 Rust 拒绝后弹回） ----------

const KANBAN_COLS: TaskStatus[] = ['todo', 'doing', 'done', 'cancelled']
const TASK_MIME = 'application/x-nova-task'

function Kanban({ root, project, tasks, onChanged, onRun }: { root: string; project: ProjectView; tasks: TaskView[]; onChanged(): void; onRun(taskId: string): void }) {
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null)
  /** T-98⑤ 拖拽插入指示线（仅视觉提示，不改落点语义）：dragId = 手里这张；overCard = 正压着的目标卡 */
  const [dragId, setDragId] = useState<string | null>(null)
  const [overCard, setOverCard] = useState<string | null>(null)
  /** 折叠的父任务（T-57 子任务两层：子卡缩进嵌在父卡下） */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))
  const toggle = (id: string) =>
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  /** 列背景 drop（T-57 排序语义）：同列 = 排到列尾，跨列 = 改状态（Rust 拒非法流转后弹回） */
  const dropColumn = (to: TaskStatus) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(null)
    setOverCard(null)
    setDragId(null)
    const id = e.dataTransfer.getData(TASK_MIME)
    if (!id) return
    const from = tasks.find(t => t.id === id)?.status
    if (!from) return
    if (from === to) void backend.taskReorder(root, id, '').then(onChanged).catch(err)
    else void backend.taskMoveStatus(root, id, to).then(onChanged).catch(err)
  }
  /** 卡片 drop：同列 = 排到该卡之前，跨列 = 改状态（落目标列列尾） */
  const dropCard = (target: TaskView) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(null)
    setOverCard(null)
    setDragId(null)
    const id = e.dataTransfer.getData(TASK_MIME)
    if (!id || id === target.id) return
    if (tasks.find(t => t.id === id)?.status === target.status) void backend.taskReorder(root, id, target.id).then(onChanged).catch(err)
    else void backend.taskMoveStatus(root, id, target.status).then(onChanged).catch(err)
  }

  const createTask = async (title: string, due = '') => {
    try {
      await backend.taskCreate(root, project.id, title, { due_date: due })
      onChanged()
    } catch (e) {
      err(e)
    }
  }

  /** 手里这张的来源列：插入线只在同列画（跨列 drop 语义 = 落列尾，画线会撒谎） */
  const dragFrom = dragId ? tasks.find(t => t.id === dragId)?.status ?? null : null
  const dragCard = (phase: 'start' | 'over' | 'end', t: TaskView) => {
    if (phase === 'start') setDragId(t.id)
    else if (phase === 'over') setOverCard(t.id === dragId ? null : t.id)
    else {
      setDragId(null)
      setOverCard(null)
    }
  }
  return (
    <div className="mt-4 flex gap-3 overflow-x-auto pb-4" aria-label="看板">
      {KANBAN_COLS.map(status => {
        const own = tasks.filter(t => t.status === status)
        const tree = taskTree(own)
        return (
          <div
            key={status}
            data-status={status}
            onDragOver={e => {
              if (!e.dataTransfer.types.includes(TASK_MIME)) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setDragOver(status)
            }}
            onDragLeave={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setDragOver(null)
                setOverCard(null)
              }
            }}
            onDrop={dropColumn(status)}
            className={cls(
              'flex w-44 flex-none flex-col rounded-md border bg-paper-soft p-2 transition-colors duration-(--nova-duration-fast) ease-standard',
              dragOver === status ? 'border-accent bg-accent-soft/40' : 'border-line',
            )}
          >
            <div className="mb-2 flex items-center gap-1.5 px-1">
              <StatusChip status={status} />
              <span className="text-caption text-faint tabular-nums">{own.length}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {tree.map(n => (
                <div key={n.task.id}>
                  {dragFrom === status && overCard === n.task.id && <div aria-hidden className="h-0.5 flex-none rounded-full bg-accent" />}
                  <TaskCard
                    root={root}
                    task={n.task}
                    onRun={onRun}
                    onChanged={onChanged}
                    err={err}
                    onDropCard={dropCard}
                    onCardDrag={dragCard}
                    toggle={n.children.length > 0 ? () => toggle(n.task.id) : undefined}
                    open={!collapsed.has(n.task.id)}
                    childCount={n.children.length}
                  />
                  {!collapsed.has(n.task.id) && n.children.length > 0 && (
                    <div className="ml-4 mt-1.5 flex flex-col gap-1.5">
                      {n.children.map(c => (
                        <Fragment key={c.id}>
                          {dragFrom === status && overCard === c.id && <div aria-hidden className="h-0.5 flex-none rounded-full bg-accent" />}
                          <TaskCard root={root} task={c} onRun={onRun} onChanged={onChanged} err={err} onDropCard={dropCard} onCardDrag={dragCard} nested />
                        </Fragment>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {status === 'todo' && <NewTaskInput placeholder="新任务，回车创建…" onCommit={title => void createTask(title)} />}
            {status !== 'todo' && own.length === 0 && <p className="px-1 py-3 text-caption text-faint">拖任务到这里</p>}
          </div>
        )
      })}
    </div>
  )
}

/** 看板卡（T-57）：拖拽 = 状态/排序、合法流转按钮、父卡折叠头、过期日期红标、派给 Agent */
function TaskCard({
  root,
  task,
  onRun,
  onChanged,
  err,
  onDropCard,
  onCardDrag,
  toggle,
  open = true,
  childCount = 0,
  nested = false,
}: {
  root: string
  task: TaskView
  onRun(taskId: string): void
  onChanged(): void
  err(e: unknown): void
  onDropCard(target: TaskView): (e: DragEvent<HTMLDivElement>) => void
  /** 拖拽相位上报：start=拿起、over=压到这张卡上、end=松手/取消（驱动插入线，T-98⑤） */
  onCardDrag?(phase: 'start' | 'over' | 'end', task: TaskView): void
  toggle?(): void
  open?: boolean
  childCount?: number
  nested?: boolean
}) {
  /** T-57 Agent 执行联动：「派给 Agent」走现有 cli 派活 rpc（agent_spawn），快照 id 回填任务卡 */
  const [spawning, setSpawning] = useState(false)
  const badge = agentBadge(task.agent_status)
  const dispatchAgent = () => {
    setSpawning(true)
    backend
      .agentSpawn(root, agentPrompt(task))
      .then(v => backend.taskPatch(root, task.id, { agent_status: `running:${v.id}` }).then(onChanged))
      .catch(e => err(e))
      .finally(() => setSpawning(false))
  }
  return (
    <div
      draggable
      onDragStart={e => {
        e.dataTransfer.setData(TASK_MIME, task.id)
        e.dataTransfer.effectAllowed = 'move'
        onCardDrag?.('start', task)
      }}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes(TASK_MIME)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        onCardDrag?.('over', task)
      }}
      onDrop={onDropCard(task)}
      onDragEnd={() => onCardDrag?.('end', task)}
      className={cls(
        'group rounded-sm border border-line bg-panel px-2.5 py-2 shadow-card transition-opacity duration-(--nova-duration-fast) ease-standard active:opacity-70',
        (nested || task.parent_id) && 'border-dashed',
        nested && 'py-1.5',
      )}
    >
      <div className="flex items-start gap-1.5">
        {toggle && (
          <button
            type="button"
            aria-label={open ? '折叠子任务' : '展开子任务'}
            onClick={toggle}
            className="flex-none text-caption text-faint tabular-nums hover:text-accent-ink"
          >
            {open ? '▾' : '▸'} {childCount}
          </button>
        )}
        {badge && (
          <span
            className={cls(
              'flex-none rounded-full px-1.5 py-0.5 text-caption',
              badge.state === 'running'
                ? 'bg-accent-soft text-accent-ink'
                : badge.state === 'failed'
                  ? 'bg-danger-soft text-danger'
                  : 'border border-line bg-panel text-muted',
            )}
            title={badge.state === 'running' ? 'Agent 运行中（全局运行坞可查看步骤）' : AGENT_BADGE_LABELS[badge.state]}
          >
            {badge.state === 'running' && <span aria-hidden className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-accent align-middle" />}
            {AGENT_BADGE_LABELS[badge.state]}
          </span>
        )}
        {badge?.state !== 'running' && (
          <button
            type="button"
            disabled={spawning}
            onClick={dispatchAgent}
            className="flex-none text-caption text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:text-accent-ink disabled:opacity-40"
          >
            {spawning ? '派活中…' : '派给 Agent'}
          </button>
        )}
        <span className="min-w-0 flex-1 text-small text-ink">{task.title}</span>
        {!task.due_date && <DueDateEdit root={root} task={task} onChanged={onChanged} />}
        <button
          type="button"
          onClick={() => onRun(task.id)}
          className="flex-none text-caption text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:text-accent-ink"
        >
          运行
        </button>
        <button
          type="button"
          aria-label={`删除任务 ${task.title}`}
          onClick={() => void backend.taskDelete(root, task.id).then(onChanged).catch(err)}
          className="flex-none text-caption text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:text-danger"
        >
          ×
        </button>
      </div>
      {(task.due_date || task.priority !== 'medium') && (
        <div className="mt-1 flex items-center gap-2 text-caption text-faint">
          {task.due_date && <DueDateEdit root={root} task={task} onChanged={onChanged} overdue={isOverdue(task, today())} />}
          <PriorityChip priority={task.priority} />
        </div>
      )}
      {/* 子任务的合法下一步（一层封顶，PRD） */}
      <div className="mt-1.5 flex flex-wrap gap-1 empty:hidden">
        {nextTaskStatuses(task.status).map(s => (
          <button
            key={s}
            type="button"
            onClick={() => void backend.taskMoveStatus(root, task.id, s as TaskStatus).then(onChanged).catch(err)}
            className="rounded-full border border-line px-1.5 py-0.5 text-caption text-faint hover:border-accent hover:text-accent-ink"
          >
            → {TASK_STATUS_LABELS[s]}
          </button>
        ))}
      </div>
      {!nested && <AddChild root={root} parent={task} onAdded={onChanged} />}
    </div>
  )
}

function NewTaskInput({ placeholder, onCommit, due }: { placeholder: string; onCommit(title: string, due?: string): void; due?: string }) {
  const [title, setTitle] = useState('')
  const commit = () => {
    const t = title.trim()
    if (!t) return
    setTitle('')
    onCommit(t, due)
  }
  return (
    <input
      value={title}
      aria-label="任务标题"
      placeholder={placeholder}
      onChange={e => setTitle(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') commit()
      }}
      onBlur={commit}
      className="mt-1 w-full rounded-sm border border-line bg-panel px-2 py-1 text-small text-ink outline-none placeholder:text-faint focus:border-accent"
    />
  )
}

/** 卡片下的「+子任务」一行输入（一层封顶：父任务有 parent_id 时不显示入口） */
function AddChild({ root, parent, onAdded }: { root: string; parent: TaskView; onAdded(): void }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  if (parent.parent_id) return null
  const commit = () => {
    const t = title.trim()
    if (!t) {
      setOpen(false)
      return
    }
    setTitle('')
    void backend
      .taskCreate(root, parent.project_id, t, { parent_id: parent.id })
      .then(onAdded)
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }
  return (
    <div className="mt-1">
      {open ? (
        <input
          autoFocus
          value={title}
          aria-label="子任务标题"
          placeholder="子任务，回车创建…"
          onChange={e => setTitle(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') setOpen(false)
          }}
          onBlur={commit}
          className="w-full rounded-sm border border-line px-2 py-0.5 text-caption text-ink outline-none focus:border-accent"
        />
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="text-caption text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:text-accent-ink"
        >
          ＋子任务
        </button>
      )}
    </div>
  )
}

// ---------- 日历（周/月/年三视图自绘：按 due_date 落格，点格子过滤下方清单，零新依赖） ----------

type CalMode = '周' | '月' | '年'

function CalendarView({ tasks }: { tasks: TaskView[] }) {
  const todayStr = today()
  const [mode, setMode] = useState<CalMode>('月')
  /** 漫游锚点（ISO 日期）：周视图取其所在周，月视图取年月，年视图只取年份 */
  const [anchor, setAnchor] = useState(todayStr)
  /** 点选的格子：周/月 = 日期，年 = 'YYYY-MM'；再点取消 */
  const [picked, setPicked] = useState('')
  const year = Number(anchor.slice(0, 4))
  const month = Number(anchor.slice(5, 7))
  const week = useMemo(() => weekDays(anchor), [anchor])
  const grid = useMemo(() => monthGrid(year, month), [year, month])
  const counts = useMemo(() => monthCounts(tasks, year), [tasks, year])
  const byDate = useMemo(() => {
    const map = new Map<string, TaskView[]>()
    for (const t of tasks) {
      if (!t.due_date) continue
      const list = map.get(t.due_date) ?? []
      list.push(t)
      map.set(t.due_date, list)
    }
    return map
  }, [tasks])
  const pickedTasks = useMemo(
    () => (picked ? tasks.filter(t => t.due_date && (mode === '年' ? t.due_date.startsWith(picked) : t.due_date === picked)) : []),
    [picked, tasks, mode],
  )
  const switchMode = (m: CalMode) => {
    setMode(m)
    setPicked('')
  }
  const shift = (delta: number) => {
    if (mode === '周') setAnchor(a => addDays(a, delta * 7))
    else if (mode === '月') {
      const next = month + delta
      const [ny, nm] = [year + Math.floor((next - 1) / 12), ((next - 1 + 12) % 12) + 1]
      setAnchor(`${ny}-${String(nm).padStart(2, '0')}-01`)
    } else setAnchor(a => `${Number(a.slice(0, 4)) + delta}${a.slice(4)}`)
  }
  const pick = (key: string) => setPicked(cur => (cur === key ? '' : key))
  /** 周/月共用的日格子：日期号 + 当日到期任务（点 = 过滤清单） */
  const dayCell = (date: string, dim: boolean) => {
    const items = byDate.get(date) ?? []
    return (
      <button
        key={date}
        type="button"
        data-date={date}
        aria-pressed={picked === date}
        onClick={() => pick(date)}
        className={cls(
          'min-h-20 border-b border-r border-line-soft p-1 text-left transition-colors duration-(--nova-duration-fast) ease-standard',
          dim ? 'bg-paper-soft/60' : 'hover:bg-hover',
          date === todayStr && 'bg-accent-soft/30',
          picked === date && 'ring-1 ring-inset ring-accent',
        )}
      >
        <span className={cls('text-caption tabular-nums', date === todayStr ? 'font-semibold text-accent-ink' : dim ? 'text-faint' : 'text-muted')}>
          {Number(date.slice(8))}
        </span>
        {items.map(t => (
          <span key={t.id} title={`${t.title}（${TASK_STATUS_LABELS[t.status]}）`} className="mt-0.5 flex w-full items-center gap-1 rounded-xs px-1 py-0.5 text-caption text-ink">
            <span className={cls('h-1.5 w-1.5 flex-none rounded-full', TASK_DOT[t.status] ?? 'bg-faint')} />
            <span className="min-w-0 truncate">{t.title}</span>
          </span>
        ))}
      </button>
    )
  }
  const label = mode === '周' ? `${week[0]} ~ ${week[6]}` : mode === '月' ? `${year} 年 ${month} 月` : `${year} 年`
  return (
    <div className="mt-4" aria-label="日历">
      <div className="mb-2 flex items-center gap-2">
        <button type="button" aria-label={mode === '年' ? '上一年' : '上一格'} onClick={() => shift(-1)} className="rounded-sm px-2 py-0.5 text-muted hover:bg-hover hover:text-ink">
          ‹
        </button>
        <span className="text-title font-semibold text-ink tabular-nums">{label}</span>
        <button type="button" aria-label={mode === '年' ? '下一年' : '下一格'} onClick={() => shift(1)} className="rounded-sm px-2 py-0.5 text-muted hover:bg-hover hover:text-ink">
          ›
        </button>
        <span className="ml-auto flex gap-1">
          {(['周', '月', '年'] as CalMode[]).map(m => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => switchMode(m)}
              className={cls('rounded-sm px-2 py-0.5 text-caption transition-colors duration-(--nova-duration-fast) ease-standard', mode === m ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted hover:bg-hover hover:text-ink')}
            >
              {m}
            </button>
          ))}
        </span>
        <span className="text-caption text-faint">按截止日期展示，点格子过滤</span>
      </div>
      {(mode === '周' || mode === '月') && (
        <div className="grid grid-cols-7 border-t border-l border-line-soft text-caption text-faint">
          {['一', '二', '三', '四', '五', '六', '日'].map(w => (
            <div key={w} className="border-b border-r border-line-soft px-2 py-1">
              {w}
            </div>
          ))}
          {mode === '周' ? week.map(d => dayCell(d, false)) : grid.map(d => dayCell(d, d.slice(0, 7) !== `${year}-${String(month).padStart(2, '0')}`))}
        </div>
      )}
      {mode === '年' && (
        <div className="grid grid-cols-4 gap-2" data-year={year}>
          {counts.map((n, i) => {
            const key = `${year}-${String(i + 1).padStart(2, '0')}`
            return (
              <button
                key={key}
                type="button"
                data-month={key}
                aria-pressed={picked === key}
                onClick={() => pick(key)}
                className={cls(
                  'rounded-md border border-line-soft p-2 text-left transition-colors duration-(--nova-duration-fast) ease-standard',
                  n === 0 ? 'bg-paper-soft' : n < 3 ? 'bg-accent-soft/30' : n < 6 ? 'bg-accent-soft/60' : 'bg-accent-soft',
                  picked === key && 'border-accent ring-1 ring-inset ring-accent',
                )}
              >
                <span className="text-small font-medium text-ink">{i + 1} 月</span>
                <span className="ml-1 text-caption text-faint tabular-nums">{n} 条到期</span>
              </button>
            )
          })}
        </div>
      )}
      {picked && (
        <div className="mt-3 rounded-md border border-line bg-panel p-2" aria-label="选中格子任务">
          <div className="mb-1 flex items-center gap-2">
            <span className="text-caption font-medium text-muted">
              {mode === '年' ? `${Number(picked.slice(5, 7))} 月` : picked} 到期：{pickedTasks.length} 条
            </span>
            <button type="button" onClick={() => setPicked('')} className="ml-auto text-caption text-faint hover:text-accent-ink">
              清除
            </button>
          </div>
          {pickedTasks.length === 0 ? (
            <p className="text-caption text-faint">这格没有到期任务。</p>
          ) : (
            <ul>
              {pickedTasks.map(t => (
                <li key={t.id} className="flex items-center gap-2 border-b border-line-soft py-1 text-small text-ink last:border-b-0">
                  <span className={cls('h-1.5 w-1.5 flex-none rounded-full', TASK_DOT[t.status] ?? 'bg-faint')} />
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  <span className="flex-none text-caption text-faint">{TASK_STATUS_LABELS[t.status]}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

// ---------- 甘特（T-57：到期日时间线，自绘 div 条形 + 横向滚动，零新依赖） ----------

const GANTT_DAY_PX = 28
/** 条形配色（late 优先）：与 TASK_DOT 同一状态口径 */
const GANTT_BAR: Record<string, string> = { todo: 'bg-faint', doing: 'bg-accent', done: 'bg-accent-soft', cancelled: 'bg-line' }

function GanttView({ tasks }: { tasks: TaskView[] }) {
  const todayStr = today()
  const { first, total, rows } = useMemo(() => ganttRows(tasks, todayStr), [tasks, todayStr])
  if (rows.length === 0) return <p className="mt-4 text-small text-faint">给任务设「到期日」（或开始日）后，这里按天画甘特条。</p>
  /** 月份刻度：窗口内每个 1 号 */
  const ticks: { offset: number; label: string }[] = []
  for (let i = 0; i < total; i++) {
    const d = addDays(first, i)
    if (d.endsWith('-01')) ticks.push({ offset: i, label: `${Number(d.slice(5, 7))}月` })
  }
  const todayOffset = Math.min(Math.max(0, diffDays(first, todayStr)), total - 1)
  return (
    <div className="mt-4" aria-label="甘特时间线">
      <div className="mb-2 flex items-center gap-3 text-caption text-faint">
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-2 w-4 rounded-xs bg-accent" />进行中
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-2 w-4 rounded-xs bg-danger" />已过期未清
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-2 w-4 rounded-xs bg-accent-soft" />已完成
        </span>
        <span className="ml-auto">按天一格，左右滚动查看</span>
      </div>
      <div className="flex overflow-hidden rounded-md border border-line-soft">
        <div className="w-36 flex-none border-r border-line-soft">
          <div className="h-6 border-b border-line-soft" />
          {rows.map(({ task }) => (
            <div key={task.id} className="flex h-8 items-center border-b border-line-soft px-1.5 last:border-b-0">
              <span className="min-w-0 truncate text-caption text-ink" title={task.title}>
                {task.title}
              </span>
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto">
          <div className="relative" style={{ width: total * GANTT_DAY_PX }}>
            <div className="relative h-6 border-b border-line-soft">
              {ticks.map(tk => (
                <span key={`${tk.label}-${tk.offset}`} className="absolute top-1 text-caption text-faint tabular-nums" style={{ left: tk.offset * GANTT_DAY_PX + 2 }}>
                  {tk.label}
                </span>
              ))}
            </div>
            <div aria-hidden className="absolute bottom-0 top-6 z-10 w-px bg-warning" style={{ left: todayOffset * GANTT_DAY_PX + GANTT_DAY_PX / 2 }} />
            {rows.map(({ task, offset, span, late }) => (
              <div key={task.id} className="relative h-8 border-b border-line-soft last:border-b-0">
                <div
                  className={cls('absolute top-2 h-3.5 rounded-xs', late ? 'bg-danger' : GANTT_BAR[task.status] ?? 'bg-faint')}
                  style={{ left: offset * GANTT_DAY_PX + 1, width: Math.max(span * GANTT_DAY_PX - 2, GANTT_DAY_PX - 2) }}
                  title={`${task.title}：${task.start_date || task.due_date} → ${task.due_date || task.start_date}`}
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- 时间线（只读：Rust 写入，这里按 kind 渲染） ----------

const KIND_LABELS: Record<ActivityView['kind'], string> = {
  created: '创建了项目',
  updated: '更新了项目信息',
  status_changed: '状态变更',
  task_changed: '任务变动',
  research_completed: '研究报告完成',
  doc_changed: '文档变动',
  decision: '决策记录',
  run: 'Agent 运行',
}

/** 运行事件的展示名（payload.event：orchestrator.rs 的活动写入） */
const RUN_EVENT_LABELS: Record<string, string> = {
  created: '发起运行',
  planning: '开始规划',
  planned: '计划生成',
  approved: '计划确认',
  executed: '执行完成',
  delivered: '成果交付',
  reviewed: '反馈提交',
  memory_confirmed: '经验入库',
  memory_reinforced: '经验强化',
  learned: '经验沉淀',
  cancelled: '运行取消',
  failed: '运行失败',
  interrupted: '运行中断',
}

function describeActivity(a: ActivityView): string {
  const p = a.payload ?? {}
  switch (a.kind) {
    case 'status_changed':
      return `${p.title ?? '项目'}：${p.from} → ${p.to}`
    case 'task_changed':
      return `${p.title ?? ''}${p.event === 'deleted' ? '（已删除）' : p.event === 'project_deleted' ? '（随项目删除落入我的任务）' : ''}`
    case 'doc_changed':
    case 'research_completed':
      return `${p.path ?? ''}${p.event === 'unlinked' ? '（已解除关联）' : ''}`
    case 'decision':
      return String(p.text ?? '')
    case 'created':
      return String(p.name ?? '')
    case 'run':
      return `${RUN_EVENT_LABELS[String(p.event)] ?? String(p.event ?? '')}：${p.title ?? ''}`
    default:
      return ''
  }
}

function Timeline({ root, project }: { root: string; project: ProjectView }) {
  const [items, setItems] = useState<ActivityView[] | null>(null)
  const [decideOpen, setDecideOpen] = useState(false)
  const [decision, setDecision] = useState('')
  useEffect(() => {
    let alive = true
    setItems(null)
    void backend.projectListActivity(root, project.id, 100).then(v => alive && setItems(v))
    return () => {
      alive = false
    }
  }, [root, project.id])
  const addDecision = () => {
    const text = decision.trim()
    if (!text) return
    void backend
      .projectAddDecision(root, project.id, text)
      .then(a => {
        setItems(cur => [a, ...(cur ?? [])])
        setDecision('')
        setDecideOpen(false)
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }
  return (
    <div className="mt-4" aria-label="时间线">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-caption text-faint">状态变更由命令层自动记录，这里只读</span>
        <button
          type="button"
          onClick={() => setDecideOpen(v => !v)}
          className="ml-auto rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink"
        >
          记决策
        </button>
      </div>
      {decideOpen && (
        <div className="mb-3 flex gap-2">
          <input
            autoFocus
            value={decision}
            aria-label="决策内容"
            placeholder="记录一条决策，例如：改用增量索引…"
            onChange={e => setDecision(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') addDecision()
            }}
            className="min-w-0 flex-1 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
          <button type="button" onClick={addDecision} className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
            记录
          </button>
        </div>
      )}
      {items === null ? (
        <p className="text-small text-faint">加载中…</p>
      ) : items.length === 0 ? (
        <p className="text-small text-faint">还没有活动记录。</p>
      ) : (
        <ol className="space-y-0">
          {items.map(a => (
            <li key={a.id} className="flex gap-3 border-b border-line-soft py-2 last:border-b-0">
              <span className="mt-1 h-1.5 w-1.5 flex-none rounded-full bg-accent" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="flex-none text-caption font-medium text-muted">{KIND_LABELS[a.kind] ?? a.kind}</span>
                  <span className="min-w-0 flex-1 truncate text-small text-ink">{describeActivity(a)}</span>
                </div>
                <time className="text-caption text-faint tabular-nums">{new Date(a.created_at * 1000).toLocaleString()}</time>
              </div>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-4 text-caption text-faint">文档的关联与解除会记入时间线；文档本体在「文档」分区管理。</p>
    </div>
  )
}

// ---------- 文档关联区（不复制文件：实体仍在知识库，这里只是路径表） ----------

function DocsArea({
  root,
  project,
  metas,
  onChanged,
  onOpenDoc,
}: {
  root: string
  project: ProjectView
  metas: { path: string; title: string }[]
  onChanged(): void
  onOpenDoc(path: string): void
}) {
  const [docs, setDocs] = useState<string[] | null>(null)
  const [picked, setPicked] = useState('')
  useEffect(() => {
    let alive = true
    setDocs(null)
    void backend.projectListDocs(root, project.id).then(v => alive && setDocs(v))
    return () => {
      alive = false
    }
  }, [root, project.id])
  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))
  const link = () => {
    if (!picked) return
    void backend
      .projectLinkDoc(root, project.id, picked)
      .then(() => {
        setPicked('')
        return backend.projectListDocs(root, project.id).then(setDocs)
      })
      .then(onChanged)
      .catch(err)
  }
  const unlink = (path: string) =>
    void backend
      .projectUnlinkDoc(root, project.id, path)
      .then(() => backend.projectListDocs(root, project.id).then(setDocs))
      .catch(err)
  return (
    <div className="mt-4" aria-label="文档关联">
      <div className="mb-2 flex gap-2">
        <select
          value={picked}
          aria-label="选择文档"
          onChange={e => setPicked(e.target.value)}
          className="min-w-0 flex-1 rounded-sm border border-line bg-panel px-2 py-1 text-small text-ink outline-none focus:border-accent"
        >
          <option value="">选择要关联的知识库文档…</option>
          {metas.map(m => (
            <option key={m.path} value={m.path}>
              {m.title}（{m.path}）
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={link}
          disabled={!picked}
          className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-40"
        >
          关联文档
        </button>
      </div>
      {docs === null ? (
        <p className="text-small text-faint">加载中…</p>
      ) : docs.length === 0 ? (
        <p className="text-small text-faint">还没有关联文档。文档不复制，关联只是路径，知识库里的原文始终是唯一事实。</p>
      ) : (
        <ul className="space-y-1">
          {docs.map(path => {
            const meta = metas.find(m => m.path === path)
            return (
              <li key={path} className="flex items-center gap-2 rounded-sm border border-line bg-panel px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() => onOpenDoc(path)}
                  className="min-w-0 flex-1 truncate text-left text-small text-ink hover:text-accent-ink"
                  title={`${path}（点击打开）`}
                >
                  {meta?.title ?? path}
                </button>
                <span className="flex-none text-caption text-faint">{path}</span>
                <button type="button" aria-label={`取消关联 ${path}`} onClick={() => unlink(path)} className="flex-none text-caption text-faint hover:text-danger">
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ---------- AI 项目助手（PRD §6 三件，全部走确认闸门） ----------

function AiAssistant({ root, project, tasks, onChanged }: { root: string; project: ProjectView; tasks: TaskView[]; onChanged(): void }) {
  const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))
  /** 对话流（backend.aiStream 'write'）的一次运行：流式收集文本 */
  const run = useCallback(
    (prompt: string) =>
      new Promise<string>((resolve, reject) => {
        let out = ''
        void backend
          .aiStream(root, 'write', [{ role: 'user', content: prompt }], e => {
            if (e.type === 'delta') out += e.text
            else if (e.type === 'done') resolve(out)
            else if (e.type === 'error') reject(new Error(e.message))
          })
          .catch(() => reject(new Error('模型调用失败，请检查 Agents 设置')))
      }),
    [root],
  )

  // ---- ① 目标拆解：建议集卡片 → 勾选 → 批量创建；未确认零落库 ----
  const [sugs, setSugs] = useState<Suggestion[] | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const breakDown = () => {
    setSugs(null)
    run(breakdownPrompt(project))
      .then(text => {
        const list = parseSuggestions(text)
        if (list.length === 0) {
          toast('模型没有给出可用建议，请重试')
          return
        }
        setSugs(list)
        setChecked(new Set(list.map(s => s.title)))
      })
      .catch(err)
  }
  const createChecked = () => {
    const chosen = (sugs ?? []).filter(s => checked.has(s.title))
    if (chosen.length === 0) return
    setCreating(true)
    void (async () => {
      try {
        for (const s of chosen) await backend.taskCreate(root, project.id, s.title, { priority: s.priority })
        toast(`已创建 ${chosen.length} 个任务`)
        setSugs(null)
        setChecked(new Set())
        onChanged()
      } catch (e) {
        err(e)
      } finally {
        setCreating(false)
      }
    })()
  }

  // ---- ② 优先级/依赖建议：只读文本，采纳才手动调整 ----
  const [advice, setAdvice] = useState<string | null>(null)
  const askAdvice = () => {
    setAdvice(null)
    run(priorityPrompt(project, tasks))
      .then(setAdvice)
      .catch(err)
  }

  // ---- ③ 进度总结：读项目+任务+关联文档 → 生成 md → 确认 → 落盘 + 自动关联 ----
  const [summary, setSummary] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const askSummary = () => {
    setSummary(null)
    backend
      .projectListDocs(root, project.id)
      .then(docs => run(summaryPrompt(project, tasks, docs)))
      .then(setSummary)
      .catch(err)
  }
  const saveSummary = () => {
    if (!summary?.trim()) return
    setSaving(true)
    void backend
      .projectSaveSummary(root, project.id, summary)
      .then(path => {
        toast(`已保存并关联：${path}`)
        setSummary(null)
        onChanged()
      })
      .catch(err)
      .finally(() => setSaving(false))
  }

  return (
    <div className="mt-4 space-y-6" aria-label="AI 助手">
      <section>
        <div className="flex items-center gap-2">
          <h3 className="text-title font-semibold text-ink">目标拆解</h3>
          <button
            type="button"
            onClick={breakDown}
            className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            AI 拆解目标
          </button>
        </div>
        {sugs && (
          <div className="mt-2 rounded-md border border-line bg-panel p-3">
            <p className="mb-2 text-caption text-faint">勾选要创建的任务，未确认不会写入任何任务（确认闸门）。</p>
            <ul className="space-y-1.5">
              {sugs.map(s => (
                <li key={s.title} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={checked.has(s.title)}
                    aria-label={`建议任务 ${s.title}`}
                    onChange={e =>
                      setChecked(cur => {
                        const next = new Set(cur)
                        if (e.target.checked) next.add(s.title)
                        else next.delete(s.title)
                        return next
                      })
                    }
                    className="accent-(--nova-color-accent-default)"
                  />
                  <span className="min-w-0 flex-1 truncate text-small text-ink">{s.title}</span>
                  <PriorityChip priority={s.priority} />
                </li>
              ))}
            </ul>
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" onClick={() => setSugs(null)} className="rounded-sm px-2.5 py-1 text-small text-muted hover:text-ink">
                放弃
              </button>
              <button
                type="button"
                onClick={createChecked}
                disabled={creating || checked.size === 0}
                className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
              >
                创建所选任务（{checked.size}）
              </button>
            </div>
          </div>
        )}
      </section>

      <section>
        <div className="flex items-center gap-2">
          <h3 className="text-title font-semibold text-ink">优先级与依赖建议</h3>
          <button
            type="button"
            onClick={askAdvice}
            className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            生成建议
          </button>
        </div>
        {advice !== null && (
          <div className="mt-2 whitespace-pre-wrap rounded-md border border-line bg-panel p-3 text-small leading-relaxed text-muted">{advice || '（模型没有返回内容）'}</div>
        )}
        {advice !== null && <p className="mt-1 text-caption text-faint">只读建议：要采纳请手动改任务的优先级或在时间线里记决策。</p>}
      </section>

      <section>
        <div className="flex items-center gap-2">
          <h3 className="text-title font-semibold text-ink">进度总结</h3>
          <button
            type="button"
            onClick={askSummary}
            className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            生成本周总结
          </button>
        </div>
        {summary !== null && (
          <div className="mt-2 rounded-md border border-line bg-panel p-3">
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap text-small leading-relaxed text-muted">{summary || '（模型没有返回内容）'}</pre>
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" onClick={() => setSummary(null)} className="rounded-sm px-2.5 py-1 text-small text-muted hover:text-ink">
                放弃
              </button>
              <button
                type="button"
                onClick={saveSummary}
                disabled={saving || !summary.trim()}
                className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
              >
                另存到知识库并关联
              </button>
            </div>
          </div>
        )}
        {summary !== null && <p className="mt-1 text-caption text-faint">确认后才写入知识库（{project.name} 进度总结.md）并自动关联本项目。</p>}
      </section>
    </div>
  )
}
