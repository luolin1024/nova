/** 图谱筛选纯逻辑（2026-12-10 拆出：node --test 直测；GraphView 只消费） */

/** 筛选选中集：空集 = 全部；成员 = 簇序号或 '__orphan'（孤岛），可混选 */
export type GraphSel = Set<'__orphan' | number>

/** 节点是否落在筛选集里：空集全过；孤岛成员按度数 0 命中，簇成员按所属目录簇命中 */
export function inSel(sel: GraphSel, group: string, degree: number): boolean {
  if (sel.size === 0) return true
  const c = clusterOf(group)
  return sel.has('__orphan') ? degree === 0 || sel.has(c) : sel.has(c)
}

const clusterOf = (group: string): number => {
  // 与 graphTokens.clusterIndex 同一散列口径，这里复制实现避免把画布 Token 拖进纯逻辑测试
  let h = 0
  for (let i = 0; i < group.length; i++) h = (h * 31 + group.charCodeAt(i)) | 0
  return Math.abs(h) % 8
}

export interface ClusterChip {
  index: number
  label: string
  /** 该簇节点数（top5 排序依据） */
  count: number
}

/**
 * 分组 chip 拆分：按节点数取前 5 常驻，其余进「筛选」下拉（平局按簇序号稳定排序）。
 * 簇总数 ≤ top 时 rest 为空清单，下拉不渲染。
 */
export function splitClusters(
  clusters: ClusterChip[],
  top = 5,
): { top: ClusterChip[]; rest: ClusterChip[] } {
  const byCount = [...clusters].sort((a, b) => b.count - a.count || a.index - b.index)
  const topSet = new Set(byCount.slice(0, top).map(c => c.index))
  return {
    top: clusters.filter(c => topSet.has(c.index)).sort((a, b) => b.count - a.count || a.index - b.index),
    rest: clusters.filter(c => !topSet.has(c.index)),
  }
}
