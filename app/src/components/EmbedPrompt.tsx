import { useEffect, useRef, useState } from 'react'
import { backend, onAiModelEvent, type AiModelEvent } from '../lib/backend'
import { embedPromptConfirmed, embedPromptDeclined } from '../lib/store'

/**
 * 内置向量模型的下载确认（ADR-048：按需且永不自动）。用户首次调用需要 RAG 的功能
 * （AI 面板提问、语义搜索）且本地模型未就绪时由 store 弹出：确认才下载（含体积与进度），
 * 拒绝则保持纯对话降级，本次会话不再问。
 */
export function EmbedPrompt() {
  const [phase, setPhase] = useState<'ask' | 'downloading' | 'error'>('ask')
  const [progress, setProgress] = useState<{ received: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 防止重复发起下载 */
  const started = useRef(false)

  useEffect(() => {
    let unlisten: (() => void) | null = null
    let disposed = false
    void onAiModelEvent((p: AiModelEvent) => {
      if (p.state === 'downloading') setProgress({ received: p.received, total: p.total })
      else if (p.state === 'error') {
        setPhase('error')
        setError(p.message ?? '下载失败，请重试')
      }
    }).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const download = async () => {
    if (started.current) return
    started.current = true
    setPhase('downloading')
    try {
      await backend.aiLocalModelDownload()
      embedPromptConfirmed()
    } catch (e) {
      setPhase('error')
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.received / progress.total) * 100)) : null
  const mb = 24

  return (
    <div className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="nova-embed-title"
        className="nova-fade-in w-full max-w-90 rounded-lg border border-line bg-panel p-5 shadow-overlay"
      >
        <h2 id="nova-embed-title" className="text-title font-semibold text-ink">
          启用语义检索
        </h2>
        <div className="py-3 text-small leading-relaxed text-muted">
          {phase === 'ask' && (
            <p>
              回答引用笔记与语义搜索需要内置向量模型（约 {mb} MB）：bge-small-zh-v1.5（MIT 许可，BAAI 开源），
              从 ModelScope 镜像下载，落盘前校验 SHA256，只发一次请求、之后完全本地运行。
              现在下载吗？也可以暂不下载，AI 问答照常可用，只是先不做语义检索。
            </p>
          )}
          {phase === 'downloading' && (
            <p>
              正在下载内置向量模型（约 {mb} MB）{percent !== null ? `，${percent}%` : '…'}
            </p>
          )}
          {phase === 'error' && <p className="text-danger">{error ?? '下载失败，可稍后重试'}</p>}
        </div>
        {phase === 'downloading' && (
          <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-line-soft" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
            <div className="h-full bg-accent-solid transition-[width] duration-(--nova-duration-fast) ease-standard" style={{ width: `${percent ?? 0}%` }} />
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          {phase !== 'downloading' && (
            <button
              type="button"
              onClick={embedPromptDeclined}
              className="rounded-sm border border-line bg-panel px-3 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
            >
              {phase === 'error' ? '暂不下载' : '暂不，继续纯对话'}
            </button>
          )}
          {(phase === 'ask' || phase === 'error') && (
            <button
              type="button"
              onClick={() => {
                started.current = false
                setError(null)
                void download()
              }}
              className="rounded-sm bg-accent-solid px-3.5 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
            >
              {phase === 'error' ? '重试下载' : `下载（约 ${mb} MB）`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
