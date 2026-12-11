import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { backend, type SearchHit } from '../lib/backend'
import { markTask } from '../lib/onboarding'
import { cls } from '../lib/store'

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

interface Props {
  open: boolean
  root: string | null
  onClose(): void
  /** 打开命中笔记（沿列1 搜索面板同一条 FTS 通道与跳转语义；Ctrl/Cmd = 新标签） */
  onOpen(path: string, newTab: boolean, focusEditor?: boolean): void
}

/**
 * 全局搜索弹窗（Notion 式）：列1 内嵌搜索面板整体换壳为居中 overlay 弹窗。
 * 搜索逻辑零改动（200ms 防抖 backend.search + <mark> 高亮）；弹窗壳新增：
 * ↑↓ 选中、Enter 打开（Ctrl/Cmd 新标签）、Esc 关、点背景关、空态/无结果态。
 */
export function SearchDialog({ open, root, onClose, onOpen }: Props) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  // 输入即搜（沿列1 面板既有逻辑：200ms 防抖 + 卸载竞态守卫）
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setHits(null)
      return
    }
    let alive = true
    const t = setTimeout(() => {
      markTask('search') // T-77 埋点：真的跑了一次全局搜索（防抖已过）
      backend
        .search(root ?? '', q)
        .then(r => alive && setHits(r))
        .catch(() => alive && setHits([]))
    }, 200)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [root, query])

  // 每次打开都是一次新搜索；命中清单变化时选中归零
  useEffect(() => {
    if (open) {
      setQuery('')
      setHits(null)
      setSel(0)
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

  if (!open) return null
  const words = query.trim().split(/\s+/).filter(Boolean)
  const pick = (h: SearchHit | undefined, newTab: boolean) => {
    if (!h) return
    onClose()
    onOpen(h.path, newTab, true)
  }
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // 中文输入法合成期的 Enter / Esc 属于输入法
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const n = hits?.length ?? 0
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSel(i => (n ? (Math.min(i, n - 1) + 1) % n : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSel(i => (n ? (Math.max(i, 0) - 1 + n) % n : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pick(hits?.[sel], e.ctrlKey || e.metaKey)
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
        {/* 输入区：Notion 式大号无框输入（聚焦即搜；交互逻辑零改动） */}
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
            placeholder="搜索全库…"
            aria-label="搜索全库"
            spellCheck={false}
            autoComplete="off"
            className="min-w-0 flex-1 border-none bg-transparent text-title text-ink outline-none placeholder:text-faint"
          />
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {hits === null ? (
            <p className="px-2.5 py-2 text-caption text-faint">输入关键词，全库正文与标题都会检索。</p>
          ) : hits.length === 0 ? (
            <p className="px-2.5 py-2 text-caption text-faint">没有命中的笔记。</p>
          ) : (
            hits.map((h, i) => (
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
                <span className="mt-0.5 line-clamp-2 block text-caption text-muted">
                  <Marked text={h.snippet} words={words} />
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
