// 运行：node --test src/lib/sync/resolve.test.ts
// B1 冲突三选（保留本地 / 保留远端 / 保留双份）的落盘断言：全部走既有 saveNote/trashPath/renamePath 协议
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyResolve, coexistName, planResolve, type ConflictChoice, type ResolveIo, type ResolvePlan } from './resolve.ts'

const LOCAL = '本地正文'
const REMOTE = '远端正文（冲突副本内容）'
const ORIG = 'pages/a.md'
const COPY = 'pages/a.conflict-20261202-101500.md'

/** 记录全部写盘调用的替身：expectedHash 命中 expected 时放行，否则回 conflict */
function fakeIo(opts: { existing?: string[]; rejectOverwrite?: boolean } = {}) {
  const calls: string[] = []
  const io: ResolveIo = {
    readNote: async () => null,
    saveNote: async (p, c, h) => {
      calls.push(`save:${p}:${c}:${h ?? ''}`)
      if (opts.rejectOverwrite) return { conflict: true }
      return { conflict: false }
    },
    trashPath: async p => {
      calls.push(`trash:${p}`)
    },
    renamePath: async (p, np) => {
      calls.push(`rename:${p}:${np}`)
      if (opts.existing?.includes(np)) throw new Error('目标已存在')
    },
  }
  return { io, calls }
}

const taken = (existing: string[]) => (name: string) => existing.includes(name)

test('三选计划：本地胜只删副本；远端胜带哈希覆盖后删副本；双份改名共存', () => {
  const local = planResolve('local', ORIG, 'h1', { content: REMOTE }, taken([]))
  assert.deepEqual(local, { op: 'trashCopy' }, '保留本地 = 删冲突副本，原路径不动')

  const remote = planResolve('remote', ORIG, 'h1', { content: REMOTE }, taken([]))
  assert.deepEqual(remote, { op: 'overwriteThenTrash', content: REMOTE, expectedHash: 'h1' }, '保留远端 = 覆盖本地 + 删副本')

  const both = planResolve('both', ORIG, 'h1', { content: REMOTE }, taken([]))
  assert.deepEqual(both, { op: 'renameCopy', newPath: 'pages/a（冲突副本）.md' }, '保留双份 = 副本改名共存')
})

test('不安全时拒绝出计划：原文或副本读不到（远端胜无覆盖基线）→ null', () => {
  assert.equal(planResolve('remote', ORIG, null, { content: REMOTE }, taken([])), null, '原文哈希缺失：不能盲目覆盖')
  assert.equal(planResolve('remote', ORIG, 'h1', null, taken([])), null, '副本内容缺失')
  assert.equal(planResolve('local', ORIG, null, null, taken([])), null)
})

test('落盘断言·保留本地：只删冲突副本，零覆盖零改名', async () => {
  const { io, calls } = fakeIo()
  const plan = planResolve('local', ORIG, 'h1', { content: REMOTE }, taken([]))!
  await applyResolve(io, ORIG, COPY, plan)
  assert.deepEqual(calls, [`trash:${COPY}`], '唯一动作 = 冲突副本进 .trash')
})

test('落盘断言·保留远端：副本内容按读取时哈希覆盖原路径，再删副本', async () => {
  const { io, calls } = fakeIo()
  const plan = planResolve('remote', ORIG, 'h-disk', { content: REMOTE }, taken([]))! as Extract<ResolvePlan, { op: 'overwriteThenTrash' }>
  await applyResolve(io, ORIG, COPY, plan)
  assert.deepEqual(calls, [`save:${ORIG}:${REMOTE}:h-disk`, `trash:${COPY}`], '先覆盖（expectedHash 冲突检测）再删副本')
})

test('落盘断言·保留远端：覆盖期间文件又被改过 → 拒写并抛错，副本保留', async () => {
  const { io, calls } = fakeIo({ rejectOverwrite: true })
  const plan = planResolve('remote', ORIG, 'h-disk', { content: REMOTE }, taken([]))!
  await assert.rejects(() => applyResolve(io, ORIG, COPY, plan), /又被修改/)
  assert.deepEqual(calls, [`save:${ORIG}:${REMOTE}:h-disk`], '只尝试了覆盖，没有删副本')
})

test('落盘断言·保留双份：副本改成（冲突副本）名，原路径不动', async () => {
  const { io, calls } = fakeIo()
  const plan = planResolve('both', ORIG, 'h1', { content: REMOTE }, taken(['pages/b.md']))!
  await applyResolve(io, ORIG, COPY, plan)
  assert.deepEqual(calls, [`rename:${COPY}:pages/a（冲突副本）.md`], '仅一次重命名')
})

test('双份命名去重：（冲突副本）被占用时追加 2、3；目录与扩展名保留', async () => {
  assert.equal(coexistName('journal/x.md', taken(['journal/x（冲突副本）.md'])), 'journal/x（冲突副本 2）.md')
  assert.equal(
    coexistName('journal/x.md', taken(['journal/x（冲突副本）.md', 'journal/x（冲突副本 2）.md'])),
    'journal/x（冲突副本 3）.md',
  )
  assert.equal(coexistName('noext', taken([])), 'noext（冲突副本）', '无扩展名路径不加点')
})

test('三选类型完备：每个 choice 都有对应计划（编译期遗漏运行期兜底）', () => {
  const choices: ConflictChoice[] = ['local', 'remote', 'both']
  for (const c of choices) {
    const plan = planResolve(c, ORIG, 'h', { content: REMOTE }, taken([]))
    assert.ok(plan, `choice=${c} 出计划`)
  }
})
