/**
 * 官方云同步引擎（W3c / ADR-050 / 16 号 §6，对齐 server/src/routes/sync.rs 的实际字段）：
 * 文件级整库双向、冲突双副本禁静默覆盖、游标翻页、CAS 409 双副本。
 * 纯模块：不 import backend（node --test 直跑）；生产适配见 cloudIo.ts。
 * 账本（per-vault）落在 `<root>/.nova/cloud-sync.json`：游标 cursor、各 path 的 last synced revision、
 * 墓碑与冲突列表。内容哈希 = blake3（notes.rs 的 hash，与 content_hash/blob_id 同值）。
 * 复用 W1 的 TOCTOU 检查点：download 动作携带 t0 快照基线，应用时刻只做一次磁盘重读比对（planner.applyDownload）。
 */

import { applyDownload, conflictName, scanHash, type DownloadIo, type LocalEntry, type ScannedRead } from './planner.ts'
import { classifyAccountError } from '../account.ts'

// ---------- 线类型（与 server sync.rs 的 JSON 字段一一对应） ----------

export interface CloudPushRevision {
  path: string
  op: 'put' | 'delete'
  /** 客户端所见 revision（新文档 0）；服务端 CAS 基准 */
  base_revision: number
  content_hash: string
  size_bytes: number
  blob_id: string
}

export interface CloudPushResultItem {
  path: string
  op: string
  status: 'accepted' | 'conflict'
  revision?: number
  current_revision?: number
}

export interface CloudPushResponse {
  status: number
  results: CloudPushResultItem[]
}

export interface CloudEvent {
  seq: number
  device_id: string
  path: string
  op: 'put' | 'delete'
  revision: number
  content_hash: string
  size_bytes: number
  blob_id: string
  created_at: string
}

export interface CloudPullResponse {
  cursor: string
  more: boolean
  events: CloudEvent[]
}

export interface CloudStateDoc {
  path: string
  revision: number
  content_hash: string
  size_bytes: number
  blob_id: string
  tombstone: boolean
}

export interface CloudStateResponse {
  cursor: string
  documents: CloudStateDoc[]
}

// ---------- 账本 ----------

/** 单条已同步记录：服务端 revision + 同步时刻本地内容哈希（判断「本地是否又改过」的基线） */
export interface LedgerEntry {
  revision: number
  hash: string
}

export interface CloudConflict {
  path: string
  /** md 冲突：本地冲突副本路径。非 md LWW 冲突无副本 = 空串 */
  conflict_path: string
  at: number
  /** 非 md LWW（T-121）：原版本（被云端覆盖前的本地内容）blob id；缺席 = 无可恢复版（恢复钮隐藏） */
  previous_blob_id?: string
}

export interface CloudLedger {
  /** 云同步开关（启用/暂停） */
  enabled: boolean
  /** 编辑保存后防抖自动同步（默认开，可关） */
  auto_sync: boolean
  /** 拉取游标 `c{epoch}:{seq}`；null = 尚未同步（首同步走 state 对账） */
  cursor: string | null
  /** 上次同步完成时刻（秒） */
  last_sync_at: number | null
  entries: Record<string, LedgerEntry>
  /** path → 本地删除传播时刻（秒）；防复活 */
  tombstones: Record<string, number>
  /** 冲突记录（按 path 折叠取最新，上限 CONFLICT_CAP 条） */
  conflicts: CloudConflict[]
}

export const CONFLICT_CAP = 50

export function emptyLedger(): CloudLedger {
  return { enabled: false, auto_sync: true, cursor: null, last_sync_at: null, entries: {}, tombstones: {}, conflicts: [] }
}

/** 任意落盘内容 → 完整账本（缺字段补默认；类型不对的丢弃），写入方无须逐字段校验 */
export function normalizeLedger(raw: unknown): CloudLedger {
  const r = (raw ?? {}) as Partial<CloudLedger>
  const out = emptyLedger()
  out.enabled = r.enabled === true
  out.auto_sync = r.auto_sync !== false
  out.cursor = typeof r.cursor === 'string' && r.cursor ? r.cursor : null
  out.last_sync_at = typeof r.last_sync_at === 'number' ? r.last_sync_at : null
  out.entries = entriesOf(r.entries)
  out.tombstones = numbersOf(r.tombstones)
  out.conflicts = foldConflicts(Array.isArray(r.conflicts) ? r.conflicts.filter(isConflict) : [])
  return out
}

/**
 * 设置页补丁写回账本（双设备验证 P2-1）：以**盘上最新账本**为基线做合并，而不是组件态快照——
 * 快照与在途同步的写回竞争时，整对象覆盖会把刚写盘的冲突清单 / 游标 / last_sync_at 抹掉，
 * 冲突清单要等下一次同步才回来。get 失败时退回调用方给的基线；连基线都没有（未开库）返回 null。
 * ponytail: get→set 间仍有一个 IPC 往返的竞争窗口，真原子 CAS 需后端支持。
 */
export async function patchLedgerFresh(
  io: { get(): Promise<unknown>; set(next: CloudLedger): Promise<void> },
  patch: Partial<CloudLedger>,
  fallback: CloudLedger | null,
): Promise<CloudLedger | null> {
  const base = await io.get().then(normalizeLedger).catch(() => fallback)
  if (!base) return null
  const next = { ...base, ...patch }
  await io.set(next)
  return next
}

const entriesOf = (raw: unknown): Record<string, LedgerEntry> => {
  const out: Record<string, LedgerEntry> = {}
  for (const [path, e] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const e2 = e as Partial<LedgerEntry>
    if (typeof e2?.revision === 'number' && typeof e2?.hash === 'string') out[path] = { revision: e2.revision, hash: e2.hash }
  }
  return out
}

const numbersOf = (raw: unknown): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const [path, t] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    if (typeof t === 'number') out[path] = t
  }
  return out
}

const isConflict = (c: unknown): c is CloudConflict => {
  const c2 = c as Partial<CloudConflict>
  return typeof c2?.path === 'string' && typeof c2?.conflict_path === 'string' && typeof c2?.at === 'number'
}

/** 游标推进：只接受非空字符串（服务端 410 过期时由引擎转 state 对账重置） */
export function advanceCursor(ledger: CloudLedger, cursor: string): CloudLedger {
  return cursor ? { ...ledger, cursor } : ledger
}

/**
 * 冲突折叠：同 path 只留最新一条，超上限丢最旧（账本不无限膨胀）。
 * 输入不要求有序：按 at 降序排后再折叠、截断。
 */
export function foldConflicts(list: CloudConflict[]): CloudConflict[] {
  const byPath = new Map<string, CloudConflict>()
  for (const c of [...list].sort((a, b) => b.at - a.at)) {
    if (!byPath.has(c.path)) byPath.set(c.path, c)
  }
  return [...byPath.values()].sort((a, b) => b.at - a.at).slice(0, CONFLICT_CAP)
}

// ---------- 同步范围：全文件（笔记与附件），点段与 SKIP_DIRS 同款目录不参与 ----------

/** 目录名排除集（T-121，与 index.rs SKIP_DIRS 同语义）：任意深度的路径段命中即整目录排除；测试锁定 */
export const SYNC_SKIP_DIRS: Record<string, true> = {
  '.git': true,
  node_modules: true,
  '.obsidian': true,
  '.trash': true,
  '.nova': true,
  '.venv': true,
  target: true,
}

export function isSyncable(path: string): boolean {
  return path.split('/').every(seg => seg.length > 0 && !seg.startsWith('.') && !SYNC_SKIP_DIRS[seg])
}

/** 单文件上限（客户端预检，契约 §4 遗留6；与服务端 sync_blob_max_bytes 默认一致，分片上传上线前 >100MiB 不同步） */
export const SYNC_BLOB_MAX_BYTES = 104_857_600

const isMdPath = (path: string) => /\.md$/i.test(path)

/**
 * 事件折叠（pull 翻页后调用）：同 path 取 seq 最大的一条；跳过本机已确认的回声
 * （event.revision ≤ 账本 revision = 自己 push 的回执或已应用过的）与非 .md 路径。
 */
export function foldEvents(events: CloudEvent[], entries: Record<string, LedgerEntry>): Map<string, CloudEvent> {
  const out = new Map<string, CloudEvent>()
  for (const e of events) {
    if (!isSyncable(e.path)) continue
    if (e.revision <= (entries[e.path]?.revision ?? 0)) continue
    out.set(e.path, e)
  }
  return out
}

// ---------- 决策：快照 + 账本 → 动作计划 ----------

export type CloudAction =
  /** 本地 → 云端（put，CAS 基准 base_revision） */
  | { op: 'upload'; path: string; base_revision: number }
  /** 本地已删 → 传播删除到云端（引擎记墓碑） */
  | { op: 'deleteRemote'; path: string; base_revision: number }
  /** 云端已删且本地未改 → 移入 .trash（引擎记墓碑） */
  | { op: 'deleteLocal'; path: string }
  /** 云端版本 → 本地；携带 t0 基线（applyDownload 的 TOCTOU 检查点用；hash 缺席 = 计划时本地没有） */
  | { op: 'download'; path: string; revision: number; blob_id: string; localSnapshotHash: string | undefined; localSnapshotExists: boolean }
  /** 双端内容一致：只记账，零 IO */
  | { op: 'record'; path: string; revision: number; hash: string }
  /** 双端都改过：先按 base_revision 推（预期 409），409 后本地落冲突副本 + 服务端版本覆盖原路径 */
  | { op: 'conflictUpload'; path: string; base_revision: number; remote: { revision: number; blob_id: string } }
  /** 远端删除 vs 本地修改：本地是唯一可恢复内容，直接以远端当前 revision 为基准回传（记冲突） */
  | { op: 'republish'; path: string; base_revision: number }
  /** 云端删除事件但本地已无此文件：只清账本记墓碑，零 IO */
  | { op: 'cleanupDelete'; path: string }

/**
 * 首同步 / 游标过期后的全量对账（/v1/sync/state → 动作计划）。
 * 矩阵（本地 t0 快照 l、服务端清单 r）：
 * - r 墓碑 → 跳过（不复活；本地改动有意让位：删除是显式动作，恢复应重新创建文件）
 * - 双方有：哈希同 → record；哈希异 → conflictUpload（push CAS 失败即双副本）
 * - 本地有远端无：本地墓碑比文件新 → 跳过；否则 upload（base 0。无删除证据绝不删本地——禁静默蒸发）
 * - 远端有本地无：账本有记录（本机删过而游标失效）→ deleteRemote；否则 download
 */
export function reconcileState(
  local: Record<string, LocalEntry>,
  docs: CloudStateDoc[],
  ledger: CloudLedger,
  /** 本轮扫描排除面（>100MiB 预检拒绝）：不为其出任何动作（下次同步再评估） */
  blocked = new Set<string>(),
): CloudAction[] {
  const remote: Record<string, CloudStateDoc> = {}
  for (const d of docs) if (isSyncable(d.path)) remote[d.path] = d
  const actions: CloudAction[] = []
  for (const path of [...new Set([...Object.keys(local), ...Object.keys(remote)])]) {
    if (blocked.has(path)) continue
    const l = local[path]
    const r = remote[path]
    const s = ledger.entries[path]
    const t = ledger.tombstones[path]
    if (r?.tombstone) continue
    if (l && r) {
      if (l.hash && l.hash === r.content_hash) actions.push({ op: 'record', path, revision: r.revision, hash: l.hash })
      else actions.push({ op: 'conflictUpload', path, base_revision: s?.revision ?? 0, remote: { revision: r.revision, blob_id: r.blob_id } })
    } else if (l) {
      if (t !== undefined) {
        if (l.mtime > t) actions.push({ op: 'upload', path, base_revision: 0 })
      } else {
        actions.push({ op: 'upload', path, base_revision: 0 })
      }
    } else if (r) {
      if (s && t === undefined) actions.push({ op: 'deleteRemote', path, base_revision: s.revision })
      else actions.push({ op: 'download', path, revision: r.revision, blob_id: r.blob_id, localSnapshotHash: undefined, localSnapshotExists: false })
    }
  }
  return actions
}

/**
 * 常规同步的事件侧矩阵（一页 pull 事件折叠 → 动作）。l = t0 本地快照，base = 账本哈希：
 * - l 存在且未改：put → download（TOCTOU 基线）；delete → deleteLocal
 * - l 存在且已改：put → conflictUpload；delete → republish（远端删除版本不可取回，本地回传）
 * - l 不存在：put → download；delete → cleanupDelete
 */
export function planEvents(
  changed: Map<string, CloudEvent>,
  local: Record<string, LocalEntry>,
  ledger: CloudLedger,
  /** 本轮扫描排除面（>100MiB 预检拒绝）：不为其出任何动作 */
  blocked = new Set<string>(),
): CloudAction[] {
  const actions: CloudAction[] = []
  for (const [path, e] of changed) {
    if (blocked.has(path)) continue
    const l = local[path]
    const s = ledger.entries[path]
    if (l) {
      const unchanged = !!s && !!l.hash && l.hash === s.hash
      if (e.op === 'delete') {
        if (unchanged) actions.push({ op: 'deleteLocal', path })
        else if (l.hash && s) actions.push({ op: 'republish', path, base_revision: e.revision })
        // t0 哈希空 = 扫描读取失败：不删除也不覆盖，留给下次（数据安全优先）
      } else if (unchanged) {
        actions.push({ op: 'download', path, revision: e.revision, blob_id: e.blob_id, localSnapshotHash: l.hash, localSnapshotExists: true })
      } else {
        actions.push({ op: 'conflictUpload', path, base_revision: s?.revision ?? 0, remote: { revision: e.revision, blob_id: e.blob_id } })
      }
    } else {
      actions.push(
        e.op === 'delete'
          ? { op: 'cleanupDelete', path }
          : { op: 'download', path, revision: e.revision, blob_id: e.blob_id, localSnapshotHash: undefined, localSnapshotExists: false },
      )
    }
  }
  return actions
}

/**
 * 本地差量（页拉净或全量对账之后补一次）：新文件 → upload(0)；账本有本地无 → deleteRemote；
 * 墓碑后重建 → upload(0)；改过且云端无事件 → upload(base=账本 revision)。
 * `skip` = 事件侧已计划过的路径（本同步内不重复出动作）。
 */
export function planLocalDiff(local: Record<string, LocalEntry>, ledger: CloudLedger, skip = new Set<string>(), blocked = new Set<string>()): CloudAction[] {
  const actions: CloudAction[] = []
  for (const [path, l] of Object.entries(local)) {
    if (skip.has(path) || blocked.has(path)) continue
    const s = ledger.entries[path]
    const t = ledger.tombstones[path]
    if (s) {
      if (t === undefined) {
        if (!l.hash || l.hash !== s.hash) actions.push({ op: 'upload', path, base_revision: s.revision })
      } else if (l.mtime > t) {
        actions.push({ op: 'upload', path, base_revision: 0 })
      }
    } else if (t === undefined || l.mtime > t) {
      actions.push({ op: 'upload', path, base_revision: 0 })
    }
  }
  // 账本里有、本地没有：本地删过但上次同步没传播成 → 补发删除（blocked = 磁盘上还在、仅超限，不删）
  for (const [path, s] of Object.entries(ledger.entries)) {
    if (!local[path] && !skip.has(path) && !blocked.has(path) && ledger.tombstones[path] === undefined) {
      actions.push({ op: 'deleteRemote', path, base_revision: s.revision })
    }
  }
  return actions
}

/** 常规同步计划 = 事件侧 + 本地差量（引擎分开调用以支持游标页级推进；测试与外部组合用） */
export function planPull(
  changed: Map<string, CloudEvent>,
  local: Record<string, LocalEntry>,
  ledger: CloudLedger,
  blocked = new Set<string>(),
): CloudAction[] {
  return [...planEvents(changed, local, ledger, blocked), ...planLocalDiff(local, ledger, new Set(changed.keys()), blocked)]
}

/**
 * push 幂等键：由批次内容派生（③）。响应丢失后重试同一批 → 同一键 → 服务端按
 * Idempotency-Key 重放已受理结果，不重复入账。双哈希（FNV-1a + DJB2）降碰撞，长度远小于 200 字节。
 * ponytail: 32 位×2 散列理论上可碰撞；后果是不同批次撞上同一键后，服务端把新批次当已受理的旧
 * 批次原样重放——这批改动这次不会入账（本地账本却已推进，要到这些文件下次再变更才补推）。
 */
export function batchKey(revisions: CloudPushRevision[]): string {
  const json = JSON.stringify(revisions)
  let h1 = 0x811c9dc5
  let h2 = 0x1505
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = (Math.imul(h2, 33) ^ c) >>> 0
  }
  return `batch-${revisions.length}-${h1.toString(16)}-${h2.toString(16)}`
}

export interface CloudSyncIo {
  listNotes(): Promise<{ path: string; mtime: number; size: number }[]>
  readNote(path: string): Promise<ScannedRead | null>
  saveNote(path: string, content: string, expectedHash: string | null): Promise<{ conflict: boolean }>
  trashPath(path: string): Promise<void>
  ledgerGet(): Promise<CloudLedger>
  ledgerSet(ledger: CloudLedger): Promise<void>
  state(): Promise<CloudStateResponse>
  pull(cursor: string): Promise<CloudPullResponse>
  push(revisions: CloudPushRevision[], idempotencyKey: string): Promise<CloudPushResponse>
  blobPut(blobId: string, content: string): Promise<unknown>
  blobGet(blobId: string): Promise<string>
  /** 非 md 文件清单（磁盘 stat，附件等二进制同步面；.md 走 listNotes 文本路径，引擎在此忽略） */
  listFiles(): Promise<{ path: string; mtime: number; size: number }[]>
  /** 非 md 内容哈希（Rust blake3 直读文件）+ 字节数 */
  fileHash(path: string): Promise<{ hash: string; size: number }>
  /** 非 md 上传：Rust 直读文件字节 PUT（不经 JS 文本 IPC） */
  blobPutFile(path: string, blobId: string): Promise<unknown>
  /** 非 md 下载：字节直落目标文件（LWW 覆盖语义） */
  blobGetToFile(blobId: string, path: string): Promise<void>
  now(): number
}

export interface CloudSummary {
  mode: 'state' | 'pull' | 'skipped'
  uploaded: number
  downloaded: number
  deletedRemote: number
  deletedLocal: number
  conflicts: { path: string; conflict_path: string; title: string }[]
  /** >100MiB 预检拒绝的文件（面板标「暂不支持」） */
  oversized: string[]
  errors: string[]
}

const titleOf = (path: string) => path.split('/').pop()!.replace(/\.md$/i, '')
const byteLength = (text: string) => new TextEncoder().encode(text).length
const chunk = <T,>(list: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

const dlIo = (i: CloudSyncIo): DownloadIo => ({ readNote: i.readNote, saveNote: i.saveNote, ensureDirs: async () => {} })

const isCursorExpired = (e: unknown) => (e as { code?: string })?.code === 'SYNC_CURSOR_EXPIRED'

/** 自动同步静默判据（F3）：未登录 / 会话过期（NEED_RELOGIN）/ 断网一律静默，其余错误上抛给手动入口展示 */
export function isSilentSyncError(e: unknown): boolean {
  const code = classifyAccountError(e).code
  return code === 'NEED_LOGIN' || code === 'NEED_RELOGIN' || code === 'NETWORK'
}

/** 执行期上下文：账本字段 + 汇总 + 冲突登记 */
interface Ctx {
  i: CloudSyncIo
  entries: Record<string, LedgerEntry>
  tombstones: Record<string, number>
  now: number
  summary: CloudSummary
  onConflict(path: string, conflictPath: string): void
  /** 非 md LWW 冲突登记：previousBlobId = 被覆盖前本地内容的 blob id（恢复钮用） */
  onLwwConflict(path: string, previousBlobId: string): void
}

/** 一次整库双向云同步。前置检查（登录态/开关）由调用方完成后进入 */
export async function runCloudSync(i: CloudSyncIo): Promise<CloudSummary> {
  const ledger = normalizeLedger(await i.ledgerGet())
  const now = i.now()
  const summary: CloudSummary = { mode: 'skipped', uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflicts: [], oversized: [], errors: [] }
  if (!ledger.enabled) return summary

  // ---- t0 本地扫描：清单 + 每个文件的内容哈希（先于远端，窗口内的编辑不进基线）----
  // B2：scanHash 先比 mtime/size 快筛——清单→读取的亚秒间隙里被改过的文件，哈希不进基线
  const metas = await i.listNotes()
  const local: Record<string, LocalEntry> = {}
  for (const m of metas) {
    if (!isSyncable(m.path)) continue
    const disk = await i.readNote(m.path)
    local[m.path] = { mtime: m.mtime, size: m.size, hash: scanHash(m, disk) }
  }
  // ---- 非 md（附件等二进制，T-121）：Rust 直读哈希；>100MiB 预检拒绝（不参与同步，面板标注）----
  for (const f of await i.listFiles()) {
    if (!isSyncable(f.path) || isMdPath(f.path)) continue
    if (f.size > SYNC_BLOB_MAX_BYTES) {
      summary.oversized.push(f.path)
      continue
    }
    const h = await i.fileHash(f.path).catch(() => null)
    // 读取/哈希失败：哈希留空 = 本轮不上传不删除（与 md B2 读取失败同口径，下轮重试）
    local[f.path] = { mtime: f.mtime, size: f.size, hash: h && h.size === f.size ? h.hash : '' }
  }
  const blocked = new Set(summary.oversized)

  const ctx: Ctx = {
    i,
    entries: ledger.entries,
    tombstones: ledger.tombstones,
    now,
    summary,
    onConflict: (path, conflictPath) => {
      ledger.conflicts = foldConflicts([{ path, conflict_path: conflictPath, at: now }, ...ledger.conflicts])
      summary.conflicts.push({ path, conflict_path: conflictPath, title: titleOf(path) })
    },
    onLwwConflict: (path, previousBlobId) => {
      ledger.conflicts = foldConflicts([{ path, conflict_path: '', at: now, previous_blob_id: previousBlobId }, ...ledger.conflicts])
      summary.conflicts.push({ path, conflict_path: '', title: titleOf(path) })
    },
  }

  if (ledger.cursor) {
    // ---- 常规同步：逐页拉取（①游标页级推进——本页全部事件成功应用之后才推进并落账；
    // 应用失败/中断即停在最后成功页，重启从那里续拉，已应用项经 revision 检查跳过）----
    summary.mode = 'pull'
    let pullClean = false
    const eventPlanned = new Set<string>()
    try {
      let cursor = ledger.cursor
      for (let page = 0; page < 1000; page++) {
        const p = await i.pull(cursor)
        const events = planEvents(foldEvents(p.events, ledger.entries), local, ledger, blocked)
        for (const a of events) eventPlanned.add(a.path)
        if (!(await applyAll(ctx, events))) break
        cursor = p.cursor
        ledger.cursor = cursor
        await i.ledgerSet(ledger)
        if (!p.more) {
          pullClean = true
          break
        }
      }
    } catch (e) {
      if (!isCursorExpired(e)) throw e
      // 游标过期（410，日志归档）：转全量对账
      await stateReconcile(ctx, local, ledger)
    }
    // 页拉净才补本地差量（页失败时等事件追平再上传，避免带伤推进）
    if (pullClean) await applyAll(ctx, planLocalDiff(local, ledger, eventPlanned, blocked))
  } else {
    // ---- 首同步（无游标）：全量对账 ----
    await stateReconcile(ctx, local, ledger, blocked)
  }

  ledger.last_sync_at = now
  await i.ledgerSet(ledger)
  return summary
}

/** 全量对账（首同步或 410 后）：state 清单 → 动作 → 应用。全部成功才落游标（F1：失败保持原值/null，下轮重跑对账） */
async function stateReconcile(ctx: Ctx, local: Record<string, LocalEntry>, ledger: CloudLedger, blocked = new Set<string>()): Promise<void> {
  const st = await ctx.i.state()
  ctx.summary.mode = 'state'
  if (await applyAll(ctx, reconcileState(local, st.documents, ledger, blocked))) {
    ledger.cursor = st.cursor
    await ctx.i.ledgerSet(ledger)
  }
}

/**
 * 应用一批动作（含动作里收集到的推送批，≤100/批）。返回是否全部成功：
 * 任何单项失败或推送批失败 → false（调用方不得据此推进游标，①）。
 */
async function applyAll(ctx: Ctx, actions: CloudAction[]): Promise<boolean> {
  const { i, entries, tombstones, now, summary } = ctx
  let ok = true
  const pushes: { action: CloudAction; item: CloudPushRevision; content: string; hash: string; file?: string }[] = []
  const dl = dlIo(i)
  for (const a of actions) {
    try {
      if (a.op === 'record') {
        entries[a.path] = { revision: a.revision, hash: a.hash }
      } else if (a.op === 'cleanupDelete') {
        delete entries[a.path]
        tombstones[a.path] = now
      } else if (a.op === 'deleteLocal') {
        await i.trashPath(a.path)
        delete entries[a.path]
        tombstones[a.path] = now
        summary.deletedLocal++
      } else if (a.op === 'download') {
        if (isMdPath(a.path)) {
          const text = await i.blobGet(a.blob_id)
          const outcome = await applyDownload(dl, a, { text, mtime: 0, etag: null }, ctx.now)
          if (outcome.kind === 'conflict') {
            // 计划→应用窗口内本地被改过：远端版本落冲突副本；本地新内容下轮按账本 revision 推上去
            entries[a.path] = { revision: a.revision, hash: '' }
            ctx.onConflict(a.path, outcome.conflictPath)
          } else {
            const fresh = await i.readNote(a.path)
            entries[a.path] = { revision: a.revision, hash: fresh?.hash ?? '' }
            summary.downloaded++
          }
        } else {
          await applyBinaryDownload(ctx, a)
        }
      } else if (a.op === 'upload' || a.op === 'conflictUpload' || a.op === 'republish') {
        if (isMdPath(a.path)) {
          const cur = await i.readNote(a.path)
          if (!cur) throw new Error('本地文件已被删除，无法上传')
          pushes.push({
            action: a,
            item: {
              path: a.path,
              op: 'put',
              base_revision: a.base_revision,
              content_hash: cur.hash,
              size_bytes: byteLength(cur.content),
              blob_id: cur.hash,
            },
            content: cur.content,
            hash: cur.hash,
          })
        } else {
          const h = await i.fileHash(a.path).catch(() => null)
          if (!h) throw new Error('本地文件已被删除，无法上传')
          pushes.push({
            action: a,
            item: { path: a.path, op: 'put', base_revision: a.base_revision, content_hash: h.hash, size_bytes: h.size, blob_id: h.hash },
            content: '',
            hash: h.hash,
            file: a.path,
          })
        }
      } else if (a.op === 'deleteRemote') {
        pushes.push({ action: a, item: { path: a.path, op: 'delete', base_revision: a.base_revision, content_hash: '', size_bytes: 0, blob_id: '' }, content: '', hash: '' })
      }
    } catch (e) {
      summary.errors.push(`《${titleOf(a.path)}》：${e instanceof Error ? e.message : String(e)}`)
      ok = false
    }
  }
  if (!(await flushPushes(ctx, pushes))) ok = false
  return ok
}

/** 推送：blob 先传（服务端孤儿回收 7 天，引用先行）；幂等键派生自批内容（③）；结果逐项记账 */
async function flushPushes(ctx: Ctx, pushes: { action: CloudAction; item: CloudPushRevision; content: string; hash: string; file?: string }[]): Promise<boolean> {
  const { i, entries, tombstones, now, summary } = ctx
  let ok = true
  for (const batch of chunk(pushes, 100)) {
    const key = batchKey(batch.map(b => b.item))
    try {
      for (const b of batch) {
        if (b.item.op !== 'put') continue
        // 非 md 走 Rust 直读文件上传（T-121：二进制不经 JS 文本 IPC）；md 保持文本通道
        if (b.file) await i.blobPutFile(b.file, b.item.blob_id)
        else await i.blobPut(b.item.blob_id, b.content)
      }
      const resp = await i.push(batch.map(b => b.item), key)
      for (let k = 0; k < resp.results.length && k < batch.length; k++) {
        const r = resp.results[k]
        const b = batch[k]
        const a = b.action
        if (r.status === 'accepted') {
          if (b.item.op === 'delete') {
            delete entries[a.path]
            tombstones[a.path] = now
            summary.deletedRemote++
          } else {
            entries[a.path] = { revision: r.revision ?? 0, hash: b.hash }
            summary.uploaded++
          }
          if (a.op === 'republish') {
            // 远端删除 vs 本地修改：本地版本已回传云端（唯一可恢复内容），记冲突提示
            ctx.onConflict(a.path, a.path)
          }
        } else if (r.status === 'conflict') {
          if (!(await resolveConflict(ctx, a, r.current_revision ?? 0))) ok = false
        }
      }
    } catch (e) {
      summary.errors.push(`推送失败：${e instanceof Error ? e.message : String(e)}（未同步的修改下次同步自动重试）`)
      ok = false
    }
  }
  return ok
}

/**
 * CAS 409（ADR-050：禁静默覆盖，②）：本地当前内容完整落 `.conflict-<时间戳>` 副本（真实字节），
 * 服务端版本覆盖下载回原路径并按 current_revision 记账。任何分支不得丢任一侧：
 * 服务端内容不可得（blob 缺失/网络失败）时只保本地真副本并报错重试——不覆盖主文件、不动账本，
 * 绝不以「假冲突副本 + 回传」抹掉远端头版本。
 * S3 契约：写盘必带哈希——原路径带读取时的基线 `cur.hash` 走正常覆盖语义（create_only 在这里必炸，
 * 文件本就存在）；冲突副本是新路径，create_only 语义天然防重名覆盖。写盘返回 conflict = 同步间隙
 * 原文件又被改过，抛错交调用方按失败处置，绝不静默按成功记账；catch 只兜「blob 不可得」，
 * 拒绝类错误一律上浮（P1 修复：不得吞掉后重复写冲突副本）。
 */
async function resolveConflict(ctx: Ctx, a: CloudAction, currentRevision: number): Promise<boolean> {
  if (!isMdPath(a.path)) return resolveConflictBinary(ctx, a, currentRevision)
  const { i, entries, summary } = ctx
  const cur = await i.readNote(a.path)
  if (!cur) throw new Error('本地文件已被删除，无法处理冲突')
  const conflictPath = conflictName(a.path, ctx.now)
  const remoteBlob = a.op === 'conflictUpload' ? a.remote.blob_id : ''
  if (remoteBlob) {
    let text: string | null = null
    try {
      text = await i.blobGet(remoteBlob)
    } catch {
      // blob 不可得：走下方保本分支（唯一的吞错点，只兜远端内容拿不到）
    }
    if (text !== null) {
      await i.saveNote(conflictPath, cur.content, '') // 本地内容 → 冲突副本（新路径，create_only 防重）
      const writeBack = await i.saveNote(a.path, text, cur.hash) // 服务端版本 → 原路径（基线哈希覆盖）
      if (writeBack.conflict) {
        throw new Error('同步间隙原文件又被修改，远端版本未写入；本地内容与冲突副本均已保留')
      }
      const fresh = await i.readNote(a.path)
      entries[a.path] = { revision: currentRevision, hash: fresh?.hash ?? '' }
      ctx.onConflict(a.path, conflictPath)
      return true
    }
  }
  await i.saveNote(conflictPath, cur.content, '')
  ctx.onConflict(a.path, conflictPath)
  summary.errors.push(`《${titleOf(a.path)}》：云端版本暂不可得，已保留本地冲突副本，将在下次同步重试`)
  return false
}

/**
 * 非 md 冲突（T-121 LWW）：本地版先回传（base = 服务端当前 revision，服务端留前版 blob 指针，两版都可取），
 * 云端版落盘覆盖（LWW 落盘面）。回传失败不覆盖（本地保真，下轮重试）；云端版取不到时只回传记账
 * （此刻本地与服务端一致，云端前版仍可经服务端取回）——任何分支不丢任一侧。
 */
async function resolveConflictBinary(ctx: Ctx, a: CloudAction, currentRevision: number): Promise<boolean> {
  const { i, entries, summary } = ctx
  const cur = await i.fileHash(a.path).catch(() => null)
  if (!cur) throw new Error('本地文件已被删除，无法处理冲突')
  const revision = await pushBinaryNow(ctx, a.path, currentRevision)
  entries[a.path] = { revision, hash: cur.hash }
  const remoteBlob = a.op === 'conflictUpload' ? a.remote.blob_id : ''
  if (remoteBlob) {
    try {
      await i.blobGetToFile(remoteBlob, a.path)
    } catch {
      summary.errors.push(`《${titleOf(a.path)}》：云端版本暂不可得，本地版本已回传云端保留，下次同步重试覆盖`)
      return false
    }
  }
  ctx.onLwwConflict(a.path, cur.hash)
  return true
}

/** 非 md 单文件回传：blob 先传（Rust 直读文件）+ push 单条（幂等键由条目派生，重试安全）。返回服务端 revision */
async function pushBinaryNow(ctx: Ctx, path: string, baseRevision: number): Promise<number> {
  const h = await ctx.i.fileHash(path)
  if (h.size > SYNC_BLOB_MAX_BYTES) throw new Error(`《${titleOf(path)}》超过 100MiB 上限，暂不支持同步（分片上传上线后支持）`)
  const item: CloudPushRevision = { path, op: 'put', base_revision: baseRevision, content_hash: h.hash, size_bytes: h.size, blob_id: h.hash }
  await ctx.i.blobPutFile(path, h.hash)
  const resp = await ctx.i.push([item], batchKey([item]))
  const r = resp.results[0]
  if (!r || r.status !== 'accepted') {
    throw new Error(r?.status === 'conflict' ? `《${titleOf(path)}》回传再遇冲突（云端又有新版本），下次同步重试` : `《${titleOf(path)}》回传被拒`)
  }
  return r.revision ?? 0
}

/**
 * 非 md 下载（T-121 LWW）：本地与 t0 基线一致（或计划时本地没有）= 纯覆盖记账；窗口内被改/新出现 =
 * 本地版先回传保底（成为服务端版本，前版指针指向云端版），再接受云端覆盖落盘——落盘后与账本基线
 * 的差异即待回传的新变更（「已按云端版本覆盖（原版本可恢复）」）。回传失败不覆盖。
 */
async function applyBinaryDownload(ctx: Ctx, a: Extract<CloudAction, { op: 'download' }>): Promise<void> {
  const { i, entries } = ctx
  const cur = await i.fileHash(a.path).catch(() => null)
  const drifted = cur !== null && (!a.localSnapshotExists || !a.localSnapshotHash || cur.hash !== a.localSnapshotHash)
  if (drifted && cur) {
    const revision = await pushBinaryNow(ctx, a.path, a.revision)
    entries[a.path] = { revision, hash: cur.hash }
    ctx.onLwwConflict(a.path, cur.hash)
  }
  await i.blobGetToFile(a.blob_id, a.path)
  if (!drifted) {
    const fresh = await i.fileHash(a.path)
    entries[a.path] = { revision: a.revision, hash: fresh.hash }
  }
  ctx.summary.downloaded++
}
