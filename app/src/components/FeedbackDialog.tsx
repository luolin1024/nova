import { useEffect, useRef, useState } from 'react'
import { backend } from '../lib/backend'
import { toast } from '../lib/store'
import { FloatCard } from './FloatCard'

/**
 * 反馈浮层（FloatCard 原语，点外 / Esc 关）：多行输入（上限 2000 字）+ 显式 ✕ + 「提交」。
 * 提交进本地队列即回执（离线先入队，联网自动补送），飞书送达在 Rust 侧（feishu.rs）。
 * 输入为空禁提交；提交中禁用防重复。
 */
export function FeedbackDialog({ onClose }: { onClose(): void }) {
  const [desc, setDesc] = useState('')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [sending, setSending] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  // FloatCard 挂载时把焦点交给卡片容器（父组件 effect 晚于它执行）：这里再夺还给输入框，打字直达
  useEffect(() => ta.current?.focus(), [])
  const ready = desc.trim().length > 0 && !sending
  const submit = () => {
    if (!ready) return
    setSending(true)
    backend.feedbackSubmit(desc.trim(), name.trim(), email.trim()).then(
      () => {
        onClose()
        toast('已提交，感谢反馈；离线时会先入队，联网后自动补送')
      },
      () => {
        setSending(false)
        toast('提交失败，请稍后重试')
      },
    )
  }
  return (
    <FloatCard labelledBy="nova-feedback-title" onClose={onClose}>
      <div className="px-5 pb-1 pt-4">
        <div className="flex items-center justify-between">
          <h2 id="nova-feedback-title" className="text-title font-semibold text-ink">
            快速反馈
          </h2>
          <button
            type="button"
            aria-label="关闭"
            title="关闭"
            onClick={onClose}
            className="nova-btn nova-btn-ghost nova-btn-icon nova-btn-sm"
          >
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <textarea
          ref={ta}
          aria-labelledby="nova-feedback-title"
          rows={4}
          value={desc}
          maxLength={2000}
          onChange={e => setDesc(e.target.value)}
          placeholder="遇到了什么问题，或想改进什么（必填）"
          spellCheck={false}
          className="nova-input mt-3 w-full resize-y"
        />
        {desc.length >= 1800 && (
          <p className="mt-1 text-caption text-faint" aria-live="polite">
            {desc.length >= 2000
              ? '已到 2000 字上限——把核心问题写在最前面，更多细节可以分几条提交'
              : `还可输入 ${2000 - desc.length} 字`}
          </p>
        )}
        {/* 选填联系方式（T-117）：留了才随反馈带上，方便回访；空则载荷不含该字段 */}
        <div className="mt-2 flex gap-2">
          <input
            aria-label="怎么称呼（选填）"
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="怎么称呼（选填）"
            spellCheck={false}
            className="nova-input nova-input-sm min-w-0 flex-1"
          />
          <input
            aria-label="联系邮箱（选填）"
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            placeholder="联系邮箱（选填）"
            spellCheck={false}
            className="nova-input nova-input-sm min-w-0 flex-1"
          />
        </div>
        <p className="mt-1 text-caption text-faint">选填——留下称呼和邮箱，我们才能回访你反馈的问题。不会随反馈带任何笔记内容、文件名或搜索词。</p>
      </div>
      <div className="flex flex-none justify-end gap-2 px-5 py-3">
        <button
          type="button"
          disabled={!ready}
          onClick={submit}
          className="nova-btn nova-btn-primary"
        >
          提交
        </button>
      </div>
    </FloatCard>
  )
}
