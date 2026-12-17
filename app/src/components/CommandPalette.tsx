import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { backend, type ChunkHit, type SearchHit } from '../lib/backend'
import { markTask } from '../lib/onboarding'
import { loadSearchHistory, pushSearchHistory, saveSearchHistory } from '../lib/searchHistory'
import { filterByConditions, hasConditions, inMtimeRange, parseQuery, queryTokens, tokenSpans } from '../lib/searchQuery'
import { createSemanticGate, semanticReady, type SemanticGate } from '../lib/semantic'
import { cls } from '../lib/store'
import { seedDue } from './paletteSeed'

/** 面板里可执行的一条命令，由 App 提供 */
export interface PaletteCommand {
  id: string
  label: string
  /** 右侧的快捷键提示，如 `Ctrl+G` */
  hint?: string
  run(): void
}

interface Props {
  root: string | null
  open: boolean
  /** 最近打开过的笔记路径（新的在前）；没有输入时直接列出 */
  recent: string[]
  /** 全库清单：条件-only（tag:/path:/since:/until:）没有搜索词时按条件列出笔记（C8③）；mtime 过滤数据源 */
  metas: { path: string; title: string; mtime: number }[]
  titleOf(path: string): string
  tags: string[]
  commands: PaletteCommand[]
  onClose(): void
  /** `heading` 非空时打开后滚到那一节（语义结果带回被命中的标题路径）；source 非空时记闭环窗口（搜索/语义）；
   *  `term` 非空时打开后把编辑器定位到该词的首处命中（SRCH-FULL-02，关键词搜索结果带回） */
  onOpen(path: string, newTab: boolean, heading?: string | null, source?: 'search' | 'semantic', term?: string): void
  onTag(tag: string): void
  /** 没有匹配时按 Enter：用输入的文字当标题新建笔记 */
  onCreate(title: string): void
  /** 语义检索（向量 + 全文）；没有配置模型时传 undefined，面板就只做关键词搜索 */
  onSemantic?: (query: string) => Promise<ChunkHit[]>
  /** 打开时播种的查询（Ctrl+Shift+P 以 `>` 打开，只看命令）；缺省为空 */
  initialQuery?: string
  /** 播种序号：App 每次触发热键都 +1（T-157 面板已开再触发也要重播种，相同 seed 不引发重渲染差异） */
  seedNonce?: number
}

type Row =
  | { kind: 'history'; key: string; q: string }
  | { kind: 'command'; key: string; label: string; hint?: string; run(): void }
  | { kind: 'note'; key: string; path: string; title: string; detail?: string; src?: 'search'; term?: string }
  | { kind: 'semantic'; key: string; path: string; title: string; detail: string; heading: string | null }
  | { kind: 'tag'; key: string; tag: string }
interface Group {
  title: string
  rows: Row[]
}

/** 每组最多显示的条数（`23` §7.1） */
const GROUP_LIMIT = 5
/** `?` 前缀下的帮助 */
const HELP: [string, string][] = [
  ['直接输入', '同时搜索最近打开、命令、笔记与标签'],
  ['>', '只看命令'],
  ['[[', '只看笔记'],
  ['#', '只看标签'],
  ['tag:xx', '只看含标签 xx 的笔记'],
  ['path:xx', '只看路径含 xx 的笔记'],
  ['since:2026-01-01', '只看该日（含）之后修改的笔记'],
  ['until:2026-12-31', '只看该日（含）之前修改的笔记'],
  ['-词', '排除含该词的笔记'],
  ['"短语"', '按短语原样搜索'],
  ['没有匹配', '按 Enter，用输入的文字当标题新建笔记'],
]
const includes = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase())

/** 把命中处的文字按查询词逐个标亮；查询为空原样返回（C8②：分词命中不连续也能全标出） */
function markTokens(text: string, tokens: string[]): ReactNode {
  const spans = tokenSpans(text, tokens)
  if (!spans.length) return text
  const out: ReactNode[] = []
  let at = 0
  spans.forEach(([s, e], i) => {
    if (s > at) out.push(text.slice(at, s))
    out.push(
      <mark key={i} className="rounded-xs bg-accent-soft-2 px-0.5 text-inherit">
        {text.slice(s, e)}
      </mark>,
    )
    at = e
  })
  if (at < text.length) out.push(text.slice(at))
  return out
}

/**
 * 命令面板（`24` §7：宽 620、最高 60vh，结果区内部滚动）：搜索与命令混排，前缀 `>` 只看命令、
 * `[[` 只看笔记、`#` 只看标签、`?` 看帮助；`tag:` / `path:` 过滤笔记（C8③），搜索历史置顶可 ↑↓ 选（C8①）。
 * ↑↓ 跨组连续选择，Enter 执行，Ctrl/Cmd+Enter 新标签打开笔记。
 */
export function CommandPalette({ root, open, recent, metas, titleOf, tags, commands, onClose, onOpen, onTag, onCreate, onSemantic, initialQuery = '', seedNonce = 0 }: Props) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ text: string; hits: SearchHit[] }>({ text: '', hits: [] })
  const [semantic, setSemantic] = useState<{ text: string; hits: ChunkHit[] }>({ text: '', hits: [] })
  const [history, setHistory] = useState<string[]>([])
  /** tag: 条件要用的「标签 → 笔记路径」集合；面板打开期间累计缓存 */
  const [tagSets, setTagSets] = useState<Record<string, Set<string>>>({})
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const base = useId()
  /** 语义检索的单飞门（S18）：跨输入连打共用一个，作废旧查询防止请求堆积 */
  const gateRef = useRef<SemanticGate | null>(null)
  gateRef.current ??= createSemanticGate()

  // 打开的那一刻换上播种的查询、清掉上次的输入（渲染期调整）：不等 effect，面板一露面就是新查询，
  // 紧接着的按键不会接在上次的词后面。Ctrl+Shift+P 以 `>` 播种进来，直接只看命令；
  // 已开着再触发热键（nonce 变，T-157）同样重播种——输入重置到该模式前缀，面板保持开启
  const [wasOpen, setWasOpen] = useState(false)
  const [wasNonce, setWasNonce] = useState(0)
  if (seedDue(open, wasOpen, seedNonce, wasNonce)) {
    setWasOpen(true)
    setWasNonce(seedNonce)
    setQuery(initialQuery)
    setHits({ text: '', hits: [] })
    setSemantic({ text: '', hits: [] })
    setSel(0)
  } else if (!open && wasOpen) {
    setWasOpen(false)
  }

  // 打开即聚焦输入框；关闭时把焦点还给触发它的元素
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement
    inputRef.current?.focus()
    setHistory(loadSearchHistory()) // C8①：搜索历史只在本机
    setTagSets({})
    return () => {
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus()
    }
  }, [open])

  const { prefix, cond } = parseQuery(query)
  const text = cond.text
  const wantNotes = prefix === '' || prefix === '[['

  // tag: 条件缺的标签集合补齐（桌面版查索引；演示版同接口）。合并写不取消：同一标签重复查询结果一致
  const tagKey = cond.tags.join('\u0000')
  useEffect(() => {
    if (!open || !root) return
    for (const tag of tagKey ? tagKey.split('\u0000') : []) {
      if (tagSets[tag]) continue
      backend
        .getTagNotes(root, tag)
        .then(r => setTagSets(prev => ({ ...prev, [tag]: new Set(r.notes.map(n => n.path)) })))
        .catch(() => setTagSets(prev => ({ ...prev, [tag]: new Set() })))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, root, tagKey])

  // 笔记搜索走后端（桌面版是全文检索），输入停顿后再发；-排除词一并交给后端 FTS NOT（T-148），
  // tag:/path:/since:/until: 条件留在本地过滤
  useEffect(() => {
    if (!open || !wantNotes || !text) return
    let alive = true
    const timer = window.setTimeout(() => {
      markTask('search') // T-77 埋点：真的跑了一次全局搜索（防抖已过）
      backend
        .search(root ?? '', text, cond.excl)
        .then(r => alive && setHits({ text, hits: r }))
        .catch(() => alive && setHits({ text, hits: [] }))
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, root, wantNotes, text, cond.excl.join('\u0000')])

  // 语义检索（切片全文 + 向量）与关键词搜索并行，各出各组。
  // S18：至少 2 个字符才触发；经单飞门调度，快速连打不堆积请求，更新的查询作废旧查询
  //（被作废的调用返回 null，不写状态），cleanup 里 cancel 保证关闭面板后没有在途请求留着的旧结果
  useEffect(() => {
    if (!open || !onSemantic || prefix !== '' || !semanticReady(text)) return
    let alive = true
    const gate = gateRef.current!
    const timer = window.setTimeout(() => {
      void gate
        .run(text, q => onSemantic(q))
        .then(results => {
          if (alive && results) setSemantic({ text, hits: results })
        })
        .catch(() => alive && setSemantic({ text, hits: [] }))
    }, 180)
    return () => {
      alive = false
      window.clearTimeout(timer)
      gate.cancel()
    }
  }, [open, onSemantic, prefix, text])

  const mtimeOf = useMemo(() => new Map(metas.map(m => [m.path, m.mtime])), [metas])
  // 高亮词把引号剥掉（"短语" 在标题/摘要里的原样不含引号）
  const tokens = queryTokens(text)
    .map(w => w.replace(/^"+|"+$/g, ''))
    .filter(Boolean)
  // 条件过滤 + mtime 区间（since:/until:，T-148 自搜索弹窗收编）：所有笔记组同一处收口
  const filtered = <T extends { path: string }>(list: T[]): T[] => filterByConditions(list, cond, tagSets).filter(h => inMtimeRange(mtimeOf.get(h.path), cond))

  const groups: Group[] = []
  if (open && prefix !== '?') {
    const searchHits = hits.text === text ? filtered(hits.hits) : []
    const semanticHits = semantic.text === text ? filtered(semantic.hits) : []
    // 分组顺序（`23` §7.1）：搜索历史 → 最近打开 → 命令 → 笔记 → 标签
    const recentRows = (list: string[]): Row[] => list.map(p => ({ kind: 'note', key: `n:${p}`, path: p, title: titleOf(p) }))
    if (query === '' && history.length) {
      groups.push({ title: '搜索历史', rows: history.slice(0, GROUP_LIMIT).map(q => ({ kind: 'history', key: `h:${q}`, q })) })
    }
    if (prefix === '') {
      const opened = filtered(
        (text ? recent.filter(p => includes(titleOf(p), text)) : recent).map(p => ({ path: p })),
      )
        .map(x => x.path)
        .slice(0, GROUP_LIMIT)
      if (opened.length) groups.push({ title: '最近打开', rows: recentRows(opened) })
    }
    if (prefix === '' || prefix === '>') {
      const matched = commands.filter(c => !text || includes(c.label, text)).slice(0, GROUP_LIMIT)
      if (matched.length) {
        groups.push({ title: '命令', rows: matched.map(c => ({ kind: 'command', key: `c:${c.id}`, label: c.label, hint: c.hint, run: c.run })) })
      }
    }
    if (wantNotes) {
      if (text) {
        if (searchHits.length) {
          groups.push({
            title: '笔记',
            rows: searchHits.slice(0, GROUP_LIMIT).map(h => ({ kind: 'note', key: `n:${h.path}`, path: h.path, title: h.title, detail: h.snippet, src: 'search', term: h.term || undefined })),
          })
        }
      } else if (hasConditions(cond)) {
        // 只有条件没有词：按条件在全库清单里列（C8③）
        const listed = filtered(metas).slice(0, GROUP_LIMIT)
        if (listed.length) groups.push({ title: '笔记', rows: recentRows(listed.map(m => m.path)) })
      } else if (prefix === '[[') {
        const opened = recent.slice(0, GROUP_LIMIT)
        if (opened.length) groups.push({ title: '最近打开', rows: recentRows(opened) })
      }
    }
    if (prefix === '' && semanticHits.length) {
      groups.push({
        title: '语义',
        rows: semanticHits
          .slice(0, GROUP_LIMIT)
          .map(h => ({ kind: 'semantic', key: `s:${h.chunk_id}`, path: h.path, title: h.title, detail: h.text, heading: h.heading })),
      })
    }
    if (prefix === '' || prefix === '#') {
      const matched = tags.filter(t => !text || includes(t, text)).slice(0, GROUP_LIMIT)
      if (matched.length) groups.push({ title: '标签', rows: matched.map(t => ({ kind: 'tag', key: `t:${t}`, tag: t })) })
    }
  }
  const rows = groups.flatMap(g => g.rows)
  const index = Math.min(sel, Math.max(0, rows.length - 1))
  const canCreate = wantNotes && !!text

  // 选中项始终在可视区域内
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index, rows.length, query])

  /** 纯搜索执行过就记进历史（C8①）：只存本机，查询词永不外发（`18` 数据安全口径） */
  const rememberSearch = () => {
    if (prefix !== '' || !text) return
    const next = pushSearchHistory(history, text)
    if (next !== history) {
      setHistory(next)
      saveSearchHistory(next)
    }
  }

  const run = (row: Row | undefined, newTab: boolean) => {
    if (!row) {
      if (canCreate) {
        onClose()
        onCreate(text)
      }
      return
    }
    if (row.kind === 'history') {
      setQuery(row.q)
      setSel(0)
      return
    }
    onClose()
    if (row.kind === 'command') row.run()
    else if (row.kind === 'note') {
      if (row.src === 'search') rememberSearch()
      onOpen(row.path, newTab, undefined, row.src, row.term)
    } else if (row.kind === 'semantic') {
      rememberSearch()
      onOpen(row.path, newTab, row.heading, 'search')
    } else onTag(row.tag)
  }

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // 中文输入法合成期的 Enter / Esc 属于输入法
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSel(i => (rows.length ? (Math.min(i, rows.length - 1) + 1) % rows.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSel(i => (rows.length ? (Math.max(i, 0) - 1 + rows.length) % rows.length : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(rows[index], e.ctrlKey || e.metaKey)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    } else if (e.key === 'Tab') {
      // Tab 补全前缀：只按了一个 `[` 时补成 `[[`，其余情况不让焦点离开面板
      e.preventDefault()
      if (query === '[') setQuery('[[')
    }
  }

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="nova-fade-in fixed inset-0 z-(--nova-z-palette) flex items-start justify-center bg-overlay px-5 pt-(--nova-offset-palette-top)"
    >
      <div className="flex max-h-(--nova-size-palette-max) w-palette max-w-full flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-overlay">
        {/* 输入区：全宽无边框输入行（Notion 式面板——弹窗即容器，内层不再包胶囊） */}
        <div className="flex flex-none items-center px-3 pb-1 pt-3">
          <div className="flex h-11 min-w-0 flex-1 items-center gap-2.5 pl-3.5 pr-2">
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
              role="combobox"
              aria-expanded
              aria-controls={`${base}-list`}
              aria-autocomplete="list"
              aria-activedescendant={rows[index] ? `${base}-${index}` : undefined}
              placeholder="搜索笔记，或 > 命令 · # 标签 · ? 帮助"
              spellCheck={false}
              autoComplete="off"
              className="min-w-0 flex-1 border-none bg-transparent text-body-lg text-ink outline-none placeholder:text-faint"
            />
            {prefix && (
              <span className="flex-none rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-faint">
                {prefix === '[[' ? '笔记' : prefix === '>' ? '命令' : prefix === '#' ? '标签' : '帮助'}
              </span>
            )}
          </div>
        </div>

        <div ref={listRef} id={`${base}-list`} role="listbox" aria-label="结果" className="h-64 min-h-0 flex-none overflow-y-auto p-2">
          {prefix === '?' ? (
            <ul className="px-2 py-1">
              {HELP.map(([k, v]) => (
                <li key={k} className="flex items-center gap-3 py-1.5 text-body">
                  <kbd className="w-24 flex-none font-medium text-ink">{k}</kbd>
                  <span className="text-muted">{v}</span>
                </li>
              ))}
            </ul>
          ) : rows.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-body text-faint">
              {text || hasConditions(cond) ? (
                <>
                  没有匹配「{text}」。
                  {canCreate && <span className="text-muted">按 Enter 用这个标题新建笔记</span>}
                </>
              ) : (
                '输入关键字开始搜索'
              )}
            </div>
          ) : (
            groups.map(g => (
              <div key={g.title} role="group" aria-label={g.title}>
                <div className="px-2.5 pb-1 pt-2 text-caption font-medium text-faint">{g.title}</div>
                {g.rows.map(row => {
                  const i = rows.indexOf(row)
                  const on = i === index
                  return (
                    <div
                      key={row.key}
                      id={`${base}-${i}`}
                      role="option"
                      aria-selected={on}
                      onMouseEnter={() => setSel(i)}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => run(row, false)}
                      className={cls(
                        'flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-1.5 text-left',
                        on ? 'bg-accent-soft' : undefined,
                      )}
                    >
                      <span className={cls('min-w-0 flex-1 truncate text-body-lg', on ? 'text-accent-ink' : 'text-ink')}>
                        {row.kind === 'history' ? (
                          <>
                            <svg className="nova-icon nova-icon-sm mr-1.5 inline-block align-[-2px] text-faint" viewBox="0 0 16 16" aria-hidden="true">
                              <circle cx="8" cy="8" r="6" />
                              <path d="M8 4.5V8l2.5 1.5" />
                            </svg>
                            {row.q}
                          </>
                        ) : null}
                        {row.kind === 'command' ? markTokens(row.label, prefix === '>' ? tokens : []) : null}
                        {row.kind === 'note' ? markTokens(row.title, tokens) : null}
                        {row.kind === 'semantic' ? (
                          <>
                            {markTokens(row.title, tokens)}
                            <span className="ml-1.5 rounded-xs bg-accent-soft-2 px-1 text-caption text-accent-ink">语义</span>
                            {row.heading && <span className="ml-1.5 text-caption text-faint">{row.heading.split(' > ').at(-1)}</span>}
                          </>
                        ) : null}
                        {row.kind === 'tag' ? <span className="text-accent-ink">#{markTokens(row.tag, tokens)}</span> : null}
                      </span>
                      {row.kind === 'command' && row.hint && <span className="flex-none text-caption text-faint">{row.hint}</span>}
                      {row.kind === 'history' && <span className="flex-none text-caption text-faint">再搜一次</span>}
                      {(row.kind === 'note' || row.kind === 'semantic') && row.detail && (
                        <span className="hidden min-w-0 max-w-60 truncate text-caption text-faint lg:inline">{markTokens(row.detail, tokens)}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex flex-none gap-4 border-t border-line-soft px-4 py-2 text-caption text-faint">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Ctrl+Enter 新标签打开</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  )
}
