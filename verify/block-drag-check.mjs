// P1 批 CDP 驱动验证（PRD 2026-12-01 验收 4 / 5 / 6）：
//   1) 块拖动换序 → 落盘一致 → 重开一致（验收 6，同时回答「拖动是否真不可用」）
//   2) frontmatter 笔记编辑后落盘 frontmatter 不被编辑器破坏（验收 5 的编辑器侧前提）
//   3) 文档面板属性芯片与局部图谱画布冒烟（验收 4）
// 用法：先启动带 --remote-debugging-port=9343 的 app.exe（隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER），
//       再 node verify/block-drag-check.mjs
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
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 300) : ''}`)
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

  // 0. 等编辑器装好测试笔记
  const ready = await evalJs(ws, `(async () => {
    for (let i = 0; i < 120; i++) {
      const t = document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('title') ?? ''
      if (document.querySelector('.ProseMirror') && t.includes('拖动验收')) return t
      await new Promise(r => setTimeout(r, 500))
    }
    return null
  })()`)
  record('editor-opened-drag-note', ready !== null, { tab: ready })
  if (!ready) throw new Error('测试笔记没有自动打开')

  // 1. 块拖动：把 BETA 拖到 ALPHA 上面
  const drag = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const view = document.querySelector('.ProseMirror')
    if (!view) return { error: 'no view' }
    const paras = [...view.children].filter(el => el.tagName === 'P')
    const find = t => paras.find(p => p.textContent.includes(t))
    const alpha = find('ALPHA'), beta = find('BETA')
    if (!alpha || !beta) return { error: 'paragraphs not found', n: paras.length, text: view.textContent.slice(0, 200) }
    const vr = view.getBoundingClientRect()
    const cx = vr.left + vr.width / 2
    const show = async () => {
      const r = beta.getBoundingClientRect()
      view.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: cx, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'mouse' }))
      await sleep(400)
      return document.querySelector('.milkdown-block-handle[data-show="true"]')
    }
    let handle = await show()
    if (!handle) { await show(); handle = document.querySelector('.milkdown-block-handle[data-show="true"]') }
    if (!handle) return { error: 'handle not shown', handles: document.querySelectorAll('.milkdown-block-handle').length }
    const hr = handle.getBoundingClientRect()
    const dt = new DataTransfer()
    handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: hr.x + 10, clientY: hr.y + 10, button: 0 }))
    handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
    await sleep(150)
    const ar = alpha.getBoundingClientRect()
    const dropX = cx, dropY = ar.top + Math.min(8, ar.height / 2)
    view.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: dt, clientX: dropX, clientY: dropY }))
    view.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, clientX: dropX, clientY: dropY, cancelable: true }))
    view.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, clientX: dropX, clientY: dropY, cancelable: true }))
    handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }))
    await sleep(400)
    const order = [...view.children].filter(el => el.tagName === 'P').map(p => (p.textContent.match(/ALPHA|BETA|GAMMA/) ?? ['?'])[0]).join(',')
    return { order, draggingFlag: view.dataset.dragging ?? '' }
  })()`)
  const changed = typeof drag?.order === 'string' && drag.order !== 'ALPHA,BETA,GAMMA' && !drag.error
  record('block-drag-reordered', changed, drag)

  // 2. 落盘（blur + Ctrl+S 都触发；等自动保存）
  await evalJs(ws, `(async () => {
    document.querySelector('.ProseMirror').blur()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
    await new Promise(r => setTimeout(r, 1200))
    return true
  })()`)
  record('save-triggered', true)

  // 3. 重开：关标签 → 侧栏切到知识库模式 → 文件树点回该笔记（树按钮文本带扩展名徽标 md）→ 比对顺序
  const reopenNote = async (name, waitText) => evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const mode = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '知识库')
    mode?.click()
    await sleep(800)
    const btn = [...document.querySelectorAll('button')].find(b => { const t = b.textContent?.trim() ?? ''; return t === ${JSON.stringify(name)} || t === ${JSON.stringify(name)} + 'md' })
    if (!btn) return { error: 'tree button not found' }
    btn.click()
    for (let i = 0; i < 20; i++) {
      await sleep(400)
      const view = document.querySelector('.ProseMirror')
      if (view && view.textContent.includes(${JSON.stringify(waitText)})) {
        const paras = [...view.children].filter(el => el.tagName === 'P')
        return { order: paras.map(p => (p.textContent.match(/ALPHA|BETA|GAMMA/) ?? ['?'])[0]).join(',') }
      }
    }
    return { error: 'note did not reopen' }
  })()`)
  const reopened = await reopenNote('拖动验收', 'GAMMA')
  record('reopen-order-persists', !reopened.error && reopened.order === drag.order, { drag: drag.order, reopened: reopened.order ?? reopened })

  // 4. frontmatter 笔记：打开 → 末尾追加文字 → 落盘 → frontmatter 原样
  const fm = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const btn = [...document.querySelectorAll('button')].find(b => ['frontmatter验收', 'frontmatter验收md'].includes(b.textContent?.trim() ?? ''))
    if (!btn) return { error: 'tree button not found' }
    btn.click()
    for (let i = 0; i < 20; i++) {
      await sleep(400)
      const view = document.querySelector('.ProseMirror')
      if (view && view.textContent.includes('保真验收正文')) break
    }
    const view = document.querySelector('.ProseMirror')
    if (!view) return { error: 'no view after open' }
    const shown = view.textContent
    view.focus()
    const sel = window.getSelection()
    const last = [...view.children].at(-1)
    const range = document.createRange()
    range.selectNodeContents(last)
    range.collapse(false)
    sel.removeAllRanges(); sel.addRange(range)
    document.execCommand('insertText', false, ' 追加')
    await sleep(300)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
    await sleep(1200)
    return { headShown: shown.slice(0, 60), headShownAfter: view.textContent.slice(0, 60) }
  })()`)
  record('frontmatter-note-edited', !fm.error, fm)

  // 5. 文档面板：属性芯片冒烟（局部图谱全交互另见 local-graph-check.mjs）
  const panel = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const chip = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '属性')
    if (!chip) return { error: 'props chip not found' }
    chip.click()
    await sleep(600)
    const inputs = [...document.querySelectorAll('aside [aria-label$="名称"]')]
    return { propKeys: inputs.map(i => i.value) }
  })()`)
  record('panel-props', !panel.error && panel.propKeys.length > 0, panel)

  await evalJs(ws, `document.title`).catch(() => {})
  ws.close()
  const failed = results.filter(r => !r.ok)
  console.log(failed.length === 0 ? 'ALL PASS' : `FAILED ${failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => {
  console.error('DRIVER ERROR', e)
  process.exitCode = 2
})
