import { useEffect, useRef, useState } from 'react'
import { cls } from '../lib/store'
import { activePaneRect, clearFind, findStep, setFindQuery, type FindStats } from './editorFind'

interface Props {
  /** 每次加一 = 外部又按了一次 Ctrl+F：把焦点收回输入框 */
  focusSeq: number
  onClose(): void
}

/**
 * 文内查找浮层（Ctrl+F，全局单份）：位置跟随当前激活窗格——单列 = 主区右上，双列 = 焦点所在窗格右上，
 * 切焦点跟随移动（锚点取 editorFind.activePaneRect，滚动/缩放/焦点变化时重算）。
 * Enter/Shift+Enter 与 ↑↓（键和按钮）= 下一个/上一个命中（循环）。
 */
export function DocFind({ focusSeq, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [stats, setStats] = useState<FindStats>({ total: 0, active: -1 })
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  /** 浮层位置（视口坐标，锚激活窗格右上）；null = 还没算出来（先不显示，避免闪到窗口右上角） */
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  // 卸载即清除装饰（切文档、关浮层都要走这里）
  useEffect(() => clearFind(), [])

  // 锚定激活窗格右上角：窗格矩形随滚动 / 缩放 / 焦点切换变化，监听这三个信号重算
  useEffect(() => {
    const sync = () => {
      const rect = activePaneRect()
      const w = boxRef.current?.offsetWidth ?? 0
      if (!rect || !w) {
        setPos(null)
        return
      }
      setPos({
        left: Math.max(8, Math.min(rect.right - 24 - w, window.innerWidth - w - 8)),
        top: Math.max(8, rect.top + 48),
      })
    }
    sync()
    const opts = { capture: true, passive: true } as const
    window.addEventListener('scroll', sync, opts)
    window.addEventListener('resize', sync)
    window.addEventListener('focusin', sync)
    return () => {
      window.removeEventListener('scroll', sync, opts)
      window.removeEventListener('resize', sync)
      window.removeEventListener('focusin', sync)
    }
  }, [])

  // 焦点必须在浮层「可见之后」交给输入框：挂载首帧是 visibility:hidden（等锚位算出），
  // 那时候 focus() 会静默失败（真机探针：焦点留在编辑器，键入全进了正文）
  useEffect(() => {
    if (pos) inputRef.current?.focus()
  }, [pos !== null])
  useEffect(() => {
    inputRef.current?.focus()
  }, [focusSeq])

  const search = (value: string) => {
    setQuery(value)
    setStats(setFindQuery(value))
  }
  const step = (delta: 1 | -1) => setStats(findStep(delta))

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      step(e.shiftKey ? -1 : 1)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      step(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      step(-1)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  return (
    <div
      ref={boxRef}
      role="search"
      aria-label="文内查找"
      style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }}
      className="nova-fade-in fixed z-95 flex items-center gap-1.5 rounded-lg border border-line bg-panel px-2 py-1.5 shadow-card"
    >
      <input
        ref={inputRef}
        value={query}
        onChange={e => search(e.target.value)}
        onKeyDown={onKey}
        placeholder="在文档中查找"
        spellCheck={false}
        autoComplete="off"
        className="h-6 w-44 rounded-xs border border-line bg-paper px-2 text-small text-ink outline-none placeholder:text-faint focus:border-accent"
      />
      <span className="min-w-14 text-center text-caption text-faint tabular-nums" aria-live="polite">
        {query ? (stats.total ? `${stats.active + 1}/${stats.total}` : '无结果') : ''}
      </span>
      <button type="button" aria-label="上一个" title="上一个（Shift+Enter / ↑）" onClick={() => step(-1)} className="rounded-xs p-1 text-muted hover:bg-line-soft hover:text-ink">
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 10l4-4 4 4" />
        </svg>
      </button>
      <button type="button" aria-label="下一个" title="下一个（Enter / ↓）" onClick={() => step(1)} className="rounded-xs p-1 text-muted hover:bg-line-soft hover:text-ink">
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      <button type="button" aria-label="关闭查找" title="关闭（Esc）" onClick={onClose} className={cls('rounded-xs p-1 text-muted hover:bg-line-soft hover:text-ink')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    </div>
  )
}
