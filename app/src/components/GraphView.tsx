import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { backend, type GraphData, type GraphNode } from '../lib/backend'
import { cls } from '../lib/store'
import { createGraphEngine, type EngineNode } from './graphEngine'
import { inSel, splitClusters, type ClusterChip, type GraphSel } from './graphFilter'
import { clusterColor, clusterIndex, graphTokens, type GraphTokens } from './graphTokens'

interface Props {
  root: string | null
  /** 索引还在进行：图谱可能不完整 */
  indexing: boolean
  /** 关闭（「返回编辑」钮 / Esc）= 关掉全局图谱标签，回到笔记标签 */
  onClose: () => void
  onOpen: (path: string) => void
  /** 悬空节点点击时重建（F4） */
  onRecreate: (target: string) => void
  onNew: () => void
}

const matches = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase())

/**
 * 全库图谱（`23` §5、`24` §9）：统一标签页架构后挂在「全局图谱」标签的内容区（全屏形态，非覆盖层）。
 * 顶部是图谱工具栏；2D 力导向画布：拖拽固定、滚轮缩放、平移、悬停高亮一跳；右侧可切到按连接数排序的
 * 列表视图（非空间替代）。颜色全部经 `graphTokens` 从已生效的样式里读出（`24` §11.3）。
 */
export function GraphView({ root, indexing, onClose, onOpen, onRecreate, onNew }: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const apiRef = useRef({ fit: () => {}, reset: () => {}, toggle: () => {} })
  const [data, setData] = useState<GraphData | null>(null)
  const [sel, setSel] = useState<GraphSel>(new Set())
  const [search, setSearch] = useState('')
  const [list, setList] = useState(false)
  const [tokens, setTokens] = useState<GraphTokens | null>(null)
  const selRef = useRef(sel)
  selRef.current = sel
  const searchTextRef = useRef(search)
  searchTextRef.current = search
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  const onRecreateRef = useRef(onRecreate)
  onRecreateRef.current = onRecreate
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    let alive = true
    setSel(new Set())
    setMenuOpen(false)
    setSearch('')
    backend
      .getGraph(root ?? '')
      .then(g => alive && setData(g))
      .catch(() => alive && setData({ nodes: [], edges: [] }))
    // 挂载时把焦点交给图谱，F / 0 / Space / / 才有地方落
    rootRef.current?.focus()
    return () => {
      alive = false
    }
  }, [root])

  // 挂载时与主题切换后重读 Token。主题由根节点切换，这里只跟着重读，不判断取值
  useEffect(() => {
    const read = () => setTokens(graphTokens(document.body))
    read()
    const observer = new MutationObserver(read)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  // 画布每帧要读 Token：跟着上面的状态走，不在绘制循环里反复查样式
  const tokensRef = useRef<GraphTokens | null>(null)
  tokensRef.current = tokens

  /** 每个节点的连接数；孤岛 = 0 */
  const degrees = useMemo(() => {
    const map = new Map<number, number>()
    data?.edges.forEach(e => {
      map.set(e.src, (map.get(e.src) ?? 0) + 1)
      map.set(e.dst, (map.get(e.dst) ?? 0) + 1)
    })
    return map
  }, [data])

  const shown = (n: GraphNode) => {
    if (!inSel(sel, n.group, degrees.get(n.id) ?? 0)) return false
    return !search || matches(n.title, search)
  }

  // 筛选变化后重置视图：筛选前的缩放对新的一簇通常不合适
  useEffect(() => {
    apiRef.current.reset()
  }, [sel, search])

  // 簇清单（按簇序号稳定序）+ 节点数；top5 常驻 chip，其余进「筛选」下拉（graphFilter.ts）
  const clusters = useMemo<ClusterChip[]>(() => {
    const acc = new Map<number, { label: string; count: number }>()
    data?.nodes.forEach(n => {
      const c = clusterIndex(n.group)
      const dir = n.group || '根目录'
      const s = acc.get(c) ?? { label: '', count: 0 }
      acc.set(c, { label: s.label ? `${s.label} · ${dir}` : dir, count: s.count + 1 })
    })
    return [...acc].sort((a, b) => a[0] - b[0]).map(([index, s]) => ({ index, label: s.label, count: s.count }))
  }, [data])

  const { top: topChips, rest: restChips } = useMemo(() => splitClusters(clusters), [clusters])

  const listNodes = useMemo(
    () => (data ? data.nodes.filter(shown).sort((a, b) => (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0)) : []),
    // shown 只依赖 sel / search
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, degrees, sel, search],
  )

  const stats = useMemo(() => {
    if (!data) return ''
    const vis = data.nodes.filter(shown)
    const islands = vis.filter(n => !degrees.get(n.id)).length
    return `${vis.length} 篇 · ${new Set(vis.map(n => clusterIndex(n.group))).size} 簇 · ${islands} 孤岛`
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, degrees, sel, search])

  const reset = () => {
    setSel(new Set())
    setSearch('')
  }
  // 「筛选」下拉（top5 之外的分组）：开合 + 点外面收起
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menuOpen])

  /** chip 点选 = 单成员进出（多选集；空集 = 全部） */
  const toggleSel = (v: '__orphan' | number) =>
    setSel(s => {
      const next = new Set(s)
      if (next.has(v)) next.delete(v)
      else next.add(v)
      return next
    })
  const chipClass = (on: boolean) =>
    cls(
      'flex flex-none items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
      on ? 'border-transparent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
    )

  useEffect(() => {
    if (!data) return
    const host = hostRef.current
    if (!host) return
    // 力导向引擎（graphEngine.ts，与局部图谱共用）：筛选与搜索经 ref 透传，变化不重建布局
    const engine = createGraphEngine(host, {
      data,
      visible: (n: EngineNode) => {
        if (!inSel(selRef.current, n.group, n.degree)) return false
        const q = searchTextRef.current
        return !q || matches(n.title, q)
      },
      onOpen: p => {
        onOpenRef.current(p)
        onCloseRef.current()
      },
      onRecreate: p => {
        onRecreateRef.current(p)
        onCloseRef.current()
      },
    })
    apiRef.current = { fit: () => engine.fit(), reset: () => engine.reset(), toggle: () => engine.toggle() }
    return () => engine.destroy()
  }, [data])

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation() // 不让这一下 Esc 再冒泡到全局快捷键
      onClose()
      return
    }
    if (e.target !== e.currentTarget) return // 搜索框里的按键归输入框
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault()
      apiRef.current.fit()
    } else if (e.key === '0') {
      e.preventDefault()
      apiRef.current.reset()
    } else if (e.key === ' ') {
      e.preventDefault()
      apiRef.current.toggle()
    } else if (e.key === '/') {
      e.preventDefault()
      searchRef.current?.focus()
    }
  }

  const empty = data && data.nodes.length === 0
  const unlinked = data && data.edges.length === 0
  const noMatch = !!data && data.nodes.length > 0 && listNodes.length === 0
  const restSelected = restChips.filter(c => sel.has(c.index)).length

  return (
    <div
      ref={rootRef}
      aria-label="知识图谱"
      tabIndex={-1}
      onKeyDown={onKey}
      className="nova-fade-in flex h-full min-h-0 w-full flex-col bg-paper outline-none"
    >
      <header className="flex h-10 flex-none items-center gap-3 border-b border-line bg-paper-deep px-3">
        <button
          type="button"
          onClick={onClose}
          className="flex flex-none items-center gap-1 rounded-md px-2 py-1 text-body text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
        >
          <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3L5 8l5 5" />
          </svg>
          返回编辑
          <span className="text-caption text-faint">Esc</span>
        </button>
        <span className="flex-none text-body font-semibold text-ink">知识图谱</span>
        <span className="flex-none whitespace-nowrap text-caption text-faint tabular-nums">{stats}</span>
        {indexing && <span className="text-caption text-warning">索引中，图谱可能不完整</span>}

        <div className="nova-no-scrollbar mx-auto flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <input
            ref={searchRef}
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="搜索节点（/）"
            aria-label="搜索节点"
            spellCheck={false}
            className="h-7 w-44 flex-none rounded-sm border border-line bg-panel px-2 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint"
          />
          {/* 分组 chip：top5 常驻（按节点数，graphFilter.ts）；窄窗图标化——点色即簇，悬停看目录名 */}
          <button type="button" aria-pressed={sel.size === 0} onClick={() => setSel(new Set())} className={chipClass(sel.size === 0)}>
            全部
          </button>
          {topChips.map(c => (
            <button
              key={c.index}
              type="button"
              title={c.label}
              aria-pressed={sel.has(c.index)}
              onClick={() => toggleSel(c.index)}
              className={chipClass(sel.has(c.index))}
            >
              <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full" style={{ background: tokens?.clusters[c.index] }} />
              <span className="max-w-32 truncate max-[1080px]:hidden">{c.label}</span>
            </button>
          ))}
          <button
            type="button"
            aria-pressed={sel.has('__orphan')}
            onClick={() => toggleSel('__orphan')}
            className={chipClass(sel.has('__orphan'))}
          >
            孤岛
          </button>
        </div>

        {restChips.length > 0 && (
          <div ref={menuRef} className="relative flex-none">
            <button
              type="button"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(v => !v)}
              className={cls(
                'flex items-center gap-1 rounded-sm border px-2.5 py-1 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
                restSelected > 0 ? 'border-transparent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
              )}
            >
              筛选
              {restSelected > 0 && <span className="text-caption tabular-nums">· {restSelected}</span>}
            </button>
            {menuOpen && (
              <div
                role="group"
                aria-label="其余分组筛选"
                className="absolute right-0 top-full z-(--nova-z-popover) mt-1 w-64 rounded-md border border-line bg-panel p-1 shadow-overlay"
              >
                {restChips.map(c => (
                  <button
                    key={c.index}
                    type="button"
                    aria-pressed={sel.has(c.index)}
                    title={c.label}
                    onClick={() => toggleSel(c.index)}
                    className={cls(
                      'flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-small transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover',
                      sel.has(c.index) ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink',
                    )}
                  >
                    <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full" style={{ background: tokens?.clusters[c.index] }} />
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    <span className="flex-none text-caption text-faint tabular-nums">{c.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          aria-pressed={list}
          onClick={() => setList(v => !v)}
          className={cls(
            'flex flex-none items-center rounded-sm border px-2.5 py-1 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
            list ? 'border-transparent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
          )}
        >
          列表视图
        </button>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <div ref={hostRef} className="absolute inset-0 overflow-hidden" />
          {(empty || unlinked || noMatch) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-paper px-6 text-center">
              <p className="max-w-sm text-body-lg text-muted">
                {noMatch
                  ? '当前筛选没有匹配节点'
                  : unlinked
                    ? '还没有连接。创建第二条笔记并用 [[ 链接它，图谱会从这里生长。'
                    : '知识库里还没有笔记。'}
              </p>
              {noMatch ? (
                <button
                  type="button"
                  onClick={reset}
                  className="rounded-sm bg-accent-solid px-4 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
                >
                  重置筛选
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onNew()
                  }}
                  className="rounded-sm bg-accent-solid px-4 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
                >
                  新建笔记
                </button>
              )}
            </div>
          )}
        </div>

        {list && (
          <ul aria-label="节点列表（按连接数排序）" className="w-72 flex-none overflow-y-auto border-l border-line bg-panel py-1">
            {listNodes.map(n => (
              <li key={n.id}>
                <button
                  type="button"
                  title={n.dangling ? `${n.path} · 悬空链接 · 点击重建` : n.path}
                  onClick={() => {
                    if (n.dangling) onRecreate(n.path)
                    else onOpen(n.path)
                    onClose()
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover"
                >
                  <span
                    aria-hidden="true"
                    className={cls(
                      'h-2 w-2 flex-none rounded-full border',
                      n.dangling ? 'border-dashed border-faint' : !degrees.get(n.id) && 'border-faint',
                    )}
                    style={!n.dangling && degrees.get(n.id) ? { background: clusterColor(n.group, tokens ?? graphTokens(document.body)) } : undefined}
                  />
                  <span className="min-w-0 flex-1 truncate text-body text-ink">{n.title}</span>
                  {n.dangling ? (
                    <span className="flex-none text-caption text-faint">悬空</span>
                  ) : (
                    <span className="flex-none text-caption text-faint tabular-nums">{degrees.get(n.id) ?? 0}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
