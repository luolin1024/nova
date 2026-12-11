/** 图谱共用的视觉规则（24 §9）：颜色全部从 Token 读取，画布里不出现裸色值 */

/** 边：宽 1，透明度 0.35 */
export const EDGE_ALPHA = 0.35
/** 悬停时非一跳邻居的透明度 */
export const DIM_ALPHA = 0.25
/** 同屏最多显示的标签数 */
export const LABEL_LIMIT = 60

export interface GraphTokens {
  /** 簇色 1–8，按所属目录稳定取色 */
  clusters: string[]
  node: string
  orphan: string
  edge: string
  label: string
  labelHub: string
  /** 标签底色；浅色为 transparent */
  labelBg: string
  active: string
  font: string
}

/** 从已生效的样式中读出图谱 Token；主题切换后重读即可换色 */
export function graphTokens(el: Element): GraphTokens {
  const cs = getComputedStyle(el)
  const read = (name: string) => cs.getPropertyValue(name).trim()
  return {
    clusters: Array.from({ length: 8 }, (_, i) => read(`--nova-color-graph-cluster-${i + 1}`)),
    node: read('--nova-color-graph-node'),
    orphan: read('--nova-color-graph-orphan'),
    edge: read('--nova-color-graph-edge'),
    label: read('--nova-color-graph-label'),
    labelHub: read('--nova-color-graph-label-hub'),
    labelBg: read('--nova-color-graph-label-bg'),
    active: read('--nova-color-graph-active'),
    font: cs.fontFamily,
  }
}

/** 节点半径 r = clamp(3, 3 + 2.2·ln(1 + degree), 14) */
export function nodeRadius(degree: number): number {
  return Math.min(14, 3 + 2.2 * Math.log(1 + degree))
}

/** 所属目录 → 簇序号 0–7；同一目录永远同色 */
export function clusterIndex(group: string): number {
  let h = 0
  for (let i = 0; i < group.length; i++) h = (h * 31 + group.charCodeAt(i)) >>> 0
  return h % 8
}

export function clusterColor(group: string, tokens: GraphTokens): string {
  return tokens.clusters[clusterIndex(group)]
}

/** 两个 [x1, y1, x2, y2] 包围盒在各自外扩 pad 像素后是否相交 */
export function overlaps(a: number[], b: number[], pad = 2): boolean {
  return a[0] - pad < b[2] && a[2] + pad > b[0] && a[1] - pad < b[3] && a[3] + pad > b[1]
}

/** 居中标签的包围盒 [x1, y1, x2, y2]：文字以 x 居中、基线在 y；需先设好 ctx.font */
export function labelBox(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): number[] {
  const w = Math.ceil(ctx.measureText(text).width) + 6
  return [x - w / 2, y - 11, x + w / 2, y + 3]
}

/** 画居中标签；bg 非 transparent 时先垫一层底（暗色用） */
export function drawLabel(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  color: string,
  bg: string,
): void {
  if (bg && bg !== 'transparent') {
    const [x1, y1, x2, y2] = labelBox(ctx, text, x, y)
    ctx.fillStyle = bg
    ctx.fillRect(x1, y1, x2 - x1, y2 - y1)
  }
  ctx.fillStyle = color
  ctx.fillText(text, x, y)
}

/**
 * 标签碰撞剔除：按顺序逐个尝试，放得下（不与已放置的相交）才保留，最多 limit 个。
 * boxOf 返回 null 表示该标签不该显示（在屏幕外等）。
 */
export function pickLabels<T>(candidates: T[], boxOf: (t: T) => number[] | null, limit: number): T[] {
  const placed: number[][] = []
  const picked: T[] = []
  for (const c of candidates) {
    if (picked.length >= limit) break
    const box = boxOf(c)
    if (!box || placed.some(b => overlaps(b, box))) continue
    placed.push(box)
    picked.push(c)
  }
  return picked
}
