import { useEffect, useState } from 'react'
import { backend } from '../../lib/backend'
import { getState, openPath, sync, toast } from '../../lib/store'
import { classifyAccountError } from '../../lib/account'
import { normalizeLedger, patchLedgerFresh, SYNC_BLOB_MAX_BYTES, type CloudConflict, type CloudLedger } from '../../lib/sync/cloud'
import { runCloudSyncNow } from '../../lib/sync/cloudIo'
import { applyResolve, planResolve, type ConflictChoice, type ResolveIo } from '../../lib/sync/resolve'
import { DiffView } from '../DiffView'
import { Row, Segmented, fmtSyncTime } from './shared'

/** 对比中的冲突：原文（本地）与副本（远端）都已读到 */
interface Resolving {
  conflict: CloudConflict
  local: { content: string; hash: string }
  copy: { content: string }
}

const RESOLVE_TEXT: Record<ConflictChoice, string> = {
  local: '已保留本地版本，冲突副本已移入回收站',
  remote: '已用云端版本覆盖原文（旧稿见版本历史），冲突副本已移入回收站',
  both: '两份都已保留：副本改名共存，可稍后自行合并',
}

/**
 * 云同步区（W3c / ADR-050，仅登录态可用，作用于当前打开的知识库）：
 * 开关 / 自动同步 / 状态 + 冲突列表（B1：DiffView 并排对比后三选——保留本地 / 保留远端 / 保留双份）。
 * 取舍全部走既有落盘协议（saveNote 覆盖、trashPath 删副本、renamePath 改名共存），账本随取舍更新。
 */
export function CloudSyncSection({ base }: { base: string }) {
  const [cloud, setCloud] = useState<CloudLedger | null>(null)
  const [cloudBusy, setCloudBusy] = useState(false)
  const [cloudMsg, setCloudMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [resolving, setResolving] = useState<Resolving | null>(null)
  const [resolvingBusy, setResolvingBusy] = useState(false)
  const [oversized, setOversized] = useState<string[]>([])
  const [restoring, setRestoring] = useState(false)

  useEffect(() => {
    let alive = true
    setCloud(null)
    setCloudMsg(null)
    setResolving(null)
    setOversized([])
    const root = getState().root
    if (!root) return
    backend
      .cloudLedgerGet(root)
      .then(v => alive && setCloud(normalizeLedger(v)))
      .catch(() => alive && setCloud(null))
    return () => {
      alive = false
    }
  }, [])

  /** 写回账本（开关等）；启用后立即同步一次。以盘上最新账本为基线（patchLedgerFresh）：
   * 组件态快照会与在途同步的写回竞争，整对象覆盖会抹掉刚写盘的冲突清单（真机 P2-1） */
  const patchCloud = async (patch: Partial<CloudLedger>) => {
    const root = getState().root
    if (!root) return
    setCloudMsg(null)
    try {
      const next = await patchLedgerFresh(
        { get: () => backend.cloudLedgerGet(root), set: n => backend.cloudLedgerSet(root, n) },
        patch,
        cloud,
      )
      if (!next) return
      setCloud(next)
      if (patch.enabled) void syncNow()
    } catch (e) {
      setCloudMsg({ ok: false, text: classifyAccountError(e).message }) // NEED_LOGIN/NETWORK 等结构化 reject（与 Tauri 对齐）取 message
    }
  }

  /** 手动同步一次（runCloudSyncNow 内部串行；失败原因展示在行内） */
  const syncNow = async () => {
    const root = getState().root
    if (!root || cloudBusy) return
    setCloudBusy(true)
    setCloudMsg(null)
    try {
      const s = await runCloudSyncNow(root)
      const l = root ? await backend.cloudLedgerGet(root).then(normalizeLedger).catch(() => null) : null
      if (l) setCloud(l)
      setOversized(s?.oversized ?? [])
      setCloudMsg(
        s
          ? {
              ok: s.errors.length === 0,
              text: `已同步：上传 ${s.uploaded} · 下载 ${s.downloaded} · 冲突 ${s.conflicts.length}${s.errors.length ? ` · ${s.errors.length} 项失败` : ''}`,
            }
          : { ok: true, text: '云同步未启用或无需同步' },
      )
    } catch (e) {
      setCloudMsg({ ok: false, text: classifyAccountError(e).message })
    } finally {
      setCloudBusy(false)
    }
  }

  /** 打开对比：读原文与副本的当前内容（读不到的一侧提示后不动） */
  const openCompare = async (c: CloudConflict) => {
    const root = getState().root
    if (!root) return
    const [local, copy] = await Promise.all([
      backend.readNote(root, c.path).catch(() => null),
      backend.readNote(root, c.conflict_path).catch(() => null),
    ])
    if (!local || !copy) {
      setCloudMsg({ ok: false, text: '原文或副本读不到（可能已被移动或删除）；同步一次后列表会刷新' })
      return
    }
    setResolving({ conflict: c, local, copy })
  }

  /** 三选取舍：计划 → 落盘 → 账本移除该冲突 → 清单刷新 */
  const resolve = async (choice: ConflictChoice) => {
    const r = resolving
    const root = getState().root
    if (!r || !root || !cloud || resolvingBusy) return
    const plan = planResolve(choice, r.conflict.path, r.local.hash, r.copy, name =>
      getState().metas.some(m => m.path === name),
    )
    if (!plan) {
      setCloudMsg({ ok: false, text: '原文或副本读不到，无法安全取舍；请同步一次后重试' })
      return
    }
    setResolvingBusy(true)
    try {
      const io: ResolveIo = {
        readNote: p => backend.readNote(root, p),
        saveNote: (p, content, expectedHash) => backend.saveNote(root, p, content, expectedHash ?? ''),
        trashPath: p => backend.trashPath(root, p),
        renamePath: async (p, newPath) => {
          await backend.renamePath(root, p, newPath)
        },
      }
      await applyResolve(io, r.conflict.path, r.conflict.conflict_path, plan)
      const next = { ...cloud, conflicts: cloud.conflicts.filter(x => x.conflict_path !== r.conflict.conflict_path) }
      setCloud(next)
      await backend.cloudLedgerSet(root, next)
      setResolving(null)
      setCloudMsg({ ok: true, text: RESOLVE_TEXT[choice] })
      toast(RESOLVE_TEXT[choice])
      await sync() // 副本删除/改名会改变文件清单：目录树与列表跟上来
    } catch (e) {
      setCloudMsg({ ok: false, text: classifyAccountError(e).message })
    } finally {
      setResolvingBusy(false)
    }
  }

  /** 非 md LWW（T-121）：拉服务端前版 blob 落盘为新变更（下次同步回传），并移除该冲突条目 */
  const restorePrevious = async (c: CloudConflict) => {
    const root = getState().root
    if (!root || !c.previous_blob_id || restoring) return
    setRestoring(true)
    try {
      await backend.cloudBlobGetToFile(root, c.previous_blob_id, c.path)
      if (!cloud) return
      const next = { ...cloud, conflicts: cloud.conflicts.filter(x => !(x.path === c.path && x.at === c.at)) }
      setCloud(next)
      await backend.cloudLedgerSet(root, next)
      toast('已恢复上一版；下次同步将作为新修改回传云端')
      await sync()
    } catch (e) {
      setCloudMsg({ ok: false, text: classifyAccountError(e).message })
    } finally {
      setRestoring(false)
    }
  }

  const title = (path: string) => path.split('/').pop()!.replace(/\.md$/i, '')

  return (
    <div className="py-2">
      <p className="pb-1 pt-1 text-label font-semibold text-faint">云同步</p>
      <p className="pb-1 text-caption text-faint">笔记与附件在服务端明文存储；端到端加密在路线图中。</p>
      <Row label="云同步" labelledBy={`${base}-cloud`} hint={`官方云整库双向同步（笔记与附件，单文件 ${Math.round(SYNC_BLOB_MAX_BYTES / 1024 / 1024)}MiB 内）。冲突保留双副本并提示，绝不静默覆盖`}>
        <Segmented
          labelledBy={`${base}-cloud`}
          options={[
            { key: 'off', text: '暂停' },
            { key: 'on', text: '启用' },
          ]}
          value={cloud?.enabled ? 'on' : 'off'}
          onChange={key => void patchCloud({ enabled: key === 'on' })}
        />
      </Row>
      <Row label="保存后自动同步" labelledBy={`${base}-cloud-auto`} hint="编辑保存约 10 秒后自动同步一次；关闭后仅手动同步">
        <input
          id={`${base}-cloud-auto`}
          type="checkbox"
          disabled={!cloud || !cloud.enabled}
          checked={cloud?.auto_sync ?? true}
          onChange={e => void patchCloud({ auto_sync: e.target.checked })}
          className="accent-(--nova-color-accent-default)"
        />
      </Row>
      <Row
        label="同步状态"
        labelledBy={`${base}-cloud-status`}
        hint={
          !cloud
            ? '打开一个知识库后可用'
            : cloud.last_sync_at
              ? `最近同步 ${fmtSyncTime(cloud.last_sync_at)} · 游标 ${cloud.cursor ?? '未建立'}`
              : '尚未同步：首次同步将与云端全量对账'
        }
      >
        <button
          type="button"
          disabled={!cloud || !cloud.enabled || cloudBusy}
          aria-busy={cloudBusy}
          onClick={() => void syncNow()}
          className="h-8 w-full rounded-sm border border-line bg-paper text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
        >
          {cloudBusy ? '同步中…' : '立即同步'}
        </button>
      </Row>
      {cloudMsg && (
        <p role={cloudMsg.ok ? 'status' : 'alert'} className={`py-1 text-caption ${cloudMsg.ok ? 'text-faint' : 'text-danger'}`}>
          {cloudMsg.text}
        </p>
      )}
      {cloud && cloud.conflicts.length > 0 && (
        <div className="pb-2 pt-1">
          <p className="pb-1 text-caption font-medium text-faint">冲突（{cloud.conflicts.length}）</p>
          <ul>
            {cloud.conflicts.map(c => {
              const t = title(c.path)
              const lww = !c.conflict_path
              return (
                <li key={`${c.path}-${c.at}`} className="flex items-start justify-between gap-4 border-b border-line-soft py-2 last:border-b-0">
                  <div className="min-w-0">
                    <p className="truncate text-body text-ink">{t}</p>
                    <p className="mt-0.5 text-caption text-faint">
                      {lww
                        ? `《${t}》两端都有修改，已按云端版本覆盖（原版本可恢复）。${fmtSyncTime(c.at)}`
                        : `两台设备都修改了《${t}》，已保留两个副本。${fmtSyncTime(c.at)}`}
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-3">
                    {lww ? (
                      c.previous_blob_id && (
                        <button
                          type="button"
                          disabled={restoring}
                          onClick={() => void restorePrevious(c)}
                          className="text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink disabled:opacity-45"
                        >
                          恢复上一版
                        </button>
                      )
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void openCompare(c)}
                          className="text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
                        >
                          对比取舍
                        </button>
                        <button
                          type="button"
                          onClick={() => void openPath(c.conflict_path, true)}
                          className="text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
                        >
                          打开冲突副本
                        </button>
                      </>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {oversized.length > 0 && (
        <div className="pb-2 pt-1">
          <p className="pb-1 text-caption font-medium text-faint">暂不支持同步（{oversized.length}）</p>
          <ul>
            {oversized.map(p => (
              <li key={p} className="border-b border-line-soft py-2 text-caption text-faint last:border-b-0">
                《{title(p)}》：暂不支持（&gt;100MiB，分片上传上线后支持）
              </li>
            ))}
          </ul>
        </div>
      )}

      {resolving && (
        <DiffView
          title={`冲突对比：${title(resolving.conflict.path)}`}
          before={resolving.local.content}
          after={resolving.copy.content}
          mode="conflict"
          busy={resolvingBusy}
          onPick={choice => void resolve(choice)}
          onDone={() => !resolvingBusy && setResolving(null)}
        />
      )}
    </div>
  )
}
