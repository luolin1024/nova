import { useEffect, useRef, useState } from 'react'
import { backend, type NoteMeta } from '../lib/backend'
import { getState } from '../lib/store'
import { openLink } from '../lib/openLink'
import { sanitizeMd, type Block } from '../lib/aiMarkdown'
import { AiMarkdown } from './AiMarkdown'

interface Props {
  root: string | null
  metas: NoteMeta[]
  /** 点击浮窗里的「打开」或双链：当前标签页打开目标（PRD §0.5 点击语义） */
  onOpen(path: string): void
}

const HOVER_MS = 3000
const CARD_W = 380
const CARD_MAX_H = 320
/** 预览读取上限（MemCrashDiag ⑤）：浮窗最多只展示 ~1600 字，IPC 回传截到 256KB，大文件不再整读 */
const PREVIEW_MAX_BYTES = 256 * 1024

interface Card {
  path: string
  title: string
  blocks: Block[]
  x: number
  y: number
}

/**
 * 悬浮预览（工作模式重构 PRD §0.5 / CONTEXT「悬浮预览」）：双链 hover 约 3 秒 → 鼠标附近浮窗
 * 预览目标笔记（AiMarkdown 白名单渲染）；按停留位置自动判展示空间，贴右缘浮窗左置（视口避让）；
 * 移开浮窗或双链即消失。双链点击 = 当前标签页打开，与预览互不干扰（点击即开即收）。
 * 命中面 = `.wiki-pill`（编辑器胶囊与 AI 输出胶囊同用这个类，一处挂载覆盖两处出口）。
 */
export function HoverPreview({ root, metas, onOpen }: Props) {
  const [card, setCard] = useState<Card | null>(null)
  const timer = useRef(0)
  const pinned = useRef(false)

  const metaRef = useRef(metas)
  metaRef.current = metas
  const rootRef = useRef(root)
  rootRef.current = root

  useEffect(() => {
    const hide = () => {
      window.clearTimeout(timer.current)
      pinned.current = false
      setCard(null)
    }
    const onOver = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      // 合成 mouseover（节点替换/rekey 产生，目标已不在文档）不是真实悬停：忽略（s22 悬浮时序偶发根因）
      if (t && !t.isConnected) return
      const pill = t?.closest?.('.wiki-pill') as HTMLElement | null
      if (!pill) {
        // 移开双链即消失（PRD §0.5）：指针不在胶囊也不在浮窗里，浮窗收起
        if (!t?.closest?.('[data-nova-hovercard]')) hide()
        return
      }
      const target = pill.dataset.target?.split('#')[0]?.trim()
      const root = rootRef.current
      if (!target || !root) return
      // 解析口径与编辑器打开链一致：完整相对路径 → 标题 → 文件名（经 ref 读最新，metas 重载不杀挂起计时器）
      const meta =
        metaRef.current.find(m => m.path === target || m.path === `${target}.md`) ??
        metaRef.current.find(m => m.title === target) ??
        metaRef.current.find(m => (m.path.split('/').pop() ?? m.path).replace(/\.md$/i, '') === target)
      if (!meta) return
      const rect = pill.getBoundingClientRect()
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(async () => {
        if (pinned.current) return
        try {
          const r = await backend.readNote(root, meta.path, PREVIEW_MAX_BYTES)
          if (pinned.current || getState().root !== rootRef.current) return
          // 视口避让：贴右缘（右放不下）浮窗左置；下方放不下贴上方
          const left = rect.right + CARD_W + 12 > window.innerWidth ? Math.max(8, rect.left - CARD_W - 12) : rect.right + 12
          const top = Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - CARD_MAX_H - 16))
          setCard({ path: meta.path, title: meta.title, blocks: sanitizeMd(r.content.slice(0, 1600)), x: left, y: top })
        } catch {
          // 读不到目标（已删除等）：不出浮窗
        }
      }, HOVER_MS)
      // 悬浮期间移开双链即取消（不再等 3 秒）
      const cancel = (ev: MouseEvent) => {
        // 节点已被替换（重载/rekey 产生的合成 mouseleave，目标已不在文档里）不是真移开：忽略
        if (!pill.isConnected) return
        if ((ev.relatedTarget as HTMLElement | null)?.closest?.('.wiki-pill, [data-nova-hovercard]')) return
        window.clearTimeout(timer.current)
        pill.removeEventListener('mouseleave', cancel)
      }
      pill.addEventListener('mouseleave', cancel, { once: true })
    }
    document.addEventListener('mouseover', onOver, true)
    document.addEventListener('click', hide, true)
    // 清理只在组件卸载时执行：metas/root 变化走 ref 读取，不杀悬停中的计时器（否则组织轴落盘→metas 重载会打断挂起预览）
    return () => {
      document.removeEventListener('mouseover', onOver, true)
      document.removeEventListener('click', hide, true)
      window.clearTimeout(timer.current)
    }
  }, [])

  if (!card) return null
  return (
    <div
      data-nova-hovercard
      role="dialog"
      aria-label={`预览：${card.title}`}
      onMouseEnter={() => {
        pinned.current = true
      }}
      onMouseLeave={() => {
        pinned.current = false
        setCard(null)
      }}
      style={{ left: card.x, top: card.y, width: CARD_W, maxHeight: CARD_MAX_H }}
      className="nova-fade-in fixed z-(--nova-z-popover) overflow-y-auto rounded-lg border border-line bg-panel p-3.5 shadow-overlay"
    >
      <div className="mb-1.5 flex items-center gap-2 border-b border-line-soft pb-1.5">
        <span className="min-w-0 flex-1 truncate text-small font-semibold text-ink">{card.title}</span>
        <button
          type="button"
          onClick={() => {
            setCard(null)
            onOpen(card.path)
          }}
          className="flex-none rounded-sm px-1.5 py-0.5 text-caption text-accent-ink hover:bg-accent-soft"
        >
          打开
        </button>
      </div>
      <div className="text-small leading-relaxed text-muted [&_.nova-md]:text-small">
        <AiMarkdown
          blocks={card.blocks}
          resolveWiki={t => {
            const hit = metas.find(m => m.title === t || (m.path.split('/').pop() ?? m.path).replace(/\.md$/i, '') === t)
            return hit?.path ?? null
          }}
          onOpenWiki={p => {
            setCard(null)
            onOpen(p)
          }}
          onMissingWiki={() => {}}
          onExternal={url => void openLink(url, getState().settings)}
        />
      </div>
    </div>
  )
}
