/**
 * 云同步的生产入口（对齐 prodIo.ts 的分层）：backend 适配（CloudSyncIo）→ 引擎主循环。
 * 另含编辑保存后的防抖自动同步（默认开，auto_sync 关闭时只响应手动触发）与跨触发的串行队列。
 * 未登录 / 断网的失败一律静默：云同步不得阻塞本地任何路径（ADR-042）。
 */

import { backend, isDesktop } from '../backend'
import { cloudSyncDone, cloudSyncFailed, cloudSyncIdle, cloudSyncStarted } from '../cloudStatus'
import { isSilentSyncError, normalizeLedger, runCloudSync, type CloudLedger, type CloudSyncIo, type CloudSummary } from './cloud.ts'
import { scheduleWebdavAutoSync } from './webdavIo.ts'

/** 编辑保存后延迟触发自动同步的防抖窗口 */
const DEBOUNCE_MS = 10_000

function cloudSyncIo(root: string): CloudSyncIo {
  return {
    listNotes: () => backend.listNotesAll(root),
    readNote: p => backend.readNote(root, p).catch(() => null),
    saveNote: (p, c, h) => backend.saveNote(root, p, c, h ?? ''),
    trashPath: p => backend.trashPath(root, p),
    ledgerGet: async () => normalizeLedger(await backend.cloudLedgerGet(root)),
    ledgerSet: (l: CloudLedger) => backend.cloudLedgerSet(root, l),
    state: () => backend.cloudSyncState(root),
    pull: cursor => backend.cloudSyncPull(root, cursor),
    push: (revisions, idempotencyKey) => backend.cloudSyncPush(root, revisions, idempotencyKey),
    blobPut: (blobId, content) => backend.cloudBlobPut(root, blobId, content),
    blobGet: blobId => backend.cloudBlobGet(root, blobId),
    listFiles: () => backend.cloudListFiles(root),
    fileHash: path => backend.cloudFileHash(root, path),
    blobPutFile: (path, blobId) => backend.cloudBlobPutFile(root, path, blobId),
    blobGetToFile: (blobId, path) => backend.cloudBlobGetToFile(root, blobId, path),
    now: () => Math.floor(Date.now() / 1000),
  }
}

let queue: Promise<unknown> = Promise.resolve()
let debounceTimer = 0

/** 编辑保存后调用：防抖后自动同步一次（重复保存只保留最后一次）。未登录/断网静默（F3）；其余失败 console.warn 可见（S14 口径）。
 * 同时挂 WebDAV 自动同步（T-121 ①：与官方云同一落盘触发面、同一 10s 防抖；开关与配置检查在 webdavIo 内部自理） */
export function scheduleCloudAutoSync(root: string): void {
  if (!isDesktop) return
  scheduleWebdavAutoSync(root)
  window.clearTimeout(debounceTimer)
  debounceTimer = window.setTimeout(() => {
    debounceTimer = 0
    // 自动路径不产生 unhandled rejection；非静默错误（配置/服务端异常）至少留下一行可见日志
    runCloudSyncNow(root).catch(e => console.warn('[nova] 自动云同步失败（不影响本地编辑）', e))
  }, DEBOUNCE_MS)
}

/** 立即同步一次（手动按钮/开关开启后）。串行执行；非静默错误返回给调用方（UI 展示） */
export function runCloudSyncNow(root: string): Promise<CloudSummary | null> {
  const run = queue.then(async () => {
    if (!isDesktop) return null
    const io = cloudSyncIo(root)
    const ledger = normalizeLedger(await io.ledgerGet())
    if (!ledger.enabled) {
      cloudSyncIdle() // B12：停用后状态栏角标撤下
      return null
    }
    cloudSyncStarted()
    try {
      const s = await runCloudSync(io)
      // 冲突保留双副本待处理：正常完成但带冲突数，角标警点提示（点击进设置冲突区）
      cloudSyncDone(Math.floor(Date.now() / 1000), s.conflicts.length)
      return s
    } catch (e) {
      // 未登录 / 会话过期（NEED_RELOGIN）/ 断网：静默放弃，不弹错不打断；其余错误上抛由 UI 呈现
      if (isSilentSyncError(e)) {
        cloudSyncIdle()
        return null
      }
      cloudSyncFailed()
      throw e
    }
  })
  queue = run.catch(() => undefined)
  return run as Promise<CloudSummary | null>
}
