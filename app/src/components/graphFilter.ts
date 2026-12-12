/** 图谱筛选纯逻辑（2026-12-10 拆出：node --test 直测；GraphView 只消费）。T-63 扩为 目录前缀/标签/度数阈值/时间窗 + LOD/视口纯函数 */

/** 筛选选中集：空集 = 全部；成员 = 目录前缀（group 原文，'' = 根目录）或 '__orphan'（孤岛），可混选 */
export type GraphSel = Set<'__orphan' | string>

/** 节点是否落在筛选集里：空集全过；孤岛成员按度数 0 命中，其余按目录前缀精确命中 */
export function inSel(sel: GraphSel, group: string, degree: number): boolean {
  if (sel.size === 0) return true
  return sel.has('__orphan') ? degree === 0 || sel.has(group) : sel.has(group)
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

/** 目录前缀清单（group 原文；'' 根目录由显示层兜底文案）：按节点数降序，平局按名称 */
export function dirChips(groups: readonly string[]): ClusterChip[] {
  const acc = new Map<string, number>()
  for (const g of groups) acc.set(g, (acc.get(g) ?? 0) + 1)
  return [...acc]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, count], index) => ({ index, label, count }))
}

/** 标签清单（跨节点聚合）：按节点数降序，平局按名称 */
export function tagChips(nodeTags: readonly (readonly string[])[]): { tag: string; count: number }[] {
  const acc = new Map<string, number>()
  for (const ts of nodeTags) for (const t of ts) acc.set(t, (acc.get(t) ?? 0) + 1)
  return [...acc]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }))
}

/** 渲染层筛选（GRAPH-VIEW-01）：目录/标签/度数阈值/时间窗四维 AND；数据不动，只过滤绘制 */
export interface ViewFilter {
  /** 目录前缀 / 孤岛多选（inSel） */
  sel: GraphSel
  /** 标签多选；空集 = 全部 */
  tags: Set<string>
  /** 度数阈值：degree < minDeg 隐藏（0 = 全部；1 = 隐藏孤岛） */
  minDeg: number
  /** 生长滑杆右端（mtime 毫秒）：mtime > timeMax 隐藏；Infinity = 不限 */
  timeMax: number
}

/** 单节点是否通过渲染层筛选（目录/标签/度数/时间窗 AND） */
export function keepNode(group: string, degree: number, mtime: number, tags: readonly string[], f: ViewFilter): boolean {
  if (!inSel(f.sel, group, degree)) return false
  if (degree < f.minDeg) return false
  if (mtime > f.timeMax) return false
  return f.tags.size === 0 || tags.some(t => f.tags.has(t))
}

/** LOD 分级（缩放 k → 细节档）：0 远景只画节点（无标签无光晕）；1 中景 hub 标签；2 近景全标签 */
export function lodLevel(k: number): 0 | 1 | 2 {
  return k < 0.5 ? 0 : k < 1.2 ? 1 : 2
}

/** 视口裁剪（LOD-02）：屏幕坐标 (sx,sy) 外扩 margin 后与画布 [0,w]×[0,h] 相交才算可见 */
export function inViewport(sx: number, sy: number, w: number, h: number, margin: number): boolean {
  return sx >= -margin && sx <= w + margin && sy >= -margin && sy <= h + margin
}

/** 时间轴亮度梯度（近期亮 → 久远暗）：mtime 在 [min,max] 的线性位置映射到 [floor,1]；退化区间返回 1 */
export function recencyAlpha(mtime: number, min: number, max: number, floor = 0.3): number {
  if (max <= min) return 1
  const t = (mtime - min) / (max - min)
  return floor + (1 - floor) * Math.min(1, Math.max(0, t))
}

/** 时间轴刻度：真实笔记 mtime（毫秒）的 [min,max]；空清单返回 null（滑杆不渲染）；单点时 max 抬 1 秒防退化 */
export function timeBounds(mtimes: readonly number[]): { min: number; max: number } | null {
  if (mtimes.length === 0) return null
  let min = Infinity
  let max = -Infinity
  for (const m of mtimes) {
    if (m < min) min = m
    if (m > max) max = m
  }
  return min === max ? { min, max: max + 1 } : { min, max }
}
