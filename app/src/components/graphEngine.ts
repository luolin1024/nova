import type { GraphData } from '../lib/backend'
import {
  DIM_ALPHA,
  EDGE_ALPHA,
  LABEL_LIMIT,
  clusterIndex,
  drawLabel,
  graphTokens,
  labelBox,
  nodeRadius,
  pickLabels,
  type GraphTokens,
} from './graphTokens'
import { inViewport, lodLevel, recencyAlpha } from './graphFilter'

/** 视口裁剪外扩：盖住最大节点半径 + 光晕 + 高亮圈（T-63 LOD-02） */
const CULL_PAD = 60

/**
 * 全局 / 局部图谱共用的 2D 力导向画布引擎（自 GraphView 抽出，PRD P1-4）：
 * 缩放（滚轮）、平移（空白处拖拽）、拖拽节点固定、悬停高亮一跳、点击打开、聚焦节点常驻高亮。
 * 颜色全部经 `graphTokens` 从已生效的样式读出，主题切换后自动重读。
 */
export interface EngineNode {
  id: number
  path: string
  title: string
  group: string
  cluster: number
  /** 全库度数（按传入的整图边算，不受子图裁剪影响） */
  degree: number
  /** 悬空链接的假节点（目标不存在）：虚线空心，点击重建 */
  dangling: boolean
  /** 文件 mtime（毫秒）；悬空假节点为 0（时间轴亮度按最旧端处理） */
  mtime: number
  /** 库内标签（时间轴之外的标签筛选在 GraphView 侧，引擎只透传给可见性回调） */
  tags: string[]
  x: number
  y: number
  vx: number
  vy: number
  /** 拖拽期间固定不参与松弛 */
  fixed: boolean
  /** 淡入淡出系数 0–1 */
  appear: number
}

export interface GraphEngineOptions {
  data: GraphData
  /** 额外的可见性过滤（全局视图的簇筛选 / 节点搜索），每个模拟帧调用；不传 = 全部可见 */
  visible?: (n: EngineNode) => boolean
  /** 常驻高亮并放在画面中心的节点路径（局部图谱的当前笔记） */
  focusPath?: string | null
  /** 时间轴亮度轴（全局图谱的生长滑杆）：真实 mtime 的 [min,max]（秒）；null/缺省 = 不做新旧明暗 */
  timeline?: () => { min: number; max: number } | null
  onOpen: (path: string) => void
  onRecreate: (path: string) => void
}

export interface GraphEngine {
  /** F：把可见节点收进视野 */
  fit(): void
  /** 0：缩放与位置复位 */
  reset(): void
  /** Space：暂停 / 继续力导向 */
  toggle(): void
  destroy(): void
}

export function createGraphEngine(host: HTMLElement, opts: GraphEngineOptions): GraphEngine {
  const cv = document.createElement('canvas')
  host.replaceChildren(cv)
  const ctx = cv.getContext('2d')
  if (!ctx) return { fit() {}, reset() {}, toggle() {}, destroy() {} }
  // 下面的函数声明里拿不到上面的收窄，另起一个已收窄的别名
  const g = ctx
  const dpr = Math.min(devicePixelRatio, 2)
  let tokens: GraphTokens = graphTokens(host)

  const { data } = opts
  // 布局数据延迟到拿到首个非零尺寸才建（PRD 验收 4 打回修复）：host 隐藏时（局部图谱芯片
  // 「隐藏→展开」的真实路径）clientWidth 是 0，按旧写法会落到 800×500 假尺寸，展开后节点漂出视口
  let started = false
  let sim: EngineNode[] = []
  let byId = new Map<number, EngineNode>()
  let edges: { a: EngineNode; b: EngineNode }[] = []
  let neighborsOf = new Map<number, Set<number>>()
  let focus: EngineNode | null = null

  let w = 0
  let h = 0
  let tx = 0, ty = 0, k = 1
  let hover: EngineNode | null = null
  let drag: { n: EngineNode; moved: number; lx: number; ly: number } | null = null
  let pan: { x: number; y: number } | null = null
  let cancelled = false
  let running = true
  /** 力导向强度：从 1 衰减到下限，布局稳定后不再抖动 */
  let alpha = 1
  let frame = 0

  const visible = (n: EngineNode) => !opts.visible || opts.visible(n)

  // 悬停一跳外淡出。必须是 const 声明（let 变量在此之后才赋值没关系，它只在调用时读），
  // 且必须排在下面那次同步 `resize()` 之前：host 挂载时已可见（全局图谱）会立刻走
  // init → loop → draw，draw 里就要用它——曾排在 resize 之后，首帧撞上 TDZ
  // 「Cannot access 'faded' before initialization」炸掉整屏（全局图谱不可用的根因）。
  const faded = (n: EngineNode) => !!hover && n !== hover && n !== focus && !neighborsOf.get(hover.id)?.has(n.id)

  /** host 有了真实尺寸才建 sim 并起绘制循环；聚焦节点钉在画面中心 */
  function init() {
    started = true
    w = host.clientWidth || 800
    h = host.clientHeight || 500
    sim = data.nodes.map((n, i) => {
      const ang = (i / Math.max(1, data.nodes.length)) * Math.PI * 2
      return {
        id: n.id, path: n.path, title: n.title, group: n.group, cluster: clusterIndex(n.group),
        degree: 0,
        dangling: !!n.dangling,
        // mtime/tags 缺省兜底：sidecar 旧版本（未带这两个字段）时按孤立最旧节点处理，不炸渲染
        mtime: n.mtime ?? 0,
        tags: n.tags ?? [],
        x: Math.cos(ang) * 120 + (Math.random() - 0.5) * 60,
        y: Math.sin(ang) * 120 + (Math.random() - 0.5) * 60,
        vx: 0, vy: 0, fixed: false, appear: 0,
      }
    })
    byId = new Map(sim.map(n => [n.id, n]))
    edges = data.edges
      .filter(e => byId.has(e.src) && byId.has(e.dst))
      .map(e => ({ a: byId.get(e.src)!, b: byId.get(e.dst)! }))
    neighborsOf = new Map<number, Set<number>>()
    edges.forEach(e => {
      if (!neighborsOf.has(e.a.id)) neighborsOf.set(e.a.id, new Set())
      if (!neighborsOf.has(e.b.id)) neighborsOf.set(e.b.id, new Set())
      neighborsOf.get(e.a.id)!.add(e.b.id)
      neighborsOf.get(e.b.id)!.add(e.a.id)
    })
    edges.forEach(e => {
      e.a.degree++; e.b.degree++
    })
    focus = opts.focusPath ? sim.find(n => n.path === opts.focusPath && !n.dangling) ?? null : null
    // 聚焦节点放中心，初始半径在小容器里收缩（局部图谱高约 220）
    const spread = Math.max(60, Math.min(120, Math.min(w / 3.5, h / 2.8)))
    sim.forEach((n, i) => {
      if (n === focus) { n.x = 0; n.y = 0; return }
      const ang = (i / Math.max(1, sim.length)) * Math.PI * 2
      n.x = Math.cos(ang) * spread + (Math.random() - 0.5) * 40
      n.y = Math.sin(ang) * spread + (Math.random() - 0.5) * 40
    })
    tx = w / 2
    ty = h / 2
    loop()
  }

  function reanchor(dw: number, dh: number) {
    if (focus) {
      // 聚焦节点（局部图谱的当前笔记）以它为中心重新居中，缩放不变
      tx = w / 2 - focus.x * k
      ty = h / 2 - focus.y * k
    } else if (dw || dh) {
      // 无聚焦（全库图谱）：按尺寸增量平移半个差值，视野不因窗口变化漂走
      tx += dw / 2
      ty += dh / 2
    }
  }

  function resize() {
    const nw = host.clientWidth
    const nh = host.clientHeight
    if (!nw || !nh) return // 隐藏 / 未布局：挂起，等首个非零尺寸
    if (!started) {
      init()
    }
    const dw = nw - w, dh = nh - h
    w = nw
    h = nh
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
    cv.style.width = `${w}px`
    cv.style.height = `${h}px`
    reanchor(dw, dh)
  }
  resize()
  const ro = new ResizeObserver(resize)
  ro.observe(host)

  // 主题切换：只重读 Token，不重建布局
  const theme = new MutationObserver(() => {
    tokens = graphTokens(host)
  })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  // ponytail: 两两斥力是 O(n²)，每帧重算；超过约 2,000 个可见节点时改用四叉树 Barnes-Hut
  function tick() {
    if (!running) return
    alpha = Math.max(0.04, alpha * 0.99)
    // T-63 性能：可见清单每帧取一次，两两斥力只在可见节点间配对——
    // 隐藏节点（筛选/时间窗）不再进内层循环（旧写法每个可见节点要陪全部节点跑一遍 Set 探测）
    const visArr = sim.filter(visible)
    const vis = new Set(visArr.map(n => n.id))
    for (let i = 0; i < visArr.length; i++) {
      const a = visArr[i]
      for (let j = i + 1; j < visArr.length; j++) {
        const b = visArr[j]
        let dx = a.x - b.x, dy = a.y - b.y
        let d2 = dx * dx + dy * dy
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1 }
        const d = Math.sqrt(d2)
        const f = (3600 / d2) * 0.016 * alpha
        const ux = dx / d, uy = dy / d
        a.vx += ux * f; a.vy += uy * f
        b.vx -= ux * f; b.vy -= uy * f
      }
    }
    edges.forEach(e => {
      if (!vis.has(e.a.id) || !vis.has(e.b.id)) return
      const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y
      const d = Math.hypot(dx, dy) || 0.01
      const f = (d - 130) * 0.015 * alpha
      e.a.vx += (dx / d) * f; e.a.vy += (dy / d) * f
      e.b.vx -= (dx / d) * f; e.b.vy -= (dy / d) * f
    })
    visArr.forEach(n => {
      n.vx -= n.x * 0.0006 * alpha; n.vy -= n.y * 0.0006 * alpha
      if (n === focus) return // 聚焦节点钉在画面中心
      if (n.fixed) { n.vx = 0; n.vy = 0; return }
      n.vx *= 0.84; n.vy *= 0.84
      n.x += n.vx; n.y += n.vy
    })
  }

  function draw() {
    const t = tokens
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)
    // T-63 LOD：远景只画节点（无标签无光晕）；视口外的节点/两端出界边不渲染
    const lod = lodLevel(k)
    const axis = opts.timeline?.() ?? null
    const shade = (n: EngineNode) => (axis ? recencyAlpha(n.mtime, axis.min, axis.max) : 1)
    const visArr = sim.filter(n => visible(n) && n.appear > 0.03)
    const vis = new Set(visArr.map(n => n.id))

    g.save()
    g.translate(tx, ty)
    g.scale(k, k)
    edges.forEach(e => {
      if (!vis.has(e.a.id) || !vis.has(e.b.id)) return
      const A = e.a, B = e.b
      const ax = tx + A.x * k, ay = ty + A.y * k, bx = tx + B.x * k, by = ty + B.y * k
      if (!inViewport(ax, ay, w, h, CULL_PAD) && !inViewport(bx, by, w, h, CULL_PAD)) return
      const on = Math.min(A.appear, B.appear)
      const hi = hover && (hover === A || hover === B)
      const dim = hover && !hi && (faded(A) || faded(B))
      g.globalAlpha = EDGE_ALPHA * on * (hi ? 2.6 : dim ? DIM_ALPHA : 1) * Math.min(shade(A), shade(B))
      g.strokeStyle = hi ? t.active : t.edge
      g.lineWidth = (hi ? 1.5 : 1) / k
      g.beginPath(); g.moveTo(A.x, A.y); g.lineTo(B.x, B.y); g.stroke()
    })

    visArr.forEach(n => {
      if (!inViewport(tx + n.x * k, ty + n.y * k, w, h, CULL_PAD)) return
      const color = n.degree === 0 ? t.orphan : t.clusters[n.cluster]
      const r = nodeRadius(n.degree) * (0.4 + 0.6 * (n.appear)) * (hover === n ? 1.15 : 1)
      g.globalAlpha = (faded(n) ? DIM_ALPHA : 1) * shade(n)
      g.beginPath(); g.arc(n.x, n.y, r, 0, Math.PI * 2)
      if (n.dangling) {
        // 悬空链接的假节点：虚线空心（F4），与实心笔记和普通孤岛都区分
        g.setLineDash([4, 3])
        g.lineWidth = 1.5 / k
        g.strokeStyle = t.orphan
        g.stroke()
        g.setLineDash([])
      } else if (n.degree === 0) {
        // 孤岛：空心 + graph.orphan，靠形状和实心节点区分
        g.lineWidth = 1.5 / k
        g.strokeStyle = color
        g.stroke()
      } else {
        // 柔和光晕：阴影即光晕，hub 更亮；远景档关光晕——阴影是画布上最贵的调用
        if (lod > 0) {
          g.shadowColor = color
          g.shadowBlur = n.degree >= 4 ? 18 : 10
        }
        g.fillStyle = color
        g.fill()
        g.shadowBlur = 0
      }
      if (hover === n || n === focus) {
        // 指针悬停与聚焦节点（局部图谱的当前笔记）共用一圈高亮
        g.beginPath(); g.arc(n.x, n.y, r + 4, 0, Math.PI * 2)
        g.strokeStyle = t.active
        g.lineWidth = 1.5 / k
        g.stroke()
      }
    })
    g.restore()
    g.globalAlpha = 1

    // 标签在屏幕坐标里画：字号不随缩放变。lod 0 不显示；lod 1 只显示 hub；lod 2 全部候选，碰撞剔除
    if (lod === 0) return
    const labeled = visArr.filter(n => n.appear > 0.5)
    const sorted = labeled.map(n => n.degree).sort((a, b) => a - b)
    const hubDegree = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] ?? 0
    const candidates = labeled.filter(n => lod === 2 || n.degree >= hubDegree).sort((a, b) => b.degree - a.degree)
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.font = `11px ${t.font}`
    g.textAlign = 'center'
    const picked = pickLabels(candidates, n => {
      const sx = tx + n.x * k, sy = ty + n.y * k
      if (sx < -40 || sx > w + 40 || sy < -20 || sy > h + 20) return null
      return labelBox(g, n.title, sx, sy + nodeRadius(n.degree) * k + 12)
    }, LABEL_LIMIT)
    picked.forEach(n => {
      g.globalAlpha = (faded(n) ? DIM_ALPHA : 1) * shade(n)
      drawLabel(g, n.title, tx + n.x * k, ty + n.y * k + nodeRadius(n.degree) * k + 12, hover === n || n === focus || n.degree >= hubDegree ? t.labelHub : t.label, t.labelBg)
    })
    g.globalAlpha = 1
  }

  // appear 走淡入：可见性变化的节点平滑出现 / 消失（放进节点对象上的可写字段）
  function fadeStep() {
    const vis = new Set(sim.filter(visible).map(n => n.id))
    for (const n of sim) {
      const want = vis.has(n.id) ? 1 : 0
      const cur = n.appear
      n.appear = cur + (want - cur) * (want ? 0.1 : 0.12)
    }
  }

  function loop() {
    if (cancelled) return
    fadeStep()
    tick()
    draw()
    frame = requestAnimationFrame(loop)
  }

  const toWorld = (cx: number, cy: number) => ({ x: (cx - tx) / k, y: (cy - ty) / k })
  const hit = (cx: number, cy: number) => {
    const wpt = toWorld(cx, cy)
    let best: EngineNode | null = null, bd = 1e9
    sim.forEach(n => {
      if (!visible(n) || (n.appear) < 0.5) return
      const d = Math.hypot(wpt.x - n.x, wpt.y - n.y)
      const reach = nodeRadius(n.degree) + 5
      if (d < reach && d < bd) { best = n; bd = d }
    })
    // 赋值发生在回调里，类型系统看不到，这里显式还原类型
    return best as EngineNode | null
  }

  function onDown(e: PointerEvent) {
    const rect = cv.getBoundingClientRect()
    const n = hit(e.clientX - rect.left, e.clientY - rect.top)
    if (n) {
      drag = { n, moved: 0, lx: e.clientX, ly: e.clientY }
      n.fixed = true
      try { cv.setPointerCapture(e.pointerId) } catch { /* 指针已释放 */ }
    } else {
      pan = { x: e.clientX, y: e.clientY }
    }
    cv.style.cursor = 'grabbing'
  }
  function onMove(e: PointerEvent) {
    const rect = cv.getBoundingClientRect()
    const cx = e.clientX - rect.left, cy = e.clientY - rect.top
    if (drag) {
      drag.moved += Math.abs(e.clientX - drag.lx) + Math.abs(e.clientY - drag.ly)
      const wpt = toWorld(cx, cy)
      drag.n.x = wpt.x; drag.n.y = wpt.y
      drag.n.vx = 0; drag.n.vy = 0
      drag.lx = e.clientX; drag.ly = e.clientY
    } else if (pan) {
      tx += e.clientX - pan.x; ty += e.clientY - pan.y
      pan = { x: e.clientX, y: e.clientY }
    } else {
      hover = hit(cx, cy)
      cv.style.cursor = hover ? 'pointer' : 'grab'
      cv.title = hover
        ? hover.dangling
          ? `${hover.title} · 悬空链接 · 点击重建`
          : `${hover.title} · ${hover.degree} 链接 · ${hover.group || '根目录'}`
        : ''
    }
  }
  function onUp() {
    const held = drag
    if (held) {
      // 松手后这一片重新松弛，把周围的节点推开
      alpha = Math.max(alpha, 0.5)
      drag = null
      // 没怎么移动 = 点击：打开这篇笔记；悬空节点则一键重建（F4）
      if (held.moved < 6) {
        if (held.n.dangling) opts.onRecreate(held.n.path)
        else opts.onOpen(held.n.path)
        return
      }
      held.n.fixed = false
    }
    pan = null
    cv.style.cursor = 'grab'
  }
  function onWheel(e: WheelEvent) {
    e.preventDefault()
    const rect = cv.getBoundingClientRect()
    const cx = e.clientX - rect.left, cy = e.clientY - rect.top
    const old = k
    k = Math.min(3, Math.max(0.35, k * (e.deltaY < 0 ? 1.1 : 0.9)))
    tx = cx - (cx - tx) * (k / old)
    ty = cy - (cy - ty) * (k / old)
  }
  const onLeave = () => {
    hover = null
    cv.style.cursor = 'grab'
  }
  cv.addEventListener('pointerdown', onDown)
  cv.addEventListener('pointermove', onMove)
  cv.addEventListener('pointerup', onUp)
  cv.addEventListener('wheel', onWheel, { passive: false })
  cv.addEventListener('pointerleave', onLeave)

  return {
    fit: () => {
      if (!started) return
      const vis = sim.filter(visible)
      if (!vis.length) return
      const xs = vis.map(n => n.x), ys = vis.map(n => n.y)
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
      const bw = Math.max(80, maxX - minX + 160), bh = Math.max(80, maxY - minY + 120)
      k = Math.min(2, Math.min(w / bw, h / bh))
      tx = w / 2 - ((minX + maxX) / 2) * k
      ty = h / 2 - ((minY + maxY) / 2) * k
    },
    reset: () => {
      if (!started) return
      k = 1
      tx = w / 2
      ty = h / 2
    },
    toggle: () => {
      if (!started) return
      running = !running
    },
    destroy: () => {
      cancelled = true
      cancelAnimationFrame(frame)
      ro.disconnect()
      theme.disconnect()
      cv.removeEventListener('pointerdown', onDown)
      cv.removeEventListener('pointermove', onMove)
      cv.removeEventListener('pointerup', onUp)
      cv.removeEventListener('wheel', onWheel)
      cv.removeEventListener('pointerleave', onLeave)
    },
  }
}
