import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { backend, type VersionInfo } from '../lib/backend'
import { cls, restoreVersionSafe } from '../lib/store'

interface Props {
  open: boolean
  root: string | null
  path: string | null
  /** 任意递增即可：恢复等操作后让列表重新加载 */
  tick: number
  /** 这篇笔记被加星标的版本 id（C8④ 重要版本标记，存 settings.json，不进版本表） */
  stars?: number[]
  /** 切换某条版本的星标；不传就不显示星标按钮 */
  onToggleStar?: (versionId: number) => void
  /** 恢复版本后由 App 重读正文并重建编辑器 */
  onReload: () => void
  /** 查看某个版本与当前内容的差异；不传就不显示「对比」 */
  onDiff?: (versionId: number) => void
  onClose(): void
}

function fmtTime(secs: number): string {
  const d = new Date(secs * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 版本历史对话框（状态栏「保存」片段的落点，`23` §3.2：保存 → 版本历史）。
 * 列表 / 手动创建 / 对比 / 恢复；浏览器演示模式走 backend 的内存回退。
 */
export function VersionsDialog({ open, root, path, tick, stars, onToggleStar, onReload, onDiff, onClose }: Props) {
  const [versions, setVersions] = useState<VersionInfo[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const openerRef = useRef<HTMLElement | null>(null)
  const starred = new Set(stars ?? [])

  const load = useCallback(() => {
    if (!path) return
    backend
      .listVersions(root ?? '', path)
      .then(setVersions)
      .catch(e => setError(String(e)))
  }, [root, path])

  useEffect(() => {
    if (open) load()
  }, [open, load, tick])

  // 关闭时把焦点还给触发按钮
  useEffect(() => {
    if (!open) return
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => openerRef.current?.focus()
  }, [open])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await action()
      load()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  return (
    <div
      className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="版本历史"
        onKeyDown={onKey}
        className="nova-fade-in flex max-h-full w-full max-w-120 flex-col rounded-lg border border-line bg-panel shadow-overlay"
      >
        <div className="flex flex-none items-center justify-between border-b border-line-soft px-5 py-3">
          <h2 className="text-title font-semibold text-ink">版本历史</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
          >
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <button
            onClick={() => run(() => backend.createVersion(root ?? '', path ?? '', '手动'))}
            disabled={busy || !path}
            className="mb-3 w-full rounded-sm border border-line bg-paper py-1.5 text-small font-medium text-ink hover:border-accent disabled:opacity-45"
          >
            为当前内容创建版本
          </button>
          {error && <p className="px-1 py-1 text-small text-danger">{error}</p>}
          {!path && <p className="py-2 text-small text-faint">先打开一篇笔记。</p>}
          {path && versions === null && !error && <p className="py-2 text-small text-faint">加载中…</p>}
          {path && versions?.length === 0 && (
            <p className="py-2 text-small leading-relaxed text-faint">还没有版本。手动创建一个，或编辑后由自动保存生成（小改动不生成）。</p>
          )}
          {versions && [...versions].sort((a, b) => Number(starred.has(b.id)) - Number(starred.has(a.id))).map(v => (
            <div key={v.id} className="flex h-9 items-center gap-2 border-b border-line-soft">
              {onToggleStar && (
                <button
                  type="button"
                  aria-label={starred.has(v.id) ? `取消星标（${fmtTime(v.created_at)}）` : `标记为重要版本（${fmtTime(v.created_at)}）`}
                  title={starred.has(v.id) ? '取消星标' : '标记为重要版本'}
                  onClick={() => onToggleStar(v.id)}
                  className={cls(
                    'flex-none text-body leading-none transition-colors duration-(--nova-duration-fast) ease-standard',
                    starred.has(v.id) ? 'text-accent' : 'text-line hover:text-muted',
                  )}
                >
                  {starred.has(v.id) ? '★' : '☆'}
                </button>
              )}
              <span className="flex-none rounded-sm bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">{v.kind}</span>
              <span className="truncate text-small text-muted tabular-nums">{fmtTime(v.created_at)}</span>
              <span className="ml-auto flex-none text-caption text-faint tabular-nums">{v.chars} 字</span>
              {onDiff && (
                <button
                  onClick={() => {
                    onDiff(v.id)
                    onClose()
                  }}
                  title="与当前内容对比"
                  className="flex-none rounded-sm border border-line px-1.5 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink"
                >
                  对比
                </button>
              )}
              <button
                onClick={() =>
                  run(async () => {
                    // S20：恢复前先落盘未保存输入，落不了就不恢复（防丢稿）
                    if (!(await restoreVersionSafe(root ?? '', path ?? '', v.id))) {
                      throw new Error('有未保存的更改，恢复已取消')
                    }
                    onReload()
                    onClose()
                  })
                }
                disabled={busy}
                className="flex-none rounded-sm border border-line px-1.5 py-0.5 text-caption text-accent-ink hover:border-accent disabled:opacity-45"
              >
                恢复
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
