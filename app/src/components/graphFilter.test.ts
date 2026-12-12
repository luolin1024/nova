// 运行：node --test src/components/graphFilter.test.ts
// 图谱筛选（T-63）：目录/标签/度数/时间窗四维 AND + top5 拆分 + LOD 分级 + 视口裁剪 + 时间亮度
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  dirChips,
  inSel,
  inViewport,
  keepNode,
  lodLevel,
  recencyAlpha,
  splitClusters,
  tagChips,
  timeBounds,
  type ClusterChip,
  type ViewFilter,
} from './graphFilter.ts'

const f = (over: Partial<ViewFilter> = {}): ViewFilter => ({
  sel: new Set(),
  tags: new Set(),
  minDeg: 0,
  timeMax: Infinity,
  ...over,
})

test('inSel：空集 = 全部；目录前缀精确命中；孤岛只中度数 0', () => {
  assert.equal(inSel(new Set(), 'pages', 3), true)
  assert.equal(inSel(new Set(), '', 0), true)
  const sel = new Set<'__orphan' | string>(['pages'])
  assert.equal(inSel(sel, 'pages', 2), true)
  assert.equal(inSel(sel, '', 2), false, '根目录组（空串）不命中其他目录筛选')
  assert.equal(inSel(sel, 'journal', 2), false)
  assert.equal(inSel(sel, 'pages/deep', 2), false, '前缀筛选是顶层目录整段，不是 startsWith 子串')

  const orphan = new Set<'__orphan' | string>(['__orphan'])
  assert.equal(inSel(orphan, 'pages', 0), true)
  assert.equal(inSel(orphan, 'pages', 2), false)

  const mixed = new Set<'__orphan' | string>(['__orphan', 'journal'])
  assert.equal(inSel(mixed, 'pages', 0), true)
  assert.equal(inSel(mixed, 'pages', 2), false)
  assert.equal(inSel(mixed, 'journal', 5), true)
})

test('keepNode：目录 × 标签 × 度数 × 时间窗 AND 叠加', () => {
  const tags = new Set(['阅读'])
  // 只开标签：命中带该标签的节点
  assert.equal(keepNode('pages', 3, 100, ['阅读', '其他'], f({ tags })), true)
  assert.equal(keepNode('pages', 3, 100, [], f({ tags })), false)
  assert.equal(keepNode('pages', 3, 100, ['其他'], f({ tags })), false)
  // 标签空集 = 不筛标签
  assert.equal(keepNode('pages', 3, 100, [], f()), true)
  // 度数阈值：0 全过，1 隐藏孤岛
  assert.equal(keepNode('pages', 0, 100, [], f({ minDeg: 1 })), false)
  assert.equal(keepNode('pages', 1, 100, [], f({ minDeg: 1 })), true)
  assert.equal(keepNode('pages', 2, 100, [], f({ minDeg: 3 })), false)
  // 时间窗：mtime 超右端隐藏；悬空假节点 mtime 0 任何窗都过
  assert.equal(keepNode('pages', 2, 500, [], f({ timeMax: 400 })), false)
  assert.equal(keepNode('pages', 2, 400, [], f({ timeMax: 400 })), true)
  assert.equal(keepNode('', 2, 0, [], f({ timeMax: 400 })), true)
  // 维度叠加：全过才算过
  assert.equal(keepNode('pages', 2, 300, ['阅读'], f({ tags, minDeg: 1, timeMax: 400 })), true)
  assert.equal(keepNode('journal', 2, 300, ['阅读'], f({ tags, minDeg: 1, timeMax: 400, sel: new Set(['pages']) })), false)
})

test('dirChips / tagChips：计数降序，平局按名称；空清单为空', () => {
  assert.deepEqual(
    dirChips(['b', 'a', 'b', 'c', 'b', 'a']).map(c => [c.label, c.count]),
    [['b', 3], ['a', 2], ['c', 1]],
  )
  const tied = dirChips(['b', 'a'])
  assert.deepEqual(tied.map(c => c.label), ['a', 'b'], '平局按名称升序')
  assert.deepEqual(tagChips([[], []]), [])
  assert.deepEqual(
    tagChips([['x', 'y'], ['x']]).map(t => [t.tag, t.count]),
    [['x', 2], ['y', 1]],
  )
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

test('lodLevel：远景(<0.5)只画节点，中景(<1.2)hub 标签，近景全标签', () => {
  assert.equal(lodLevel(0.2), 0)
  assert.equal(lodLevel(0.49), 0)
  assert.equal(lodLevel(0.5), 1)
  assert.equal(lodLevel(1.19), 1)
  assert.equal(lodLevel(1.2), 2)
  assert.equal(lodLevel(3), 2)
})

test('inViewport：外扩 margin 后与画布相交算可见，屏幕外裁掉', () => {
  const m = 60
  assert.equal(inViewport(100, 100, 800, 500, m), true)
  assert.equal(inViewport(-30, 100, 800, 500, m), true, 'margin 内仍算可见（节点光晕/半径越过边缘）')
  assert.equal(inViewport(-61, 100, 800, 500, m), false)
  assert.equal(inViewport(100, -60, 800, 500, m), true)
  assert.equal(inViewport(100, 561, 800, 500, m), false)
  assert.equal(inViewport(100, 560, 800, 500, m), true)
})

test('recencyAlpha：近期亮(1) → 久远暗(floor)，clamp 越界与退化区间', () => {
  assert.equal(recencyAlpha(100, 0, 100), 1)
  assert.equal(recencyAlpha(0, 0, 100), 0.3)
  assert.ok(Math.abs(recencyAlpha(50, 0, 100) - 0.65) < 1e-9)
  assert.equal(recencyAlpha(-50, 0, 100), 0.3, '早于刻度起点（悬空 mtime 0）钳到底')
  assert.equal(recencyAlpha(150, 0, 100), 1, '晚于刻度终点钳到顶')
  assert.equal(recencyAlpha(5, 5, 5), 1, '退化区间不除零')
})

test('timeBounds：真实 mtime 的 min/max；空为 null；单点抬 1 秒防退化滑杆', () => {
  assert.equal(timeBounds([]), null)
  assert.deepEqual(timeBounds([300, 100, 200]), { min: 100, max: 300 })
  assert.deepEqual(timeBounds([7]), { min: 7, max: 8 })
})
