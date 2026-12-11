// 运行：node --test src/lib/lazyTree.test.ts
//
// 懒加载目录树纯逻辑（FileTree 的数据面）。get_tree 已是单层游标 {root, dir}（铁律无全量端点）：
// 这里的红线是「已载层组装不串层」——未拉目录绝不能在展示树里长出 children，
// 展开与否由 open 集单独决定；移动对话框的目录补全翻层必须排除被移动子树。

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ancestorDirs, attachKids, collectDirs, flatten, moveTargets, type LazyKids } from './lazyTree.ts'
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

test('moveTargets: 排除被移动对象自身与子树', () => {
  const tree = [dir('a', [dir('a/inner'), file('a/m.md')]), dir('a/sub', [file('a/sub/k.md')]), file('x.md')]
  const targets = moveTargets(tree, 'a/sub')
  assert.deepEqual(
    targets.map(n => n.path),
    ['a', 'a/inner'],
  )
})

test('collectDirs: 逐层翻游标补全全库目录，排除被移动子树，按 path 排序', async () => {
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
    'b/move-me',
  )
  assert.deepEqual(
    dirs.map(n => n.path),
    ['a', 'a/deep', 'b'],
    '父目录紧邻其子目录；被移动子树（b/move-me 及其 trap）整支排除',
  )
})
