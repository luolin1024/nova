import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { backend, type NoteMeta } from '../lib/backend'
import { cls } from '../lib/store'

interface Props {
  root: string
  metas: NoteMeta[]
  activePath: string | null
  onOpen(path: string, newTab: boolean, focusEditor?: boolean): void
}

/** 日志 = 文件名为日期（YYYY-MM-DD.md）的笔记，任何目录都算（CONTEXT「日志流」：日期为轴） */
const JOURNAL_NAME = /^(\d{4}-\d{2}-\d{2})\.md$/

interface Entry {
  path: string
  date: string
  /** mtime:size：变化了才重新读盘取摘要 */
  stamp: string
}

/** 首行摘要：去掉列表符号与行内标记，取第一句正文；与日期相同的标题行跳过 */
export function summarize(markdown: string, date: string): string {
  for (const raw of markdown.split('\n')) {
    const line = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
      .replace(/\*\*|__/g, '')
      .trim()
    if (line && line !== date) return line
  }
  return ''
}

/** 日志态日期轴（PRD §7.4）：文件名为日期的笔记按日期倒序平铺；点击在当前标签内打开，Ctrl / 中键新开标签 */
export const JournalStream = memo(function JournalStream({ root, metas, activePath, onOpen }: Props) {
  const entries = useMemo<Entry[]>(() => {
    return metas
      .map(m => ({ m, hit: JOURNAL_NAME.exec(m.path.split('/').pop() ?? '') }))
      .filter((x): x is { m: NoteMeta; hit: RegExpExecArray } => !!x.hit)
      .map(({ m, hit }) => ({ path: m.path, date: hit[1], stamp: `${m.mtime}:${m.size}` }))
      .sort((a, b) => b.date.localeCompare(a.date))
  }, [metas])

  const [summaries, setSummaries] = useState<Record<string, string>>({})
  const loadedRef = useRef<Record<string, string>>({})

  // 摘要要读正文：只读新出现或改动过的日志，逐篇读避免一次打满 IPC
  // ponytail: 日志过千时启动读取会变慢，届时应让后端在清单里直接给出首行摘要
  useEffect(() => {
    let alive = true
    const loaded = loadedRef.current
    void (async () => {
      for (const e of entries) {
        if (loaded[e.path] === e.stamp) continue
        try {
          const r = await backend.readNote(root, e.path)
          if (!alive) return
          const text = summarize(r.content, e.date)
          setSummaries(prev => (prev[e.path] === text ? prev : { ...prev, [e.path]: text }))
        } catch {
          // 读不到就先不显示摘要；读失败的不反复重试，等文件变化
        }
        if (!alive) return
        loaded[e.path] = e.stamp
      }
    })()
    return () => {
      alive = false
    }
  }, [root, entries])

  return (
    <div className="nova-fade-in pb-6" aria-label="日志日期轴">
      {entries.length === 0 && (
        <p className="px-3.5 py-2 text-caption text-faint">还没有日志</p>
      )}
      {entries.map(e => {
        const on = e.path === activePath
        return (
          <button
            key={e.path}
            type="button"
            title={e.path}
            // 鼠标打开：焦点交给正文；键盘打开：焦点留在列表里
            onClick={ev => onOpen(e.path, ev.ctrlKey || ev.metaKey, ev.detail > 0)}
            onMouseDown={ev => {
              if (ev.button === 1) {
                ev.preventDefault() // 否则触发浏览器自动滚动
                onOpen(e.path, true)
              }
            }}
            className={cls(
              'flex w-full flex-col items-start border-l-2 px-3.5 py-2 text-left transition-colors duration-(--nova-duration-fast) ease-standard',
              on ? 'border-accent bg-accent-soft' : 'border-transparent hover:bg-line-soft',
            )}
          >
            <span className={cls('text-body', on ? 'font-semibold text-accent-ink' : 'text-ink')}>{e.date}</span>
            {e.path in summaries && (
              <span className="line-clamp-2 w-full text-caption text-muted">{summaries[e.path] || '还没有内容'}</span>
            )}
          </button>
        )
      })}
    </div>
  )
})

