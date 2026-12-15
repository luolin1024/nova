// 运行：node --test src/lib/sync/cloud.test.ts
// W3c 云同步引擎：账本纯函数、对账决策矩阵、CAS 409 双副本、pull 删除入 .trash、游标翻页与 410 回退。
// T-121 整库面：非 md 附件（Rust 直读哈希/直传）、>100MiB 预检、非 md 冲突 LWW（本地版先回传 + 云端覆盖 + 前版可恢复）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONFLICT_CAP,
  advanceCursor,
  batchKey,
  emptyLedger,
  foldConflicts,
  foldEvents,
  isSilentSyncError,
  isSyncable,
  normalizeLedger,
  patchLedgerFresh,
  planPull,
  reconcileState,
  runCloudSync,
  SYNC_BLOB_MAX_BYTES,
  type CloudEvent,
  type CloudLedger,
  type CloudPullResponse,
  type CloudPushResponse,
  type CloudStateResponse,
  type CloudSyncIo,
} from './cloud.ts'

const NOW = 1_800_000_000

// ---------- 账本纯函数 ----------

test('normalizeLedger：缺字段补默认，垃圾字段丢弃不炸', () => {
  assert.deepEqual(normalizeLedger(null), { ...emptyLedger(), auto_sync: true })
  const l = normalizeLedger({
    enabled: true,
    cursor: 'c1:0000000000000009',
    last_sync_at: 123,
    entries: { 'a.md': { revision: 3, hash: 'h' }, 'bad.md': { revision: 'x', hash: 1 } },
    tombstones: { 'b.md': 5, 'c.md': 'x' },
    conflicts: [{ path: 'a.md', conflict_path: 'a.conflict-1.md', at: 2 }, 'junk'],
  })
  assert.equal(l.enabled, true)
  assert.equal(l.cursor, 'c1:0000000000000009')
  assert.deepEqual(l.entries, { 'a.md': { revision: 3, hash: 'h' } })
  assert.deepEqual(l.tombstones, { 'b.md': 5 })
  assert.equal(l.conflicts.length, 1)
})

test('advanceCursor：空游标不推进', () => {
  const l = emptyLedger()
  assert.equal(advanceCursor(l, '').cursor, null)
  assert.equal(advanceCursor(l, 'c1:0000000000000002').cursor, 'c1:0000000000000002')
})

test('冲突折叠：同 path 留最新、超上限丢最旧', () => {
  const c = (path: string, at: number, conflict_path = `${path}.conflict.md`) => ({ path, conflict_path, at })
  const folded = foldConflicts([c('a', 1), c('a', 3), c('b', 2)])
  assert.deepEqual(folded, [c('a', 3), c('b', 2)], '同 path 只留最新，按时间倒序')
  const many = Array.from({ length: CONFLICT_CAP + 10 }, (_, i) => c(`p${i}`, i))
  assert.equal(foldConflicts(many).length, CONFLICT_CAP)
  assert.equal(foldConflicts(many)[0].path, `p${CONFLICT_CAP + 9}`, '留最新')
  assert.equal(foldConflicts(many).at(-1)!.path, `p${CONFLICT_CAP + 10 - CONFLICT_CAP}`, '丢的是最旧')
})

test('isSyncable（T-121 全文件面）：非 dot 段全放行；SKIP_DIRS 同款排除集任意深度段命中即排除；空段不参与', () => {
  assert.equal(isSyncable('a.md'), true)
  assert.equal(isSyncable('目录/笔记.MD'), true)
  assert.equal(isSyncable('assets/pic.png'), true, '附件参与同步')
  assert.equal(isSyncable('deep/nested/notes/飞书导出.docx'), true)
  assert.equal(isSyncable('.nova/cloud-sync.json'), false)
  assert.equal(isSyncable('.trash/a.md'), false)
  assert.equal(isSyncable('.hidden.md'), false, '点文件仍排除')
  assert.equal(isSyncable('node_modules/x.js'), false)
  assert.equal(isSyncable('deep/node_modules/x.js'), false, 'SKIP_DIRS 任意深度')
  assert.equal(isSyncable('rust/target/debug/x'), false)
  assert.equal(isSyncable('a/.git/config'), false)
  assert.equal(isSyncable('a/.venv/py.py'), false)
  assert.equal(isSyncable('notes//a.md'), false)
})

const ev = (path: string, revision: number, op: CloudEvent['op'] = 'put', seq = revision, blob_id = path.replace(/\.md$/, '-hash')): CloudEvent => ({
  seq,
  device_id: 'other',
  path,
  op,
  revision,
  content_hash: blob_id,
  size_bytes: 3,
  blob_id,
  created_at: '2026-12-02T00:00:00Z',
})

test('事件折叠：回声（revision ≤ 账本）跳过、非 .md 跳过、同 path 取 seq 最大', () => {
  const entries = { 'synced.md': { revision: 5, hash: 'h' } }
  const changed = foldEvents([ev('synced.md', 5), ev('新.md', 1), ev('.trash/x.md', 9), ev('双.md', 2, 'put', 2), ev('双.md', 7, 'delete', 7)], entries)
  assert.deepEqual([...changed.keys()].sort(), ['双.md', '新.md'], '回声与点目录路径被剔除')
  assert.equal(changed.get('双.md')!.op, 'delete')
})

// ---------- 对账决策矩阵 ----------

const L = (hash: string, mtime = 100): { hash: string; mtime: number; size: number } => ({ hash, mtime, size: hash.length })
const D = (path: string, revision: number, hash: string, tombstone = false) => ({ path, revision, content_hash: hash, size_bytes: 3, blob_id: hash, tombstone })
const ledgerWith = (entries: CloudLedger['entries'] = {}, tombstones: CloudLedger['tombstones'] = {}): CloudLedger => ({
  ...emptyLedger(),
  enabled: true,
  entries,
  tombstones,
})

test('对账矩阵：双方有哈希同 → 只记账；哈希异 → conflictUpload（CAS 409 出双副本）', () => {
  const ledger = ledgerWith({ 'same.md': { revision: 4, hash: 'h1' } })
  const actions = reconcileState({ 'same.md': L('h1'), 'diff.md': L('local') }, [D('same.md', 4, 'h1'), D('diff.md', 2, 'cloud')], ledger)
  assert.deepEqual(actions, [
    { op: 'record', path: 'same.md', revision: 4, hash: 'h1' },
    { op: 'conflictUpload', path: 'diff.md', base_revision: 0, remote: { revision: 2, blob_id: 'cloud' } },
  ])
})

test('对账矩阵：本地有远端无 → 上传；远端有本地无 → 下载；远端墓碑 → 跳过', () => {
  const actions = reconcileState({ 'only-local.md': L('h') }, [D('only-remote.md', 1, 'h'), D('dead.md', 3, '', true)], ledgerWith())
  assert.deepEqual(actions, [
    { op: 'upload', path: 'only-local.md', base_revision: 0 },
    { op: 'download', path: 'only-remote.md', revision: 1, blob_id: 'h', localSnapshotHash: undefined, localSnapshotExists: false },
  ], '墓碑路径不出任何动作（不复活、不删除）')
})

test('对账矩阵：账本有、本地无而云端在 → 传播删除；墓碑后本地重建（比墓碑新）→ 上传', () => {
  const ledger = ledgerWith({ 'gone.md': { revision: 6, hash: 'h' } }, { 'rebuilt.md': 500 })
  const actions = reconcileState({ 'rebuilt.md': L('h2', 600) }, [D('gone.md', 6, 'h')], ledger)
  assert.deepEqual(actions, [
    { op: 'upload', path: 'rebuilt.md', base_revision: 0 },
    { op: 'deleteRemote', path: 'gone.md', base_revision: 6 },
  ])
  const stale = reconcileState({ 'rebuilt.md': L('h2', 400) }, [D('gone.md', 6, 'h')], ledger)
  assert.deepEqual(stale, [{ op: 'deleteRemote', path: 'gone.md', base_revision: 6 }], '旧文件重现不视为重建')
})

// ---------- 常规同步矩阵（planPull） ----------

test('pull 矩阵：未改+put → download 携带 t0 基线；未改+delete → deleteLocal', () => {
  const ledger = ledgerWith({ 'a.md': { revision: 1, hash: 'h1' } })
  const local = { 'a.md': L('h1') }
  const changed = foldEvents([ev('a.md', 2, 'put'), ev('a.md', 3, 'delete')], ledger.entries)
  // 折叠后只剩 delete（seq 最大），分别验证两种事件
  const putOnly = planPull(foldEvents([ev('a.md', 2, 'put', 2)], ledger.entries), local, ledger)
  assert.deepEqual(putOnly, [{ op: 'download', path: 'a.md', revision: 2, blob_id: 'a-hash', localSnapshotHash: 'h1', localSnapshotExists: true }])
  const delOnly = planPull(foldEvents([ev('a.md', 2, 'delete', 2)], ledger.entries), local, ledger)
  assert.deepEqual(delOnly, [{ op: 'deleteLocal', path: 'a.md' }])
  assert.equal(changed.get('a.md')!.seq, 3)
})

test('pull 矩阵：本地改过+put → conflictUpload；本地改过+delete → republish（删除版本不可取回）', () => {
  const ledger = ledgerWith({ 'a.md': { revision: 1, hash: 'h1' } })
  const local = { 'a.md': L('mine') }
  assert.deepEqual(planPull(foldEvents([ev('a.md', 2, 'put', 2, 'cloud-h')], ledger.entries), local, ledger), [
    { op: 'conflictUpload', path: 'a.md', base_revision: 1, remote: { revision: 2, blob_id: 'cloud-h' } },
  ])
  assert.deepEqual(planPull(foldEvents([ev('a.md', 2, 'delete', 2)], ledger.entries), local, ledger), [
    { op: 'republish', path: 'a.md', base_revision: 2 },
  ])
})

test('pull 矩阵：本地没有+put → download（无基线）；本地没有+delete → cleanupDelete 零 IO', () => {
  const ledger = ledgerWith({ 'gone.md': { revision: 1, hash: 'h' } })
  assert.deepEqual(planPull(foldEvents([ev('new.md', 2, 'put')], ledger.entries), {}, ledger), [
    { op: 'download', path: 'new.md', revision: 2, blob_id: 'new-hash', localSnapshotHash: undefined, localSnapshotExists: false },
    { op: 'deleteRemote', path: 'gone.md', base_revision: 1 },
  ], '账本有而本地无的文件同时补发删除（本地已删未传播成）')
  assert.deepEqual(planPull(foldEvents([ev('gone.md', 2, 'delete')], ledger.entries), {}, ledger), [{ op: 'cleanupDelete', path: 'gone.md' }])
})

test('本地差量：新文件 → upload(0)；改过无事件 → upload(base)；账本有本地无 → deleteRemote；墓碑未重建不重传', () => {
  const ledger = ledgerWith(
    { 'edited.md': { revision: 4, hash: 'old' }, 'deleted.md': { revision: 5, hash: 'h' } },
    { 'tomb.md': 500 },
  )
  const local = { 'new.md': L('n'), 'edited.md': L('new'), 'tomb.md': L('h', 400), 'rebuilt.md': L('r', 600) }
  assert.deepEqual(planPull(new Map(), local, ledger), [
    { op: 'upload', path: 'new.md', base_revision: 0 },
    { op: 'upload', path: 'edited.md', base_revision: 4 },
    { op: 'upload', path: 'rebuilt.md', base_revision: 0 },
    { op: 'deleteRemote', path: 'deleted.md', base_revision: 5 },
  ], 'tomb.md 比墓碑旧：保持删除；账本哈希一致的文件不出动作')
})

// ---------- 引擎（注入 IO） ----------

interface World {
  io: CloudSyncIo
  disk: Record<string, string>
  blobs: Record<string, string>
  saves: { path: string; content: string; expectedHash: string }[]
  trashes: string[]
  pushes: { revisions: unknown[]; key: string }[]
  ledgerAfter: CloudLedger | null
  /** 待拉取的页（引擎逐页 shift；可重新填充模拟服务端从游标重放） */
  pages: CloudPullResponse[]
  /** fake 服务端：幂等键 → 已受理响应（同键重放，不重复入账） */
  serverKeys: Map<string, CloudPushResponse>
  /** 服务端实际入账的 put 条数（幂等去重断言用，③） */
  appliedEvents: number
  /** 置 true 一次：服务端入账后丢弃响应（模拟响应丢失） */
  failNextPush: boolean
  /** 非 md 附件面（T-121）：值 = 内容 token（哈希即 token），fileSizes 可放大 stat 尺寸 */
  files: Record<string, string>
  filePuts: { path: string; blobId: string }[]
  fileGets: { blobId: string; path: string }[]
}

function makeWorld(opts: {
  local?: Record<string, string>
  mtime?: Record<string, number>
  ledger?: Partial<CloudLedger>
  pages?: CloudPullResponse[]
  state?: CloudStateResponse
  pushScript?: (batch: unknown[], key: string, w: World) => CloudPushResponse
  blobs?: Record<string, string>
  failNextPush?: boolean
  files?: Record<string, string>
  fileSizes?: Record<string, number>
  /** 文件第 2 次起哈希返回该值（模拟计划→应用窗口内文件被改，TOCTOU） */
  hashOnSecondRead?: Record<string, string>
}): World {
  const hashReads: Record<string, number> = {}
  const w: World = {
    io: null!,
    disk: { ...(opts.local ?? {}) },
    blobs: { ...(opts.blobs ?? {}) },
    saves: [],
    trashes: [],
    pushes: [],
    ledgerAfter: null,
    pages: opts.pages ?? [],
    serverKeys: new Map(),
    appliedEvents: 0,
    failNextPush: opts.failNextPush ?? false,
    files: { ...(opts.files ?? {}) },
    filePuts: [],
    fileGets: [],
  }
  let ledger: CloudLedger = normalizeLedger({ enabled: true, ...opts.ledger })
  const pushScript = opts.pushScript
  w.io = {
    listNotes: async () => Object.keys(w.disk).map(p => ({ path: p, mtime: opts.mtime?.[p] ?? 100, size: w.disk[p].length })),
    readNote: async p =>
      w.disk[p] === undefined
        ? null
        : { content: w.disk[p], hash: w.disk[p], mtime: opts.mtime?.[p] ?? 100, size: w.disk[p].length },
    // 按真实 saveNote 契约建模（S3 / notes.rs save_strict）：expectedHash 必填——
    // 空串 = create_only（目标已存在即拒，绝不静默覆盖）；非空 = 冲突检测基线，
    // 磁盘哈希对不上且内容也不同 → conflict 不写盘；内容与磁盘相同 → 不写（Unchanged）。
    // 本世界的内容哈希 = 内容本身（readNote 同口径）。替身不实现这套语义会放走 P1 类缺陷。
    saveNote: async (p, c, expectedHash) => {
      const expected = expectedHash ?? ''
      w.saves.push({ path: p, content: c, expectedHash: expected })
      if (!expected) {
        if (w.disk[p] !== undefined) throw new Error(`新建失败，文件已存在：${p}`)
        w.disk[p] = c
        return { conflict: false }
      }
      const disk = w.disk[p]
      if (disk !== undefined && disk !== expected && disk !== c) return { conflict: true }
      if (disk !== c) w.disk[p] = c
      return { conflict: false }
    },
    trashPath: async p => {
      w.trashes.push(p)
      delete w.disk[p]
    },
    ledgerGet: async () => structuredClone(ledger),
    ledgerSet: async l => {
      ledger = structuredClone(l)
      w.ledgerAfter = structuredClone(l)
    },
    state: async () => opts.state ?? { cursor: 'c1:0000000000000000', documents: [] },
    pull: async cursor => {
      const p = w.pages.shift()
      return p ? { ...p, cursor: p.cursor ?? cursor } : { cursor, more: false, events: [] }
    },
    push: async (revisions, key) => {
      w.pushes.push({ revisions: [...revisions], key })
      const seen = w.serverKeys.get(key)
      if (seen) return seen // 幂等重放：同键不重复入账（③）
      for (const r of revisions) if (r.op === 'put') w.blobs[r.blob_id] = (r as { content?: string }).content ?? w.blobs[r.blob_id] ?? ''
      w.appliedEvents += revisions.filter(r => r.op === 'put').length
      const resp = pushScript
        ? pushScript(revisions, key, w)
        : { status: 200, results: revisions.map(r => ({ path: r.path, op: r.op, status: 'accepted', revision: r.base_revision + 1 })) }
      w.serverKeys.set(key, resp)
      if (w.failNextPush) {
        w.failNextPush = false
        throw new Error('网络请求失败') // 服务端已入账但响应丢失（③）
      }
      return resp
    },
    blobPut: async (blobId, content) => {
      w.blobs[blobId] = content
    },
    blobGet: async blobId => {
      if (w.blobs[blobId] === undefined) throw Object.assign(new Error('blob 不存在'), { code: 'SYNC_BLOB_NOT_FOUND' })
      return w.blobs[blobId]
    },
    // 非 md 附件面（T-121）：stat 尺寸可由 fileSizes 放大（>100MiB 预检不用真造大字符串）
    listFiles: async () => Object.keys(w.files).map(p => ({ path: p, mtime: 100, size: opts.fileSizes?.[p] ?? w.files[p].length })),
    fileHash: async p => {
      const reads = (hashReads[p] = (hashReads[p] ?? 0) + 1)
      if (reads > 1 && opts.hashOnSecondRead?.[p] !== undefined) {
        return { hash: opts.hashOnSecondRead[p], size: opts.fileSizes?.[p] ?? opts.hashOnSecondRead[p].length }
      }
      if (w.files[p] === undefined) throw new Error('本地文件不存在')
      return { hash: w.files[p], size: opts.fileSizes?.[p] ?? w.files[p].length }
    },
    blobPutFile: async (p, blobId) => {
      w.filePuts.push({ path: p, blobId })
      w.blobs[blobId] = w.files[p] ?? ''
    },
    blobGetToFile: async (blobId, p) => {
      w.fileGets.push({ blobId, path: p })
      w.files[p] = w.blobs[blobId] ?? ''
    },
    now: () => NOW,
  }
  return w
}

const accepted = (path: string, revision: number, op = 'put'): CloudPushResponse => ({ status: 200, results: [{ path, op, status: 'accepted', revision }] })
const conflicted = (path: string, current: number, op = 'put'): CloudPushResponse => ({ status: 409, results: [{ path, op, status: 'conflict', current_revision: current }] })

test('开关关闭：直接跳过，零网络零写盘', async () => {
  const w = makeWorld({ local: { 'a.md': 'x' }, ledger: { enabled: false } })
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'skipped')
  assert.equal(w.pushes.length, 0)
})

test('首同步（无游标）state 对账：上传/下载/记账各走各路，游标落账本', async () => {
  const w = makeWorld({
    local: { 'mine.md': '本地内容', 'same.md': '一致' },
    state: { cursor: 'c1:0000000000000042', documents: [D('same.md', 1, '一致'), D('theirs.md', 2, '远端内容', false)] },
    blobs: { '远端内容': '远端内容' },
  })
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'state')
  assert.deepEqual(w.pushes.map(p => p.revisions.map(r => (r as { path: string }).path)), [['mine.md']], '只有本地独有的文件上传')
  assert.equal((w.pushes[0].revisions[0] as { base_revision: number }).base_revision, 0)
  assert.ok(w.pushes[0].key.startsWith('batch-'), '推送带内容派生的幂等键')
  assert.deepEqual(w.saves.map(x => x.path), ['theirs.md'], '远端独有的下载落盘')
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000042')
  assert.deepEqual(w.ledgerAfter!.entries['theirs.md'], { revision: 2, hash: '远端内容' }, '下载后按盘上哈希记账')
  assert.deepEqual(w.ledgerAfter!.entries['same.md'], { revision: 1, hash: '一致' }, '哈希同只记账零 IO')
  assert.equal(w.ledgerAfter!.last_sync_at, NOW)
  assert.equal(s.uploaded, 1)
  assert.equal(s.downloaded, 1)
})

test('首同步双方哈希异：CAS 409 → 本地落冲突副本、服务端版本覆盖原路径（禁静默覆盖）', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地新版' },
    state: { cursor: 'c1:0000000000000007', documents: [D('a.md', 5, '服务端版', false)] },
    blobs: { '服务端版': '服务端版' },
    pushScript: batch => conflicted(batch[0].path as string, 5),
  })
  const s = await runCloudSync(w.io)
  const conflictPath = w.saves.find(x => x.path.includes('.conflict-'))!
  assert.ok(conflictPath, '冲突副本已落盘')
  assert.equal(conflictPath.content, '本地新版', '本地内容进冲突副本')
  const original = w.saves.find(x => x.path === 'a.md')!
  assert.equal(original.content, '服务端版', '原路径被服务端版本覆盖（本地已备份）')
  assert.equal(w.disk['a.md'], '服务端版')
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 5, hash: '服务端版' }, '记账到 409 带回的 current_revision')
  assert.equal(s.conflicts.length, 1)
  assert.equal(s.conflicts[0].path, 'a.md')
  assert.ok(w.ledgerAfter!.conflicts.length === 1 && w.ledgerAfter!.conflicts[0].conflict_path.includes('.conflict-'))
})

/** P1 打回项回归：远端胜端到端——原路径的写回必带非空基线哈希（create_only 在必存文件上必炸），且确实落盘 */
test('②CAS 409 远端胜端到端：原路径写回带基线哈希并落盘，拒绝类错误不再被吞', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地新版' },
    state: { cursor: 'c1:0000000000000007', documents: [D('a.md', 5, '服务端版')] },
    blobs: { '服务端版': '服务端版' },
    pushScript: batch => conflicted(batch[0].path as string, 5),
  })
  const s = await runCloudSync(w.io)
  const writeBack = w.saves.find(x => x.path === 'a.md')!
  assert.ok(writeBack, '原路径有写回')
  assert.notEqual(writeBack.expectedHash, '', '写回带真实基线哈希（空哈希 = create_only，必存文件上必拒）')
  assert.equal(writeBack.expectedHash, '本地新版', '基线 = 冲突处理时读取到的磁盘哈希')
  assert.equal(w.disk['a.md'], '服务端版', '远端胜：服务端版本覆盖原路径')
  assert.equal(s.errors.length, 0, '拒绝类错误不再被当网络错吞掉')
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 5, hash: '服务端版' }, '记账推进到 current_revision')
  assert.equal(w.saves.filter(x => x.path.includes('.conflict-')).length, 1, '冲突副本只写一次')
})

test('游标翻页拉净：两页事件都应用，游标推进到末页', async () => {
  const w = makeWorld({
    local: { 'a.md': 'h1', 'b.md': 'h1' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: 'h1' }, 'b.md': { revision: 1, hash: 'h1' } } },
    pages: [
      { cursor: 'c1:0000000000000002', more: true, events: [ev('a.md', 2, 'put', 2, '远端A')] },
      { cursor: 'c1:0000000000000003', more: false, events: [ev('b.md', 2, 'put', 3, '远端B')] },
    ],
    blobs: { 远端A: '远端A', 远端B: '远端B' },
  })
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'pull')
  assert.deepEqual(w.saves.map(x => x.path), ['a.md', 'b.md'])
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000003')
  assert.equal(w.io === null, false)
})

test('pull 应用远端删除：本地未改 → 移入 .trash 并记墓碑（不真删）', async () => {
  const w = makeWorld({
    local: { 'a.md': 'h1' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: 'h1' } } },
    pages: [{ cursor: 'c1:0000000000000002', more: false, events: [ev('a.md', 2, 'delete', 2)] }],
  })
  const s = await runCloudSync(w.io)
  assert.deepEqual(w.trashes, ['a.md'], '删除进 .trash')
  assert.equal(w.disk['a.md'], undefined)
  assert.deepEqual(w.ledgerAfter!.tombstones, { 'a.md': NOW })
  assert.equal('a.md' in w.ledgerAfter!.entries, false)
  assert.equal(s.deletedLocal, 1)
})

test('TOCTOU：download 计划→应用窗口内本地被改 → 远端只落冲突副本，本地不被覆盖', async () => {
  const w = makeWorld({
    local: { 'a.md': '旧' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: '旧' } } },
    pages: [{ cursor: 'c1:0000000000000002', more: false, events: [ev('a.md', 2, 'put', 2, '远端新')] }],
    blobs: { 远端新: '远端新' },
  })
  // 应用时刻注入本地编辑：readNote 第 2 次（第 1 次是 t0 扫描）返回新内容（只改读取视图，盘上文件不动）
  const realRead = w.io.readNote
  let reads = 0
  w.io.readNote = async p => {
    reads++
    if (p === 'a.md' && reads === 2) return { content: '窗口期编辑', hash: '窗口期编辑' }
    return realRead(p)
  }
  const s = await runCloudSync(w.io)
  assert.equal(s.conflicts.length, 1)
  const conflict = w.saves.find(x => x.path.includes('.conflict-'))!
  assert.equal(conflict.content, '远端新', '远端内容只进冲突副本')
  assert.ok(!w.saves.some(x => x.path === 'a.md'), '原路径零写盘')
  assert.equal(w.disk['a.md'], '旧', '本地内容原样保留')
  assert.equal(w.pushes.length, 0, '事件侧已计划的路径本轮不再差量重推（保守：下轮上传）')
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 2, hash: '' }, '基线置空：下轮把本地新内容推上去')
})

test('游标过期（410）自动转 state 全量对账', async () => {
  const w = makeWorld({
    local: { 'mine.md': '本地' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001' },
    pages: [{ cursor: '', more: false, events: [] }],
    state: { cursor: 'c1:0000000000000009', documents: [D('mine.md', 3, '本地')] },
  })
  w.io.pull = async () => {
    throw Object.assign(new Error('游标已过期'), { code: 'SYNC_CURSOR_EXPIRED' })
  }
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'state')
  assert.deepEqual(w.pushes, [], '哈希一致只记账')
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000009')
  assert.deepEqual(w.ledgerAfter!.entries['mine.md'], { revision: 3, hash: '本地' })
})

test('①state 对账中途失败不落游标：停在原点，重启重跑对账补净', async () => {
  const w = makeWorld({
    local: {},
    state: { cursor: 'c1:0000000000000009', documents: [D('a.md', 2, '远端A'), D('b.md', 3, '远端B')] },
    blobs: { '远端B': '远端B' }, // 仅 a.md 的 blob 缺失：a 失败、b 成功应用
  })
  const s1 = await runCloudSync(w.io)
  assert.equal(s1.mode, 'state')
  assert.equal(w.ledgerAfter!.cursor, null, 'state 失败不落游标（下轮重跑对账）')
  assert.ok(s1.errors.length > 0)
  assert.deepEqual(w.ledgerAfter!.entries['b.md'], { revision: 3, hash: '远端B' }, '成功项保留（重跑时经哈希一致跳过）')
  // 重启（blob 可得）：重跑对账；已应用的 b.md 走哈希一致记账零 IO
  w.blobs['远端A'] = '远端A'
  const s2 = await runCloudSync(w.io)
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000009', '对账全部成功后才落游标')
  assert.deepEqual(w.saves.map(x => x.path).sort(), ['a.md', 'b.md'])
  assert.equal(s2.downloaded, 1, 'b.md 首轮已应用，本轮只补 a.md')
})

test('④账本损坏重建：丢弃坏账本（仅剩 enabled）→ state 全量重新对账，本地零误删', async () => {
  const w = makeWorld({
    local: { 'mine.md': '本地内容', 'same.md': '一致' },
    ledger: { enabled: true }, // Rust 侧损坏留档后仅抢救出 enabled，其余字段缺失
    state: { cursor: 'c1:0000000000000042', documents: [D('same.md', 1, '一致'), D('theirs.md', 2, '远端内容')] },
    blobs: { '远端内容': '远端内容' },
  })
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'state')
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000042', '重建对账完成并落新游标')
  assert.deepEqual(w.trashes, [], '重建对账零本地删除（空账本无删除证据）')
  assert.deepEqual(w.pushes.map(p => p.revisions.map(r => (r as { path: string }).path)), [['mine.md']], '本地独有照常上传')
  assert.deepEqual(w.saves.map(x => x.path), ['theirs.md'], '远端独有照常下载')
  assert.deepEqual(w.ledgerAfter!.entries['same.md'], { revision: 1, hash: '一致' })
})

test('③自动同步静默判据：未登录/会话过期/断网静默，其余错误上抛给手动入口', () => {
  assert.equal(isSilentSyncError({ code: 'NEED_LOGIN', message: 'x' }), true)
  assert.equal(isSilentSyncError({ code: 'NEED_RELOGIN', message: 'x' }), true, '会话过期（authed_call 刷新失败）不产生 unhandled rejection')
  assert.equal(isSilentSyncError({ code: 'NETWORK', message: 'x' }), true)
  assert.equal(isSilentSyncError(new Error('网络请求失败')), false, '裸错误不静默')
  assert.equal(isSilentSyncError({ code: 'SYNC_BLOB_TOO_LARGE', message: 'x' }), false)
})

test('编辑上传：blob 先传、push 带账本 revision 为 CAS 基准、幂等键每批独立', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地v2', 'b.md': 'B2' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 3, hash: '旧' }, 'b.md': { revision: 2, hash: 'B旧' } } },
    pages: [{ cursor: 'c1:0000000000000001', more: false, events: [] }],
  })
  await runCloudSync(w.io)
  assert.equal(w.pushes.length, 1, '一条批次装下全部上传（≤100）')
  assert.equal(w.pushes[0].revisions.length, 2)
  assert.deepEqual(w.pushes[0].revisions.map(r => (r as { base_revision: number }).base_revision), [3, 2], 'CAS 基准 = 账本 revision')
  assert.deepEqual(w.pushes[0].revisions.map(r => (r as { op: string }).op), ['put', 'put'])
  assert.ok(w.blobs['本地v2'] === '本地v2' && w.blobs['B2'] === 'B2', 'blob 先于 push 上传')
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 4, hash: '本地v2' })
})

test('本地删除传播：push delete 后记墓碑清账本', async () => {
  const w = makeWorld({
    local: {},
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 3, hash: 'h' } } },
    pages: [{ cursor: 'c1:0000000000000001', more: false, events: [] }],
  })
  const s = await runCloudSync(w.io)
  assert.deepEqual(w.pushes[0].revisions, [{ path: 'a.md', op: 'delete', base_revision: 3, content_hash: '', size_bytes: 0, blob_id: '' }])
  assert.deepEqual(w.ledgerAfter!.tombstones, { 'a.md': NOW })
  assert.equal('a.md' in w.ledgerAfter!.entries, false)
  assert.equal(s.deletedRemote, 1)
})

test('远端删除 vs 本地修改（republish）：以事件 revision 回传成功并记冲突', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地改过' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: '旧' } } },
    pages: [{ cursor: 'c1:0000000000000002', more: false, events: [ev('a.md', 2, 'delete', 2)] }],
    pushScript: batch => accepted(batch[0].path as string, 3),
  })
  const s = await runCloudSync(w.io)
  assert.deepEqual(w.pushes[0].revisions, [{ path: 'a.md', op: 'put', base_revision: 2, content_hash: '本地改过', size_bytes: 12, blob_id: '本地改过' }])
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 3, hash: '本地改过' })
  assert.equal(s.conflicts.length, 1, '删除与修改的冲突对用户可见')
})

test('批量 >100 拆批，各批幂等键独立', async () => {
  const local: Record<string, string> = {}
  for (let i = 0; i < 130; i++) local[`f${i}.md`] = `c${i}`
  const w = makeWorld({ local })
  const s = await runCloudSync(w.io)
  assert.equal(w.pushes.length, 2)
  assert.equal(w.pushes[0].revisions.length, 100)
  assert.equal(w.pushes[1].revisions.length, 30)
  assert.notEqual(w.pushes[0].key, w.pushes[1].key)
  assert.equal(s.uploaded, 130)
})

test('推送网络失败：错误入 summary、账本不动（下次同步重试）', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地v2' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: '旧' } } },
    pages: [{ cursor: 'c1:0000000000000001', more: false, events: [] }],
  })
  w.io.push = async () => {
    throw new Error('网络请求失败')
  }
  const s = await runCloudSync(w.io)
  assert.equal(s.errors.length, 1)
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 1, hash: '旧' }, '失败路径不记账，下轮重推')
})

// ---------- reviewer 打回项回归（①②③） ----------

test('batchKey：同批同键、异批异键、长度合规', () => {
  const a: Parameters<typeof batchKey>[0] = [{ path: 'a.md', op: 'put', base_revision: 1, content_hash: 'h', size_bytes: 1, blob_id: 'h' }]
  assert.equal(batchKey(a), batchKey([{ ...a[0] }]))
  assert.notEqual(batchKey(a), batchKey([{ ...a[0], base_revision: 2 }]))
  assert.ok(batchKey(a).length <= 200, '服务端 Idempotency-Key 上限 200 字节')
})

test('①游标页级推进：本页事件应用失败 → 游标停住不越过；重启从该处续拉补净', async () => {
  const pageA: CloudPullResponse = { cursor: 'c1:0000000000000002', more: true, events: [ev('a.md', 2, 'put', 2, '远端A')] }
  const pageB: CloudPullResponse = { cursor: 'c1:0000000000000003', more: false, events: [ev('b.md', 2, 'put', 3, '远端B')] }
  const w = makeWorld({
    local: { 'a.md': 'h1' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: 'h1' } } },
  })
  // 服务端 blob 缺失 → 第 1 页的 download 失败：本页不推进，第 2 页不拉
  w.pages.push(pageA, pageB)
  const s1 = await runCloudSync(w.io)
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000001', '游标停在失败页之前（未越过未应用事件）')
  assert.deepEqual(w.saves, [], '失败页零写盘')
  assert.ok(s1.errors.length > 0)
  assert.equal(w.pushes.length, 0, '应用失败不补本地差量（不带伤推进）')

  // 重启：blob 补上，服务端从旧游标重放两页 → 续拉补净
  w.blobs['远端A'] = '远端A'
  w.blobs['远端B'] = '远端B'
  w.pages.length = 0
  w.pages.push({ ...pageA, events: [...pageA.events] }, { ...pageB, events: [...pageB.events] })
  const s2 = await runCloudSync(w.io)
  assert.equal(w.ledgerAfter!.cursor, 'c1:0000000000000003', '重启后从停住处续拉到末页')
  assert.deepEqual(w.saves.map(x => x.path), ['a.md', 'b.md'])
  assert.equal(s2.downloaded, 2)
})

test('②CAS 409 且云端内容不可得：本地字节完整落冲突副本、主文件与账本都不动（任一侧不丢）', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地新版' },
    state: { cursor: 'c1:0000000000000007', documents: [D('a.md', 5, '服务端版')] },
    blobs: {}, // 服务端 blob 缺失
    pushScript: batch => conflicted(batch[0].path as string, 5),
  })
  const s = await runCloudSync(w.io)
  const copy = w.saves.find(x => x.path.includes('.conflict-'))!
  assert.ok(copy, '冲突副本真实落盘（不是假条目）')
  assert.equal(copy.content, '本地新版', '副本字节 = 本地原内容')
  assert.ok(!w.saves.some(x => x.path === 'a.md'), '主文件不被覆盖')
  assert.equal(w.disk['a.md'], '本地新版')
  assert.equal(w.ledgerAfter!.entries['a.md'], undefined, '账本不动：远端内容未应用，下次同步重试')
  assert.equal(w.pushes.length, 1, '不再用回传覆盖远端头版本')
  assert.equal(s.errors.length, 1, '可恢复的失败对用户可见')
  assert.equal(w.ledgerAfter!.conflicts.length, 1)
})

test('③幂等键派生自批内容：响应丢失重试同批 → 服务端只入账一次', async () => {
  const w = makeWorld({
    local: { 'a.md': '本地v2' },
    ledger: { enabled: true, cursor: 'c1:0000000000000001', entries: { 'a.md': { revision: 1, hash: '旧' } } },
    failNextPush: true, // 服务端入账后丢弃响应
  })
  await runCloudSync(w.io)
  assert.equal(w.appliedEvents, 1, '服务端第一次已入账')
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 1, hash: '旧' }, '响应丢失：客户端不推进记账')
  // 同一内容重推：同批 → 同键 → 服务端幂等重放，不重复入账
  const s2 = await runCloudSync(w.io)
  assert.equal(w.appliedEvents, 1, '服务端侧只入账一次（fake IO 计数）')
  assert.equal(s2.uploaded, 1)
  assert.deepEqual(w.ledgerAfter!.entries['a.md'], { revision: 2, hash: '本地v2' }, '客户端经重放响应补记账')
  assert.equal(w.pushes.length, 2)
  assert.equal(w.pushes[0].key, w.pushes[1].key, '同批内容 → 同键')
})

// ---------- 设置页补丁写回（双设备验证 P2-1：冲突清单渲染滞后） ----------

test('patchLedgerFresh：以盘上最新账本为基线，补丁落在在途同步写回之后也不丢冲突清单', async () => {
  // 时序复刻：get 在途时，另一次同步把「冲突清单 + 游标」写上盘（这就是被旧实现覆盖掉的内容）
  let disk = normalizeLedger({ enabled: false })
  const writes: CloudLedger[] = []
  const io = {
    get: async () => {
      // get 的 IPC 往返期间，在途同步的写回落盘（组件态快照不管这一步）
      disk = normalizeLedger({
        enabled: false,
        cursor: 'c1:0000000000000420',
        last_sync_at: NOW,
        conflicts: [{ path: 'a.md', conflict_path: 'a.conflict-1.md', at: NOW }],
      })
      return disk
    },
    set: async (next: CloudLedger) => {
      writes.push(next)
      disk = next
    },
  }
  const next = await patchLedgerFresh(io, { enabled: true }, null)
  assert.ok(next?.enabled)
  assert.deepEqual(
    { cursor: next!.cursor, last_sync_at: next!.last_sync_at, conflicts: next!.conflicts },
    { cursor: 'c1:0000000000000420', last_sync_at: NOW, conflicts: [{ path: 'a.md', conflict_path: 'a.conflict-1.md', at: NOW }] },
    '写回必须携带盘上最新账本的冲突清单 / 游标 / 时间戳',
  )
  assert.deepEqual(writes, [next], 'set 只落一次补丁后的完整账本')
})

test('patchLedgerFresh：get 失败退回组件基线；连基线都没有则不动盘', async () => {
  const fallback = normalizeLedger({ enabled: false, auto_sync: false })
  const writes: CloudLedger[] = []
  const next = await patchLedgerFresh({ get: async () => { throw new Error('盘坏了') }, set: async n => void writes.push(n) }, { enabled: true }, fallback)
  assert.deepEqual(next, { ...fallback, enabled: true }, '退回基线 + 补丁')
  assert.equal(writes.length, 1)

  const writes2: CloudLedger[] = []
  const none = await patchLedgerFresh({ get: async () => { throw new Error('盘坏了') }, set: async n => void writes2.push(n) }, { enabled: true }, null)
  assert.equal(none, null, '未开库（无任何基线）时不写')
  assert.equal(writes2.length, 0)
})

// ---------- T-121：附件同步 / 超限预检 / 非 md LWW ----------

const D2 = (path: string, revision: number, hash: string, blob = hash, tombstone = false): CloudStateResponse['documents'][number] => ({
  path,
  revision,
  content_hash: hash,
  size_bytes: 1,
  blob_id: blob,
  tombstone,
})

test('附件首同步：本地独有附件走 Rust 直读上传（blobPutFile），账本按文件哈希记账', async () => {
  const w = makeWorld({ files: { 'assets/pic.png': 'BIN1' } })
  const s = await runCloudSync(w.io)
  assert.equal(s.mode, 'state')
  assert.deepEqual(w.filePuts, [{ path: 'assets/pic.png', blobId: 'BIN1' }])
  assert.deepEqual(w.pushes[0].revisions[0], { path: 'assets/pic.png', op: 'put', base_revision: 0, content_hash: 'BIN1', size_bytes: 4, blob_id: 'BIN1' })
  assert.deepEqual(w.ledgerAfter!.entries['assets/pic.png'], { revision: 1, hash: 'BIN1' })
  assert.equal(s.uploaded, 1)
})

test('附件下载：远端独有附件字节直落盘（blobGetToFile），md 文本路径不受影响', async () => {
  const w = makeWorld({
    local: { 'note.md': 'md 内容' },
    state: { cursor: 'c1:0000000000000001', documents: [D2('assets/pic.png', 2, 'BIN2')] },
    blobs: { BIN2: 'BIN2' },
  })
  const s = await runCloudSync(w.io)
  assert.deepEqual(w.fileGets, [{ blobId: 'BIN2', path: 'assets/pic.png' }])
  assert.equal(w.files['assets/pic.png'], 'BIN2', '字节落盘')
  assert.deepEqual(w.ledgerAfter!.entries['assets/pic.png'], { revision: 2, hash: 'BIN2' })
  assert.equal(s.downloaded, 1)
  assert.deepEqual(w.saves, [], 'md 文本路径零误伤（无 saveNote 调用）')
})

test('>100MiB 预检（契约 §4 遗留6）：超限文件不上传不下载，面板列 oversized；账本既有条目不误删远端', async () => {
  const w = makeWorld({
    files: { 'big.bin': 'B', 'ok.png': 'OK' },
    fileSizes: { 'big.bin': SYNC_BLOB_MAX_BYTES + 1 },
    ledger: { entries: { 'big.bin': { revision: 1, hash: 'old' } } },
    state: { cursor: 'c1:0000000000000001', documents: [D2('big.bin', 1, 'old')] },
  })
  const s = await runCloudSync(w.io)
  assert.deepEqual(s.oversized, ['big.bin'])
  assert.equal(w.filePuts.length, 1, '仅 ok.png 上传')
  assert.equal(w.filePuts[0].path, 'ok.png')
  assert.equal(w.pushes.some(p => p.revisions.some(r => (r as { path: string }).path === 'big.bin')), false, '超限文件零动作（不删不上传）')
})

test('非 md 冲突 LWW（409）：本地版先回传（base=服务端当前）→ 云端版落盘 → 冲突条目带 previous_blob_id', async () => {
  const w = makeWorld({
    files: { 'p.bin': 'LOCAL' },
    state: { cursor: 'c1:0000000000000007', documents: [D2('p.bin', 5, 'REMOTE')] },
    blobs: { REMOTE: 'REMOTE' },
    pushScript: (batch: unknown[]) => {
      const base = (batch[0] as { base_revision: number }).base_revision
      return base === 0 ? conflicted('p.bin', 5) : { status: 200, results: [{ path: 'p.bin', op: 'put', status: 'accepted', revision: base + 1 }] }
    },
  })
  const s = await runCloudSync(w.io)
  assert.ok(w.filePuts.some(x => x.blobId === 'LOCAL'), '本地版先回传')
  assert.deepEqual(w.fileGets, [{ blobId: 'REMOTE', path: 'p.bin' }], '云端版覆盖落盘')
  assert.equal(w.files['p.bin'], 'REMOTE', 'LWW：磁盘为云端版')
  assert.deepEqual(w.ledgerAfter!.entries['p.bin'], { revision: 6, hash: 'LOCAL' }, '账本 = 回传后的服务端真相；落盘差异即待回传新变更')
  const c = w.ledgerAfter!.conflicts[0]
  assert.equal(c.path, 'p.bin')
  assert.equal(c.conflict_path, '', '非 md 无冲突副本')
  assert.equal(c.previous_blob_id, 'LOCAL', '原版本（本地版）blob 可恢复')
  assert.equal(s.conflicts[0].conflict_path, '')
})

test('非 md 下载 TOCTOU：窗口内本地被改 → 本地版先回传保底再接受云端覆盖（禁静默丢失）', async () => {
  const w = makeWorld({
    files: { 'p.bin': 'BASE' },
    hashOnSecondRead: { 'p.bin': 'WINDOW-EDIT' },
    pages: [{ cursor: 'c1:0000000000000002', more: false, events: [{ seq: 1, path: 'p.bin', op: 'put', revision: 3, content_hash: 'CLOUD', size_bytes: 1, blob_id: 'CLOUD', device_id: 'x', created_at: NOW }] }],
    ledger: { cursor: 'c1:0000000000000001', entries: { 'p.bin': { revision: 2, hash: 'BASE' } } },
    blobs: { CLOUD: 'CLOUD' },
    pushScript: (batch: unknown[]) => {
      const base = (batch[0] as { base_revision: number }).base_revision
      return { status: 200, results: [{ path: 'p.bin', op: 'put', status: 'accepted', revision: base + 1 }] }
    },
  })
  const s = await runCloudSync(w.io)
  assert.ok(w.filePuts.some(x => x.blobId === 'WINDOW-EDIT'), '窗口内编辑先回传云端')
  assert.deepEqual(w.fileGets, [{ blobId: 'CLOUD', path: 'p.bin' }])
  assert.equal(w.files['p.bin'], 'CLOUD')
  assert.equal(w.ledgerAfter!.conflicts[0].previous_blob_id, 'WINDOW-EDIT')
  assert.equal(s.conflicts.length, 1)
})
