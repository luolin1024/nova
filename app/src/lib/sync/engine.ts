/**
 * WebDAV 同步引擎（ADR-050 口径的宿主侧执行）：本地快照（含 t0 内容哈希）→ 受控桥 PROPFIND 远端快照
 * → planner 出计划 → 逐条执行并记账。冲突保双副本、删除走墓碑与 .trash、首同步零删除。
 * 本地扫描先于远端遍历：每个候选文件扫描时即取内容哈希（t0 基准），download 动作携带该基线；
 * 应用时刻只做一次磁盘重读与之比对（TOCTOU 检查点）——引擎不为基线做任何事后重读（reviewer 修复②）。
 * 本模块不 import backend（保持 node 单测可加载）；生产适配器见 `prodIo.ts` 的 webdavSync。
 */

import { applyDownload, plan, scanHash, type DownloadIo, type Journal, type LocalEntry, type RemoteEntry, type ScannedRead } from './planner.ts'
import type { DavEntry, WebdavOp, WebdavResult } from '../backend'

/** 远端镜像根目录：`NovaVault/` 内镜像库结构 */
export const REMOTE_ROOT = 'NovaVault'

export interface SyncSummary {
  uploaded: number
  downloaded: number
  deletedRemote: number
  deletedLocal: number
  conflicts: { path: string; conflictPath: string; title: string }[]
  errors: string[]
}

const dirnameOf = (path: string) => {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}
export const titleOf = (path: string) => path.split('/').pop()!.replace(/\.md$/i, '')
const byteLength = (text: string) => new TextEncoder().encode(text).length

/** 注入口：单测传替身（含读取计数防回归）；生产由 backend 适配（`prodIo.ts`） */
export interface SyncIo {
  listNotes(): Promise<{ path: string; mtime: number; size: number }[]>
  readNote(path: string): Promise<ScannedRead | null>
  saveNote(path: string, content: string, expectedHash: string | null): Promise<{ conflict: boolean }>
  trashPath(path: string): Promise<void>
  davExec(op: WebdavOp): Promise<WebdavResult>
  dataGet(): Promise<unknown>
  dataSet(journal: Journal): Promise<void>
}

/** 引擎主循环：前置检查（配置/密码）由调用方完成后进入。单项失败记入 summary.errors 不中断 */
export async function runSync(
  i: SyncIo,
  { onProgress }: { onProgress?(p: { done: number; total: number; message?: string }): void },
): Promise<SyncSummary> {
  // Dav 调用统一走这里：快照/动作/账本一律库内相对路径，`NovaVault/` 前缀只在桥调用处拼接
  const dav = async (
    op: 'propfind' | 'get' | 'put' | 'delete' | 'mkcol',
    rel: string,
    text?: string,
  ): Promise<WebdavResult> => {
    const path = rel ? `${REMOTE_ROOT}/${rel}` : REMOTE_ROOT
    if (op === 'put') return i.davExec({ op: 'put', path, text: text ?? '' })
    if (op === 'get') return i.davExec({ op: 'get', path })
    if (op === 'delete') return i.davExec({ op: 'delete', path })
    if (op === 'mkcol') return i.davExec({ op: 'mkcol', path })
    return i.davExec({ op: 'propfind', path })
  }

  // ---- t0 本地扫描：清单 + 每个文件的内容哈希（先于远端遍历，窗口内的编辑不进基线）----
  // 读不出内容的文件保留占位（hash ''）：不会被误删，真要下载它时按冲突处理。
  // B2：scanHash 先比 mtime/size 快筛——清单→读取的亚秒间隙里被改过的文件，哈希不进基线
  const metas = await i.listNotes()
  const local: Record<string, LocalEntry> = {}
  for (const m of metas) {
    const disk = await i.readNote(m.path)
    local[m.path] = { mtime: m.mtime, size: m.size, hash: scanHash(m, disk) }
  }

  // 远端快照（受控桥 PROPFIND 递归）
  const remote = await snapshotRemote(i)

  // 账本：上次同步的两端状态 + 删除墓碑
  const raw = (await i.dataGet()) as Partial<Journal> | null
  const journal: Journal = {
    entries: (raw?.entries as Journal['entries']) ?? {},
    tombstones: (raw?.tombstones as Journal['tombstones']) ?? {},
  }
  const first = Object.keys(journal.entries).length === 0 && Object.keys(journal.tombstones).length === 0
  const now = Math.floor(Date.now() / 1000)
  const actions = plan(local, remote, journal, now)
  if (first && actions.length > 0) {
    await dav('mkcol', '')
  }

  const summary: SyncSummary = { uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflicts: [], errors: [] }
  const needLocalRestat = new Set<string>()
  const createdDirs = new Set<string>()
  const ensureDirs = async (dir: string): Promise<void> => {
    if (!dir || createdDirs.has(dir)) return
    const segs = dir.split('/')
    for (let k = 0; k < segs.length; k++) {
      const partial = segs.slice(0, k + 1).join('/')
      if (!createdDirs.has(partial)) {
        await dav('mkcol', partial)
        createdDirs.add(partial)
      }
    }
  }
  /** PUT 之后服务器 mtime/etag 不齐时，对单文件补一次 PROPFIND */
  const statAfter = async (path: string, fallback: RemoteEntry): Promise<RemoteEntry> => {
    try {
      const r = await dav('propfind', dirnameOf(path))
      if (r.kind === 'entries') {
        const found = (r.entries as DavEntry[]).find(e => !e.is_dir && e.name === path.split('/').pop())
        if (found) return { mtime: found.mtime, size: found.size, etag: found.etag ?? '' }
      }
    } catch {
      // 补查失败不影响本次同步：留 PUT 响应值，最坏下次误判一次变更
    }
    return fallback
  }
  const dlIo: DownloadIo = { readNote: i.readNote, saveNote: i.saveNote, ensureDirs }

  for (let idx = 0; idx < actions.length; idx++) {
    const a = actions[idx]
    const title = titleOf(a.path)
    onProgress?.({ done: idx, total: actions.length, message: `同步《${title}》` })
    try {
      if (a.op === 'upload') {
        const cur = await i.readNote(a.path)
        if (!cur) throw new Error('本地文件已被删除，无法上传')
        const text = cur.content
        await ensureDirs(dirnameOf(a.path))
        const r = await dav('put', a.path, text)
        if (r.kind !== 'put') throw new Error('PUT 返回异常')
        const fallback: RemoteEntry = { mtime: r.mtime, size: byteLength(text), etag: r.etag ?? '' }
        journal.entries[a.path] = { local: { ...local[a.path] }, remote: r.etag ? fallback : await statAfter(a.path, fallback) }
        summary.uploaded++
      } else if (a.op === 'download') {
        const r = await dav('get', a.path)
        if (r.kind !== 'text') throw new Error('GET 返回异常')
        const remoteEntry: RemoteEntry = { mtime: r.mtime, size: byteLength(r.text), etag: r.etag ?? '' }
        const outcome = await applyDownload(dlIo, a, { text: r.text, mtime: r.mtime, etag: r.etag }, now)
        if (outcome.kind === 'conflict') {
          // 计划→应用窗口内本地被改过（t0 基线 ≠ 磁盘现状）：远端版本落冲突副本，本地原文件保持不动
          journal.entries[outcome.conflictPath] = { local: { mtime: 0, size: 0, hash: '' }, remote: remoteEntry }
          needLocalRestat.add(outcome.conflictPath)
          summary.conflicts.push({ path: a.path, conflictPath: outcome.conflictPath, title })
          onProgress?.({ done: idx + 1, total: actions.length, message: `《${title}》在本机与网盘上都被修改，已保留两个副本` })
          continue
        }
        journal.entries[a.path] = { local: { mtime: 0, size: 0, hash: '' }, remote: remoteEntry }
        needLocalRestat.add(a.path)
        summary.downloaded++
      } else if (a.op === 'deleteRemote') {
        await dav('delete', a.path)
        delete journal.entries[a.path]
        journal.tombstones[a.path] = now
        summary.deletedRemote++
      } else if (a.op === 'deleteLocal') {
        await i.trashPath(a.path)
        delete journal.entries[a.path]
        journal.tombstones[a.path] = now
        summary.deletedLocal++
      } else {
        // 冲突（ADR-050）：远端版本落成本地冲突副本，原路径保本地版再上传，两端各留两份
        const remoteText = await dav('get', a.path)
        if (remoteText.kind !== 'text') throw new Error('GET 返回异常')
        const cur = await i.readNote(a.path)
        if (!cur) throw new Error('本地文件已被删除，无法处理冲突')
        const localText = cur.content
        await ensureDirs(dirnameOf(a.conflictPath))
        await i.saveNote(a.conflictPath, remoteText.text, null)
        await ensureDirs(dirnameOf(a.path))
        const put = await dav('put', a.path, localText)
        if (put.kind !== 'put') throw new Error('PUT 返回异常')
        const remoteStat = await statAfter(a.path, { mtime: put.mtime, size: byteLength(localText), etag: put.etag ?? '' })
        const copyStat = await statAfter(a.conflictPath, { mtime: 0, size: byteLength(remoteText.text), etag: '' })
        journal.entries[a.path] = { local: { ...local[a.path] }, remote: remoteStat }
        journal.entries[a.conflictPath] = { local: { mtime: 0, size: 0, hash: '' }, remote: copyStat }
        needLocalRestat.add(a.conflictPath)
        summary.conflicts.push({ path: a.path, conflictPath: a.conflictPath, title })
      }
    } catch (e) {
      summary.errors.push(`《${title}》：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  onProgress?.({ done: actions.length, total: actions.length, message: '记账中' })

  // 下载/冲突副本落盘后的本地 mtime 从盘上取回，避免下次误判「本地改过」（listNotes 重扫，不是第三次内容读）
  if (needLocalRestat.size > 0) {
    const fresh = await i.listNotes()
    for (const m of fresh) {
      const entry = journal.entries[m.path]
      if (entry && entry.local.mtime === 0) journal.entries[m.path] = { ...entry, local: { mtime: m.mtime, size: m.size, hash: '' } }
    }
  }
  await i.dataSet(journal)
  return summary
}

/** 拉取远端快照：从根目录递归 PROPFIND（键 = 库内相对路径） */
async function snapshotRemote(i: SyncIo): Promise<Record<string, RemoteEntry>> {
  const out: Record<string, RemoteEntry> = {}
  const walk = async (dir: string): Promise<void> => {
    const r = await i.davExec({ op: 'propfind', path: dir ? `${REMOTE_ROOT}/${dir}` : REMOTE_ROOT })
    if (r.kind !== 'entries') return
    for (const e of r.entries as DavEntry[]) {
      const child = dir ? `${dir}/${e.name}` : e.name
      if (e.is_dir) {
        await walk(child)
      } else {
        out[child] = { mtime: e.mtime, size: e.size, etag: e.etag ?? '' }
      }
    }
  }
  await walk('')
  return out
}
