import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { cls } from '../lib/store'

export interface OutlineItem {
  level: number
  text: string
}

/** 从 Markdown 解析 ATX 标题（`#`～`######`，跳过围栏代码块） */
export function parseOutline(markdown: string): OutlineItem[] {
  const items: OutlineItem[] = []
  let fence = ''
  for (const line of markdown.split('\n')) {
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1] ?? ''
    if (fence) {
      if (open.startsWith(fence)) fence = ''
      continue
    }
    if (open) {
      fence = open
      continue
    }
    const m = line.match(/^(#{1,6})\s+(.*)$/)
    if (!m) continue
    // 去掉行内标记符号，让大纲文本与编辑器内 textContent 可比较（跳转按文本匹配）
    items.push({ level: m[1].length, text: m[2].replace(/[*`~]/g, '').replace(/\s+#+\s*$/, '').trim() })
  }
  return items
}

/** 大纲每级缩进（4px 栅格：8 / 20 / 32 / 44 / 56） */
const INDENT = ['pl-2', 'pl-5', 'pl-8', 'pl-11', 'pl-14', 'pl-14']

function Hint({ children }: { children: ReactNode }) {
  return <p className="px-2 py-2 text-small leading-5 text-faint">{children}</p>
}

/**
 * 左侧浮动大纲（用户裁定 2026-11-27：大纲不常驻面板）：
 * 正文左缘垂直居中处一列圆点，悬停或点击展开标题浮层，点击标题滚动跳转；移出收起。
 */
export function OutlineFloat({ markdown, className }: { markdown: string; className?: string }) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const outline = useMemo(() => parseOutline(markdown), [markdown])

  // 编辑器滚动时广播当前标题序号（nova:active-heading）
  useEffect(() => {
    const onActive = (e: Event) => setActive((e as CustomEvent<{ index: number }>).detail.index)
    window.addEventListener('nova:active-heading', onActive)
    return () => window.removeEventListener('nova:active-heading', onActive)
  }, [])

  return (
    <div
      className={cls('group absolute left-0 top-1/2 z-20 -translate-y-1/2', className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      {!open && (
        <button
          type="button"
          aria-label="大纲"
          onClick={() => setOpen(true)}
          className="flex flex-col gap-1.5 rounded-md p-2 opacity-40 transition-opacity duration-(--nova-duration-fast) ease-standard hover:opacity-90"
        >
          {[0, 1, 2, 3, 4].map(i => (
            <span key={i} aria-hidden="true" className="block h-1 w-1 rounded-full bg-muted" />
          ))}
        </button>
      )}
      {open && (
        <div
          role="navigation"
          aria-label="大纲"
          className="nova-fade-in max-h-96 w-60 overflow-y-auto rounded-lg border border-line bg-panel p-1 shadow-card"
        >
          {outline.length === 0 ? (
            <Hint>本文暂无标题</Hint>
          ) : (
            outline.map((it, i) => (
              <button
                key={i}
                title={it.text}
                aria-current={i === active ? 'location' : undefined}
                onClick={() => window.dispatchEvent(new CustomEvent('nova:goto-heading', { detail: it.text }))}
                className={`block h-7 w-full truncate rounded-sm border-l-2 border-transparent pr-2 text-left text-body ${INDENT[it.level - 1]} ${
                  i === active
                    ? 'border-accent bg-accent-soft font-medium text-accent-ink'
                    : it.level === 1
                      ? 'text-ink hover:bg-hover'
                      : 'text-muted hover:bg-hover hover:text-ink'
                }`}
              >
                {it.text}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}
