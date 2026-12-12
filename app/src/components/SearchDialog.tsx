import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { backend, type NoteMeta, type SearchHit, type TagCount } from '../lib/backend'
import { loadRecentOpens } from '../lib/recentOpens'
import { markTask } from '../lib/onboarding'
import { cls } from '../lib/store'
import { filterByConditions, parseQuery, queryTokens } from '../lib/searchQuery'

/** 命中高亮：查询词在摘要处包 <mark>（PRD s22.1：搜索「双链」命中 <mark> 高亮） */
function Marked({ text, words }: { text: string; words: string[] }) {
  if (words.length === 0) return <>{text}</>
  const re = new RegExp(`(${words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  const parts = text.split(re)
  return (
    <>
      {parts.map((p, i) => (re.test(p) && p.toLowerCase() !== '' && words.some(w => w.toLowerCase() === p.toLowerCase()) ? <mark key={i}>{p}</mark> : <span key={i}>{p}</span>))}
    </>
  )
}

/** 筛选行状态（SRCH-FILTER-01）：过滤在结果集上做，数据源 getTagNotes / NoteMeta.mtime */
interface PanelFilters {
  tags: string[]
  pathPrefix: string
  /** YYYY-MM-DD 或空串；mtime 秒与本地零点比较 */
  from: string
  to: string
}

const PANEL_CAP = 50

const dayStart = (d: string) => new Date(`${d}T00:00:00`).getTime() / 1000
const dayEnd = (d: string) => new Date(`${d}T23:59:59`).getTime() / 1000

interface Props {
  open: boolean
  root: string | null
  /** 全库清单：条件/筛选-only 浏览与 mtime 过滤的数据源 */
  metas: NoteMeta[]
  /** 标签清单（筛选行的标签多选） */
  tagCounts: TagCount[]
  onClose(): void
  /** 打开命中笔记（沿列1 搜索面板同一条 FTS 通道与跳转语义；Ctrl/Cmd = 新标签）。
   *  term 非空时打开后把编辑器定位到该词的首处命中（SRCH-FULL-02） */
  onOpen(path: string, newTab: boolean, term?: string): void
}

/**
 * 全局搜索弹窗（Notion 式）：列1 内嵌搜索面板整体换壳为居中 overlay 弹窗。
 * 查询语法（SRCH-KW-01）：`tag:x`/`path:x` 在本地过滤，`-排除词` 走后端 FTS NOT，`"短语"` 原样交给 FTS5；
 * 筛选行（SRCH-FILTER-01）：标签多选 / 路径前缀 / mtime 区间，全部在结果集上过滤；
 * 最近打开（SRCH-HIST-01）：空查询时展示，记录在 store.openPath。
 * 键盘：↑↓ 选中、Enter 打开（Ctrl/Cmd 新标签）、Esc 关、点背景关。
 */
export function SearchDialog({ open, root, metas, tagCounts, onClose, onOpen }: Props) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [sel, setSel] = useState(0)
  const [recent, setRecent] = useState<string[]>([])
  const [showFilters, setShowFilters] = useState(false)
  const [tagOpen, setTagOpen] = useState(false)
  const [panel, setPanel] = useState<PanelFilters>({ tags: [], pathPrefix: '', from: '', to: '' })
  const [tagSets, setTagSets] = useState<Record<string, Set<string>>>({})
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const parsed = useMemo(() => parseQuery(query), [query])
  const text = parsed.cond.text
  const panelActive = panel.tags.length > 0 || panel.pathPrefix !== '' || panel.from !== '' || panel.to !== ''

  // 输入即搜（200ms 防抖 + 卸载竞态守卫）：只有搜索词才走 FTS；排除词一并交给后端
  useEffect(() => {
    if (!query.trim() || !text) {
      setHits(null)
      return
    }
    let alive = true
    const t = setTimeout(() => {
      markTask('search') // T-77 埋点：真的跑了一次全局搜索（防抖已过）
      backend
        .search(root ?? '', text, parsed.cond.excl)
        .then(r => alive && setHits(r))
        .catch(() => alive && setHits([]))
    }, 200)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [root, text, parsed])

  // 用到的标签（查询语法 + 筛选行）逐个拉「标签 → 笔记」集合（命令面板同款缓存模式）
  const tagKey = [...parsed.cond.tags, ...panel.tags].join('\u0000')
  useEffect(() => {
    if (!open) return
    for (const tag of tagKey ? tagKey.split('\u0000') : []) {
      if (tagSets[tag]) continue
      backend
        .getTagNotes(root ?? '', tag)
        .then(r => setTagSets(prev => ({ ...prev, [tag]: new Set(r.notes.map(n => n.path)) })))
        .catch(() => setTagSets(prev => ({ ...prev, [tag]: new Set() })))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, root, tagKey])

  // 每次打开都是一次新搜索；命中清单变化时选中归零
  useEffect(() => {
    if (open) {
      setQuery('')
      setHits(null)
      setSel(0)
      setRecent(loadRecentOpens())
      setShowFilters(false)
      setTagOpen(false)
      setPanel({ tags: [], pathPrefix: '', from: '', to: '' })
    }
  }, [open])
  useEffect(() => setSel(0), [hits])

  // 键盘选中行滚入可视区
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [sel, hits])
  // 打开即聚焦输入框；关闭时把焦点还给触发它的元素（命令面板同款）
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement
    inputRef.current?.focus()
    return () => {
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus()
    }
  }, [open])

  // 结果集：有词 = FTS 命中；无词但有条件/筛选 = 全库清单浏览；都没有 = null（显示最近打开）
  const mtimeOf = useMemo(() => new Map(metas.map(m => [m.path, m.mtime])), [metas])
  const results = useMemo<SearchHit[] | null>(() => {
    const cond = parsed.cond
    const syntaxActive = cond.tags.length > 0 || cond.paths.length > 0 || cond.excl.length > 0
    if (!text && !syntaxActive && !panelActive) return null
    if (text && hits === null) return null // FTS 在途：交由加载态文案
    const base: SearchHit[] = text
      ? (hits ?? [])
      : metas.map(m => ({ path: m.path, title: m.title, snippet: '', score: 0, offset: 0, term: '' }))
    let out = filterByConditions(base, cond, tagSets)
    for (const t of panel.tags) {
      const set = tagSets[t]
      if (!set) return [] // 集合未到：先按空集（命令面板同款）
      out = out.filter(h => set.has(h.path))
    }
    const prefix = panel.pathPrefix.trim().toLowerCase()
    if (prefix) out = out.filter(h => h.path.toLowerCase().startsWith(prefix))
    if (panel.from) out = out.filter(h => (mtimeOf.get(h.path) ?? 0) >= dayStart(panel.from))
    if (panel.to) out = out.filter(h => (mtimeOf.get(h.path) ?? 0) <= dayEnd(panel.to))
    return out.slice(0, PANEL_CAP)
  }, [parsed, text, hits, metas, panel, panelActive, tagSets, mtimeOf])

  if (!open) return null
  const words = queryTokens(text)
    .map(w => w.replace(/^"+|"+$/g, ''))
    .filter(Boolean)
  const loading = text !== '' && hits === null
  const pick = (h: SearchHit | undefined, newTab: boolean) => {
    if (!h) return
    onClose()
    onOpen(h.path, newTab, h.term || undefined)
  }
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // 中文输入法合成期的 Enter / Esc 属于输入法
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const n = results?.length ?? 0
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSel(i => (n ? (Math.min(i, n - 1) + 1) % n : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSel(i => (n ? (Math.max(i, 0) - 1 + n) % n : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pick(results?.[sel], e.ctrlKey || e.metaKey)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全局搜索"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="nova-fade-in fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5"
    >
      <div className="flex max-h-(--nova-size-palette-max) w-palette max-w-full flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-overlay">
        {/* 输入区：Notion 式大号无框输入 + 筛选开关（聚焦即搜；交互逻辑零改动） */}
        <div className="flex flex-none items-center gap-2.5 border-b border-line-soft px-4 pb-2.5 pt-4">
          <svg className="nova-icon flex-none text-faint" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.4" />
            <path d="M10.4 10.4L14 14" />
          </svg>
          <input
            ref={inputRef}
            value={query}
            onChange={e => {
              setQuery(e.target.value)
              setSel(0)
            }}
            onKeyDown={onKey}
            placeholder={'搜索全库…（tag:标签 path:目录 "短语" -排除）'}
            aria-label="搜索全库"
            spellCheck={false}
            autoComplete="off"
            className="min-w-0 flex-1 border-none bg-transparent text-title text-ink outline-none placeholder:text-faint"
          />
          <button
            type="button"
            onClick={() => {
              setShowFilters(v => !v)
              setTagOpen(false)
            }}
            aria-expanded={showFilters}
            className={cls(
              'flex-none rounded-md px-2 py-1 text-caption transition-colors hover:bg-hover',
              showFilters || panelActive ? 'text-accent' : 'text-faint',
            )}
          >
            筛选{panel.tags.length ? ` · ${panel.tags.length}` : ''}
          </button>
        </div>
        {/* 筛选行（SRCH-FILTER-01）：标签多选 / 路径前缀 / mtime 区间，全部在结果集上过滤 */}
        {showFilters && (
          <div className="flex flex-none flex-wrap items-center gap-2 border-b border-line-soft px-4 py-2 text-small">
            <div className="relative">
              <button
                type="button"
                onClick={() => setTagOpen(v => !v)}
                aria-expanded={tagOpen}
                className={cls(
                  'rounded-md border px-2 py-1 text-caption transition-colors hover:bg-hover',
                  panel.tags.length ? 'border-accent text-accent' : 'border-line text-muted',
                )}
              >
                标签{panel.tags.length ? ` · ${panel.tags.length}` : ''}
              </button>
              {tagOpen && (
                <div className="absolute left-0 top-full z-10 mt-1 max-h-56 w-56 overflow-y-auto rounded-lg border border-line bg-panel p-1.5 shadow-overlay">
                  {tagCounts.length === 0 ? (
                    <p className="px-2 py-1.5 text-caption text-faint">库里还没有标签。</p>
                  ) : (
                    tagCounts.map(t => (
                      <button
                        key={t.tag}
                        type="button"
                        aria-pressed={panel.tags.includes(t.tag)}
                        onClick={() =>
                          setPanel(p => ({ ...p, tags: p.tags.includes(t.tag) ? p.tags.filter(x => x !== t.tag) : [...p.tags, t.tag] }))
                        }
                        className={cls(
                          'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-hover',
                          panel.tags.includes(t.tag) && 'bg-hover',
                        )}
                      >
                        <span className="truncate text-small text-ink">{t.tag}</span>
                        <span className="flex-none text-caption text-faint">{t.count}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <input
              value={panel.pathPrefix}
              onChange={e => setPanel(p => ({ ...p, pathPrefix: e.target.value }))}
              placeholder="路径前缀，如 journal/"
              aria-label="路径前缀"
              spellCheck={false}
              className="w-36 rounded-md border border-line bg-transparent px-2 py-1 text-caption text-ink outline-none placeholder:text-faint focus:border-accent"
            />
            <input
              type="date"
              value={panel.from}
              onChange={e => setPanel(p => ({ ...p, from: e.target.value }))}
              aria-label="修改时间从"
              className="rounded-md border border-line bg-transparent px-1.5 py-1 text-caption text-ink outline-none focus:border-accent"
            />
            <span className="text-caption text-faint">–</span>
            <input
              type="date"
              value={panel.to}
              onChange={e => setPanel(p => ({ ...p, to: e.target.value }))}
              aria-label="修改时间到"
              className="rounded-md border border-line bg-transparent px-1.5 py-1 text-caption text-ink outline-none focus:border-accent"
            />
            {panelActive && (
              <button
                type="button"
                onClick={() => setPanel({ tags: [], pathPrefix: '', from: '', to: '' })}
                className="rounded-md px-2 py-1 text-caption text-faint transition-colors hover:bg-hover hover:text-ink"
              >
                清除
              </button>
            )}
          </div>
        )}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {results === null ? (
            loading ? (
              <p className="px-2.5 py-2 text-caption text-faint">输入关键词，全库正文与标题都会检索。</p>
            ) : (
              <div>
                <p className="px-2.5 py-1 text-caption text-faint">最近打开</p>
                {recent.length === 0 ? (
                  <p className="px-2.5 py-2 text-caption text-faint">输入关键词，全库正文与标题都会检索。</p>
                ) : (
                  recent.map(p => {
                    const m = metas.find(x => x.path === p)
                    return (
                      <button
                        key={p}
                        type="button"
                        onClick={ev => {
                          onClose()
                          onOpen(p, ev.ctrlKey || ev.metaKey)
                        }}
                        className="block w-full rounded-md px-2 py-1.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover"
                      >
                        <span className="block truncate text-small text-ink">{m?.title ?? p}</span>
                        {m && m.path !== m.title && <span className="mt-0.5 block truncate text-caption text-faint">{p}</span>}
                      </button>
                    )
                  })
                )}
              </div>
            )
          ) : results.length === 0 ? (
            <p className="px-2.5 py-2 text-caption text-faint">没有命中的笔记。</p>
          ) : (
            results.map((h, i) => (
              <button
                key={h.path}
                type="button"
                data-active={i === sel}
                onClick={ev => pick(h, ev.ctrlKey || ev.metaKey)}
                className={cls(
                  'block w-full rounded-md px-2 py-1.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover',
                  i === sel && 'bg-hover',
                )}
              >
                <span className="block truncate text-small text-ink">{h.title}</span>
                {h.snippet && (
                  <span className="mt-0.5 line-clamp-2 block text-caption text-muted">
                    <Marked text={h.snippet} words={words} />
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
