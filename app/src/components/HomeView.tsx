import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { backend, type ConversationInfo, type HomeOverview, type NoteMeta, type ProjectView } from '../lib/backend'
import { RUN_STATE_DOT, RUN_STATE_LABELS } from '../lib/orchestrator'
import { cls, openProjectCard } from '../lib/store'
import {
  HOME_WIDGETS,
  lastNDates,
  loadWidgetConfig,
  localDateStr,
  newThisWeek,
  saveWidgetConfig,
  streakOf,
  type HomeWidgetConfig,
} from '../lib/homeWidgets'
import { loadRecentOpens } from '../lib/recentOpens'

/** 主页仪表盘（T-112）：widget 注册表 + 卡片 grid。7 内置卡全部取现成数据源——
 *  metas（成长统计/最近笔记/空库判定）、s.aiConvs（继续上次会话，与会话列表同链）、
 *  home_overview（进行中运行/待确认经验）、journal_dates（连击+周热力）、recentOpens。
 *  显隐与排序存 localStorage（lib/homeWidgets），页头「编辑」popover 逐卡调。
 *  空库（metas 全空）只出引导卡，新建走 store.newNote 现有链路。 */

interface Props {
  root: string
  /** 打开笔记（最近笔记卡；切回知识库视图并打开该篇） */
  onOpenDoc(path: string): void
  /** 跳到项目视图（处理运行 / 提炼经验）；official.projects 停用时为 undefined（入口随注册表摘除） */
  onOpenProjects?(): void
  /** official.projects 启用中（活跃项目卡仅在启用时呈现：卡体与「编辑卡片」项一并摘除） */
  projectsOn?: boolean
  /** 库内笔记清单（App 的 s.metas 同源）：成长统计 / 最近笔记 / 空库判定 */
  metas: NoteMeta[]
  /** AI 会话清单（App 的 s.aiConvs 同源，与会话列表同一条链） */
  aiConvs: ConversationInfo[]
  /** 打开 AI 会话（null = 新会话）；App 接 store.openConversation */
  onOpenConversation(convId: number | null): void
  /** 打开工具标签（快速跳转：todos 任务清单 / timers 自动化） */
  onOpenTool(kind: string): void
  /** 打开今日日志（App 接 store.openJournalDate(今日)，缺了自动建） */
  onOpenToday(): void
  /** 新建笔记（App 接 store.newNote；空库引导卡用） */
  onNewNote(): void
}

const stateChip = (state: string) => (
  <span className="inline-flex flex-none items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
    <span className={cls('h-1.5 w-1.5 rounded-full', RUN_STATE_DOT[state] ?? 'bg-faint')} />
    {RUN_STATE_LABELS[state] ?? state}
  </span>
)

const cardHead = 'mb-2 text-label font-semibold text-faint'
const rowBtn =
  'block w-full truncate rounded-sm border border-line px-2.5 py-1.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent'
const ghostBtn =
  'rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink'

function Card({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={cls('rounded-md border border-line bg-panel p-3.5', wide && 'sm:col-span-2')}>
      <h3 className={cardHead}>{title}</h3>
      {children}
    </section>
  )
}

export function HomeView({ root, onOpenDoc, onOpenProjects, projectsOn = false, metas, aiConvs, onOpenConversation, onOpenTool, onOpenToday, onNewNote }: Props) {
  const [data, setData] = useState<HomeOverview | null>(null)
  const [journalDays, setJournalDays] = useState<ReadonlySet<string>>(new Set())
  const [cfg, setCfg] = useState<HomeWidgetConfig>(loadWidgetConfig)
  const [editing, setEditing] = useState(false)
  // Esc 收起编辑卡片 popover（与 FloatCard 同口径；UIUX 批3 打回项）
  useEffect(() => {
    if (!editing) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEditing(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editing])

  // 进行中运行 / 待确认经验：挂载先 run_sweep 清扫上次进程留下的执行中运行，再拉 home_overview
  useEffect(() => {
    if (!root) return
    let alive = true
    void backend
      .runSweep(root)
      .catch(() => 0)
      .then(() => backend.homeOverview(root))
      .then(v => {
        if (alive) setData(v)
      })
      .catch(() => {
        if (alive) setData({ active_runs: [], pending_learning: [], recent_artifacts: [] })
      })
    return () => {
      alive = false
    }
  }, [root])

  // 连击 + 周热力：现成 journal_dates 命令（本月 + 上月，覆盖最近 7 天的跨月）
  useEffect(() => {
    if (!root) return
    let alive = true
    const now = new Date()
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    void Promise.all([
      backend.journalDates(root, now.getFullYear(), now.getMonth() + 1).catch(() => [] as string[]),
      backend.journalDates(root, prev.getFullYear(), prev.getMonth() + 1).catch(() => [] as string[]),
    ]).then(([a, b]) => {
      if (alive) setJournalDays(new Set([...a, ...b]))
    })
    return () => {
      alive = false
    }
  }, [root])

  // 活跃项目卡（PRD §5-1）：名称 + 进度 done/total + 最近记录一行，单击直达该项目看板（AC4）
  const [projects, setProjects] = useState<ProjectView[] | null>(null)
  useEffect(() => {
    if (!root || !projectsOn) {
      setProjects(null)
      return
    }
    let alive = true
    void backend
      .projectList(root)
      .then(v => alive && setProjects(v.filter(p => p.status === 'active')))
      .catch(() => {
        if (alive) setProjects([])
      })
    return () => {
      alive = false
    }
  }, [root, projectsOn])

  const weeklyNew = useMemo(() => newThisWeek(metas, Date.now()), [metas])
  const week = lastNDates(7, new Date())
  const streak = streakOf(journalDays, new Date())

  // 最近笔记：recentOpens（本地 8 条）在前，mtime 兜底补足 5 条；只显示仍在库内的
  const recent = useMemo(() => {
    const byPath = new Map(metas.map(m => [m.path, m]))
    const picked: NoteMeta[] = []
    const seen = new Set<string>()
    for (const p of loadRecentOpens()) {
      const m = byPath.get(p)
      if (m && !seen.has(p)) {
        picked.push(m)
        seen.add(p)
      }
    }
    if (picked.length < 5) {
      const rest = [...metas].sort((a, b) => b.mtime - a.mtime)
      for (const m of rest) {
        if (picked.length >= 5) break
        if (!seen.has(m.path)) {
          picked.push(m)
          seen.add(m.path)
        }
      }
    }
    return picked.slice(0, 5)
  }, [metas])

  const resumable = useMemo(() => [...aiConvs].sort((a, b) => b.updated_at - a.updated_at).slice(0, 3), [aiConvs])

  const updateCfg = (next: HomeWidgetConfig): void => {
    setCfg(next)
    saveWidgetConfig(next)
  }
  const setVisible = (id: string, visible: boolean): void =>
    updateCfg({ order: cfg.order, hidden: visible ? cfg.hidden.filter(h => h !== id) : [...cfg.hidden, id] })
  const move = (id: string, dir: -1 | 1): void => {
    const i = cfg.order.indexOf(id)
    const j = i + dir
    if (i < 0 || j < 0 || j >= cfg.order.length) return
    const order = [...cfg.order]
    ;[order[i], order[j]] = [order[j], order[i]]
    updateCfg({ order, hidden: cfg.hidden })
  }

  const titles = useMemo(() => new Map(HOME_WIDGETS.map(w => [w.id, w.title as string])), [])

  const runRows = (runs: HomeOverview['active_runs'], hint: string) => (
    <ul className="space-y-1.5">
      {runs.map(r => (
        <li key={r.id}>
          <button
            type="button"
            onClick={onOpenProjects}
            disabled={!onOpenProjects}
            title={hint}
            className="flex w-full items-center gap-2 rounded-sm border border-line px-2.5 py-2 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent disabled:cursor-default"
          >
            <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{r.goal}</span>
            {stateChip(r.state)}
            <span className="flex-none text-caption text-faint tabular-nums">{localDateStr(new Date(r.updated_at * 1000))}</span>
          </button>
        </li>
      ))}
    </ul>
  )

  const renderCard = (id: string): ReactNode => {
    switch (id) {
      case 'projects': {
        if (!projectsOn) return null // official.projects 停用：卡体摘除（可见序已在下方过滤，双保险）
        const cards = projects ?? []
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            {projects === null ? (
              <p className="text-small text-faint">加载中…</p>
            ) : cards.length === 0 ? (
              <p className="text-small text-faint">还没有活跃项目。在「快速跳转 → 项目」建一张卡，要推进的事就会出现在这里。</p>
            ) : (
              <ul className="space-y-1">
                {cards.map(p => {
                  const done = p.tasks.filter(t => t.state === 'done' || t.state === 'cancelled').length
                  const latest = p.records[p.records.length - 1] ?? ''
                  return (
                    <li key={p.path}>
                      <button
                        type="button"
                        aria-label={`打开项目${p.name}`}
                        title={`${p.name}（点击打开看板）`}
                        onClick={() => openProjectCard(p.path)}
                        className={rowBtn}
                      >
                        <span className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate font-medium text-ink">{p.name}</span>
                          <span className="flex-none text-caption text-faint tabular-nums">
                            任务 {done}/{p.tasks.length}
                          </span>
                        </span>
                        {latest && <span className="mt-0.5 block truncate text-caption text-faint">{latest}</span>}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </Card>
        )
      }
      case 'growth':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            <div className="flex items-baseline gap-6">
              <span className="text-headline font-semibold text-ink tabular-nums">
                {metas.length}
                <span className="ml-1.5 text-caption font-normal text-faint">笔记总数</span>
              </span>
              <span className="text-headline font-semibold text-ink tabular-nums">
                +{weeklyNew}
                <span className="ml-1.5 text-caption font-normal text-faint">本周新增</span>
              </span>
            </div>
          </Card>
        )
      case 'streak':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            <div className="flex items-center justify-between gap-3">
              <span className="text-headline font-semibold text-ink tabular-nums">
                {streak}
                <span className="ml-1.5 text-caption font-normal text-faint">天连写</span>
              </span>
              <div className="flex flex-none gap-1" aria-label="最近 7 天日志热力">
                {week.map(d => (
                  <span
                    key={d}
                    title={d}
                    className={cls('h-4 w-4 rounded-sm border', journalDays.has(d) ? 'border-accent bg-accent-soft' : 'border-line bg-line')}
                  />
                ))}
              </div>
            </div>
          </Card>
        )
      case 'ai':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            {resumable.length === 0 ? (
              <p className="text-small text-faint">还没有 AI 会话，点「新会话」开始第一条。</p>
            ) : (
              <ul className="space-y-1">
                {resumable.map(c => (
                  <li key={c.id}>
                    <button type="button" onClick={() => onOpenConversation(c.id)} className={cls(rowBtn, 'flex items-center gap-2')}>
                      <span className="min-w-0 flex-1 truncate text-small text-ink">{c.title || '未命名会话'}</span>
                      <span className="flex-none text-caption text-faint tabular-nums">{localDateStr(new Date(c.updated_at * 1000))}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" onClick={() => onOpenConversation(null)} className={cls(ghostBtn, 'mt-2')}>
              新会话
            </button>
          </Card>
        )
      case 'recent':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            <ul className="space-y-1">
              {recent.map(m => (
                <li key={m.path}>
                  <button type="button" onClick={() => onOpenDoc(m.path)} title={`${m.path}（点击打开）`} className={rowBtn}>
                    {m.title || m.path}
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        )
      case 'runs': {
        const runs = data?.active_runs ?? []
        const learning = data?.pending_learning ?? []
        return (
          <Card key={id} title={titles.get(id) ?? id} wide>
            {data === null ? (
              <p className="text-small text-faint">加载中…</p>
            ) : runs.length === 0 && learning.length === 0 ? (
              <p className="text-small text-faint">现在没有进行中的运行，也没有待确认的经验。到项目里选一个任务点「运行」，成果会落进知识库。</p>
            ) : (
              <div className="space-y-4">
                {runs.length > 0 && (
                  <div>
                    <p className="mb-1.5 text-caption font-medium text-faint">进行中的运行（{runs.length}）</p>
                    {runRows(runs, '点击进入项目处理')}
                  </div>
                )}
                {learning.length > 0 && (
                  <div>
                    <p className="mb-1.5 text-caption font-medium text-faint">待确认的经验（{learning.length}）</p>
                    {runRows(learning, '点进项目提炼经验卡并确认入库')}
                  </div>
                )}
              </div>
            )}
          </Card>
        )
      }
      case 'jump':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            <div className="flex flex-wrap gap-2">
              {onOpenProjects && (
                <button type="button" onClick={onOpenProjects} className={ghostBtn}>
                  项目
                </button>
              )}
              <button type="button" onClick={() => onOpenTool('todos')} className={ghostBtn}>
                任务清单
              </button>
              <button type="button" onClick={() => onOpenTool('timers')} className={ghostBtn}>
                自动化
              </button>
            </div>
          </Card>
        )
      case 'today':
        return (
          <Card key={id} title={titles.get(id) ?? id}>
            <button type="button" onClick={onOpenToday} className="flex w-full items-center gap-2 rounded-sm border border-line px-2.5 py-2 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent">
              <span className="text-body-lg font-medium text-ink">写今天的日志</span>
              <span className="ml-auto flex-none text-caption text-faint tabular-nums">{localDateStr(new Date())}</span>
            </button>
          </Card>
        )
      default:
        return null // mergeWidgetConfig 已剔除未知 id，到不了这里
    }
  }

  const emptyVault = metas.length === 0
  const visibleIds = cfg.order.filter(id => !cfg.hidden.includes(id) && (projectsOn || id !== 'projects'))

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="主页视图">
      <div className="mb-4 flex items-center gap-3">
        <h2 className="text-headline font-semibold text-ink">主页</h2>
        <span className="min-w-0 flex-1 truncate text-small text-faint">进行中的工作、待确认的经验、最近的成果，都在这里</span>
        {!emptyVault && (
          <div className="relative flex-none">
            <button
              type="button"
              aria-expanded={editing}
              onClick={() => setEditing(v => !v)}
              className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
            >
              编辑卡片
            </button>
            {editing && (
              <>
                {/* 全屏透明垫：点外面收起 popover */}
                <div className="fixed inset-0 z-(--nova-z-popover)" aria-hidden="true" onClick={() => setEditing(false)} />
                <div
                  role="group"
                  aria-label="卡片显隐与排序"
                  className="absolute right-0 top-full z-(--nova-z-popover) mt-1 w-64 rounded-md border border-line bg-panel p-2 shadow-overlay"
                >
                  {cfg.order.filter(id => projectsOn || id !== 'projects').map((id, i) => (
                    <div key={id} className="flex items-center gap-1 py-1">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-small text-ink">
                        <input
                          type="checkbox"
                          checked={!cfg.hidden.includes(id)}
                          onChange={e => setVisible(id, e.target.checked)}
                          className="accent-(--nova-color-accent-default)"
                        />
                        <span className="truncate">{titles.get(id)}</span>
                      </label>
                      <button
                        type="button"
                        disabled={i === 0}
                        onClick={() => move(id, -1)}
                        aria-label={`上移${titles.get(id)}`}
                        title={`上移「${titles.get(id)}」`}
                        className="flex h-7 w-7 flex-none items-center justify-center rounded-xs text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-line-soft hover:text-accent-ink disabled:pointer-events-none disabled:opacity-40"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={i === cfg.order.length - 1}
                        onClick={() => move(id, 1)}
                        aria-label={`下移${titles.get(id)}`}
                        title={`下移「${titles.get(id)}」`}
                        className="flex h-7 w-7 flex-none items-center justify-center rounded-xs text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-line-soft hover:text-accent-ink disabled:pointer-events-none disabled:opacity-40"
                      >
                        ↓
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {emptyVault ? (
        /* 空库态：只出引导卡（新建走 store.newNote 现有链路） */
        <div className="rounded-md border border-line bg-panel p-8 text-center" aria-label="空库引导">
          <p className="text-headline font-semibold text-ink">从第一篇笔记开始</p>
          <p className="mx-auto mt-1.5 max-w-measure text-small leading-relaxed text-faint">记想法、写日志、让 AI 帮你查与写——先建一篇试试。</p>
          <button type="button" onClick={onNewNote} className="mt-4 rounded-sm border border-accent px-3 py-1.5 text-small font-medium text-accent-ink hover:bg-accent-soft">
            新建第一篇笔记
          </button>
        </div>
      ) : (
        <div className="grid items-start gap-4 sm:grid-cols-2">{visibleIds.map(renderCard)}</div>
      )}
    </div>
  )
}
