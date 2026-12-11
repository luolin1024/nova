// 运行：node --test src/lib/lazyTree.test.ts
//
// 懒加载目录树纯逻辑（FileTree 的数据面）。get_tree 已是单层游标 {root, dir}（铁律无全量端点）：
// 这里的红线是「已载层组装不串层」——未拉目录绝不能在展示树里长出 children，
// 展开与否由 open 集单独决定；移动对话框的目录补全翻层必须排除被移动子树。

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ancestorDirs, attachKids, collectDirs, flatten, moveTargets, reachableDirs, shiftRange, type LazyKids } from './lazyTree.ts'
import type { TreeNode } from './backend.ts'

const dir = (path: string, children?: TreeNode[]): TreeNode => ({
  name: path.split('/').pop() ?? path,
  path,
  kind: 'dir',
  ...(children ? { children } : {}),
})
const file = (path: string): TreeNode => ({ name: path.split('/').pop() ?? path, path, kind: 'file' })

test('attachKids: 已载层才挂 children，loading/未拉层不串层', () => {
  const roots = [dir('a'), dir('b'), file('x.md')]
  const kids: LazyKids = { a: [file('a/n.md')], b: 'loading' }
  const view = attachKids(roots, kids)
  assert.deepEqual(view.find(n => n.path === 'a')!.children, [file('a/n.md')])
  assert.equal('children' in view.find(n => n.path === 'b')!, false, '在途层不得长出 children')
  assert.equal('children' in view.find(n => n.path === 'x.md')!, false)
  // 二层递归组装（游标形状：roots 不带 children，各层都在 kids 里）
  const deep = attachKids([dir('a')], { a: [dir('a/sub')], 'a/sub': [file('a/sub/m.md')] })
  assert.deepEqual(deep[0].children![0].children, [file('a/sub/m.md')])
})

test('attachKids: sortByName 纯名称混排（目录不再置顶），逐层生效', () => {
  const view = attachKids([file('z.md'), dir('a'), file('b.md')], {}, true)
  assert.deepEqual(
    view.map(n => n.name),
    ['a', 'b.md', 'z.md'],
  )
  const nested = attachKids([dir('a')], { a: [file('y.md'), dir('m')] }, true)
  assert.deepEqual(
    nested[0].children!.map(n => n.name),
    ['m', 'y.md'],
  )
})

test('flatten: 只下钻 open 集里的目录，行 depth 递增', () => {
  const tree = [dir('a', [dir('a/sub', [file('a/sub/n.md')]), file('a/m.md')]), file('x.md')]
  const rows = flatten(tree, new Set(['a']))
  assert.deepEqual(
    rows.map(r => `${r.node.path}@${r.depth}`),
    ['a@0', 'a/sub@1', 'a/m.md@1', 'x.md@0'],
  )
  assert.equal(rows.find(r => r.node.path === 'a')!.count, 2, '目录行 count = 已载子树全部文件数（沿原语义递归）')
})

test('ancestorDirs: 沿线目录链不含库根与自身', () => {
  assert.deepEqual(ancestorDirs('a/b/c.md'), ['a', 'a/b'])
  assert.deepEqual(ancestorDirs('top.md'), [])
  assert.deepEqual(ancestorDirs('a/b'), ['a'], '目录路径：父链不含自己')
})

test('moveTargets: 排除被移动对象自身与子树（批量=多路径一并排除）', () => {
  const tree = [dir('a', [dir('a/inner'), file('a/m.md')]), dir('a/sub', [file('a/sub/k.md')]), file('x.md')]
  assert.deepEqual(
    moveTargets(tree, ['a/sub']).map(n => n.path),
    ['a', 'a/inner'],
  )
  assert.deepEqual(
    moveTargets(tree, ['a/sub', 'a/inner']).map(n => n.path),
    ['a'],
    '批量选区里每个对象与它的子树都不可作为落点',
  )
})

test('collectDirs: 逐层翻游标补全全库目录，批量排除被移动子树，按 path 排序', async () => {
  // 已载：根层 a、b；a 下还有 a/deep（未载）
  const seed = [dir('a'), dir('b')]
  const loaded: Record<string, TreeNode[]> = {
    a: [dir('a/deep'), file('a/n.md')],
    'a/deep': [file('a/deep/x.md')],
    b: [dir('b/move-me', [dir('b/move-me/trap')])],
  }
  const dirs = await collectDirs(
    d => {
      const layer = loaded[d]
      if (!layer) throw new Error(`不应翻到未登记层：${d}`)
      return Promise.resolve(layer)
    },
    seed,
    ['b/move-me'],
  )
  assert.deepEqual(
    dirs.map(n => n.path),
    ['a', 'a/deep', 'b'],
    '父目录紧邻其子目录；被移动子树（b/move-me 及其 trap）整支排除',
  )
})

test('shiftRange: 同父目录内的连续可见行（含端点），跳过区间里其他父的子树行', () => {
  const tree = [
    file('r1.md'),
    dir('p', [file('p/a.md'), file('p/b.md')]),
    dir('q', [file('q/x.md')]),
    file('r2.md'),
  ]
  // 可见行：r1.md, p, p/a.md, p/b.md, q, q/x.md, r2.md（p、q 展开）
  const rows = flatten(tree, new Set(['p', 'q']))
  assert.deepEqual(
    shiftRange(rows, 'p/a.md', 'p/b.md'),
    ['p/a.md', 'p/b.md'],
  )
  assert.deepEqual(
    shiftRange(rows, 'p/b.md', 'p/a.md'),
    ['p/a.md', 'p/b.md'],
    '反向拖选同区间',
  )
  // 跨父：p/a.md → r2.md 同父不同 = 不串选，只选点击行
  assert.deepEqual(
    shiftRange(rows, 'p/a.md', 'r2.md'),
    ['r2.md'],
  )
})

test('shiftRange: 同父跨展开子树 = 只选兄弟行本身；锚点不在可见行 = 仅点击行', () => {
  const tree = [dir('p', [file('p/a.md'), dir('p/sub', [file('p/sub/deep.md')]), file('p/z.md')])]
  const rows = flatten(tree, new Set(['p', 'p/sub']))
  // 可见行：p, p/a.md, p/sub, p/sub/deep.md, p/z.md
  assert.deepEqual(
    shiftRange(rows, 'p/a.md', 'p/z.md'),
    ['p/a.md', 'p/sub', 'p/z.md'],
    '区间 = 同父兄弟行（含中间的目录行）；子树行（p/sub/deep.md）不入选',
  )
  assert.deepEqual(shiftRange(rows, 'p/gone.md', 'p/z.md'), ['p/z.md'], '锚点已不在（被删）= 仅点击行')
  assert.deepEqual(shiftRange(rows, 'p', 'q/none.md'), ['q/none.md'], '点击行不在可见行 = 仅点击行')
})

test('reachableDirs: 沿已载层走可达目录，未载层不计入子层可达', () => {
  const tree = [dir('a'), dir('b')]
  const kids: LazyKids = { a: [dir('a/deep')], 'a/deep': [file('a/deep/x.md')] }
  const reach = reachableDirs(tree, kids)
  assert.ok(reach.has('a') && reach.has('a/deep') && reach.has('b'))
  assert.equal(reach.has('c'), false, '根层没有的目录不可达（已删）')
})
