// 全局图谱（Ctrl+G）全交互 CDP 实测（打包版「全局图谱不可用」回归修复验证）：
//   ① 打开有节点：dialog/canvas 真实尺寸、画布有墨迹、stats 非空
//   ② 滚轮缩放、空白处平移、拖拽节点固定（松手后节点留在落点）
//   ③ 簇筛选与孤岛筛选（noMatch 兜底）+ 重置筛选；搜索过滤节点
//   ④ 列表视图切换与点击打开笔记（onOpen 接线）
//   ⑤ Esc 关闭 / Ctrl+G 重开
//   ⑥ 无新增 console error / 未捕获异常（第三方 warning 不计）
// 先启动带 --remote-debugging-port=9345 的 app.exe（隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER）
const PORT = 9345
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function evalJs(ws, expression) {
  return new Promise((resolve, reject) => {
    const id = ws._nextId++
    const onMsg = ev => {
      const m = JSON.parse(ev.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (m.error) reject(new Error(m.error.message))
        else if (m.result.exceptionDetails) reject(new Error('page eval: ' + JSON.stringify(m.result.exceptionDetails).slice(0, 600)))
        else resolve(m.result.result?.value)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
  })
}

const results = []
function record(name, ok, detail) {
  results.push({ name, ok })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 300) : ''}`)
}

/** 画布上的节点blob：一次读回全画布像素，取局部墨迹密度最高的采样点（节点是多像素实心，
 *  边只有 1–2px 宽，密度判据可把节点和边区分开）。返回 CSS 坐标（相对 canvas）。 */
const findNodeBlob = `() => {
  const cv = document.querySelector('[role="dialog"][aria-label="知识图谱"] canvas')
  if (!cv) return null
  const dpr = devicePixelRatio
  const img = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data
  const step = 8
  const pts = []
  for (let x = 0; x < cv.width; x += step) for (let y = 0; y < cv.height; y += step) {
    if (img[(y * cv.width + x) * 4 + 3] > 0) pts.push([x, y])
  }
  if (!pts.length) return null
  let best = null, bestD = -1
  for (const [x, y] of pts) {
    let d = 0
    for (const [px, py] of pts) if (Math.abs(px - x) <= step * 3 && Math.abs(py - y) <= step * 3) d++
    if (d > bestD) { bestD = d; best = [x, y] }
  }
  const r = cv.getBoundingClientRect()
  return { x: r.left + best[0] / dpr, y: r.top + best[1] / dpr, density: bestD, samples: pts.length }
}`

async function main() {
  let list
  for (let i = 0; i < 30; i++) {
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) break
    } catch {}
    await sleep(1000)
  }
  const page = list?.find(t => t.type === 'page')
  if (!page) throw new Error('没有可连接的页面 target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  ws._nextId = 1

  const errors = []
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data)
    if (m.method === 'Runtime.exceptionThrown')
      errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
      errors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300))
  })
  ws.send(JSON.stringify({ id: ws._nextId++, method: 'Runtime.enable' }))

  const ctrlG = () => evalJs(ws, `(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true, cancelable: true }))
  })()`)

  // 等示例库加载完成（last_vault 自动进入）
  const ready = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const v = document.querySelector('.ProseMirror')
      if (v && v.textContent.length > 0) return true
    }
    return false
  })()`)
  record('vault-loaded', ready === true)

  // ① Ctrl+G 打开：dialog + 真实尺寸 canvas + 墨迹 + stats（先 Esc 归位：脚本重跑时上次可能停在打开态）
  await evalJs(ws, `(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })()`)
  await sleep(500)
  await ctrlG()
  const open1 = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    await sleep(2500) // 淡入到 appear>0.5，可命中
    const dlg = document.querySelector('[role="dialog"][aria-label="知识图谱"]')
    const cv = dlg?.querySelector('canvas')
    if (!dlg || !cv) return { dialog: !!dlg }
    const g = cv.getContext('2d')
    let hit = 0
    for (let x = 0; x < 64; x++) for (let y = 0; y < 36; y++) {
      if (g.getImageData(Math.round(cv.width * x / 64), Math.round(cv.height * y / 36), 1, 1).data[3] > 0) hit++
    }
    const host = cv.parentElement
    return {
      dialog: true, cvW: cv.width, cvH: cv.height,
      hostW: host.clientWidth, hostH: host.clientHeight,
      inkRatio: hit / (64 * 36),
      stats: dlg.querySelector('header .tabular-nums')?.textContent ?? '',
      fallbackSize: cv.width === 300 || cv.width === 800 || cv.height === 500,
    }
  })()`)
  record(
    'graph-opens-with-nodes',
    open1.dialog && open1.cvW === open1.hostW && open1.cvH === open1.hostH && !open1.fallbackSize && open1.inkRatio > 0.01 && /篇/.test(open1.stats),
    open1,
  )

  // ② 滚轮缩放：画面变化
  const zoom = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const cv = document.querySelector('[role="dialog"][aria-label="知识图谱"] canvas')
    const before = cv.toDataURL()
    const r = cv.getBoundingClientRect()
    cv.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, deltaY: -120 }))
    await sleep(400)
    return { changed: cv.toDataURL() !== before }
  })()`)
  record('wheel-zoom-changes-view', zoom.changed, zoom)

  // ③ 空白处平移：画面变化（角落，fit 之后一般无节点）
  const pan = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const cv = document.querySelector('[role="dialog"][aria-label="知识图谱"] canvas')
    const before = cv.toDataURL()
    const r = cv.getBoundingClientRect()
    const opts = { bubbles: true, pointerId: 1, pointerType: 'mouse', buttons: 1 }
    cv.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: r.left + 6, clientY: r.top + r.height - 6 }))
    for (let i = 1; i <= 8; i++) {
      cv.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: r.left + 6 + i * 18, clientY: r.top + r.height - 6 - i * 5 }))
      await sleep(25)
    }
    cv.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: r.left + 150, clientY: r.top + r.height - 46 }))
    await sleep(400)
    return { changed: cv.toDataURL() !== before }
  })()`)
  record('pan-moves-view', pan.changed, pan)

  // ④ 拖拽节点固定：按住墨迹密度最高的 blob 拖到别处，松手后落点有墨（节点跟手并被固定）
  const dragNode = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const findBlob = ${findNodeBlob}
    const b = findBlob()
    if (!b || b.density < 6) return { error: 'no node blob', b }
    const cv = document.querySelector('[role="dialog"][aria-label="知识图谱"] canvas')
    const r = cv.getBoundingClientRect()
    const g = cv.getContext('2d')
    const dpr = devicePixelRatio
    const px = (x, y) => g.getImageData(Math.round((x - r.left) * dpr), Math.round((y - r.top) * dpr), 1, 1).data[3]
    const opts = { bubbles: true, pointerId: 1, pointerType: 'mouse', buttons: 1 }
    const dx = 90, dy = 40
    cv.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: b.x, clientY: b.y }))
    for (let i = 1; i <= 6; i++) {
      cv.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: b.x + (dx * i) / 6, clientY: b.y + (dy * i) / 6 }))
      await sleep(35)
    }
    cv.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: b.x + dx, clientY: b.y + dy }))
    await sleep(600) // 松手重松弛：节点固定在落点附近
    const at = px(b.x + dx, b.y + dy)
    const near = [0, -10, 10].some(ox => [0, -10, 10].some(oy => px(b.x + dx + ox, b.y + dy + oy) > 0))
    return { blob: { density: b.density, samples: b.samples }, inkAtDrop: at, inkNearDrop: near }
  })()`)
  record('node-drag-pins-at-drop-point', !dragNode.error && dragNode.inkNearDrop === true, dragNode)

  // ⑤ 簇筛选：stats 变化；孤岛筛选：noMatch 兜底；重置筛选恢复
  const filterSeq = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const stats = () => document.querySelector('[role="dialog"][aria-label="知识图谱"] header .tabular-nums')?.textContent ?? ''
    const all = stats()
    const chips = [...document.querySelectorAll('[role="dialog"][aria-label="知识图谱"] header button')].filter(b => b.getAttribute('aria-pressed') !== null && b.textContent?.trim() !== '全部' && b.textContent?.trim() !== '列表视图' && b.textContent?.trim() !== '孤岛')
    const cluster = chips[0]
    if (!cluster) return { error: 'no cluster chip', all }
    cluster.click()
    await sleep(600)
    const clusterStats = stats()
    const orphanChip = [...document.querySelectorAll('[role="dialog"][aria-label="知识图谱"] header button')].find(b => b.textContent?.trim() === '孤岛')
    orphanChip.click()
    await sleep(600)
    const noMatch = document.body.textContent.includes('当前筛选没有匹配节点')
    const resetBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '重置筛选')
    resetBtn?.click()
    await sleep(600)
    return { all, clusterLabel: cluster.textContent?.trim(), clusterStats, filtered: clusterStats !== all, noMatch, restored: stats() === all }
  })()`)
  record('cluster-and-orphan-filter', !filterSeq.error && filterSeq.filtered && filterSeq.noMatch && filterSeq.restored, filterSeq)

  // ⑥ 搜索过滤节点：列表数减少（先开列表视图作观察窗）
  const search = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const listBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '列表视图')
    listBtn.click()
    await sleep(500)
    const count = () => document.querySelector('ul[aria-label="节点列表（按连接数排序）"]')?.children.length ?? -1
    const total = count()
    const input = document.querySelector('[role="dialog"][aria-label="知识图谱"] input[aria-label="搜索节点"]')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, '双链')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(700)
    const filteredCount = count()
    const stats = document.querySelector('[role="dialog"][aria-label="知识图谱"] header .tabular-nums')?.textContent
    setter.call(input, '')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(400)
    const restored = count()
    return { total, filteredCount, stats, restored }
  })()`)
  record('search-filters-nodes', search.total > 0 && search.filteredCount > 0 && search.filteredCount < search.total && search.restored === search.total, search)

  // ⑦ 列表点击打开笔记：dialog 关闭、编辑器有正文（onOpen 接线）
  const openNote = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const ul = document.querySelector('ul[aria-label="节点列表（按连接数排序）"]')
    const item = ul?.querySelector('li button')
    const title = item?.querySelector('span:nth-child(2)')?.textContent
    item?.click()
    await sleep(1200)
    const dlgGone = !document.querySelector('[role="dialog"][aria-label="知识图谱"]')
    const editor = document.querySelector('.ProseMirror')
    return { title, dlgGone, editorText: editor?.textContent?.slice(0, 40) ?? '' }
  })()`)
  record('list-click-opens-note', openNote.dlgGone === true && openNote.editorText.length > 0, openNote)

  // ⑧ 重开 + Esc 关闭（回到上一条打开的笔记上再按 Ctrl+G）
  await ctrlG()
  const reopen = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    await sleep(2200)
    const cv = document.querySelector('[role="dialog"][aria-label="知识图谱"] canvas')
    if (!cv) return { reopened: false }
    const g = cv.getContext('2d')
    let ink = false
    for (let x = 0; x < 32 && !ink; x++) for (let y = 0; y < 18 && !ink; y++) {
      if (g.getImageData(Math.round(cv.width * x / 32), Math.round(cv.height * y / 18), 1, 1).data[3] > 0) ink = true
    }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await sleep(600)
    const escClosed = !document.querySelector('[role="dialog"][aria-label="知识图谱"]')
    return { reopened: true, ink, escClosed }
  })()`)
  record('reopen-and-esc-close', reopen.reopened && reopen.ink && reopen.escClosed, reopen)

  record('no-console-errors', errors.length === 0, errors.slice(0, 5))
  ws.close()
  const failed = results.filter(r => !r.ok)
  console.log(failed.length === 0 ? 'ALL PASS' : `FAILED ${failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => {
  console.error('DRIVER ERROR', e)
  process.exit(2)
})
