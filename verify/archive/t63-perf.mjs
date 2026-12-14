// T-63 流畅度对比（1.5k 合成节点）：经 vite dev 直连引擎模块，三档场景测 rAF 回调耗时
// 用法：node verify/run-t63/perf.mjs
import pw from '../../app/node_modules/.pnpm/@playwright+test@1.65.2/node_modules/@playwright/test/index.js'
const { chromium } = pw

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
await page.goto('http://localhost:1420/', { waitUntil: 'load' })
const r = await page.evaluate(async () => {
  const sleep = ms => new Promise(res => setTimeout(res, ms))
  const mod = await import('/src/components/graphEngine.ts')
  const filterMod = await import('/src/components/graphFilter.ts')
  const N = 1500
  const nodes = []
  for (let i = 0; i < N; i++) {
    const group = ['projects', 'journal', 'reading', 'research', 'people', 'archive'][i % 6]
    nodes.push({ id: i + 1, path: `${group}/${i}.md`, title: `节点${i}`, group, dangling: false, mtime: 1700000000000 + i * 60000, tags: [] })
  }
  const edges = []
  for (let i = 1; i < N; i++) {
    const hub = Math.max(1, Math.floor(Math.pow(Math.random(), 3) * 60))
    edges.push({ src: i + 1, dst: hub })
    if (i % 2 === 0) edges.push({ src: i + 1, dst: Math.max(1, i - 1) })
  }
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#fff'
  document.body.appendChild(host)
  const frames = []
  const origRAF = window.requestAnimationFrame
  window.requestAnimationFrame = cb => origRAF(t => { const t0 = performance.now(); cb(t); frames.push(performance.now() - t0) })
  const engine = mod.createGraphEngine(host, {
    data: { nodes, edges },
    timeline: () => ({ min: 1700000000000, max: 1700000000000 + N * 60000 }),
    onOpen: () => {}, onRecreate: () => {},
  })
  const measure = async label => {
    frames.length = 0
    await sleep(2500)
    const xs = [...frames].sort((a, b) => a - b)
    return {
      label,
      n: xs.length,
      avgMs: +(xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length)).toFixed(2),
      p95Ms: +(xs[Math.floor(xs.length * 0.95)] ?? 0).toFixed(2),
    }
  }
  engine.fit()
  await sleep(400)
  const near = await measure('near-k1-all-labels') // 近景 tier2：全标签 + 光晕
  const cv = host.querySelector('canvas')
  const rect = cv.getBoundingClientRect()
  for (let i = 0; i < 10; i++) {
    cv.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, deltaY: 400 }))
    await sleep(40)
  }
  const far = await measure('far-k<0.5-cull') // 远景 tier0：无标签无光晕 + 视口裁剪
  const opts = { bubbles: true, pointerId: 9, pointerType: 'mouse', buttons: 1 }
  cv.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: rect.left + 10, clientY: rect.top + rect.height / 2 }))
  for (let i = 1; i <= 10; i++) {
    cv.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: rect.left + 10 + i * 130, clientY: rect.top + rect.height / 2 }))
    await sleep(20)
  }
  cv.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: rect.left + 1310, clientY: rect.top + rect.height / 2 }))
  await sleep(300)
  const off = await measure('panned-offscreen') // 全部节点出视口：只剩裁剪判定
  window.requestAnimationFrame = origRAF
  engine.destroy()
  host.remove()
  return { lod40: filterMod.lodLevel(0.4), near, far, off }
})
console.log(JSON.stringify(r))
await browser.close()
