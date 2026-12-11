import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { backend } from '../lib/backend'
import { getState } from '../lib/store'
import { normalizeLedger } from '../lib/sync/cloud'
import { classifyAccountError } from '../lib/account'
import { shareGateHint, reduceShare, type ShareView } from '../lib/share'

interface Props {
  root: string
  path: string
  onClose(): void
}

/** 撤销后的终态提示（PRD 报错文案表：访问已撤销分享） */
const REVOKED_TEXT = '该分享链接已撤销。'

/**
 * 分享面板（W4 / ADR-051 / T-84 回归）：单篇只读链接，更新即同步，随时撤销（终态不可逆）。
 * 入口 = 文件列表右键「分享…」（登录态）；创建走服务端幂等（同 path 已有 active 返回既有 id）。
 * 打开时按本地云同步状态给软提示（shareGateHint）——服务端 NOTE_NOT_SYNCED(404) 仍是硬门槛。
 * URL 由前端 SHARE_BASE 占位常量拼接；仅分享文本内容（本地图片在分享页不可见，PRD 边界）。
 */
export function SharePanel({ root, path, onClose }: Props) {
  const [view, setView] = useState<ShareView>({ phase: 'none' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  /** 打开那一刻的本地软提示（登录态/云同步状态）：null = 无 */
  const [gateHint, setGateHint] = useState<string | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  // 打开时查当前 active 分享（撤销后再开面板也回真实状态）+ 本地软提示
  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (getState().account.state !== 'logged_in') {
      setGateHint('分享需要登录：先在设置·账号登录。')
    } else {
      backend
        .cloudLedgerGet(root)
        .then(v => setGateHint(shareGateHint(normalizeLedger(v), path)))
        .catch(() => setGateHint(null))
    }
    let alive = true
    setBusy(true)
    setError('')
    backend
      .shareStatus(root, path)
      .then(r => {
        if (alive) setView(v => reduceShare(v, { type: 'query', id: r.id }))
      })
      .catch(e => {
        if (alive) setError(classifyAccountError(e).message)
      })
      .finally(() => {
        if (alive) setBusy(false)
      })
    return () => {
      alive = false
      openerRef.current?.focus()
    }
  }, [root, path])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (e) {
      setError(classifyAccountError(e).message)
    } finally {
      setBusy(false)
    }
  }

  const create = () =>
    run(async () => {
      const r = await backend.shareCreate(root, path)
      setView(v => reduceShare(v, { type: 'created', id: r.id }))
      setGateHint(null)
    })

  const revoke = () =>
    run(async () => {
      if (view.phase !== 'active') return
      const r = await backend.shareRevoke(root, view.id)
      if (r.status === 'revoked') setView(v => reduceShare(v, { type: 'revoked' }))
    })

  const copy = async () => {
    if (view.phase !== 'active') return
    try {
      await navigator.clipboard.writeText(view.url)
      setCopied(true)
    } catch {
      setError('复制失败：请手动选中链接复制。')
    }
  }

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
        aria-labelledby="nova-share-title"
        onKeyDown={onKey}
        className="nova-fade-in w-full max-w-90 rounded-lg border border-line bg-panel p-5 shadow-overlay"
      >
        <h2 id="nova-share-title" className="text-title font-semibold text-ink">
          分享
        </h2>
        <p className="mt-0.5 truncate text-caption text-faint">{path}</p>

        <div className="py-3">
          {busy ? (
            <p role="status" className="py-2 text-small text-faint">
              处理中…
            </p>
          ) : view.phase === 'active' ? (
            <>
              <p className="pb-1.5 text-small text-muted">任何人在浏览器打开此链接都能看到这篇笔记的只读版本（随保存自动更新）。</p>
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  value={view.url}
                  aria-label="分享链接"
                  onFocus={e => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2 py-1.5 text-small text-ink"
                />
                <button
                  type="button"
                  onClick={() => void copy()}
                  className="flex-none rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse hover:bg-accent-hover"
                >
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
              <div className="flex items-center justify-between pt-3">
                {error && (
                  <p role="alert" className="min-w-0 flex-1 truncate text-caption text-danger">
                    {error}
                  </p>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    // 二次确认：撤销是终态不可逆，第一下只亮后果，再点才真的撤销
                    if (!confirmRevoke) {
                      setConfirmRevoke(true)
                      return
                    }
                    setConfirmRevoke(false)
                    void revoke()
                  }}
                  className={confirmRevoke ? 'ml-auto rounded-sm bg-danger px-3 py-1.5 text-small font-medium text-inverse' : 'rounded-sm border border-line bg-paper px-3 py-1.5 text-small text-muted hover:border-danger hover:text-danger'}
                >
                  {confirmRevoke ? '再点一次确认撤销' : '撤销分享'}
                </button>
              </div>
            </>
          ) : (
            <>
              {view.phase === 'revoked' && (
                <p role="status" className="pb-2 text-small text-warning">
                  {REVOKED_TEXT}可以创建新的分享链接。
                </p>
              )}
              <p className="pb-3 text-small text-muted">创建一个只读链接，任何人在浏览器都能看到这篇笔记；原文更新后刷新即可看到最新内容，可随时撤销。</p>
              {gateHint && (
                <p role="status" className="pb-2 text-caption text-muted">
                  {gateHint}
                </p>
              )}
              {error && (
                <p role="alert" className="pb-2 text-caption text-danger">
                  {error}
                </p>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void create()}
                  className="rounded-sm bg-accent-solid px-3.5 py-1.5 text-small font-medium text-inverse hover:bg-accent-hover disabled:opacity-45"
                >
                  创建分享链接
                </button>
              </div>
            </>
          )}
          <p className="pt-3 text-caption text-faint">仅分享文本内容；本地图片等资源在分享页不可见。</p>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small text-muted hover:border-accent hover:text-accent-ink"
          >
            关闭
            <span className="ml-1 text-caption text-faint">Esc</span>
          </button>
        </div>
      </div>
    </div>
  )
}
