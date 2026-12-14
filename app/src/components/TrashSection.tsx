import { memo, useEffect, useState } from 'react'
import { backend, type TrashEntry } from '../lib/backend'
import { cls, getState, sync, toast } from '../lib/store'

/** 秒级时间戳 → 本地短格式（恢复列表用，与设置里 fmtTime 同形但不依赖 ISO 输入） */
function fmtWhen(at: number): string {
  const d = new Date(at * 1000)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}

/**
 * 回收站（B11）：库内 `.trash/` 的列表（文件名 / 时间 / 恢复 / 彻底删除）与清空入口。
 * 恢复回原相对路径（重名自动加后缀，返回值即落点）；彻底删除与清空都是不可逆操作，
 * 一律二次确认（与「清除已保存的 Key」同款两段式按钮）。
 * memo：大回收站（万级条目）整表渲染很贵，库内任何同步（metas/infoTick 变化）都不该连带重渲染本表——
 * 不 memo 时清空期间的每次同步都全表 reconcile，是「永久删除卡死」观感的来源之一（2026-12-09）。
 */
export const TrashSection = memo(function TrashSection() {
  const root = getState().root
  const [entries, setEntries] = useState<TrashEntry[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  /** 两段式确认的目标：单条彻底删除 / 全部清空 */
  const [confirming, setConfirming] = useState<{ kind: 'purge'; path: string } | { kind: 'clear' } | null>(null)

  const reload = async () => {
    if (!root) return
    try {
      setEntries(await backend.trashList(root))
    } catch {
      setEntries([])
    }
  }

  useEffect(() => {
    setEntries(null)
    setMsg('')
    setConfirming(null)
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root])

  if (!root) {
    return <p className="py-2 text-caption text-faint">打开一个知识库后，删除的笔记都暂存在库内 .trash/ 文件夹里，随时可在这里还原。</p>
  }

  const run = async (action: () => Promise<string>, doing: string) => {
    setBusy(true)
    // 确认态立即解除：长操作期间按钮回到原样并禁用、状态行给出进度，
    // 不再顶着「再点一次确认」一动不动（负责人报的「永久删除卡死」观感之一）。
    setConfirming(null)
    setMsg(`${doing}…`)
    try {
      const text = await action()
      setMsg(text)
      toast(text)
      await reload()
      await sync() // 恢复会改变库内清单：目录树跟上来
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  const restore = (e: TrashEntry) => run(async () => {
    const dest = await backend.trashRestore(root, e.path)
    return `已恢复「${e.path}」${dest !== e.path ? `（原位置被占用，落为 ${dest}）` : ''}`
  }, '正在恢复')

  const purge = (e: TrashEntry) => run(async () => {
    await backend.trashPurge(root, e.path)
    return `已彻底删除「${e.path}」`
  }, '正在彻底删除')

  const clear = () => run(async () => {
    const n = await backend.trashClear(root)
    return `已清空回收站（${n} 项）`
  }, '正在清空，条目多时需要一些时间')

  const name = (p: string) => p.split('/').pop() ?? p

  return (
    <div className="py-2">
      <div className="flex h-7 items-center gap-2">
        <p className="text-label font-semibold text-faint">回收站</p>
        {entries && entries.length > 0 && <span className="text-caption text-faint tabular-nums">{entries.length}</span>}
        <div className="ml-auto">
          {entries && entries.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => (confirming?.kind === 'clear' ? void clear() : setConfirming({ kind: 'clear' }))}
              className={cls(
                'rounded-sm px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard disabled:opacity-45',
                confirming?.kind === 'clear' ? 'bg-danger font-medium text-inverse' : 'text-muted hover:text-danger',
              )}
            >
              {confirming?.kind === 'clear' ? '再点一次确认清空（不可恢复）' : '清空回收站'}
            </button>
          )}
        </div>
      </div>
      {entries === null ? (
        <p className="py-2 text-caption text-faint">读取中…</p>
      ) : entries.length === 0 ? (
        <p className="py-2 text-caption text-faint">回收站是空的。删除笔记时会先移到这里，可随时恢复。</p>
      ) : (
        <ul>
          {entries.map(e => (
            <li key={e.path} className="flex items-center justify-between gap-4 border-b border-line-soft py-2 last:border-b-0">
              <div className="min-w-0">
                <p className="truncate text-body text-ink" title={e.path}>
                  {name(e.path)}
                  {e.is_dir && <span className="ml-1.5 text-caption text-faint">文件夹</span>}
                </p>
                <p className="mt-0.5 truncate text-caption text-faint">{[e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '', fmtWhen(e.mtime)].filter(Boolean).join(' · ')}</p>
              </div>
              <div className="flex flex-none items-center gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void restore(e)}
                  className="text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink disabled:opacity-45"
                >
                  恢复
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    confirming?.kind === 'purge' && confirming.path === e.path
                      ? void purge(e)
                      : setConfirming({ kind: 'purge', path: e.path })
                  }
                  className={cls(
                    'text-caption transition-colors duration-(--nova-duration-fast) ease-standard disabled:opacity-45',
                    confirming?.kind === 'purge' && confirming.path === e.path ? 'font-medium text-danger' : 'text-muted hover:text-danger',
                  )}
                >
                  {confirming?.kind === 'purge' && confirming.path === e.path ? '再点一次确认' : '彻底删除'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {msg && (
        <p role="status" className="py-1 text-caption text-faint">
          {msg}
        </p>
      )}
    </div>
  )
})
