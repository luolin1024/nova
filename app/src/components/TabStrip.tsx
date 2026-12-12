import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { cls, detachToMain, moveTabToRight, reorderTab, type Tab } from '../lib/store'
import { decodeBlockDrag, BLOCK_MIME } from '../lib/blockDnd'

interface Props {
  /** 列2 文档标签条（PRD §0.2）：主列（Tab 对象）或右列（路径清单） */
  variant: 'main' | 'pane'
  tabs: Tab[] | string[]
  /** 主列的活动标签 id */
  activeId?: number | null
  /** 右列的活动路径 */
  activePath?: string | null
  dirty?: boolean
  paneDirty?: boolean
  titleOf(key: string): string
  /** variant = main 时必填 */
  onActivate?(id: number): void
  /** variant = pane 时必填 */
  onActivatePath?(path: string): void
  onCloseMain?(id: number): void
  onClosePath?(path: string): void
  onNew?(): void
  /** T-88：块拖到标签上释放 = 该标签文档末尾插入块（App 弹确认浮层后落盘）；只收 Markdown 文档 */
  onBlockDrop?(path: string, md: string): void
  className?: string
}

const TAB_MIME = 'application/x-nova-tab'
/** 拖拽源所在的列（同一篇文档可能两列各有一枚标签，落点分流要按源列） */
const SIDE_MIME = 'application/x-nova-tab-side'

/** 一枚 Chrome 式标签：点击激活、拖拽换位/换列、中键与关闭钮关闭 */
function ChromeTab({
  label,
  on,
  unsaved,
  showSep,
  tabIndex,
  activeRef,
  onActivate,
  onClose,
  onDragStart,
  onDragOver,
  onDrop,
  blockOn,
}: {
  label: string
  on: boolean
  unsaved: boolean
  /** 非活动标签之间的 1px 分隔线（与活动标签相邻的一侧不画） */
  showSep: boolean
  tabIndex: number
  activeRef?: (el: HTMLDivElement | null) => void
  onActivate(): void
  onClose(): void
  onDragStart(e: DragEvent<HTMLDivElement>): void
  onDragOver(e: DragEvent<HTMLDivElement>): void
  onDrop(e: DragEvent<HTMLDivElement>): void
  /** T-88：有块悬停在上方（高亮释放目标） */
  blockOn?: boolean
}) {
  return (
    <div
      ref={activeRef}
      role="tab"
      aria-selected={on}
      tabIndex={tabIndex}
      title={label}
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onClick={onActivate}
      onMouseDown={e => {
        if (e.button === 1) {
          e.preventDefault() // 否则触发浏览器自动滚动
          onClose()
        }
      }}
      onKeyDown={e => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onActivate()
        }
      }}
      className={cls(
        'group relative flex h-8 min-w-25 max-w-50 items-center gap-1.5 rounded-t-lg border border-b-0 px-2.5 text-label',
        on
          ? 'z-10 -mb-px flex-none border-line bg-paper text-ink before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:bg-accent'
          : 'border-transparent text-muted opacity-65 hover:bg-hover hover:opacity-100',
        showSep && 'after:absolute after:inset-y-2 after:-left-1 after:w-px after:bg-line hover:after:opacity-0',
        blockOn && 'ring-1 ring-accent ring-inset bg-accent-soft',
      )}
    >
      {on && (
        <>
          <span className="nova-tab-curve nova-tab-curve-l" aria-hidden="true" />
          <span className="nova-tab-curve nova-tab-curve-r" aria-hidden="true" />
        </>
      )}
      <svg className={cls('nova-icon nova-icon-sm', on ? 'text-accent' : 'text-faint')} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 1.8h5.2L13 5.6V14a.8.8 0 0 1-.8.8H4a.8.8 0 0 1-.8-.8V2.6a.8.8 0 0 1 .8-.8z" />
        <path d="M9 1.8v4h4" />
      </svg>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <button
        type="button"
        aria-label={unsaved ? '关闭（有未保存的更改）' : '关闭'}
        title={unsaved ? '有未保存的更改' : '关闭'}
        onClick={e => {
          e.stopPropagation()
          onClose()
        }}
        className={cls(
          'group/close flex h-4 w-4 flex-none items-center justify-center rounded-xs text-muted hover:bg-line hover:text-ink',
          on ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
        )}
      >
        {unsaved ? (
          <>
            <span className="h-1.5 w-1.5 rounded-full bg-accent group-hover/close:hidden" />
            <svg className="nova-icon hidden group-hover/close:block" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </>
        ) : (
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        )}
      </button>
    </div>
  )
}

/**
 * 文档标签条（工作模式重构 PRD §0.2：从标题栏迁入正文列顶；窗口三键仍贴顶）。
 * 主列承载 Tab 对象（历史/换位语义不变）；右列（pane 变体）是窄条，只有路径清单。
 * 跨列拖拽与统一标签条同语义：同列排序、落到另一列条 = 换列。
 */
export function TabStrip({ variant, tabs, activeId, activePath, dirty, paneDirty, titleOf, onActivate, onActivatePath, onCloseMain, onClosePath, onNew, onBlockDrop, className }: Props) {
  const isMain = variant === 'main'
  const list = isMain ? (tabs as Tab[]) : []
  const paths = isMain ? list.map(t => t.path) : (tabs as string[])
  const activeIdx = isMain ? list.findIndex(t => t.id === activeId) : paths.indexOf(activePath ?? '')
  const listRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLDivElement | null>(null)

  // 活动标签自动进入可视区域
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, activePath, paths.length])
  // 滚轮横滚（溢出方向滚动，浏览器标签条同款）：条只横向溢出，竖轮 ΔY 即条内横滚；
  // Chromium 不做竖轮→横滚映射，必须自己接。preventDefault 阻断页面级链式滚动
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.deltaY || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!isMain) return
    let j = -1
    if (e.key === 'ArrowRight') j = (activeIdx + 1) % list.length
    else if (e.key === 'ArrowLeft') j = (activeIdx - 1 + list.length) % list.length
    else if (e.key === 'Home') j = 0
    else if (e.key === 'End') j = list.length - 1
    if (j < 0 || !list[j]) return
    e.preventDefault()
    onActivate?.(list[j].id)
    listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[j]?.focus()
  }

  const crossDrop = (p: string, from: 'left' | 'right') => {
    if (from === 'right') void detachToMain(p)
    else moveTabToRight(p)
  }
  const groupDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(TAB_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
  }
  const chipDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(TAB_MIME)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'move'
  }
  const chipDrop = (targetPath: string, side: 'left' | 'right') => (e: DragEvent<HTMLDivElement>) => {
    const p = e.dataTransfer.getData(TAB_MIME)
    e.preventDefault()
    e.stopPropagation()
    if (!p || p === targetPath) return
    const from = e.dataTransfer.getData(SIDE_MIME) === 'right' ? 'right' : 'left'
    if (from !== side) {
      crossDrop(p, from)
      return
    }
    const rect = e.currentTarget.getBoundingClientRect()
    reorderTab(p, targetPath, e.clientX > rect.left + rect.width / 2, side)
  }
  // ---------- T-88：块拖到标签上的释放目标（悬停高亮，释放经 App 确认浮层落盘） ----------
  const [blockTarget, setBlockTarget] = useState<string | null>(null)
  const isMdPath = (p: string) => /\.md$/i.test(p)
  const chipBlockOver = (e: DragEvent<HTMLDivElement>, path: string) => {
    if (!onBlockDrop || !isMdPath(path) || !e.dataTransfer.types.includes(BLOCK_MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setBlockTarget(path)
  }
  /** true = 这次 drop 是块插入（已处理），标签换位逻辑不再接手 */
  const chipBlockDrop = (e: DragEvent<HTMLDivElement>, path: string): boolean => {
    const payload = decodeBlockDrag(e.dataTransfer.getData(BLOCK_MIME))
    if (!payload) return false
    e.preventDefault()
    e.stopPropagation()
    setBlockTarget(null)
    if (isMdPath(path) && onBlockDrop) onBlockDrop(path, payload.md)
    return true
  }
  /** 落在组内空白（含组尾）：落到另一列的条 = 换列；同列 = 挪到队尾 */
  const groupDrop = (side: 'left' | 'right') => (e: DragEvent<HTMLDivElement>) => {
    const p = e.dataTransfer.getData(TAB_MIME)
    if (!p) return
    e.preventDefault()
    const from = e.dataTransfer.getData(SIDE_MIME) === 'right' ? 'right' : 'left'
    if (from !== side) {
      crossDrop(p, from)
      return
    }
    const last = paths.at(-1) ?? null
    if (last && last !== p) reorderTab(p, last, true, side)
  }
  const chipProps = (path: string, side: 'left' | 'right') => ({
    onDragStart: (e: DragEvent<HTMLDivElement>) => {
      e.dataTransfer.setData(TAB_MIME, path)
      e.dataTransfer.setData(SIDE_MIME, side)
      e.dataTransfer.effectAllowed = 'move'
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      chipBlockOver(e, path)
      chipDragOver(e)
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (chipBlockDrop(e, path)) return
      chipDrop(path, side)(e)
    },
    onDragLeave: () => {
      if (blockTarget === path) setBlockTarget(null)
    },
  })

  return (
    <div className={cls('flex h-10 min-w-0 items-end gap-1.5 border-b border-line bg-paper-deep pr-1 pl-0.5', className)}>
      <div
        ref={listRef}
        role="tablist"
        aria-label={isMain ? '主列标签' : '右列标签'}
        onKeyDown={onListKey}
        onDragOver={groupDragOver}
        onDrop={groupDrop(isMain ? 'left' : 'right')}
        className="nova-no-scrollbar flex h-full min-w-0 items-end gap-1 overflow-x-auto overflow-y-hidden"
      >
        {isMain
          ? list.map((tab, i) => {
              const on = tab.id === activeId
              return (
                <ChromeTab
                  key={tab.id}
                  label={titleOf(tab.path)}
                  on={on}
                  unsaved={on && !!dirty}
                  showSep={!on && i > 0 && list[i - 1].id !== activeId}
                  tabIndex={on || activeIdx < 0 ? 0 : -1}
                  activeRef={on ? el => (activeRef.current = el) : undefined}
                  onActivate={() => onActivate?.(tab.id)}
                  onClose={() => onCloseMain?.(tab.id)}
                  {...chipProps(tab.path, 'left')}
                  blockOn={blockTarget === tab.path}
                />
              )
            })
          : paths.map((p, i) => {
              const on = p === activePath
              return (
                <ChromeTab
                  key={p}
                  label={titleOf(p)}
                  on={on}
                  unsaved={on && !!paneDirty}
                  showSep={!on && i > 0 && paths[i - 1] !== activePath}
                  tabIndex={on ? 0 : -1}
                  activeRef={on ? el => (activeRef.current = el) : undefined}
                  onActivate={() => onActivatePath?.(p)}
                  onClose={() => onClosePath?.(p)}
                  {...chipProps(p, 'right')}
                  blockOn={blockTarget === p}
                />
              )
            })}
      </div>

      {/* 新建标签（负责人裁定，Chrome 式）：紧跟最后一个标签右侧，不做标签计数 */}
      {isMain && (
        <button
          type="button"
          aria-label="新建文档"
          title="新建文档"
          onClick={onNew}
          className="mb-0.5 ml-1 h-7 w-7 flex-none self-center rounded-md border border-transparent text-body-lg leading-none text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-line hover:bg-panel hover:text-accent-ink"
        >
          ＋
        </button>
      )}

      {/* 中段空白 = 窗口拖拽区（贴顶布局 PRD §7.1：拖拽区收在列2 标签条空白段）；双击最大化/还原 */}
      <div data-tauri-drag-region className="min-w-10 flex-1 self-stretch" />
    </div>
  )
}
