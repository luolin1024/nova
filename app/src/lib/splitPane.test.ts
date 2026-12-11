// 运行：node --test src/lib/splitPane.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSplitSaver, nextActiveAfterRemove, reordered, splitGuard, type SplitSaveResult } from './splitPane.ts'

const ok = (hash: string): SplitSaveResult => ({ conflict: false, current: null, hash })

test('守卫：两列不同时显示同一篇文档（`24` §7.2 SplitPane）', () => {
  assert.equal(splitGuard('a.md', null, 'a.md'), '这一篇已在主编辑区打开')
  assert.equal(splitGuard('a.md', 'b.md', 'b.md'), '已在分屏中打开')
  assert.equal(splitGuard('a.md', 'b.md', 'c.md'), null, '不同文档允许')
  assert.equal(splitGuard(null, null, 'c.md'), null)
})

test('同列拖拽换位（统一标签条）：挪到目标前/后，无效落点返回 null 不触发渲染', () => {
  assert.deepEqual(reordered(['a.md', 'b.md', 'c.md'], 'a.md', 'c.md', false), ['b.md', 'a.md', 'c.md'], '拖到目标前')
  assert.deepEqual(reordered(['a.md', 'b.md', 'c.md'], 'a.md', 'c.md', true), ['b.md', 'c.md', 'a.md'], '拖到目标后')
  assert.deepEqual(reordered(['a.md', 'b.md', 'c.md'], 'c.md', 'a.md', false), ['c.md', 'a.md', 'b.md'], '从队尾往前挪')
  assert.equal(reordered(['a.md', 'b.md'], '不在列.md', 'a.md', false), null, '拖的不在列里：null')
  assert.equal(reordered(['a.md', 'b.md'], 'a.md', '不在列.md', false), null, '目标不在列里：null')
  assert.equal(reordered(['a.md', 'b.md'], 'a.md', 'a.md', false), null, '拖到自己身上：null（不换位）')
})

test('右列关掉一个标签后的下一个活动文档（两列语义）：后一位优先，退前一位，关空即收列', () => {
  assert.equal(nextActiveAfterRemove(['a.md', 'b.md', 'c.md'], 'b.md'), 'c.md', '中间关掉：活动落到后一位')
  assert.equal(nextActiveAfterRemove(['a.md', 'b.md'], 'b.md'), 'a.md', '关最后一张：退前一位')
  assert.equal(nextActiveAfterRemove(['a.md'], 'a.md'), null, '右列关空：null = 收起右列回单列')
  assert.equal(nextActiveAfterRemove(['a.md', 'b.md', 'c.md'], 'a.md'), 'b.md', '关第一张：活动落到后一位')
  assert.equal(nextActiveAfterRemove([], '不在列里.md'), null, '不在右列的东西关不出活动文档')
})

test('保存门：连续两次编辑各自落盘，第二次带上第一次返回的新 hash', async () => {
  const saves: [string, string, string][] = []
  const target = { current: { root: 'R', path: 'a.md' } }
  const saver = createSplitSaver({
    target: () => target.current,
    save: async (content, expectedHash, at) => {
      saves.push([content, expectedHash, at.path])
      return ok(`h-${content}`)
    },
    onConflict: () => assert.fail('不应冲突'),
  })
  saver.setBaseline('h0')
  saver.edit('第一版')
  await saver.flush()
  saver.edit('第二版')
  assert.equal(await saver.flush(), true)
  assert.deepEqual(saves, [['第一版', 'h0', 'a.md'], ['第二版', 'h-第一版', 'a.md']], '基线随后一次保存滚动')
})

test('保存门（竞争防护）：保存在途时的新输入排队为下一次，不交错、不拿旧 hash、不丢内容', async () => {
  const gates: (() => void)[] = []
  const saves: [string, string, string][] = []
  const target = { current: { root: 'R', path: 'a.md' } }
  const saver = createSplitSaver({
    target: () => target.current,
    save: async (content, expectedHash, at) => {
      saves.push([content, expectedHash, at.path])
      await new Promise<void>(r => gates.push(r)) // 手动放行，模拟慢盘
      return ok(`h-${content}`)
    },
    onConflict: () => assert.fail('不应冲突'),
  })
  saver.setBaseline('h0')
  saver.edit('A')
  const first = saver.flush()
  const tick = () => new Promise<void>(r => setTimeout(r, 0))
  await tick() // 让队列的微任务真正跑起来：第一次 save 已发出并在等放行
  assert.equal(saves.length, 1)
  saver.edit('B') // 第一次保存还在途
  const second = saver.flush()
  await tick()
  assert.equal(saves.length, 1, '队列串行：第一次保存未放行前不发起第二次')
  gates[0]()
  assert.equal(await first, true)
  await tick()
  assert.equal(saves.length, 2)
  gates[1]()
  assert.equal(await second, true)
  assert.deepEqual(saves, [['A', 'h0', 'a.md'], ['B', 'h-A', 'a.md']], '第二次保存内容是最新输入、基线是第一次的结果')
  assert.equal(await saver.flush(), true, '没有新输入时 flush 不再发请求')
  assert.equal(saves.length, 2)
})

test('保存门：冲突时保留输入并上报磁盘现状，覆盖磁盘用磁盘 hash，重新加载改基线', async () => {
  const saves: [string, string, string][] = []
  let conflicted: [string | null, string] | null = null
  let conflictMode = false
  const target = { current: { root: 'R', path: 'a.md' } }
  const saver = createSplitSaver({
    target: () => target.current,
    save: async (content, expectedHash, at) => {
      saves.push([content, expectedHash, at.path])
      if (conflictMode) return { conflict: true, current: '磁盘版', hash: 'disk' }
      return ok(`h-${content}`)
    },
    onConflict: (current, diskHash) => {
      conflicted = [current, diskHash]
    },
  })
  saver.setBaseline('h0')
  saver.edit('我的输入')
  conflictMode = true
  assert.equal(await saver.flush(), false)
  assert.deepEqual(conflicted, ['磁盘版', 'disk'])
  // 覆盖磁盘：以磁盘 hash 为基线，把编辑器内容强写
  conflictMode = false
  assert.equal(await saver.overwriteWithDisk('disk'), true)
  assert.deepEqual(saves.at(-1), ['我的输入', 'disk', 'a.md'])
  // 再冲突 → 重新加载：等队列收尾后改基线，随后按磁盘内容开始新的保存周期
  conflictMode = true
  await saver.overwriteWithDisk('disk')
  conflicted = null
  await saver.reloadWithDisk('disk2')
  conflictMode = false
  saver.edit('新输入')
  await saver.flush()
  assert.deepEqual(saves.at(-1), ['新输入', 'disk2', 'a.md'], '重新加载后的基线是磁盘 hash')
})

test('F1 回归（P1 数据风险）：右列换显示文档后，保存落到新 path，绝不拿新基线写旧文档', async () => {
  const saves: [string, string, string][] = []
  // 组件同款：targetRef 每次渲染更新，save 现取落点
  const target = { current: { root: 'R', path: 'a.md' } }
  const saver = createSplitSaver({
    target: () => target.current,
    save: async (content, expectedHash, at) => {
      saves.push([content, expectedHash, at.path])
      return ok(`h-${content}`)
    },
    onConflict: () => assert.fail('不应冲突'),
  })
  // 第一篇：编辑并落盘
  saver.setBaseline('h0')
  saver.edit('第一篇的输入')
  assert.equal(await saver.flush(), true)
  assert.deepEqual(saves.at(-1), ['第一篇的输入', 'h0', 'a.md'])
  // 右列切到 b.md：装载完成换基线（SplitPane 装载 effect 同款），saver 实例延续
  target.current = { root: 'R', path: 'b.md' }
  saver.setBaseline('hb')
  saver.edit('第二篇的输入')
  assert.equal(await saver.flush(), true)
  assert.deepEqual(saves.at(-1), ['第二篇的输入', 'hb', 'b.md'], '保存落到切换后的新 path（旧实现钉死 a.md 会假冲突→覆盖即覆盖旧文档）')
  // 覆盖磁盘通道同样跟新落点
  target.current = { root: 'R2', path: 'c.md' }
  saver.edit('第三篇的输入')
  assert.equal(await saver.overwriteWithDisk('hc'), true)
  assert.deepEqual(saves.at(-1), ['第三篇的输入', 'hc', 'c.md'], '覆盖磁盘也以现取落点为准')
})
