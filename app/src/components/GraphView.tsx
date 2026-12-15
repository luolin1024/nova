import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { backend, type GraphData, type GraphNode } from '../lib/backend'
import { cls } from '../lib/store'
import { createGraphEngine, type EngineNode } from './graphEngine'
import { dirChips, keepNode, splitClusters, tagChips, timeBounds, type GraphSel } from './graphFilter'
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

/** T-98⑦ chips 行挤窄时的右缘渐隐遮罩：裁切发生在字中间很难看，渐隐 + 可滚 = 有更多内容的暗示 */
const CHIP_ROW_FADE = 'linear-gradient(to right, black calc(100% - 28px), transparent)'

/** 度数阈值档位（GRAPH-VIEW-01）：0 = 全部，1 = 隐藏孤岛 */
const DEGREE_STEPS = [0, 1, 2, 3, 5]

/** T-98⑨ 时间窗步长档位（ms）：从大到小取第一个能给出 ≥8 档的；全不中（窗口 <8s）落到秒级 */
const TIMELINE_STEPS = [7 * 86_400_000, 86_400_000, 4 * 3_600_000, 3_600_000, 600_000, 60_000, 1_000] as const

/**
 * 全库图谱（`23` §5、`24` §9）：统一标签页架构后挂在「全局图谱」标签的内容区（全屏形态，非覆盖层）。
 * 顶部是图谱工具栏；2D 力导向画布：拖拽固定、滚轮缩放、平移、悬停高亮一跳；右侧可切到按连接数排序的
 * 列表视图（非空间替代）。颜色全部经 `graphTokens` 从已生效的样式里读出（`24` §11.3）。
 * T-63：目录前缀/标签/度数阈值筛选 + 时间轴生长（mtime 亮度梯度 + 生长滑杆）+ LOD/视口裁剪（引擎内）。
 * 筛选全部在渲染层做（数据不动，不回查后端）。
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
  // T-63 筛选：标签多选 / 度数阈值 / 生长滑杆（mtime 毫秒右端；null = 不限 = 刻度最右）
  const [tagSel, setTagSel] = useState<Set<string>>(new Set())
  const [minDeg, setMinDeg] = useState(0)
  const [growth, setGrowth] = useState<number | null>(null)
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
    setMenuOpen(null)
    setSearch('')
    setTagSel(new Set())
    setMinDeg(0)
    setGrowth(null)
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

  // 时间轴刻度：真实笔记（非悬空）的 mtime 范围；滑杆不渲染时 timeMax = ∞
  const axis = useMemo(
    () => timeBounds((data?.nodes ?? []).filter(n => !n.dangling && n.mtime > 0).map(n => n.mtime)),
    [data],
  )
  const axisRef = useRef(axis)
  axisRef.current = axis
  const timeMax = growth ?? axis?.max ?? Infinity

  /** 渲染层筛选（目录/标签/度数/时间窗）经 ref 每帧透传给引擎，变化不重建布局 */
  const tagSelRef = useRef(tagSel)
  tagSelRef.current = tagSel
  const minDegRef = useRef(minDeg)
  minDegRef.current = minDeg
  const timeMaxRef = useRef(timeMax)
  timeMaxRef.current = timeMax

  const shown = (n: GraphNode) =>
    keepNode(n.group, degrees.get(n.id) ?? 0, n.mtime, n.tags, {
      sel,
      tags: tagSel,
      minDeg,
      timeMax,
    }) && (!search || matches(n.title, search))

  // 筛选变化后重置视图：筛选前的缩放对新的一簇通常不合适（滑杆拖动除外——那是连续浏览，重置会闪）
  useEffect(() => {
    apiRef.current.reset()
  }, [sel, search, tagSel, minDeg])

  // 目录清单（按节点数稳定序）+ 节点数；top5 常驻 chip，其余进「筛选」下拉（graphFilter.ts）
  const dirs = useMemo(() => dirChips((data?.nodes ?? []).map(n => n.group)), [data])
  // 标签清单（跨节点聚合，按节点数降序）
  const tags = useMemo(() => tagChips((data?.nodes ?? []).map(n => n.tags)), [data])

  const { top: topChips, rest: restChips } = useMemo(() => splitClusters(dirs), [dirs])

  const listNodes = useMemo(
    () => (data ? data.nodes.filter(shown).sort((a, b) => (degrees.get(b.id) ?? 0) - (degrees.get(a.id) ?? 0)) : []),
    // shown 只依赖 sel / search / tagSel / minDeg / growth
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, degrees, sel, search, tagSel, minDeg, growth],
  )

  const stats = useMemo(() => {
    if (!data) return ''
    const vis = data.nodes.filter(shown)
    const islands = vis.filter(n => !degrees.get(n.id)).length
    return `${vis.length} 篇 · ${new Set(vis.map(n => n.group)).size} 目录 · ${islands} 孤岛`
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, degrees, sel, search, tagSel, minDeg, growth])

  const reset = () => {
    setSel(new Set())
    setSearch('')
    setTagSel(new Set())
    setMinDeg(0)
    setGrowth(null)
  }
  // 下拉开合（目录「筛选」/「标签」共用一套外点收起）
  const [menuOpen, setMenuOpen] = useState<'dirs' | 'tags' | null>(null)
  const dirsRef = useRef<HTMLDivElement>(null)
  const tagsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => {
      const t = e.target as Node
      if (!dirsRef.current?.contains(t) && !tagsRef.current?.contains(t)) setMenuOpen(null)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menuOpen])
  const toggleMenu = (m: 'dirs' | 'tags') => setMenuOpen(v => (v === m ? null : m))

  // T-98⑦：chips 行被两侧固定件挤窄时，末尾 chip（孤岛）会被裁掉——横向可滚（滚轮/Shift 滚轮），
  // 右缘渐隐提示还有内容。scrollWidth 变化随 data，宽度变化随窗口（ResizeObserver 兜住）
  const chipsRef = useRef<HTMLDivElement>(null)
  const [chipsClipped, setChipsClipped] = useState(false)
  useEffect(() => {
    const el = chipsRef.current
    if (!el) return
    const check = () => setChipsClipped(el.scrollWidth > el.clientWidth + 1)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [topChips])

  /** chip 点选 = 单成员进出（多选集；空集 = 全部） */
  const toggleSel = (v: '__orphan' | string) =>
    setSel(s => {
      const next = new Set(s)
      if (next.has(v)) next.delete(v)
      else next.add(v)
      return next
    })
  const toggleTag = (t: string) =>
    setTagSel(s => {
      const next = new Set(s)
      if (next.has(t)) next.delete(t)
      else next.add(t)
      return next
    })
  const chipClass = (on: boolean) =>
    cls(
      'flex flex-none items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
      on ? 'border-transparent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
    )
  const menuBtnClass = (on: boolean) =>
    cls(
      'flex items-center gap-1 rounded-sm border px-2.5 py-1 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
      on ? 'border-transparent bg-accent-soft font-medium text-accent-ink' : 'border-line text-muted hover:text-ink',
    )
  const rowClass = (on: boolean) =>
    cls(
      'flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-small transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover',
      on ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink',
    )
  // T-98⑨：步长自适应 + 最右刻度 = min + n·step（axis.max 常落在步长之间，取不到就永远到不了「全部」）。
  // 全库同秒的塌缩窗（刚载入的示例库）按 8s 计——滑杆不再单档，最右仍 = 「全部」
  const spanMs = axis ? Math.max(0, axis.max - axis.min) : 0
  const sliderStep = TIMELINE_STEPS.find(s => spanMs / s >= 8) ?? 1_000
  const sliderMax = axis ? axis.min + Math.floor(Math.max(spanMs, 8_000) / sliderStep) * sliderStep : 0
  /** 滑杆刻度 → 「全部」；短窗口（<2 天）给时刻粒度（M/D 全同天没有信息量），跨天窗口给 M/D；兼容旧秒值 */
  const cutoffLabel = (v: number) => {
    if (axis && v >= sliderMax) return '全部'
    const d = new Date(v > 1e12 ? v : v * 1000)
    return spanMs < 2 * 86_400_000
      ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      : `${d.getMonth() + 1}/${d.getDate()}`
  }

  useEffect(() => {
    if (!data) return
    const host = hostRef.current
    if (!host) return
    // 力导向引擎（graphEngine.ts，与局部图谱共用）：筛选与搜索经 ref 透传，变化不重建布局；
    // 时间轴刻度同样经 ref——拖滑杆只改可见集与亮度，不重建模拟
    const engine = createGraphEngine(host, {
      data,
      visible: (n: EngineNode) =>
        keepNode(n.group, n.degree, n.mtime, n.tags, {
          sel: selRef.current,
          tags: tagSelRef.current,
          minDeg: minDegRef.current,
          timeMax: timeMaxRef.current,
        }) && (!searchTextRef.current || matches(n.title, searchTextRef.current)),
      timeline: () => axisRef.current,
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
      // T-98⑥ 分层收起：筛选浮层（目录/标签下拉）开着先只关浮层，第二下才退图谱视图
      if (menuOpen) {
        setMenuOpen(null)
        return
      }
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
  const restSelected = restChips.filter(c => sel.has(c.label)).length
  const activeTag = tagSel.size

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

        <div
          ref={chipsRef}
          className="nova-no-scrollbar mx-auto flex min-w-0 items-center gap-1.5 overflow-x-auto"
          style={chipsClipped ? { WebkitMaskImage: CHIP_ROW_FADE, maskImage: CHIP_ROW_FADE } : undefined}
        >
          <input
            ref={searchRef}
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="搜索节点（/）"
            aria-label="搜索节点"
            spellCheck={false}
            className="h-7 w-44 flex-none rounded-sm border border-line bg-panel px-2 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint"
          />
          {/* 目录前缀 chip：top5 常驻（按节点数，graphFilter.ts）；窄窗图标化——点色即簇，悬停看目录名 */}
          <button type="button" aria-pressed={sel.size === 0} onClick={() => setSel(new Set())} className={chipClass(sel.size === 0)}>
            全部
          </button>
          {topChips.map(c => (
            <button
              key={c.label}
              type="button"
              title={c.label || '根目录'}
              aria-pressed={sel.has(c.label)}
              onClick={() => toggleSel(c.label)}
              className={chipClass(sel.has(c.label))}
            >
              <span
                aria-hidden="true"
                className="h-2 w-2 flex-none rounded-full"
                style={{ background: tokens?.clusters[clusterIndex(c.label)] }}
              />
              <span className="max-w-32 truncate max-[1080px]:hidden">{c.label || '根目录'}</span>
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

        {/* T-63 GRAPH-VIEW-01：度数阈值（≥1 即隐藏孤岛）；0 = 全部 */}
        <select
          aria-label="度数阈值"
          value={minDeg}
          onChange={e => setMinDeg(Number(e.target.value))}
          title="只显示连接数 ≥ 阈值的节点（≥1 隐藏孤岛）"
          className="h-7 flex-none rounded-sm border border-line bg-paper px-1 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint"
        >
          {DEGREE_STEPS.map(d => (
            <option key={d} value={d}>
              {d === 0 ? '度数：全部' : `度数 ≥${d}`}
            </option>
          ))}
        </select>

        {/* T-63 时间轴生长：拖到最右 = 全部；往左拖只显示 mtime ≤ 刻度的节点（库随时间生长的快照） */}
        {axis && (
          <span className="flex flex-none items-center gap-1.5" title="时间轴生长：往左拖回看库的过去；节点亮度 = 新近程度">
            <span className="text-caption text-faint tabular-nums">{cutoffLabel(growth ?? sliderMax)}</span>
            <input
              type="range"
              aria-label="时间轴生长"
              min={axis.min}
              max={sliderMax}
              step={sliderStep}
              value={growth ?? sliderMax}
              onChange={e => {
                const v = Number(e.target.value)
                setGrowth(v >= sliderMax ? null : v)
              }}
              className="w-24 flex-none accent-(--nova-color-accent-default)"
            />
          </span>
        )}

        {tags.length > 0 && (
          <div ref={tagsRef} className="relative flex-none">
            <button
              type="button"
              aria-expanded={menuOpen === 'tags'}
              onClick={() => toggleMenu('tags')}
              className={menuBtnClass(activeTag > 0)}
            >
              标签
              {activeTag > 0 && <span className="text-caption tabular-nums">· {activeTag}</span>}
            </button>
            {menuOpen === 'tags' && (
              <div
                role="group"
                aria-label="标签筛选"
                className="absolute right-0 top-full z-(--nova-z-popover) mt-1 max-h-72 w-56 overflow-y-auto rounded-md border border-line bg-panel p-1 shadow-overlay"
              >
                {tags.map(t => (
                  <button
                    key={t.tag}
                    type="button"
                    aria-pressed={tagSel.has(t.tag)}
                    title={t.tag}
                    onClick={() => toggleTag(t.tag)}
                    className={rowClass(tagSel.has(t.tag))}
                  >
                    <span className="min-w-0 flex-1 truncate">{t.tag}</span>
                    <span className="flex-none text-caption text-faint tabular-nums">{t.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {restChips.length > 0 && (
          <div ref={dirsRef} className="relative flex-none">
            <button
              type="button"
              aria-expanded={menuOpen === 'dirs'}
              onClick={() => toggleMenu('dirs')}
              className={menuBtnClass(restSelected > 0)}
            >
              筛选
              {restSelected > 0 && <span className="text-caption tabular-nums">· {restSelected}</span>}
            </button>
            {menuOpen === 'dirs' && (
              <div
                role="group"
                aria-label="其余目录筛选"
                className="absolute right-0 top-full z-(--nova-z-popover) mt-1 max-h-72 w-64 overflow-y-auto rounded-md border border-line bg-panel p-1 shadow-overlay"
              >
                {restChips.map(c => (
                  <button
                    key={c.label}
                    type="button"
                    aria-pressed={sel.has(c.label)}
                    title={c.label || '根目录'}
                    onClick={() => toggleSel(c.label)}
                    className={rowClass(sel.has(c.label))}
                  >
                    <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full" style={{ background: tokens?.clusters[clusterIndex(c.label)] }} />
                    <span className="min-w-0 flex-1 truncate">{c.label || '根目录'}</span>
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
                    // 只上报不关签（T-128① 同画布口径）：同步 onClose 会在图谱签为激活签时
                    // 递增 navSeq，把在途的笔记装载按代次守卫丢掉——签没了、笔记没开（FuncTest AC3 实证）。
                    // 图谱签由 App 层 openPath/recreateNote 完成后的 .then(closeGraphTab) 收口
                    if (n.dangling) onRecreate(n.path)
                    else onOpen(n.path)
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
