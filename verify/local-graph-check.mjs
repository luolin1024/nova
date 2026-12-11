// PRD 验收 4 全交互 CDP 实测（reviewer 打回返工验证）：
//   ① 局部图谱「芯片隐藏→展开」真实路径：引擎延迟初始化，展开后画布为真实尺寸（不是 800×500）
//   ② 聚焦节点（当前笔记）居中：画布几何中心有聚焦墨迹；展开瞬间即居中
//   ③ 缩放（滚轮）：画面变化
//   ④ 平移（空白处拖拽）：画面变化且聚焦节点移出中心
//   ⑤ 拖拽节点固定：按住节点移动时节点跟随指针（含松手重松弛）
// 先启动带 --remote-debugging-port=9343 的 app.exe（隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER）
const PORT = 9343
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
  results.push({ name, ok, detail })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`)
}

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

  // 打开有邻居的笔记（双链入门），等编辑器就绪
  const opened = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const mode = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '知识库')
    mode?.click()
    await sleep(800)
    const btn = [...document.querySelectorAll('button')].find(b => ['双链入门', '双链入门md'].includes(b.textContent?.trim() ?? ''))
    btn?.click()
    for (let i = 0; i < 20; i++) {
      await sleep(400)
      const v = document.querySelector('.ProseMirror')
      if (v && v.textContent.includes('双链')) return true
    }
    return false
  })()`)
  record('linked-note-opened', opened)

  // ① 真实路径：局部图谱芯片默认收起 → 点开展开。引擎此时才第一次拿到非零尺寸
  const expand = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const chip = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '局部图谱')
    const before = chip?.getAttribute('aria-pressed')
    chip?.click()
    await sleep(1800)
    const cv = document.querySelector('.nova-local-graph canvas')
    if (!cv) return { error: 'no canvas after expand' }
    return {
      before,
      w: cv.width, h: cv.height,
      styleW: cv.style.width, styleH: cv.style.height,
      // 画布几何中心取样：聚焦节点应在此（中心墨迹 alpha > 0）
      center: (() => { const g = cv.getContext('2d'); const d = g.getImageData(cv.width / 2, cv.height / 2, 1, 1).data; return [d[3]] })(),
      cornerFallback: cv.width === 800 || cv.height === 500,
    }
  })()`)
  record(
    'expand-real-size-and-focus-centered',
    !expand.error && !expand.cornerFallback && expand.w > 0 && expand.h > 0 && expand.center[0] > 0,
    expand,
  )

  // ③ 缩放：滚轮放大 → 画面变化
  const zoom = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const cv = document.querySelector('.nova-local-graph canvas')
    const before = cv.toDataURL()
    const r = cv.getBoundingClientRect()
    cv.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, deltaY: -120 }))
    await sleep(500)
    return { changed: cv.toDataURL() !== before }
  })()`)
  record('wheel-zoom-changes-view', zoom.changed, zoom)

  // ④ 平移：空白角落按下拖动 → 画面变化且聚焦节点离开中心（中心变透明）
  const pan = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const cv = document.querySelector('.nova-local-graph canvas')
    const g = cv.getContext('2d')
    const centerBefore = g.getImageData(cv.width / 2, cv.height / 2, 1, 1).data[3]
    const before = cv.toDataURL()
    const r = cv.getBoundingClientRect()
    const opts = { bubbles: true, pointerId: 1, pointerType: 'mouse', buttons: 1 }
    cv.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: r.left + 4, clientY: r.top + r.height - 4 }))
    for (let i = 1; i <= 8; i++) {
      cv.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: r.left + 4 + i * 14, clientY: r.top + r.height - 4 - i * 4 }))
      await sleep(30)
    }
    cv.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: r.left + 116, clientY: r.top + r.height - 36 }))
    await sleep(400)
    const centerAfter = g.getImageData(cv.width / 2, cv.height / 2, 1, 1).data[3]
    return { viewChanged: cv.toDataURL() !== before, centerBefore, centerAfter }
  })()`)
  record('pan-moves-view-and-focus-off-center', pan.viewChanged && pan.centerAfter === 0, pan)

  // ② 聚焦重居中：重新展开（收起再展开）应把聚焦节点再次放到中心——resize 重锚路径
  const recenter = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const chip = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '局部图谱')
    chip.click() // 收起
    await sleep(600)
    chip.click() // 再展开：LocalGraph 重新挂载，引擎重新走「隐藏→可见」初始化
    await sleep(1800)
    const cv = document.querySelector('.nova-local-graph canvas')
    if (!cv) return { error: 'no canvas after re-expand' }
    const d = cv.getContext('2d').getImageData(cv.width / 2, cv.height / 2, 1, 1).data
    return { size: [cv.width, cv.height], centerAlpha: d[3] }
  })()`)
  record('re-expand-recenters-focus', !recenter.error && recenter.centerAlpha > 0, recenter)

  // ⑤ 拖拽节点（聚焦节点）：按住拖动 → 松手后节点停在新位置附近（拖拽跟随 + 固定后松弛）
  const dragNode = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const cv = document.querySelector('.nova-local-graph canvas')
    const r = cv.getBoundingClientRect()
    const g = cv.getContext('2d')
    const before = cv.toDataURL()
    const opts = { bubbles: true, pointerId: 1, pointerType: 'mouse', buttons: 1 }
    const sx = r.left + r.width / 2, sy = r.top + r.height / 2
    cv.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: sx, clientY: sy }))
    for (let i = 1; i <= 6; i++) {
      cv.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: sx + i * 12, clientY: sy + i * 6 }))
      await sleep(40)
    }
    cv.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: sx + 72, clientY: sy + 36 }))
    await sleep(300)
    const during = g.getImageData(Math.round(sx + 72 - r.left), Math.round(sy + 36 - r.top), 1, 1).data[3]
    return { changed: cv.toDataURL() !== before, inkAtDropPoint: during }
  })()`)
  record('node-drag-follows-pointer', dragNode.changed && dragNode.inkAtDropPoint > 0, dragNode)

  ws.close()
  const failed = results.filter(r => !r.ok)
  console.log(failed.length === 0 ? 'ALL PASS' : `FAILED ${failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => {
  console.error('DRIVER ERROR', e)
  process.exit(2)
})
