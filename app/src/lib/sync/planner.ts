/**
 * WebDAV 同步计划器（ADR-050：文件级整库双向、冲突保留双副本、禁静默覆盖、墓碑防复活）。
 * 纯函数：两侧快照 + 上次同步账本 → 动作计划。引擎（engine.ts）负责执行与记账。
 * 本地快照的 `hash` 是扫描时刻（t0）的内容哈希：download 动作把它作为基线随身携带，
 * 应用时刻只做一次磁盘重读与之比对（TOCTOU 检查点，reviewer 修复②）——引擎不做任何基线重读。
 */

/** 本地文件快照项（mtime 秒；hash = t0 内容哈希，读取失败时为 ''） */
export interface LocalEntry {
  mtime: number
  size: number
  hash: string
}

/** 同步扫描里的一次文件读取（B2）：mtime/size 是读取时刻的 stat，与清单 stat 核对 */
export interface ScannedRead {
  content: string
  hash: string
  mtime: number
  size: number
}

/**
 * B2 扫描间隙快筛：清单 stat 与读取 stat 一致才采信读到的哈希作 t0 基线。
 * 读取不改 mtime——两者不符 = 「先 list 后读」的间隙里文件被写过，这个哈希吸收了
 * 窗口内的编辑，拿去当基线会在应用时刻静默覆盖该编辑 → 返回空串，按「扫描失败」
 * 同语义处理（download 动作落冲突副本，绝不覆盖）。读取失败（null）同样返回空串。
 */
export function scanHash(listed: { mtime: number; size: number }, read: ScannedRead | null): string {
  return read && read.mtime === listed.mtime && read.size === listed.size ? read.hash : ''
}

/** 远端文件快照项 */
export interface RemoteEntry {
  mtime: number
  size: number
  etag: string
}

/** 上次同步时记录的两端状态 */
export interface SyncedEntry {
  local: LocalEntry
  remote: RemoteEntry
}

/** 同步账本：已同步条目 + 删除墓碑（path → 删除时刻，秒） */
export interface Journal {
  entries: Record<string, SyncedEntry>
  tombstones: Record<string, number>
}

export const EMPTY_JOURNAL: Journal = { entries: {}, tombstones: {} }

export type Action =
  /** 本地 → 远端 */
  | { op: 'upload'; path: string }
  /** 远端 → 本地；携带 t0 本地快照基线（hash 未定义 = 计划时本地没有此文件） */
  | { op: 'download'; path: string; localSnapshotHash: string | undefined; localSnapshotExists: boolean }
  /** 本地已删，传播删除到远端（引擎记墓碑） */
  | { op: 'deleteRemote'; path: string }
  /** 远端已删，本地移入 .trash（引擎记墓碑） */
  | { op: 'deleteLocal'; path: string }
  /** 双端都改过：本地保原名，远端版本落成本地冲突副本，之后两端各留一份（ADR-050 双副本） */
  | { op: 'conflict'; path: string; conflictPath: string }

/** 冲突副本命名：`<名>.conflict-<时间戳>.md`（PRD/ADR-050） */
export function conflictName(path: string, now: number): string {
  const d = new Date(now * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const dot = path.lastIndexOf('.')
  const stem = dot > 0 ? path.slice(0, dot) : path
  const ext = dot > 0 ? path.slice(dot) : ''
  return `${stem}.conflict-${stamp}${ext}`
}

const sameLocal = (a: LocalEntry, b: LocalEntry) => a.mtime === b.mtime && a.size === b.size
const sameRemote = (a: RemoteEntry, b: RemoteEntry) =>
  (a.etag !== '' && b.etag !== '' ? a.etag === b.etag : a.mtime === b.mtime && a.size === b.size)

/** 下载应用的注入口（单测用替身；生产接 backend/受控桥） */
export interface DownloadIo {
  /** 应用时刻的磁盘现状；null = 文件已不存在（TOCTOU 检查点：每次应用只读这一次） */
  readNote(path: string): Promise<{ content: string; hash: string } | null>
  saveNote(path: string, content: string, expectedHash: string | null): Promise<{ conflict: boolean }>
  ensureDirs(dir: string): Promise<void>
}

export type DownloadOutcome = { kind: 'applied' } | { kind: 'conflict'; conflictPath: string }

const dirnameOf = (path: string) => {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

/**
 * 应用一条 download 动作（ADR-050：禁静默覆盖）。远端内容（GET 结果）由引擎代入。
 * 冲突判据 = 「应用时刻磁盘哈希」对「动作携带的 t0 快照哈希」：
 * 两者不符（或基线缺失但磁盘有文件）即计划→应用窗口内本地被改过
 * → 远端版本只落 `.conflict-<时间戳>` 副本，本地原文件不动。
 */
export async function applyDownload(
  io: DownloadIo,
  action: { path: string; localSnapshotHash: string | undefined; localSnapshotExists: boolean },
  remote: { text: string; mtime: number; etag: string | null },
  now: number,
): Promise<DownloadOutcome> {
  const disk = await io.readNote(action.path)
  const baselineKnown = action.localSnapshotExists && !!action.localSnapshotHash
  if (disk && (!baselineKnown || disk.hash !== action.localSnapshotHash)) {
    const conflictPath = conflictName(action.path, now)
    await io.ensureDirs(dirnameOf(conflictPath))
    await io.saveNote(conflictPath, remote.text, null)
    return { kind: 'conflict', conflictPath }
  }
  // 未被改过（或磁盘已删）：正常应用；带磁盘当前哈希保存，防最后一瞬的外部写入
  await io.saveNote(action.path, remote.text, disk ? disk.hash : null)
  return { kind: 'applied' }
}

/** download 动作的 t0 基线字段（l 缺席 = 计划时本地没有） */
const downloadOf = (path: string, l: LocalEntry | undefined): Action => ({
  op: 'download',
  path,
  localSnapshotHash: l?.hash,
  localSnapshotExists: !!l,
})

/**
 * 两侧快照 → 动作计划。
 * 账本为空且无墓碑 = 首次全量：只上传/下载/冲突，本地与远端零删除（安全首同步）。
 */
export function plan(
  local: Record<string, LocalEntry>,
  remote: Record<string, RemoteEntry>,
  journal: Journal,
  now: number,
): Action[] {
  const first = Object.keys(journal.entries).length === 0 && Object.keys(journal.tombstones).length === 0
  const paths = [...new Set([...Object.keys(local), ...Object.keys(remote)])]
  const actions: Action[] = []
  for (const path of paths) {
    const l = local[path]
    const r = remote[path]
    const s = journal.entries[path]
    const t = journal.tombstones[path]
    if (l && r) {
      if (!s) {
        // 从没同步过（新文件 / 墓碑后重建）：两端都有 → 冲突保双副本
        actions.push({ op: 'conflict', path, conflictPath: conflictName(path, now) })
      } else {
        const localChanged = !sameLocal(l, s.local)
        const remoteChanged = !sameRemote(r, s.remote)
        if (localChanged && remoteChanged) actions.push({ op: 'conflict', path, conflictPath: conflictName(path, now) })
        else if (localChanged) actions.push({ op: 'upload', path })
        else if (remoteChanged) actions.push(downloadOf(path, l))
      }
    } else if (l && !r) {
      if (first) {
        // 安全首同步：远端没有的本地文件照常上传，不做任何删除
        actions.push({ op: 'upload', path })
      } else if (!s) {
        // 墓碑之后本地又重建（比墓碑新）→ 视作新文件上传
        if (t === undefined || l.mtime > t) actions.push({ op: 'upload', path })
      } else if (t === undefined) {
        // 同步过、远端没了：是远端删除 → 本地移入 .trash（引擎记墓碑）
        actions.push({ op: 'deleteLocal', path })
      } else if (l.mtime > t) {
        actions.push({ op: 'upload', path })
      }
    } else if (!l && r) {
      if (first) {
        actions.push(downloadOf(path, undefined))
      } else if (!s) {
        // 远端在墓碑之后被重新创建 → 下载；墓碑之后的旧文件复活 → 不恢复（防复活）
        if (t === undefined || r.mtime > t) actions.push(downloadOf(path, undefined))
      } else if (t === undefined) {
        // 同步过、本地没了：是本地删除 → 传播删除到远端（引擎记墓碑）
        actions.push({ op: 'deleteRemote', path })
      } else if (r.mtime > t) {
        actions.push(downloadOf(path, undefined))
      }
    }
    // 两端都没有：无事可做
  }
  return actions
}
