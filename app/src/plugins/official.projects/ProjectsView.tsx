import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { backend, onAgentTask, onVaultEvent, type CardTask, type Priority, type ProjectPatch, type ProjectStatus, type ProjectView, type RunView, type TaskStatus } from '../../lib/backend'
import { cls, takePendingProject, toast } from '../../lib/store'
import { DiffView } from '../../components/DiffView'
import {
  PROJECT_STATUS_LABELS,
  PROJECT_TEMPLATES,
  PRIORITY_LABELS,
  TASK_STATUS_LABELS,
  addDays,
  agentBadge,
  agentPrompt,
  breakdownDiff,
  breakdownPrompt,
  diffDays,
  dueReminderText,
  ganttRows,
  isOverdue,
  nextTaskStatuses,
  parseSuggestions,
  priorityPrompt,
  summaryPrompt,
  taskTree,
  today,
  type GanttRow,
  type Suggestion,
  type TaskNode,
} from '../../lib/projects'
import { RunPanel } from './RunPanel'

/** 项目视图（PRD docs/prd/2026-12-16-项目重设计.md）：项目卡列表 + 详情（看板/甘特/时间线/文档/AI/运行）。
 * 项目 = projects_folder 下的一篇 md；看板拖拽 = md 行改写（AC3）；AI 产出全走 DiffView 确认闸门（AC5）。 */

interface Props {
  root: string
  /** 知识库笔记清单（文档关联区数据源） */
  metas: { path: string; title: string }[]
  /** 当前打开的笔记（「关联当前笔记」一键追加）；工具标签在场时为 null */
  activeDoc: string | null
  /** 打开关联文档：切回知识库视图并打开该篇 */
  onOpenDoc(path: string): void
}

const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))

/** 一次突变后的共同收尾：整卡重拉（md 是事实源，任何写盘后行号会变） */
function useProjectData(root: string) {
  const [projects, setProjects] = useState<ProjectView[] | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let alive = true
    backend
      .projectList(root)
      .then(v => alive && setProjects(v))
      .catch(e => {
        if (!alive) return
        setProjects([])
        err(e)
      })
    return () => {
      alive = false
    }
  }, [root, tick])
  const refresh = useCallback(() => setTick(t => t + 1), [])
  return { projects, refresh }
}

const STATUS_DOT: Record<string, string> = {
  planning: 'bg-faint',
  active: 'bg-ok',
  paused: 'bg-warning',
  done: 'bg-accent',
  archived: 'bg-line',
}
const TASK_DOT: Record<string, string> = { todo: 'bg-faint', doing: 'bg-ok', done: 'bg-accent', cancelled: 'bg-line' }
/** Agent 回填徽标（agent_status 缓存列的展示名） */
const AGENT_BADGE_LABELS: Record<string, string> = { running: 'Agent 运行中', done: 'Agent 已完成', failed: 'Agent 失败', killed: 'Agent 已停止' }

function StatusChip({ status }: { status: string }) {
  const labels = status in TASK_STATUS_LABELS ? TASK_STATUS_LABELS : PROJECT_STATUS_LABELS
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
      <span className={cls('h-1.5 w-1.5 rounded-full', TASK_DOT[status] ?? STATUS_DOT[status] ?? 'bg-faint')} />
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

/** PRD §4 状态流转：给定当前状态，列出允许去的下一步（详情页的一排小按钮） */
function nextProjectStatuses(status: ProjectStatus): ProjectStatus[] {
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

/** 列表页 + 详情页的顶层切换 */
export function ProjectsView({ root, metas, activeDoc, onOpenDoc }: Props) {
  const { projects, refresh } = useProjectData(root)
  const [openPath, setOpenPath] = useState<string | null>(null)
  const knownPaths = useRef<Set<string>>(new Set())
  const firstLoad = useRef(true)
  /** 深链接（主页卡 / 命令面板直达）：挂载与已在场时各消费一次 */
  useEffect(() => {
    const p = takePendingProject()
    if (p) setOpenPath(p)
  })
  /** AC2 源删则删：索引管线发事件后重拉；当前打开的卡不在了 → toast + 回列表 */
  useEffect(() => {
    if (!root) return
    let alive = true
    const unsubs: Array<() => void> = []
    for (const name of ['todos-changed', 'vault-fs-changed'] as const) {
      void onVaultEvent(name, () => {
        if (alive) refresh()
      }).then(un => unsubs.push(un))
    }
    return () => {
      alive = false
      for (const un of unsubs) un()
    }
  }, [root, refresh])
  useEffect(() => {
    if (projects === null) return
    const paths = new Set(projects.map(p => p.path))
    if (firstLoad.current) {
      firstLoad.current = false
      knownPaths.current = paths
      return
    }
    // 打开中的卡被外部删除（源删则删）：报错文案见 PRD §8
    // 必须是「曾见过」的路径消失才算源删——刚 setOpenPath 的新路径还没进快照，不能误报（UiuxW7 P2-C）
    if (openPath && knownPaths.current.has(openPath) && !paths.has(openPath)) {
      const name = knownPaths.current.has(openPath) ? openPath.split('/').pop()?.replace(/\.md$/, '') ?? openPath : openPath
      toast(`项目「${name}」的笔记已删除，项目已移除`)
      setOpenPath(null)
    }
    knownPaths.current = paths
  }, [projects, openPath])

  /** T-57 派活联动：`agent-task` 终态 → 回填缓存列（按 (路径, 文本) 重连）+ toast */
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const projectsRef = useRef<ProjectView[] | null>(projects)
  projectsRef.current = projects
  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onAgentTask(p => {
      if (!root || (p.type !== 'done' && p.type !== 'failed' && p.type !== 'killed')) return
      for (const card of projectsRef.current ?? []) {
        const hit = card.tasks.find(t => t.agent_status === `running:${p.task_id}`)
        if (!hit) continue
        backend
          .projectAgentStatus(root, card.path, hit.text, `${p.type}:${p.task_id}`)
          .then(() => {
            refreshRef.current()
            toast(p.type === 'done' ? `Agent 已完成：${hit.text}` : `Agent ${p.type === 'failed' ? '失败' : '已停止'}：${hit.text}`)
          })
          .catch(err)
        return
      }
    }).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [root])

  const project = projects?.find(p => p.path === openPath) ?? null
  useDueReminders(project?.tasks ?? null)

  if (project) {
    return (
      <ProjectDetail root={root} project={project} metas={metas} activeDoc={activeDoc} onBack={() => setOpenPath(null)} onChanged={refresh} onOpenDoc={onOpenDoc} />
    )
  }

  const active = (projects ?? []).filter(p => p.status === 'active' || p.status === 'planning' || p.status === 'paused')
  const rest = (projects ?? []).filter(p => p.status === 'done' || p.status === 'archived')
  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="项目视图">
      <ProjectCreateBar root={root} onCreated={path => {
        refresh()
        setOpenPath(path)
      }} />
      {(projects ?? []).length === 0 ? (
        <p className="mt-6 text-small text-faint">还没有项目。把要推进的事建成一张项目卡，任务就是它正文里的勾选行。</p>
      ) : (
        <>
          <ul className="mt-4 space-y-2">
            {active.map(p => (
              <li key={p.path}>
                <ProjectRow project={p} onOpen={() => setOpenPath(p.path)} />
              </li>
            ))}
          </ul>
          {rest.length > 0 && <FoldedProjects items={rest} onOpen={path => setOpenPath(path)} />}
        </>
      )}
    </div>
  )
}

/** 活跃置顶，其余折叠（PRD §5-2） */
function FoldedProjects({ items, onOpen }: { items: ProjectView[]; onOpen(path: string): void }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-6">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-caption text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:text-muted"
      >
        <span aria-hidden>{open ? '▾' : '▸'}</span>
        已完成与归档（{items.length}）
      </button>
      {open && (
        <ul className="mt-2 space-y-2">
          {items.map(p => (
            <li key={p.path}>
              <ProjectRow project={p} onOpen={() => onOpen(p.path)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ProjectRow({ project: p, onOpen }: { project: ProjectView; onOpen(): void }) {
  const done = p.tasks.filter(t => t.state === 'done' || t.state === 'cancelled').length
  const latest = p.records[p.records.length - 1] ?? ''
  return (
    <button
      type="button"
      onClick={onOpen}
      className="block w-full rounded-md border border-line bg-panel px-3.5 py-2.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent"
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{p.name}</span>
        <StatusChip status={p.status} />
        <PriorityChip priority={p.priority} />
      </div>
      <div className="mt-1 flex items-center gap-3 text-caption text-faint">
        {p.goal && <span className="min-w-0 truncate">{p.goal}</span>}
        {p.due && <span>截止 {p.due}</span>}
        <span className="flex-none tabular-nums">
          任务 {done}/{p.tasks.length}
        </span>
        {latest && <span className="min-w-0 truncate" title={latest}>{latest}</span>}
      </div>
    </button>
  )
}

/** 新建行（不用 window.prompt：WebView2 脚本对话框不可靠；行内即达也更符合 2 秒直达） */
function ProjectCreateBar({ root, onCreated }: { root: string; onCreated(path: string): void }) {
  const [name, setName] = useState('')
  const [tplId, setTplId] = useState('')
  const create = () => {
    const n = name.trim()
    if (!n) {
      toast('项目名称不能为空')
      return
    }
    setName('')
    const template = PROJECT_TEMPLATES.find(t => t.id === tplId)
    backend
      .projectCreate(root, n, '', 'medium', template?.tasks ?? [])
      .then(p => onCreated(p.path))
      .catch(err)
  }
  return (
    <div className="flex items-baseline gap-3">
      <h2 className="text-headline font-semibold text-ink">项目</h2>
      <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-2">
        <input
          value={name}
          aria-label="项目名称"
          placeholder="新项目名称，回车创建…"
          onChange={e => setName(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') create()
          }}
          className="min-w-0 max-w-64 flex-1 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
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
          onClick={create}
          className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          创建
        </button>
      </div>
    </div>
  )
}

// ---------- 项目详情页 ----------

const TABS = ['看板', '甘特', '时间线', '文档', 'AI 助手', '运行'] as const
type Tab = (typeof TABS)[number]

function ProjectDetail({
  root,
  project,
  metas,
  activeDoc,
  onBack,
  onChanged,
  onOpenDoc,
}: {
  root: string
  project: ProjectView
  metas: { path: string; title: string }[]
  activeDoc: string | null
  onBack(): void
  onChanged(): void
  onOpenDoc(path: string): void
}) {
  const [tab, setTab] = useState<Tab>('看板')
  /** 运行面板的当前任务（看板卡片的「运行」按钮直达时设置；身份 = 任务文本） */
  const [runTaskText, setRunTaskText] = useState<string | null>(null)
  /** 删除的两步确认（行内二次点击即达） */
  const [confirmDelete, setConfirmDelete] = useState(false)
  const patch = (fields: ProjectPatch) => {
    backend.projectPatch(root, project.path, fields).then(onChanged).catch(err)
  }
  const removeProject = () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setConfirmDelete(false)
    backend
      .projectDelete(root, project.path)
      .then(() => {
        toast('项目已删除（卡在回收站，可还原）')
        onBack()
      })
      .catch(err)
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
              onClick={() => patch({ status: s })}
              className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
            >
              → {PROJECT_STATUS_LABELS[s] ?? s}
            </button>
          ))}
          <button
            type="button"
            onClick={removeProject}
            onBlur={() => setConfirmDelete(false)}
            className={cls('rounded-sm px-1.5 py-0.5 text-caption', confirmDelete ? 'bg-danger font-medium text-inverse' : 'text-faint hover:text-danger')}
          >
            {confirmDelete ? '确认删除？卡片进回收站' : '删除项目'}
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
          if (name && name !== project.name) patch({ name })
          else e.currentTarget.textContent = project.name
        }}
      >
        {project.name}
      </h2>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-small text-muted">
        <StatusChip status={project.status} />
        <PriorityChip priority={project.priority} />
        <DueEdit label="截止" value={project.due} onCommit={v => patch({ due: v })} />
        {project.start && <span className="text-faint">开始 {project.start}</span>}
        <span className="text-faint tabular-nums">
          任务 {project.tasks.filter(t => t.state === 'done' || t.state === 'cancelled').length}/{project.tasks.length}
        </span>
      </div>
      <p
        contentEditable
        suppressContentEditableWarning
        aria-label="项目目标"
        className="mt-2 whitespace-pre-line text-small text-muted outline-none empty:before:content-['点这里写下目标一句话…'] empty:text-faint focus:underline"
        onBlur={e => {
          const goal = e.currentTarget.textContent?.trim() ?? ''
          if (goal !== project.goal) patch({ goal })
        }}
      >
        {project.goal}
      </p>

      {/* 仓库关联（Agent Gateway）：claude 运行时的执行目录；置空即解绑 */}
      <div className="mt-1.5 flex items-center gap-2 text-caption">
        <span className="flex-none text-faint">仓库：</span>
        {project.repo ? (
          <span className="min-w-0 truncate text-muted" title={project.repo}>
            {project.repo}
          </span>
        ) : (
          <span className="text-faint">未关联（claude 运行时需要）</span>
        )}
        <button
          type="button"
          aria-label="关联仓库"
          onClick={async () => {
            const dir = await backend.pickFolder('选择项目关联的代码仓库目录')
            if (dir) patch({ repo: dir })
          }}
          className="flex-none rounded-sm border border-line px-2 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          {project.repo ? '更换' : '关联仓库'}
        </button>
        {project.repo && (
          <button type="button" onClick={() => patch({ repo: '' })} className="flex-none rounded-sm px-1.5 py-0.5 text-faint hover:text-danger">
            解除
          </button>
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

      {tab === '看板' && <Kanban root={root} project={project} onChanged={onChanged} onRun={text => { setRunTaskText(text); setTab('运行') }} />}
      {tab === '甘特' && <GanttView tasks={project.tasks} />}
      {tab === '时间线' && <Timeline root={root} project={project} onChanged={onChanged} />}
      {tab === '文档' && <DocsArea root={root} project={project} metas={metas} activeDoc={activeDoc} onChanged={onChanged} onOpenDoc={onOpenDoc} />}
      {tab === 'AI 助手' && <AiAssistant root={root} project={project} onChanged={onChanged} />}
      {tab === '运行' && (
        <RunPanel root={root} project={project} taskTexts={project.tasks.map(t => t.text)} taskText={runTaskText} onTaskTextChange={setRunTaskText} onChanged={onChanged} onOpenDoc={onOpenDoc} />
      )}
    </div>
  )
}

/** 到期日行内编辑（原生 date input，选定即存；逾期红沿用 isOverdue） */
function DueEdit({ label, value, overdue = false, onCommit }: { label: string; value: string; overdue?: boolean; onCommit(v: string): void }) {
  const [editing, setEditing] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) ref.current?.showPicker?.()
  }, [editing])
  if (editing) {
    return (
      <input
        ref={ref}
        type="date"
        autoFocus
        defaultValue={value}
        aria-label={label}
        onChange={e => {
          setEditing(false)
          if (e.target.value !== value) onCommit(e.target.value)
        }}
        onBlur={() => setEditing(false)}
        className="flex-none rounded-sm border border-line bg-panel px-1 text-caption text-ink outline-none focus:border-accent"
      />
    )
  }
  if (value) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        title={`点击修改${label}`}
        className={cls(
          'flex-none text-caption transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink',
          overdue ? 'font-medium text-danger' : 'text-faint',
        )}
      >
        {label} {value}
      </button>
    )
  }
  return (
    <button
      type="button"
      onClick={() => setEditing(true)}
      aria-label={`设置${label}`}
      className="flex-none text-caption text-faint hidden group-hover:flex hover:text-accent-ink"
    >
      ＋{label}
    </button>
  )
}

// ---------- 看板（原生 HTML5 DnD：拖拽 = 改状态 / 列内排序，落 md 行；AC3） ----------

const KANBAN_COLS: TaskStatus[] = ['todo', 'doing', 'done', 'cancelled']
const TASK_MIME = 'application/x-nova-cardtask'

interface DragRef {
  line: number
  text: string
  state: TaskStatus
}

function Kanban({ root, project, onChanged, onRun }: { root: string; project: ProjectView; onChanged(): void; onRun(text: string): void }) {
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null)
  const [drag, setDrag] = useState<DragRef | null>(null)
  const [overCard, setOverCard] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const toggle = (text: string) =>
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(text)) next.delete(text)
      else next.add(text)
      return next
    })

  const dropColumn = (to: TaskStatus) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(null)
    setOverCard(null)
    setDrag(null)
    let ref: DragRef | null = null
    try {
      ref = JSON.parse(e.dataTransfer.getData(TASK_MIME)) as DragRef
    } catch {
      return
    }
    if (!ref) return
    if (ref.state === to) void backend.projectTaskMove(root, project.path, ref.line, ref.text, -1).then(onChanged).catch(err)
    else void backend.projectTaskSetState(root, project.path, ref.line, ref.text, to).then(onChanged).catch(err)
  }
  const dropCard = (target: CardTask) => (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(null)
    setOverCard(null)
    setDrag(null)
    let ref: DragRef | null = null
    try {
      ref = JSON.parse(e.dataTransfer.getData(TASK_MIME)) as DragRef
    } catch {
      return
    }
    if (!ref || ref.text === target.text) return
    if (ref.state === target.state) void backend.projectTaskMove(root, project.path, ref.line, ref.text, target.line).then(onChanged).catch(err)
    else void backend.projectTaskSetState(root, project.path, ref.line, ref.text, target.state).then(onChanged).catch(err)
  }

  const createTask = (title: string, due = '') => {
    void backend.projectTaskAdd(root, project.path, title, { due }).then(onChanged).catch(err)
  }

  const dragFrom = drag?.state ?? null
  const dragCard = (phase: 'start' | 'over' | 'end', t: CardTask) => {
    if (phase === 'start') setDrag({ line: t.line, text: t.text, state: t.state })
    else if (phase === 'over') setOverCard(t.text === drag?.text ? null : t.text)
    else {
      setDrag(null)
      setOverCard(null)
    }
  }
  return (
    <div className="mt-4 flex gap-3 overflow-x-auto pb-4" aria-label="看板">
      {KANBAN_COLS.map(status => {
        const own = project.tasks.filter(t => t.state === status)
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
                <div key={n.task.text}>
                  {dragFrom === status && overCard === n.task.text && <div aria-hidden className="h-0.5 flex-none rounded-full bg-accent" />}
                  <TaskCard
                    root={root}
                    project={project}
                    task={n.task}
                    onChanged={onChanged}
                    onRun={onRun}
                    onDropCard={dropCard}
                    onCardDrag={dragCard}
                    toggle={n.children.length > 0 ? () => toggle(n.task.text) : undefined}
                    open={!collapsed.has(n.task.text)}
                    childCount={n.children.length}
                  />
                  {!collapsed.has(n.task.text) && n.children.length > 0 && (
                    <div className="ml-4 mt-1.5 flex flex-col gap-1.5">
                      {n.children.map(c => (
                        <Fragment key={c.text}>
                          {dragFrom === status && overCard === c.text && <div aria-hidden className="h-0.5 flex-none rounded-full bg-accent" />}
                          <TaskCard root={root} project={project} task={c} onChanged={onChanged} onRun={onRun} onDropCard={dropCard} onCardDrag={dragCard} nested />
                        </Fragment>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {status === 'todo' && <NewTaskInput placeholder="新任务，回车创建…" onCommit={createTask} />}
            {status !== 'todo' && own.length === 0 && <p className="px-1 py-3 text-caption text-faint">拖任务到这里</p>}
          </div>
        )
      })}
    </div>
  )
}

/** 看板卡（T-57 语义沿旧约）：拖拽 = 状态/排序、合法流转按钮、父卡折叠头、过期红标、派给 Agent */
function TaskCard({
  root,
  project,
  task,
  onChanged,
  onRun,
  onDropCard,
  onCardDrag,
  toggle,
  open = true,
  childCount = 0,
  nested = false,
}: {
  root: string
  project: ProjectView
  task: CardTask
  onChanged(): void
  onRun(text: string): void
  onDropCard(target: CardTask): (e: DragEvent<HTMLDivElement>) => void
  onCardDrag?(phase: 'start' | 'over' | 'end', task: CardTask): void
  toggle?(): void
  open?: boolean
  childCount?: number
  nested?: boolean
}) {
  const [spawning, setSpawning] = useState(false)
  const badge = agentBadge(task.agent_status)
  const dispatchAgent = () => {
    setSpawning(true)
    backend
      .agentSpawn(root, agentPrompt(task))
      .then(v => backend.projectAgentStatus(root, project.path, task.text, `running:${v.id}`))
      .then(onChanged)
      .catch(err)
      .finally(() => setSpawning(false))
  }
  const overdue = isOverdue(task, today())
  return (
    <div
      draggable
      data-task={task.text}
      onDragStart={e => {
        e.dataTransfer.setData(TASK_MIME, JSON.stringify({ line: task.line, text: task.text, state: task.state }))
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
        (nested || task.nested) && 'border-dashed',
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
              badge.state === 'running' ? 'bg-accent-soft text-accent-ink' : badge.state === 'failed' ? 'bg-danger-soft text-danger' : 'border border-line bg-panel text-muted',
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
            className="flex-none text-caption text-faint hidden group-hover:flex hover:text-accent-ink disabled:opacity-40"
          >
            {spawning ? '派活中…' : '派给 Agent'}
          </button>
        )}
        <span className={cls('min-w-0 flex-1 truncate text-small text-ink', (task.state === 'done' || task.state === 'cancelled') && 'text-faint line-through')}>{task.text}</span>
        {!task.due && (
          <span className="flex-none">
            <DueEdit label="到期" value="" onCommit={v => v && void backend.projectTaskEdit(root, project.path, task.line, task.text, { title: task.text, due: v, important: task.important, urgent: task.urgent }).then(onChanged).catch(err)} />
          </span>
        )}
        <button
          type="button"
          onClick={() => onRun(task.text)}
          className="flex-none text-caption text-faint hidden group-hover:flex hover:text-accent-ink"
        >
          运行
        </button>
        <button
          type="button"
          aria-label={`删除任务 ${task.text}`}
          onClick={() => void backend.projectTaskDelete(root, project.path, task.line, task.text).then(onChanged).catch(err)}
          className="flex-none text-caption text-faint hidden group-hover:flex hover:text-danger"
        >
          ×
        </button>
      </div>
      {(task.due || task.important || task.urgent || (task.state === 'done' && task.done_at)) && (
        <div className="mt-1 flex items-center gap-2 text-caption text-faint">
          {task.state === 'done' && task.done_at && <span className="flex-none">已完成 · {task.done_at.slice(5)}</span>}
          {task.due && (
            <span className="flex-none">
              <DueEdit label="到期" value={task.due} overdue={overdue} onCommit={v => void backend.projectTaskEdit(root, project.path, task.line, task.text, { title: task.text, due: v, important: task.important, urgent: task.urgent }).then(onChanged).catch(err)} />
            </span>
          )}
          {task.important && task.urgent ? <span className="whitespace-nowrap rounded-full bg-danger-soft px-1.5 py-0.5 text-danger">重要×紧急</span> : task.important ? <span className="whitespace-nowrap rounded-full bg-accent-soft px-1.5 py-0.5 text-accent-ink">重要</span> : task.urgent ? <span className="whitespace-nowrap rounded-full border border-line px-1.5 py-0.5">紧急</span> : null}
        </div>
      )}
      {/* 合法下一步（PRD §4 状态机：UI 只画合法按钮） */}
      <div className="mt-1.5 flex flex-wrap gap-1 empty:hidden">
        {nextTaskStatuses(task.state).map(s => (
          <button
            key={s}
            type="button"
            onClick={() => void backend.projectTaskSetState(root, project.path, task.line, task.text, s).then(onChanged).catch(err)}
            className="rounded-full border border-line px-1.5 py-0.5 text-caption text-faint hover:border-accent hover:text-accent-ink"
          >
            → {TASK_STATUS_LABELS[s]}
          </button>
        ))}
      </div>
      {!nested && !task.nested && <AddChild root={root} project={project} task={task} onAdded={onChanged} />}
    </div>
  )
}

function NewTaskInput({ placeholder, onCommit }: { placeholder: string; onCommit(title: string, due?: string): void }) {
  const [title, setTitle] = useState('')
  const commit = () => {
    const t = title.trim()
    if (!t) return
    setTitle('')
    onCommit(t)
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

/** 卡片下的「+子任务」一行输入（一层封顶：父任务已嵌套时不显示入口） */
function AddChild({ root, project, task, onAdded }: { root: string; project: ProjectView; task: CardTask; onAdded(): void }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const commit = () => {
    const t = title.trim()
    setOpen(false)
    if (!t) return
    setTitle('')
    void backend.projectTaskAdd(root, project.path, t, { parent_text: task.text }).then(onAdded).catch(err)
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
          className="text-caption text-faint hidden group-hover:flex hover:text-accent-ink"
        >
          ＋子任务
        </button>
      )}
    </div>
  )
}

// ---------- 甘特（保留：到期日时间线，自绘 div 条形 + 横向滚动） ----------

const GANTT_DAY_PX = 28
const GANTT_BAR: Record<string, string> = { todo: 'bg-faint', doing: 'bg-accent', done: 'bg-accent-soft', cancelled: 'bg-line' }

function GanttView({ tasks }: { tasks: CardTask[] }) {
  const todayStr = today()
  const { first, total, rows } = useMemo(() => ganttRows(tasks, todayStr), [tasks, todayStr])
  if (rows.length === 0) return <p className="mt-4 text-small text-faint">给任务设「到期日」后，这里按天画甘特条。</p>
  const ticks: { offset: number; label: string }[] = []
  for (let i = 0; i < total; i++) {
    const d = addDays(first, i)
    if (d.endsWith('-01')) ticks.push({ offset: i, label: `${Number(d.slice(5, 7))}月` })
  }
  const todayOffset = Math.min(Math.max(0, diffDays(first, todayStr)), total - 1)
  const rowBar = (r: GanttRow) => (
    <div
      className={cls('absolute top-2 h-3.5 rounded-xs', r.late ? 'bg-danger' : GANTT_BAR[r.task.state] ?? 'bg-faint')}
      style={{ left: r.offset * GANTT_DAY_PX + 1, width: Math.max(r.span * GANTT_DAY_PX - 2, GANTT_DAY_PX - 2) }}
      title={`${r.task.text}：${r.task.due}${r.late ? '（已过期）' : ''}`}
    />
  )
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
            <div key={task.text} className="flex h-8 items-center border-b border-line-soft px-1.5 last:border-b-0">
              <span className="min-w-0 truncate text-caption text-ink" title={task.text}>
                {task.text}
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
            {rows.map(r => (
              <div key={r.task.text} className="relative h-8 border-b border-line-soft last:border-b-0">
                {rowBar(r)}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- 时间线（PRD §6 简化：md 记录节 + 派活终态合并为一个动态列表） ----------

function Timeline({ root, project, onChanged }: { root: string; project: ProjectView; onChanged(): void }) {
  const [runs, setRuns] = useState<RunView[] | null>(null)
  const [decideOpen, setDecideOpen] = useState(false)
  const [decision, setDecision] = useState('')
  useEffect(() => {
    let alive = true
    setRuns(null)
    void backend
      .runList(root, project.path, null)
      .then(v => alive && setRuns(v.slice(0, 20)))
      .catch(() => alive && setRuns([]))
    return () => {
      alive = false
    }
  }, [root, project.path])
  const addDecision = () => {
    const text = decision.trim()
    if (!text) {
      toast('决策内容不能为空')
      return
    }
    backend
      .projectAddRecord(root, project.path, `决策：${text}`)
      .then(() => {
        setDecision('')
        setDecideOpen(false)
        onChanged()
      })
      .catch(err)
  }
  const records = [...project.records].reverse()
  return (
    <div className="mt-4" aria-label="时间线">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-caption text-faint">记录节随动作追加（创建/状态流转/派活终态/归档/决策），这里只读</span>
        <button
          type="button"
          onClick={() => setDecideOpen(v => !v)}
          className="ml-auto rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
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
      {runs !== null && runs.length > 0 && (
        <ul className="mb-4 space-y-1" aria-label="派活动态">
          {runs.map(r => (
            <li key={r.id} className="flex items-center gap-2 rounded-sm border border-line bg-panel px-2.5 py-1.5">
              <span className={cls('h-1.5 w-1.5 flex-none rounded-full', r.state === 'running' ? 'animate-pulse bg-accent' : r.state === 'failed' ? 'bg-danger' : 'bg-line')} />
              <span className="min-w-0 flex-1 truncate text-small text-ink" title={r.goal}>
                派活：{r.goal}
              </span>
              <span className="flex-none text-caption text-faint">{r.state}</span>
            </li>
          ))}
        </ul>
      )}
      {records.length === 0 ? (
        <p className="text-small text-faint">还没有记录。</p>
      ) : (
        <ol className="space-y-0">
          {records.map((r, i) => (
            <li key={`${i}-${r}`} className="flex gap-3 border-b border-line-soft py-2 last:border-b-0">
              <span className="mt-1 h-1.5 w-1.5 flex-none rounded-full bg-accent" />
              <span className="min-w-0 flex-1 text-small text-ink">{r}</span>
            </li>
          ))}
        </ol>
      )}
      {runs === null && <p className="mt-2 text-caption text-faint">派活动态加载中…</p>}
    </div>
  )
}

// ---------- 文档关联区（落 md 正文 wiki 链接节；实体仍在知识库） ----------

function DocsArea({
  root,
  project,
  metas,
  activeDoc,
  onChanged,
  onOpenDoc,
}: {
  root: string
  project: ProjectView
  metas: { path: string; title: string }[]
  activeDoc: string | null
  onChanged(): void
  onOpenDoc(path: string): void
}) {
  const [picked, setPicked] = useState('')
  const link = (doc: string) => {
    backend.projectAddDoc(root, project.path, doc).then(onChanged).catch(err)
  }
  const unlink = (doc: string) => {
    backend.projectRemoveDoc(root, project.path, doc).then(onChanged).catch(err)
  }
  return (
    <div className="mt-4" aria-label="文档关联">
      <div className="mb-2 flex flex-wrap gap-2">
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
          onClick={() => {
            if (picked) {
              link(picked)
              setPicked('')
            }
          }}
          disabled={!picked}
          className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-40"
        >
          关联文档
        </button>
        {activeDoc && (
          <button
            type="button"
            onClick={() => link(activeDoc)}
            disabled={project.docs.includes(activeDoc)}
            title={activeDoc}
            className="flex-none rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-40"
          >
            关联当前笔记
          </button>
        )}
      </div>
      {project.docs.length === 0 ? (
        <p className="text-small text-faint">还没有关联文档。文档不复制，关联就是卡里「文档」节的一行 wiki 链接，知识库原文始终是唯一事实。</p>
      ) : (
        <ul className="space-y-1">
          {project.docs.map(path => {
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

// ---------- AI 项目助手（PRD §6 三件：产出全走 DiffView 确认闸门，AC5） ----------

function AiAssistant({ root, project, onChanged }: { root: string; project: ProjectView; onChanged(): void }) {
  // ponytail: 旧式 executor——tsconfig lib 早于 es2024，Promise.withResolvers 不在类型面里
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
          .catch(() => reject(new Error('模型调用失败，请检查 智能体 设置')))
      }),
    [root],
  )

  const sectionOf = (p: ProjectView) => {
    // 「任务」节现内容（DiffView 的 before）：按盘上卡的任务行重建（与 Rust 落节口径一致）
    return p.tasks.map(t => {
      const mark = t.state === 'done' ? '[x]' : '[ ]'
      const extra = [t.due && `@${t.due}`, t.important && '@重要', t.urgent && '@紧急', t.state === 'doing' && '@doing', t.state === 'cancelled' && '@取消'].filter(Boolean).join(' ')
      return `${t.nested ? '  ' : ''}- ${mark} ${t.text}${extra ? ` ${extra}` : ''}`
    }).join('\n')
  }

  // ---- ① 目标拆解：模型建议 → DiffView 逐块确认 → 未确认零写盘（AC5） ----
  const [sugs, setSugs] = useState<Suggestion[] | null>(null)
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
      })
      .catch(err)
  }
  const adopt = (checked: Set<string>) => {
    const titles = (sugs ?? []).map(s => s.title).filter(t => checked.has(t))
    setSugs(null)
    setDiff({ title: `AI 拆解采纳 · ${project.name}`, before: sectionOf(project), after: breakdownDiff(sectionOf(project), titles), apply: text => backend.projectTasksWrite(root, project.path, text) })
  }

  // ---- ② 优先级建议：只读文本（依赖建议已随依赖表删除） ----
  const [advice, setAdvice] = useState<string | null>(null)
  const askAdvice = () => {
    setAdvice(null)
    run(priorityPrompt(project, project.tasks))
      .then(setAdvice)
      .catch(err)
  }

  // ---- ③ 周报：模型产出 → DiffView 确认 → 落盘 + 文档节关联 + 记录行 ----
  const [summary, setSummary] = useState<string | null>(null)
  const askSummary = () => {
    setSummary(null)
    run(summaryPrompt(project, project.docs))
      .then(setSummary)
      .catch(err)
  }
  const saveSummary = (text: string) => {
    if (!text.trim()) {
      toast('总结内容为空，未落盘')
      return
    }
    backend
      .projectSaveSummary(root, project.path, text)
      .then(path => {
        toast(`已保存并关联：${path}`)
        setSummary(null)
        onChanged()
      })
      .catch(err)
  }

  /** DiffView 闸门的当前一张（AC5：AI 产出确认后写，取消零落盘） */
  const [diff, setDiff] = useState<{ title: string; before: string; after: string; apply(text: string): Promise<unknown> } | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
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
            <p className="mb-2 text-caption text-faint">勾选要采纳的任务，点「预览写入」进 Diff 确认——未确认不写入任何内容。</p>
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
                </li>
              ))}
            </ul>
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" onClick={() => setSugs(null)} className="rounded-sm px-2.5 py-1 text-small text-muted hover:text-ink">
                放弃
              </button>
              <button
                type="button"
                onClick={() => adopt(checked)}
                disabled={checked.size === 0}
                className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
              >
                预览写入（{checked.size}）
              </button>
            </div>
          </div>
        )}
      </section>

      <section>
        <div className="flex items-center gap-2">
          <h3 className="text-title font-semibold text-ink">优先级建议</h3>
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
        {advice !== null && <p className="mt-1 text-caption text-faint">只读建议：要采纳请手动调整任务的四象限标记或截止日。</p>}
      </section>

      <section>
        <div className="flex items-center gap-2">
          <h3 className="text-title font-semibold text-ink">周报归档</h3>
          <button
            type="button"
            onClick={askSummary}
            className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            生成本周总结
          </button>
        </div>
        {summary !== null && <p className="mt-1 text-caption text-faint">产出进 Diff 确认，应用后落盘为知识库笔记并自动关联本项目、追加记录行。</p>}
      </section>

      {diff && (
        <DiffView
          key={`${diff.title}|${diff.after.slice(0, 24)}`}
          title={diff.title}
          before={diff.before}
          after={diff.after}
          mode="review"
          onDone={text => {
            if (text !== null) void diff.apply(text).then(onChanged).catch(err)
            setDiff(null)
          }}
        />
      )}
      {summary !== null && (
        <DiffView
          key={`summary|${summary.slice(0, 24)}`}
          title={`AI 周报落盘 · ${project.name}`}
          before=""
          after={summary}
          mode="review"
          onDone={text => {
            setSummary(null)
            if (text !== null) saveSummary(text)
          }}
        />
      )}
    </div>
  )
}

/** T-57 到期提醒：今天到期 / 已过期的未清任务 → 系统通知（每任务每文案一次） */
function useDueReminders(tasks: CardTask[] | null) {
  const seen = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!tasks) return
    const t0 = today()
    const due = tasks
      .map(t => ({ t, body: dueReminderText(t, t0) }))
      .filter((x): x is { t: CardTask; body: string } => !!x.body && !seen.current.has(`${x.t.text}|${x.body}`))
    if (due.length === 0) return
    for (const x of due) seen.current.add(`${x.t.text}|${x.body}`)
    if (!('Notification' in window)) return
    const fire = () => {
      if (Notification.permission !== 'granted') return
      // ponytail: 提醒仅在应用开着时触发（无后台轮询）；跨会话静默，够用再上主进程常驻
      for (const x of due.slice(0, 5)) {
        new Notification('任务到期', { body: x.body })
      }
    }
    if (Notification.permission === 'default') void Notification.requestPermission().then(fire)
    else fire()
  }, [tasks])
}

/** TaskNode 重导出给看板树（保持 lib/projects 的纯函数面不漏实现细节） */
export type { TaskNode }
