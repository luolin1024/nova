// 运行：node --test src/lib/sync/planner.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyDownload,
  conflictName,
  EMPTY_JOURNAL,
  plan,
  scanHash,
  type DownloadIo,
  type Journal,
  type LocalEntry,
  type RemoteEntry,
  type ScannedRead,
} from './planner.ts'

const NOW = 1_800_000_000
const L = (mtime: number, size = 10, hash = 'lh'): LocalEntry => ({ mtime, size, hash })
const R = (mtime: number, size = 10, etag = 'e1'): RemoteEntry => ({ mtime, size, etag })
const synced = (lm: number, rm: number, etag = 'e1', lsize = 10, rsize = 10): Journal => ({
  entries: { 'a.md': { local: L(lm, lsize), remote: R(rm, rsize, etag) } },
  tombstones: {},
})
const ops = (actions: ReturnType<typeof plan>) => actions.map(a => (a.op === 'conflict' ? `conflict:${a.conflictPath}` : a.op))

test('冲突副本命名：<名>.conflict-<时间戳>.md（保留目录与扩展名）', () => {
  assert.match(conflictName('a.md', NOW), /^a\.conflict-\d{8}-\d{6}\.md$/)
  assert.match(conflictName('journal/日志.md', NOW), /^journal\/日志\.conflict-\d{8}-\d{6}\.md$/)
  assert.match(conflictName('noext', NOW), /^noext\.conflict-\d{8}-\d{6}$/)
})

test('首次全量：只上传/下载/冲突，本地零删除、远端零删除', () => {
  const local = { 'a.md': L(1), 'b.md': L(2), 'sub/c.md': L(3) }
  const remote = { 'b.md': R(9), 'd.md': R(4) }
  const actions = plan(local, remote, EMPTY_JOURNAL, NOW)
  assert.deepEqual(
    ops(actions),
    ['upload', 'conflict:' + conflictName('b.md', NOW), 'upload', 'download'],
    '两端都有的新文件按双副本处理，绝无删除',
  )
  assert.equal(actions.filter(a => a.op.startsWith('delete')).length, 0, '安全首同步：无任何删除动作')
})

test('账本非空即常规同步：未变化的文件不出动作', () => {
  const local = { 'a.md': L(100) }
  const remote = { 'a.md': R(100, 10, 'e1') }
  assert.deepEqual(plan(local, remote, synced(100, 100), NOW), [])
})

test('本地改了、远端没动 → 上传；远端改了、本地没动 → 下载', () => {
  const localOnly = plan({ 'a.md': L(200) }, { 'a.md': R(100, 10, 'e1') }, synced(100, 100), NOW)
  assert.deepEqual(ops(localOnly), ['upload'])
  const remoteOnly = plan({ 'a.md': L(100) }, { 'a.md': R(300, 12, 'e2') }, synced(100, 100), NOW)
  assert.deepEqual(ops(remoteOnly), ['download'])
})

test('下载矩阵：download 动作只出现在「本地未变」的组合里，双端变更一律 conflict（ADR-050）', () => {
  const rows: [boolean, boolean, string][] = [
    [false, false, ''],
    [true, false, 'upload'],
    [false, true, 'download'],
    [true, true, 'conflict:' + conflictName('a.md', NOW)],
  ]
  for (const [localChanged, remoteChanged, expected] of rows) {
    const local = { 'a.md': localChanged ? L(200) : L(100) }
    const remote = { 'a.md': remoteChanged ? R(300, 12, 'e2') : R(100, 10, 'e1') }
    const out = ops(plan(local, remote, synced(100, 100), NOW))
    assert.deepEqual(out, expected === '' ? [] : [expected], `local=${localChanged} remote=${remoteChanged}`)
  }
})

/** 结构断言（reviewer 修复②）：download 动作必须随身携带 t0 快照哈希与存在性 */
test('download 动作携带 t0 本地快照基线：hash 恒等于扫描输入、缺席为 undefined/false', () => {
  const local = { 'a.md': L(100, 10, 'lh-a') }
  const remote = { 'a.md': R(300, 12, 'e2'), 'new.md': R(5) }
  const actions = plan(local, remote, synced(100, 100), NOW)
  const d1 = actions.find(a => a.path === 'a.md')
  assert.ok(d1?.op === 'download')
  assert.equal(d1.localSnapshotHash, 'lh-a', '基线 = planner 输入快照里的哈希')
  assert.equal(d1.localSnapshotExists, true)
  const d2 = actions.find(a => a.path === 'new.md')
  assert.ok(d2?.op === 'download')
  assert.equal(d2.localSnapshotHash, undefined, '计划时本地没有：无基线')
  assert.equal(d2.localSnapshotExists, false)
})

test('远端变更检测：etag 一致即未变（强校验值优先），缺失时按 mtime+size', () => {
  assert.deepEqual(plan({ 'a.md': L(100) }, { 'a.md': R(100, 10, 'e1') }, synced(100, 100), NOW), [], '全等 → 无动作')
  assert.deepEqual(ops(plan({ 'a.md': L(100) }, { 'a.md': R(100, 10, 'e2') }, synced(100, 100), NOW)), ['download'], 'etag 变了 → 下载')
  assert.deepEqual(ops(plan({ 'a.md': L(100) }, { 'a.md': R(400, 12, '') }, synced(100, 100), NOW)), ['download'], '无 etag：mtime/size 变了 → 下载')
  assert.deepEqual(plan({ 'a.md': L(100) }, { 'a.md': R(100, 10, '') }, synced(100, 100), NOW), [], '无 etag 但 mtime/size 未变')
})

test('本地删除（同步过、无墓碑）→ 传播删除到远端', () => {
  const j = synced(100, 100)
  const actions = plan({}, { 'a.md': R(100, 10, 'e1') }, j, NOW)
  assert.deepEqual(ops(actions), ['deleteRemote'], '引擎执行时记墓碑')
})

test('远端删除（本地未动）→ 本地移入 .trash，不静默蒸发', () => {
  const j = synced(100, 100)
  const actions = plan({ 'a.md': L(100) }, {}, j, NOW)
  assert.deepEqual(ops(actions), ['deleteLocal'])
})

test('墓碑防复活：远端在删除后又冒出旧文件 → 不恢复', () => {
  const j: Journal = { entries: {}, tombstones: { 'a.md': 500 } }
  const actions = plan({}, { 'a.md': R(400) }, j, NOW)
  assert.deepEqual(actions, [], '远端 mtime 400 早于墓碑 500：保持删除状态')
})

test('墓碑之后远端被重建（更新）→ 重新下载', () => {
  const j: Journal = { entries: {}, tombstones: { 'a.md': 500 } }
  const actions = plan({}, { 'a.md': R(600) }, j, NOW)
  assert.deepEqual(ops(actions), ['download'])
})

test('墓碑之后本地重建 → 重新上传；本地删除也已传播过的不再重复删', () => {
  const j: Journal = { entries: {}, tombstones: { 'a.md': 500 } }
  assert.deepEqual(ops(plan({ 'a.md': L(600) }, {}, j, NOW)), ['upload'], '比墓碑新的本地文件视为重建')
  assert.deepEqual(plan({ 'a.md': L(400) }, {}, j, NOW), [], '旧内容重现不视为重建')
})

test('没同步过的新文件：只有一侧存在就正常上传/下载（不受别的路径的账本影响）', () => {
  const j = synced(100, 100)
  const local = { 'a.md': L(100), 'new.md': L(5) }
  const remote = { 'a.md': R(100, 10, 'e1'), 'new.md': R(5) }
  // a.md 没变；new.md 两端都有且无账本 → 冲突
  const actions = plan(local, remote, j, NOW)
  assert.deepEqual(ops(actions), ['conflict:' + conflictName('new.md', NOW)])
  const oneSide = plan({ 'a.md': L(100), 'new.md': L(5) }, { 'a.md': R(100, 10, 'e1') }, j, NOW)
  assert.deepEqual(ops(oneSide), ['upload'])
})

// ---------- scanHash（B2 扫描间隙快筛） ----------

const listed = { mtime: 100, size: 10 }
const rd = (over: Partial<ScannedRead> = {}): ScannedRead => ({ content: 'c', hash: 'h', mtime: 100, size: 10, ...over })

test('scanHash：清单 stat 与读取 stat 一致才采信哈希，失配或读取失败一律清空（按扫描失败同语义）', () => {
  assert.equal(scanHash(listed, rd()), 'h', '全一致 → 哈希进 t0 基线')
  assert.equal(scanHash(listed, rd({ mtime: 101 })), '', '间隙里被改过（mtime 变了）→ 哈希不采信')
  assert.equal(scanHash(listed, rd({ size: 12 })), '', '间隙里被改过（size 变了）→ 哈希不采信')
  assert.equal(scanHash(listed, null), '', '读取失败 → 空串占位')
})

// ---------- applyDownload（可注入 IO） ----------

const REMOTE_TEXT = '远端版本正文'
const remote = { text: REMOTE_TEXT, mtime: 123, etag: 'e9' }

/** 可编程替身：记录全部写盘调用；readNote 返回「应用时刻」的磁盘现状 */
function fakeIo(disk: { content: string; hash: string } | null): DownloadIo & {
  writes: { path: string; content: string; expectedHash: string | null }[]
} {
  const writes: { path: string; content: string; expectedHash: string | null }[] = []
  return {
    writes,
    readNote: async () => disk,
    saveNote: async (path, content, expectedHash) => {
      writes.push({ path, content, expectedHash })
      return { conflict: false }
    },
    ensureDirs: async () => {},
  }
}

test('TOCTOU：计划→应用之间本地被改过 → 远端版本只落冲突副本，本地原文件不被覆盖（reviewer 修复②）', async () => {
  const io = fakeIo({ content: '用户的本地编辑', hash: 'h_apply' }) // t0 基线是 h_plan，应用时刻已是 h_apply
  const outcome = await applyDownload(io, { path: 'a.md', localSnapshotHash: 'h_plan', localSnapshotExists: true }, remote, NOW)
  assert.deepEqual(outcome, { kind: 'conflict', conflictPath: conflictName('a.md', NOW) })
  assert.equal(io.writes.length, 1, '只发生一次写盘')
  assert.deepEqual(io.writes[0], { path: conflictName('a.md', NOW), content: REMOTE_TEXT, expectedHash: null }, '远端内容写进冲突副本')
  assert.ok(!io.writes.some(w => w.path === 'a.md'), '本地原文件保持不动，远端内容未覆盖本地')
})

test('t0 基线缺失但磁盘有文件（计划时本地还没有）→ 同样按冲突处理，不静默覆盖', async () => {
  const io = fakeIo({ content: '期间出现的文件', hash: 'h_any' })
  const outcome = await applyDownload(io, { path: 'a.md', localSnapshotHash: undefined, localSnapshotExists: false }, remote, NOW)
  assert.equal(outcome.kind, 'conflict')
  assert.ok(!io.writes.some(w => w.path === 'a.md'))
})

test('计划→应用之间本地未变 → 正常应用，带磁盘当前哈希保存', async () => {
  const io = fakeIo({ content: '磁盘现状', hash: 'h_plan' })
  const outcome = await applyDownload(
    io,
    { path: 'a.md', localSnapshotHash: 'h_plan', localSnapshotExists: true },
    remote,
    NOW,
  )
  assert.deepEqual(outcome, { kind: 'applied' })
  assert.deepEqual(io.writes, [{ path: 'a.md', content: REMOTE_TEXT, expectedHash: 'h_plan' }])
})

test('应用时刻文件已被删除 → 创建写入（无哈希校验）', async () => {
  const io = fakeIo(null)
  const outcome = await applyDownload(io, { path: 'a.md', localSnapshotHash: 'h_plan', localSnapshotExists: true }, remote, NOW)
  assert.deepEqual(outcome, { kind: 'applied' })
  assert.deepEqual(io.writes, [{ path: 'a.md', content: REMOTE_TEXT, expectedHash: null }])
})

test('t0 哈希为空串（扫描失败占位）→ 基线视为未知，按冲突处理', async () => {
  const io = fakeIo({ content: 'x', hash: 'h_any' })
  const outcome = await applyDownload(io, { path: 'a.md', localSnapshotHash: '', localSnapshotExists: true }, remote, NOW)
  assert.equal(outcome.kind, 'conflict')
})
