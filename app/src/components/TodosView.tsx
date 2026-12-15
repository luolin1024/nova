import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { backend, type NoteMeta, type TodoItem } from '../lib/backend'
import { flipCheckline, isIllegalPath, isSourceMissing, recurrenceLabel, weeklyDays, weeklyRule } from '../lib/todos'
import { addDays, dueReminderText, today, weekDays } from '../lib/projects'
import { cls, setTodosFilter, setTodosViewMode, toast, useStore, type TodosFilter, type TodosViewMode } from '../lib/store'

interface Props {
  root: string
  metas: NoteMeta[]
  /** 来源胶囊跳转：打开来源笔记（上层负责切回知识库模式 + 当前标签页打开） */
  onJump(path: string): void
}

const FILTERS: { key: TodosFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'open', label: '未完成' },
  { key: 'done', label: '已完成' },
]

/** 视图三态（T-130③）：清单 / 四象限（重要×紧急）/ 时间（周·日 agenda） */
const VIEWS: { key: TodosViewMode; label: string }[] = [
  { key: 'list', label: '清单' },
  { key: 'quad', label: '四象限' },
  { key: 'time', label: '时间' },
]

/** 四象限四格（艾森豪威尔）：拖拽换格 = todoEdit 落 important/urgent */
const QUADS: { important: boolean; urgent: boolean; label: string; hint: string }[] = [
  { important: true, urgent: true, label: '重要 · 紧急', hint: '立刻做' },
  { important: true, urgent: false, label: '重要 · 不紧急', hint: '排计划' },
  { important: false, urgent: true, label: '不重要 · 紧急', hint: '快速清' },
  { important: false, urgent: false, label: '不重要 · 不紧急', hint: '以后做' },
]

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
/** 周选择七钮（下标 0=周一，weeklyRule 同口径） */
const WEEKDAY_SHORT = ['一', '二', '三', '四', '五', '六', '日']

function titleOf(metas: NoteMeta[], path: string): string {
  return metas.find(m => m.path === path)?.title ?? path
}

/** 孤儿笔记行：路径空/形状非法，或来源文件已删（T-128）——勾选不再回写 .md */
function orphanedNote(t: TodoItem): boolean {
  return t.source === 'note' && (t.orphan || isIllegalPath(t.note_path))
}

/** 可落库编辑（改文本/到期/重复/四象限）：独立项与孤儿行；未孤儿化笔记行随 .md 维护 */
function editable(t: TodoItem): boolean {
  return t.source !== 'note' || t.orphan
}

/** ISO 日期 → 周几中文（weekDays/addDays 同一 UTC 口径） */
function weekdayCn(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number)
  return WEEKDAY_CN[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
}

/** 段选钮（视图 / 筛选 / 粒度共用同一形态） */
function seg(active: boolean): string {
  return cls(
    'rounded-lg border px-3 py-1 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
    active ? 'bg-hover font-medium text-ink' : 'border-line text-muted hover:text-ink',
  )
}

type EditPatch = Pick<TodoItem, 'text' | 'due' | 'recurrence' | 'important' | 'urgent'>

/** 到期提醒（T-130③，与项目任务 T-57 同口径复用 dueReminderText：3 天内将到期 / 今天到期 /
 * 已过期未清 → 渲染层 Notification，Electron 壳直达原生气泡）。每任务每文案每会话最多一条；
 * 权限未询问时在有到期任务那天申请。 */
function useDueReminders(items: TodoItem[] | null) {
  const seen = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!items) return
    const t0 = today()
    const due = items
      .map(t => ({ t, body: t.done || !t.due ? null : dueReminderText({ due_date: t.due, status: 'todo' as const, title: t.text }, t0) }))
      .filter((x): x is { t: TodoItem; body: string } => !!x.body && !seen.current.has(`${x.t.id}|${x.body}`))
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
  }, [items])
}

type RecurKind = 'none' | 'daily' | 'weekdays' | 'weekly' | 'custom'

const RECUR_KINDS: { key: RecurKind; label: string }[] = [
  { key: 'none', label: '不重复' },
  { key: 'daily', label: '每天' },
  { key: 'weekdays', label: '工作日' },
  { key: 'weekly', label: '每周选星期' },
  { key: 'custom', label: '自定义' },
]

function kindOf(rule: string): RecurKind {
  if (rule === 'daily' || rule === 'weekdays') return rule
  if (rule.startsWith('weekly:')) return 'weekly'
  if (rule.startsWith('custom:')) return 'custom'
  return 'none'
}

/** 编辑弹卡（T-130③ 行内展开）：文本 / 截止 / 重复（四型）/ 重要·紧急，一次 todoEdit 提交。
 * 未孤儿化笔记行不出此卡（随 .md 维护，见 editable）。 */
function EditCard({ t, onSave, onCancel }: { t: TodoItem; onSave(patch: EditPatch): void; onCancel(): void }) {
  const [text, setText] = useState(t.text)
  const [due, setDue] = useState(t.due)
  const [kind, setKind] = useState<RecurKind>(kindOf(t.recurrence))
  const [days, setDays] = useState<boolean[]>(weeklyDays(t.recurrence))
  const [every, setEvery] = useState(() => {
    const n = Number(t.recurrence.slice(7))
    return kindOf(t.recurrence) === 'custom' && Number.isInteger(n) && n >= 1 ? n : 1
  })
  const [important, setImportant] = useState(t.important)
  const [urgent, setUrgent] = useState(t.urgent)
  const recurrence =
    kind === 'daily' ? 'daily' : kind === 'weekdays' ? 'weekdays' : kind === 'weekly' ? weeklyRule(days) : kind === 'custom' ? `custom:${every}` : ''
  const missing =
    kind === 'weekly' && !days.some(Boolean)
      ? '至少选一天'
      : kind === 'custom' && every < 1
        ? '间隔 ≥ 1 天'
        : recurrence !== '' && due === ''
          ? '重复任务需要截止日'
          : ''
  const canSave = text.trim() !== '' && missing === ''
  const submit = () => {
    if (canSave) onSave({ text: text.trim(), due, recurrence, important, urgent })
  }
  return (
    <div className="rounded-xl border border-accent bg-panel px-4 py-3" aria-label="编辑任务">
      <input
        value={text}
        onChange={e => setText(e.target.value)}
        autoFocus
        aria-label="任务内容"
        onKeyDown={e => {
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') onCancel()
        }}
        className="h-8.5 w-full rounded-md border border-line bg-paper px-2.5 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard focus:border-accent"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="date"
          value={due}
          onChange={e => setDue(e.target.value)}
          aria-label="截止日"
          className="h-8 rounded-md border border-line bg-paper px-2 text-small text-muted outline-none focus:border-accent"
        />
        <select
          value={kind}
          onChange={e => setKind(e.target.value as RecurKind)}
          aria-label="重复规则"
          className="h-8 rounded-md border border-line bg-paper px-1.5 text-small text-muted outline-none focus:border-accent"
        >
          {RECUR_KINDS.map(k => (
            <option key={k.key} value={k.key}>
              {k.label}
            </option>
          ))}
        </select>
        {kind === 'weekly' && (
          <div role="group" aria-label="每周星期" className="flex gap-1">
            {WEEKDAY_SHORT.map((w, i) => (
              <button
                key={w}
                type="button"
                aria-pressed={days[i]}
                onClick={() => setDays(days.map((d, j) => (j === i ? !d : d)))}
                className={cls(
                  'h-7 w-7 rounded-md border text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                  days[i] ? 'border-accent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
                )}
              >
                {w}
              </button>
            ))}
          </div>
        )}
        {kind === 'custom' && (
          <label className="flex items-center gap-1 text-caption text-muted">
            每
            <input
              type="number"
              min={1}
              value={every}
              onChange={e => setEvery(Math.floor(Number(e.target.value) || 0))}
              aria-label="重复间隔天数"
              className="h-8 w-14 rounded-md border border-line bg-paper px-1.5 text-small text-ink outline-none focus:border-accent"
            />
            天
          </label>
        )}
        <label className="flex items-center gap-1 text-caption text-muted">
          <input type="checkbox" checked={important} onChange={e => setImportant(e.target.checked)} aria-label="重要" className="h-3.5 w-3.5 accent-(--nova-color-accent-default)" />
          重要
        </label>
        <label className="flex items-center gap-1 text-caption text-muted">
          <input type="checkbox" checked={urgent} onChange={e => setUrgent(e.target.checked)} aria-label="紧急" className="h-3.5 w-3.5 accent-(--nova-color-accent-default)" />
          紧急
        </label>
        <span className="ml-auto flex items-center gap-2">
          {missing && <span className="text-caption text-warning">{missing}</span>}
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={submit}
            className="rounded-md bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-50"
          >
            保存
          </button>
        </span>
      </div>
    </div>
  )
}

/**
 * 任务清单模式（工作模式重构 PRD §0.6 / T-130③）：聚合当前知识库全部待办。
 * 来源两路：笔记勾选（`- [ ]`，索引器提取进 index.db）与 AI 会话创建（create_todo 工具 / 手动新建）。
 * 勾选完成回写来源：笔记项读盘现取 → 翻转勾选行 → saveNote 哈希链（保存落点每次现取，0h F1 教训；
 * 冲突沿既有「文件被外部修改」提示），AI/手动项与孤儿笔记行走 todo_set_state 落库（T-128：孤儿
 * = 路径非法或来源文件已删，标记后仅更新状态，不再回写也不报错打扰）；落库项完成时后端按重复规则
 * 推进 due 到下一期（同一条目推进，不新建行）。
 * 视图 = 清单 / 四象限（重要×紧急，拖拽换格）/ 时间（周·日 agenda，按 due 分天）；
 * 编辑（文本/到期/重复/重要/紧急）行走 todo_edit，仅落库项与孤儿行（笔记行随 .md 维护）。
 * 到期提醒 = 渲染层 Notification（与项目任务 T-57 同口径）；60s 轻轮询保鲜 + 跨天到点。
 */
export function TodosView({ root, metas, onJump }: Props) {
  const [items, setItems] = useState<TodoItem[] | null>(null)
  // 筛选与视图进 store 会话态（s23.1 口径：跨模式切换保持）
  const filter = useStore().todosFilter
  const view = useStore().todosViewMode
  const [draft, setDraft] = useState('')
  const [due, setDue] = useState('')
  const [editingId, setEditingId] = useState<number | null>(null)
  const [dragId, setDragId] = useState<number | null>(null)
  // 时间视图锚点与粒度：会话内子态（重挂载回今天/周；视图主态在 store）
  const [anchor, setAnchor] = useState(today())
  const [timeMode, setTimeMode] = useState<'week' | 'day'>('week')

  const reload = (r: string) =>
    backend
      .todoList(r)
      .then(setItems)
      .catch(() => setItems([]))
  useEffect(() => {
    setItems(null)
    void reload(root)
  }, [root])

  // 轻轮询（60s）：跨天到点提醒与列表保鲜；提醒去重靠 useDueReminders 的 seen
  useEffect(() => {
    const iv = setInterval(() => void reload(root), 60_000)
    return () => clearInterval(iv)
  }, [root])

  useDueReminders(items)

  const shown = useMemo(() => (items ?? []).filter(t => (filter === 'all' ? true : filter === 'open' ? !t.done : t.done)), [items, filter])

  /** 勾选回写：按来源类型分流（PRD §2 状态流转；推进/孤儿在后端 set_state） */
  const setDone = async (item: TodoItem, done: boolean) => {
    if (item.source !== 'note' || orphanedNote(item)) {
      // 落库独立项（AI/手动）与孤儿笔记行：仅更新状态，不碰 .md（手动此前误走读盘会报「非法路径」）
      try {
        await backend.todoSetState(root, item.id, done, item.source === 'note')
        await reload(root)
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e))
      }
      return
    }
    // 笔记勾选项：先确定性直判来源文件在不在（AC8：read_note 的错误文案匹配不可靠）——
    // 不在 → 孤儿通道（持久化标记 + 仅更新状态，不打扰）；在 → 读盘现取翻转 → saveNote 哈希链写回
    try {
      if (!(await backend.noteExists(root, item.note_path))) {
        await backend.todoSetState(root, item.id, done, true)
        await reload(root)
        return
      }
      const r = await backend.readNote(root, item.note_path)
      const next = flipCheckline(r.content, item.line)
      if (next === null) {
        toast('这篇笔记的勾选行已被改动，请在笔记里直接勾选')
        await reload(root)
        return
      }
      const saved = await backend.saveNote(root, item.note_path, next, r.hash)
      if (saved.conflict) {
        toast('这篇笔记被外部修改过，勾选没有写回；请先处理冲突')
        await reload(root)
        return
      }
      await reload(root)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!isSourceMissing(msg)) {
        toast(`回写失败：${msg}`)
        return
      }
      // os error 2/3 = NotFound（文案跨语言稳定）：来源文件已删 → 持久化孤儿标记 + 仅更新状态，不打扰
      try {
        await backend.todoSetState(root, item.id, done, true)
        await reload(root)
      } catch (e2) {
        toast(e2 instanceof Error ? e2.message : String(e2))
      }
    }
  }

  const create = async () => {
    const text = draft.trim()
    if (!text) return
    try {
      await backend.todoCreate(root, text, due.trim(), 'manual')
      setDraft('')
      setDue('')
      await reload(root)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const saveEdit = async (id: number, patch: EditPatch) => {
    try {
      await backend.todoEdit(root, id, patch)
      setEditingId(null)
      await reload(root)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  /** 四象限拖拽换格：全字段原样带回 + 新 important/urgent（todoEdit 单发） */
  const moveQuad = async (id: number, q: { important: boolean; urgent: boolean }) => {
    const t = (items ?? []).find(x => x.id === id)
    if (!t || !editable(t)) return
    if (t.important === q.important && t.urgent === q.urgent) return
    await saveEdit(id, { text: t.text, due: t.due, recurrence: t.recurrence, important: q.important, urgent: q.urgent })
  }

  const onDragStart = (t: TodoItem) => (e: DragEvent) => {
    e.dataTransfer.setData('text/plain', String(t.id))
    e.dataTransfer.effectAllowed = 'move'
    setDragId(t.id)
  }

  /** 任务行（三视图共用）：opts.drag 开拖拽（四象限）；opts.flags 显示重要/紧急章（清单） */
  const rowFor = (t: TodoItem, opts?: { drag?: boolean; flags?: boolean }) => {
    if (editingId === t.id && editable(t)) {
      return (
        <li key={`${t.source}-${t.id}-edit`} className="mb-2.5">
          <EditCard t={t} onSave={p => void saveEdit(t.id, p)} onCancel={() => setEditingId(null)} />
        </li>
      )
    }
    const drag = !!opts?.drag && editable(t)
    const overdue = !t.done && t.due !== '' && t.due < today()
    return (
      <li
        key={`${t.source}-${t.id}`}
        draggable={drag}
        onDragStart={drag ? onDragStart(t) : undefined}
        onDragEnd={drag ? () => setDragId(null) : undefined}
        className={cls(
          'mb-2.5 flex items-start gap-2.5 rounded-xl border border-line bg-panel px-4 py-3',
          t.done && 'opacity-70',
          drag && 'cursor-grab',
          dragId === t.id && 'opacity-50',
        )}
      >
        <input
          type="checkbox"
          checked={t.done}
          onChange={e => void setDone(t, e.target.checked)}
          aria-label={t.done ? '标记未完成' : '标记完成'}
          className="mt-1 h-4 w-4 flex-none accent-(--nova-color-accent-default)"
        />
        <div className="min-w-0 flex-1">
          <p className={cls('text-body leading-relaxed', t.done && 'text-muted line-through')}>{t.text}</p>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-caption text-faint">
            {t.source === 'note' ? (
              orphanedNote(t) ? (
                <span
                  title="来源笔记已删除或路径失效：勾选只更新任务本身，不再回写笔记"
                  className="rounded-full border border-line bg-paper px-2 py-0.5 text-faint"
                >
                  孤儿
                </span>
              ) : (
                <button
                  type="button"
                  title={`打开「${t.note_path}」`}
                  onClick={() => onJump(t.note_path)}
                  className="max-w-50 truncate rounded-full border border-line bg-paper px-2 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                >
                  {titleOf(metas, t.note_path)}
                </button>
              )
            ) : t.source === 'manual' ? (
              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-muted">手动新建</span>
            ) : (
              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-muted">AI 会话创建</span>
            )}
            {t.due && (
              <span
                title={overdue ? '已过期' : undefined}
                className={cls('rounded-sm border px-1.5 py-0.5', overdue ? 'border-warning text-warning' : 'border-line text-muted')}
              >
                截止 {t.due.slice(5)}
              </span>
            )}
            {t.recurrence && (
              <span title="重复规则" className="rounded-sm border border-line px-1.5 py-0.5 text-muted">
                {recurrenceLabel(t.recurrence)}
              </span>
            )}
            {opts?.flags && t.important && <span className="rounded-sm border border-accent px-1.5 py-0.5 text-accent-ink">重要</span>}
            {opts?.flags && t.urgent && <span className="rounded-sm border border-warning px-1.5 py-0.5 text-warning">紧急</span>}
            {t.done && <span>已完成</span>}
          </div>
        </div>
        {editable(t) && (
          <button
            type="button"
            onClick={() => setEditingId(editingId === t.id ? null : t.id)}
            aria-label={`编辑 ${t.text}`}
            className="mt-0.5 flex-none rounded-md border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            编辑
          </button>
        )}
      </li>
    )
  }

  const openCount = (items ?? []).filter(t => !t.done).length
  const t0 = today()
  const days = view === 'time' ? (timeMode === 'week' ? weekDays(anchor) : [anchor]) : []
  const undated = view === 'time' ? shown.filter(t => !t.due) : []
  const step = timeMode === 'week' ? 7 : 1

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-8.5 pb-8 pt-6.5" aria-label="任务清单">
      <div className="mb-4 flex items-center gap-3.5">
        <h1 className="text-headline font-semibold text-ink">任务清单</h1>
        <span className="text-small text-faint">当前知识库的全部待办 · 未完成 {openCount} / 共 {(items ?? []).length}</span>
        <div role="group" aria-label="视图" className="ml-auto flex gap-1.5">
          {VIEWS.map(f => (
            <button key={f.key} type="button" aria-pressed={view === f.key} onClick={() => setTodosViewMode(f.key)} className={seg(view === f.key)}>
              {f.label}
            </button>
          ))}
        </div>
        <div role="group" aria-label="筛选" className="flex gap-1.5">
          {FILTERS.map(f => (
            <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => setTodosFilter(f.key)} className={seg(filter === f.key)}>
              {f.label}
            </button>
          ))}
        </div>
      </div>
      <div className="mb-4 flex items-center gap-2" aria-label="新建任务">
        <input
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder="新建任务…"
          aria-label="任务内容"
          onKeyDown={e => {
            if (e.key === 'Enter') void create()
          }}
          className="h-8.5 min-w-0 flex-1 rounded-md border border-line bg-panel px-2.5 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint focus:border-accent"
        />
        <input
          type="date"
          value={due}
          onChange={e => setDue(e.target.value)}
          aria-label="截止日"
          className="h-8.5 flex-none rounded-md border border-line bg-panel px-2 text-small text-muted outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => void create()}
          className="flex-none rounded-md bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
        >
          新建任务
        </button>
      </div>

      {items === null ? (
        <p className="py-6 text-small text-faint">加载中…</p>
      ) : items.length === 0 ? (
        <div className="py-10 text-center">
          <p className="text-body text-muted">当前知识库还没有待办任务</p>
          <p className="mt-1.5 text-small text-faint">在笔记里用 - [ ] 记任务，或让 AI 创建</p>
        </div>
      ) : shown.length === 0 ? (
        <p className="py-6 text-small text-faint">这个筛选下没有任务。</p>
      ) : view === 'quad' ? (
        <div>
          <p className="mb-2.5 text-caption text-faint">拖拽卡片换格（落「重要 / 紧急」标记）；笔记勾选项在来源笔记中维护，不参与拖拽</p>
          <div className="grid grid-cols-2 gap-3">
            {QUADS.map(q => {
              const cell = shown.filter(t => t.important === q.important && t.urgent === q.urgent)
              return (
                <section
                  key={q.label}
                  aria-label={q.label}
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => {
                    e.preventDefault()
                    const id = Number(e.dataTransfer.getData('text/plain'))
                    if (Number.isInteger(id)) void moveQuad(id, q)
                  }}
                  className={cls('min-h-36 rounded-xl border p-3', dragId !== null ? 'border-dashed border-accent/60' : 'border-line bg-panel')}
                >
                  <h3 className="mb-2 flex items-baseline gap-2">
                    <span className="text-small font-semibold text-ink">{q.label}</span>
                    <span className="text-caption text-faint">
                      {q.hint} · {cell.length}
                    </span>
                  </h3>
                  {cell.length === 0 ? (
                    <p className="text-caption text-faint">无任务</p>
                  ) : (
                    <ul className="m-0 list-none p-0">
                      {cell.map(t => rowFor(t, { drag: true }))}
                    </ul>
                  )}
                </section>
              )
            })}
          </div>
        </div>
      ) : view === 'time' ? (
        <div>
          <div className="mb-3 flex items-center gap-2">
            <div role="group" aria-label="时间粒度" className="flex gap-1.5">
              <button type="button" aria-pressed={timeMode === 'week'} onClick={() => setTimeMode('week')} className={seg(timeMode === 'week')}>
                周
              </button>
              <button type="button" aria-pressed={timeMode === 'day'} onClick={() => setTimeMode('day')} className={seg(timeMode === 'day')}>
                日
              </button>
            </div>
            <button type="button" aria-label="上一段" onClick={() => setAnchor(a => addDays(a, -step))} className="rounded-lg border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink">
              ←
            </button>
            <button type="button" onClick={() => setAnchor(t0)} className={seg(anchor === t0)}>
              今天
            </button>
            <button type="button" aria-label="下一段" onClick={() => setAnchor(a => addDays(a, step))} className="rounded-lg border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink">
              →
            </button>
            <span className="text-caption text-muted">{timeMode === 'week' ? `${days[0]} ~ ${days[6]}` : `${anchor} ${weekdayCn(anchor)}`}</span>
          </div>
          {days.map(d => {
            const rows = shown.filter(t => t.due === d)
            return (
              <section key={d} className="mb-4" aria-label={`${d} 的任务`}>
                <h3 className="mb-1.5 flex items-baseline gap-2">
                  <span className={cls('text-small font-semibold', d === t0 ? 'text-accent-ink' : 'text-ink')}>
                    {d.slice(5)} {weekdayCn(d)}
                  </span>
                  {d === t0 && <span className="text-caption text-accent-ink">今天</span>}
                  <span className="text-caption text-faint">{rows.length}</span>
                  {timeMode === 'week' && rows.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setAnchor(d)
                        setTimeMode('day')
                      }}
                      className="text-caption text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
                    >
                      聚焦
                    </button>
                  )}
                </h3>
                {rows.length === 0 ? (
                  <p className="text-caption text-faint">无</p>
                ) : (
                  <ul className="m-0 list-none p-0">{rows.map(t => rowFor(t))}</ul>
                )}
              </section>
            )
          })}
          {undated.length > 0 && (
            <section aria-label="未排期任务">
              <h3 className="mb-1.5 text-small font-semibold text-ink">
                未排期 <span className="text-caption text-faint">{undated.length}</span>
              </h3>
              <ul className="m-0 list-none p-0">{undated.map(t => rowFor(t))}</ul>
            </section>
          )}
        </div>
      ) : (
        <ul className="m-0 list-none p-0">{shown.map(t => rowFor(t, { flags: true }))}</ul>
      )}
    </div>
  )
}
