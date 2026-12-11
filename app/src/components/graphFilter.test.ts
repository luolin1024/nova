// 运行：node --test src/components/graphFilter.test.ts
// 图谱筛选（2026-12-10）：多选集合命中 + 分组 top5 拆分
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inSel, splitClusters, type ClusterChip } from './graphFilter.ts'

// 与实现同一散列（簇口径锁定）：同名目录永远同簇
const clusterOf = (group: string): number => {
  let h = 0
  for (let i = 0; i < group.length; i++) h = (h * 31 + group.charCodeAt(i)) | 0
  return Math.abs(h) % 8
}

test('空集 = 全部，任何节点都命中', () => {
  assert.equal(inSel(new Set(), 'pages', 3), true)
  assert.equal(inSel(new Set(), 'journal', 0), true)
})

test('选中簇按所属目录命中，孤岛成员只命中度数 0', () => {
  const sel = new Set<'__orphan' | number>([clusterOf('pages')])
  assert.equal(inSel(sel, 'pages', 2), true)
  assert.equal(inSel(sel, 'journal', 2), false)
  assert.equal(inSel(sel, 'pages', 0), true, '同簇孤岛也命中（按簇）')

  const orphan = new Set<'__orphan' | number>(['__orphan'])
  assert.equal(inSel(orphan, 'pages', 0), true)
  assert.equal(inSel(orphan, 'pages', 2), false, '有连接的节点不命中孤岛筛选')

  // 混选：孤岛 ∪ 某簇
  const mixed = new Set<'__orphan' | number>(['__orphan', clusterOf('journal')])
  assert.equal(inSel(mixed, 'pages', 0), true)
  assert.equal(inSel(mixed, 'pages', 2), false)
  assert.equal(inSel(mixed, 'journal', 5), true)
})

test('top5 拆分：按节点数取前 5，其余进下拉；平局按簇序号', () => {
  const chips: ClusterChip[] = [
    { index: 0, label: 'a', count: 3 },
    { index: 1, label: 'b', count: 9 },
    { index: 2, label: 'c', count: 3 },
    { index: 3, label: 'd', count: 1 },
    { index: 4, label: 'e', count: 7 },
    { index: 5, label: 'f', count: 2 },
    { index: 6, label: 'g', count: 8 },
  ]
  const { top, rest } = splitClusters(chips)
  // 9/8/7 稳进；count=3 平局取簇序号小的 1（b）不取 2（c）
  assert.deepEqual(top.map(c => c.index), [1, 6, 4, 0, 2])
  assert.deepEqual(rest.map(c => c.index), [3, 5])
})

test('簇总数 ≤5 时全部常驻，rest 为空（下拉不渲染）', () => {
  const chips: ClusterChip[] = [
    { index: 3, label: 'd', count: 1 },
    { index: 1, label: 'b', count: 4 },
  ]
  const { top, rest } = splitClusters(chips)
  assert.deepEqual(top.map(c => c.index), [1, 3])
  assert.deepEqual(rest, [])
})
