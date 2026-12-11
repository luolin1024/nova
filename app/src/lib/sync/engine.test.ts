// 运行：node --test src/lib/sync/engine.test.ts
// 引擎级注入测试：plan→apply 窗口注入本地编辑，断言冲突副本产出、本地不被覆盖、
// 且每个 download 路径的本地读次数恒等于「快照扫描 1 次 + 应用 1 次」（reviewer 修复②防回归断言 b）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runSync, type SyncIo } from './engine.ts'
import { EMPTY_JOURNAL, type Journal } from './planner.ts'

const V1 = '本地v1'
const V2 = '本地窗口期编辑'
const REMOTE_NEW = '网盘新版'

/** 内存世界：disk/remote 可变，davExec 实现最小 WebDAV 语义（远端文本 etag = 'r'+长度） */
function makeWorld(opts: {
  local: Record<string, string>
  remote: Record<string, string>
  journal?: Journal
  /** 该路径第 2 次 readNote（= 应用时刻读）时注入变更，模拟 plan→apply 窗口内的编辑 */
  mutateOnSecondRead?: { path: string; to: string }
  /** 该路径第 1 次 readNote（= t0 扫描读）返回另一份内容与另一个 stat：模拟清单→读取间隙的编辑（B2） */
  scanGapEdit?: { path: string; to: string }
}) {
  const disk: Record<string, string> = { ...opts.local }
  const dav: Record<string, string> = {}
  for (const [p, text] of Object.entries(opts.remote)) dav[`NovaVault/${p}`] = text
  const journalStore: Journal = opts.journal ? structuredClone(opts.journal) : { ...EMPTY_JOURNAL }
  let journalAfter: Journal | null = null
  const counts = { reads: {} as Record<string, number>, saves: [] as { path: string; content: string; expectedHash: string | null }[], trashes: [] as string[] }
  const davCounts = { put: 0, delete: 0 }
  const etagOf = (text: string) => `r${text.length}`
  const entriesOf = (dir: string) => {
    const prefix = dir.replace(/\/+$/, '') + '/'
    const names = new Map<string, boolean>()
    for (const key of Object.keys(dav)) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const [head, deeper] = [rest.split('/')[0], rest.includes('/')]
      names.set(decodeURIComponent(head), deeper)
    }
    return [...names].map(([name, isDir]) => ({ name, is_dir: isDir, mtime: 9, size: isDir ? 0 : dav[prefix + name].length, etag: isDir ? null : etagOf(dav[prefix + name]) }))
  }

  let journalData: unknown = journalStore
  const io: SyncIo = {
    listNotes: async () => Object.keys(disk).map(p => ({ path: p, mtime: 100, size: disk[p].length })),
    readNote: async p => {
      counts.reads[p] = (counts.reads[p] ?? 0) + 1
      if (opts.scanGapEdit && counts.reads[p] === 1 && opts.scanGapEdit.path === p) {
        // 清单→读取的间隙里被编辑过：读到的 stat 与清单 stat 不再一致（mtime 100 → 101）
        return { content: opts.scanGapEdit.to, hash: opts.scanGapEdit.to, mtime: 101, size: opts.scanGapEdit.to.length }
      }
      if (opts.mutateOnSecondRead && counts.reads[p] === 2 && opts.mutateOnSecondRead.path === p) disk[p] = opts.mutateOnSecondRead.to
      return disk[p] === undefined ? null : { content: disk[p], hash: disk[p], mtime: 100, size: disk[p].length }
    },
    saveNote: async (p, c, h) => {
      counts.saves.push({ path: p, content: c, expectedHash: h })
      disk[p] = c
      return { conflict: false }
    },
    trashPath: async p => {
      counts.trashes.push(p)
      delete disk[p]
    },
    davExec: async op => {
      if (op.op === 'password_status') return { kind: 'password_status', set: true }
      if (op.op === 'propfind') return { kind: 'entries', entries: entriesOf(op.path) }
      if (op.op === 'get') {
        const text = dav[op.path]
        return text === undefined
          ? { kind: 'done' }
          : { kind: 'text', text, mtime: 9, etag: etagOf(text) }
      }
      if (op.op === 'put') {
        davCounts.put++
        dav[op.path] = op.text
        return { kind: 'put', mtime: 9, etag: etagOf(op.text) }
      }
      if (op.op === 'delete') {
        davCounts.delete++
        delete dav[op.path]
        return { kind: 'done' }
      }
      if (op.op === 'mkcol') return { kind: 'done' }
      return { kind: 'done' }
    },
    dataGet: async () => journalData,
    dataSet: async j => {
      journalData = j
      journalAfter = j as Journal
    },
  }
  return { io, disk, counts, journalAfter: () => journalAfter, davCounts }
}

const syncedJournal = (localText: string, oldRemoteText: string): Journal => ({
  entries: {
    'a.md': {
      local: { mtime: 100, size: localText.length, hash: localText },
      remote: { mtime: 9, size: oldRemoteText.length, etag: `r${oldRemoteText.length}` },
    },
  },
  tombstones: {},
})

test('TOCTOU 全链路：plan→apply 窗口注入本地编辑 → 冲突副本产出、本地未被覆盖', async () => {
  const world = makeWorld({
    local: { 'a.md': V1 },
    remote: { 'a.md': REMOTE_NEW },
    journal: syncedJournal(V1, '旧版'),
    mutateOnSecondRead: { path: 'a.md', to: V2 },
  })
  const summary = await runSync(world.io, {})
  assert.equal(summary.downloaded, 0, '下载没有应用成覆盖')
  assert.equal(summary.conflicts.length, 1)
  assert.deepEqual(summary.conflicts[0].path, 'a.md')
  assert.match(summary.conflicts[0].conflictPath, /^a\.conflict-\d{8}-\d{6}\.md$/)
  assert.equal(world.disk['a.md'], V2, '远端内容未覆盖本地')
  const copyKey = Object.keys(world.disk).find(k => /^a\.conflict-\d{8}-\d{6}\.md$/.test(k))
  assert.equal(copyKey && world.disk[copyKey], REMOTE_NEW, '远端版本落成冲突副本')
  // 冲突副本会在账本里按已上传记账（remote etag 来自 statAfter=PUT 语义，这里落在扫描账本即可）
  const j = world.journalAfter()
  assert.ok(j && Object.keys(j.entries).some(p => /^a\.conflict-/.test(p)), '冲突副本进了账本')
})

/** 断言 b（防回归）：download 路径的本地读次数 = 快照扫描 1 次 + 应用 1 次，不存在第三次基线重读 */
test('download 路径本地读次数恒等于 2（扫描 1 + 应用 1）', async () => {
  const world = makeWorld({
    local: { 'a.md': V1 },
    remote: { 'a.md': REMOTE_NEW },
    journal: syncedJournal(V1, '旧版'),
    mutateOnSecondRead: { path: 'a.md', to: V2 },
  })
  await runSync(world.io, {})
  assert.deepEqual(world.counts.reads['a.md'], 2, `实际读取：${JSON.stringify(world.counts.reads)}`)
})

/** B2 扫描间隙竞态闭合：清单→读取的亚秒窗口内被编辑（读取 stat ≠ 清单 stat）→
 * 该哈希不进 t0 基线，download 按冲突副本处理，绝不静默覆盖窗口内的编辑 */
test('扫描间隙被编辑（读取 stat 失配）→ 哈希不进基线，download 落冲突副本、本地不被覆盖', async () => {
  const world = makeWorld({
    local: { 'a.md': V1 },
    remote: { 'a.md': REMOTE_NEW },
    journal: syncedJournal(V1, '旧版'),
    scanGapEdit: { path: 'a.md', to: V2 },
  })
  const summary = await runSync(world.io, {})
  assert.equal(summary.conflicts.length, 1, '走冲突双副本')
  assert.equal(summary.downloaded, 0, '没有应用成覆盖')
  assert.equal(world.disk['a.md'], V1, '窗口内的编辑原样保留')
  const copyKey = Object.keys(world.disk).find(k => /^a\.conflict-\d{8}-\d{6}\.md$/.test(k))
  assert.equal(copyKey && world.disk[copyKey], REMOTE_NEW, '远端版本落成冲突副本')
})

test('无窗口期编辑：下载正常应用，读次数仍为 2，带应用时刻哈希保存', async () => {
  const world = makeWorld({
    local: { 'a.md': V1 },
    remote: { 'a.md': REMOTE_NEW },
    journal: syncedJournal(V1, '旧版'),
  })
  const summary = await runSync(world.io, {})
  assert.equal(summary.downloaded, 1)
  assert.equal(summary.conflicts.length, 0)
  assert.equal(world.disk['a.md'], REMOTE_NEW)
  assert.deepEqual(world.counts.reads['a.md'], 2)
  assert.deepEqual(world.counts.saves[0], { path: 'a.md', content: REMOTE_NEW, expectedHash: V1 }, '正常应用带应用时刻哈希')
})
