import { useEffect, useState, useSyncExternalStore } from 'react'
import { getState, openAiDock, titleOf, toggleFocusAi } from '../lib/store'
import {
  addAnnotation,
  annotationMessage,
  annotationsOf,
  removeAnnotation,
  subscribeAnnotations,
  stashAiSend,
  type NoteAnnotation,
} from '../lib/annotations'
import { FloatCard } from './FloatCard'

/** 批注架读数：订阅内存态批注，本篇列表随增删刷新（per-note，MVP 不落盘） */
function useAnnotations(path: string): readonly NoteAnnotation[] {
  return useSyncExternalStore(subscribeAnnotations, () => annotationsOf(path))
}

/**
 * 文内批注（T-53，路线 1）：正文划线 → 边缘「批注」pin（MarkdownEditor 渲染并传 draft）
 * → 批注输入浮卡（FloatCard 原语）→ 批注架侧条（本篇全部批注，每条可删）
 * →「发给 AI」组装一条消息经 nova:ai-send 走 AI 面板 send 通道（打开 AI 标签/坞，语义=让 AI 按批注修改或解答）。
 */
export function NoteAnnotations({
  path,
  draft,
  onDraftClose,
}: {
  path: string
  /** 非空 = 编辑器刚发起了划线批注（quote = 原文摘录）：打开输入浮卡 */
  draft: { quote: string } | null
  onDraftClose(): void
}) {
  const list = useAnnotations(path)
  const [value, setValue] = useState('')
  // 每次新的划线批注（draft 对象身份变化）都清空上一次的输入
  useEffect(() => {
    if (draft) setValue('')
  }, [draft])

  const save = () => {
    const note = value.trim()
    if (!draft || !note) return
    addAnnotation(path, draft.quote, note)
    onDraftClose()
  }

  const sendToAi = () => {
    if (list.length === 0) return
    // 先入信箱再打开表面：显示中的 AI 表面在激活后一拍内取走外发（useAiSend），不依赖事件时序
    stashAiSend(annotationMessage(titleOf(path), list))
    const s = getState()
    if (s.focus && !s.focusAiOpen) toggleFocusAi()
    else openAiDock()
  }

  return (
    <>
      {draft && (
        <FloatCard labelledBy="nova-anno-title" onClose={onDraftClose}>
          <div
            onKeyDown={e => {
              e.stopPropagation()
              if (e.ctrlKey && e.key === 'Enter') {
                e.preventDefault()
                save()
              }
            }}
          >
            <div className="px-5 pb-1 pt-4">
              <h2 id="nova-anno-title" className="text-title font-semibold text-ink">
                批注
              </h2>
              <p className="mt-2 line-clamp-3 border-l-2 border-line pl-2 text-caption leading-5 text-faint">{draft.quote}</p>
            </div>
            <div className="px-5 py-2">
              <textarea
                autoFocus
                rows={3}
                aria-label="批注内容"
                placeholder="写下你对这段的看法，Ctrl+Enter 保存"
                value={value}
                onChange={e => setValue(e.target.value)}
                className="w-full resize-none rounded-sm border border-line bg-transparent px-2 py-1.5 text-small leading-5 text-ink outline-none placeholder:text-faint focus:border-accent"
              />
            </div>
            <div className="flex flex-none justify-end gap-2 px-5 py-3">
              <button
                type="button"
                onClick={onDraftClose}
                className="rounded-sm border border-line px-3 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!value.trim()}
                onClick={save}
                className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45"
              >
                存入批注架
              </button>
            </div>
          </div>
        </FloatCard>
      )}
      {list.length > 0 && (
        <aside
          aria-label="批注架"
          className="nova-fade-in fixed top-16 right-3 z-90 flex max-h-[70vh] w-72 flex-col overflow-hidden rounded-lg border border-line bg-panel shadow-card"
        >
          <div className="flex flex-none items-center justify-between border-b border-line-soft px-3 py-2">
            <span className="text-label font-medium text-muted">批注（{list.length}）</span>
            <span className="text-caption text-faint">{titleOf(path)}</span>
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
            {list.map(a => (
              <li key={a.id} className="relative rounded-sm px-1.5 py-1 hover:bg-line-soft">
                <p className="line-clamp-2 pr-5 text-caption leading-5 text-faint">{a.quote}</p>
                <p className="mt-0.5 pr-5 text-small leading-5 text-ink">{a.note}</p>
                <button
                  type="button"
                  aria-label="删除批注"
                  onClick={() => removeAnnotation(path, a.id)}
                  className="absolute top-1 right-1 flex h-5 w-5 items-center justify-center rounded-xs text-faint hover:bg-line hover:text-danger"
                >
                  <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M4 4l8 8M12 4l-8 8" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
          <div className="flex flex-none border-t border-line-soft p-2">
            <button
              type="button"
              onClick={sendToAi}
              className="w-full rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
            >
              发给 AI（{list.length}）
            </button>
          </div>
        </aside>
      )}
    </>
  )
}
