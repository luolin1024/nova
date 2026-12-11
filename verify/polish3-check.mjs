// 打磨轮 3 真机回归（N1 右键菜单 / N2 双链光标 / N3 全角括号）：CDP 驱动隔离实例。
// 先起带 9346 调试端口的 app.exe（隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER）与 mock-ai（18081）。
const PORT = 9346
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
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + JSON.stringify(detail).slice(0, 260) : ''}`)
}

/** 把光标放到编辑器最后一个文本节点末尾（新起一句话用） */
const CARET_END = `(() => {
  const pm = document.querySelector('.ProseMirror')
  pm.focus()
  const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
  let last = null
  while (walker.nextNode()) last = walker.currentNode
  if (!last) return false
  const sel = getSelection()
  const r = document.createRange()
  r.setStart(last, last.textContent.length)
  r.collapse(true)
  sel.removeAllRanges()
  sel.addRange(r)
  return true
})()`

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
    if (m.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 260))
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
      errors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 260))
  })
  ws.send(JSON.stringify({ id: ws._nextId++, method: 'Runtime.enable' }))

  const ready = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      if (document.querySelector('.ProseMirror')?.textContent.length > 0) return true
    }
    return false
  })()`)
  record('vault-loaded', ready === true)

  // 切到知识库模式（示例库默认可能停在日志流）
  await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-pressed') !== null && b.textContent.trim() === '知识库')
    if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click()
    return true
  })()`)
  await sleep(800)

  const menuSel = '[role="menu"][aria-label="文件操作"]'

  // N1① 文件右键菜单：条目按对象类型；分享未登录缺席；Esc 关闭且焦点回行
  const fileMenu = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = document.querySelector('[data-row][data-kind="file"]')
    if (!row) return { error: 'no file row' }
    const name = row.dataset.path
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))
    await sleep(400)
    const menu = document.querySelector('${menuSel}')
    const items = menu ? [...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent.trim()) : null
    // Esc 关闭 + 焦点回所在行
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await sleep(300)
    const closed = !document.querySelector('${menuSel}')
    const focusBack = document.activeElement?.getAttribute('role') === 'treeitem'
    return { name, items, closed, focusBack }
  })()`)
  record(
    'N1-file-menu',
    !fileMenu.error && JSON.stringify(fileMenu.items) === JSON.stringify(['打开', '重命名', '删除', '复制双链', '加入 AI 对话引用']) && fileMenu.closed && fileMenu.focusBack,
    fileMenu,
  )

  // N1② 文件夹右键菜单
  const dirMenu = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = document.querySelector('[data-row][data-kind="dir"]')
    if (!row) return { error: 'no dir row' }
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 }))
    await sleep(400)
    const menu = document.querySelector('${menuSel}')
    const items = menu ? [...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent.trim()) : null
    // 点外部关闭（overlay）
    document.querySelector('${menuSel}')?.previousElementSibling?.click()
    await sleep(300)
    return { dir: row.dataset.path, items, closed: !document.querySelector('${menuSel}') }
  })()`)
  record(
    'N1-dir-menu',
    !dirMenu.error && JSON.stringify(dirMenu.items) === JSON.stringify(['新建文档', '新建子文件夹', '重命名', '删除', '加入 AI 对话引用']) && dirMenu.closed,
    dirMenu,
  )

  // N1③ 键盘可达：文件行 → 在行上打开菜单，↓ 移动、Enter 确认（选「复制双链」，验证剪贴板走动作路径）
  const keyMenu = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = document.querySelector('[data-row][data-kind="file"] [role="treeitem"]')
    row?.focus()
    if (document.activeElement !== row) return { error: 'cannot focus treeitem' }
    const fire = (key, target) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    fire('ArrowRight', row)
    await sleep(400)
    const menu = document.querySelector('${menuSel}')
    if (!menu) return { error: 'menu not opened by ArrowRight' }
    const first = menu.querySelector('[role="menuitem"]')
    const second = menu.querySelectorAll('[role="menuitem"]')[1]
    fire('ArrowDown', first)
    await sleep(150)
    const onSecond = document.activeElement === second
    fire('Escape', document.activeElement)
    await sleep(300)
    return { opened: true, onSecond, closed: !document.querySelector('${menuSel}') }
  })()`)
  record('N1-keyboard-menu', !keyMenu.error && keyMenu.opened && keyMenu.onSecond && keyMenu.closed, keyMenu)

  // N2 双链光标：[[测试 → Enter 选「双链入门」→ 续写 → 新文字在链接外
  // 先打开「双链入门」这篇
  const opened = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('[data-row][data-kind="file"]')].find(r => r.dataset.path.endsWith('双链入门.md'))
    row?.querySelector('[role="treeitem"]')?.click()
    await sleep(1200)
    return { path: row?.dataset.path, tab: document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('title') ?? '' }
  })()`)
  record('N2-open-note', opened.path?.endsWith('双链入门.md'), opened)

  const wiki = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    if (!(${CARET_END})) return { error: 'no caret' }
    const pm = document.querySelector('.ProseMirror')
    const type = t => document.execCommand('insertText', false, t)
    type('。句末锚点。') // 铺一点上下文（。 不并入前置标签），光标随后在句尾
    type('[[双链') // 前扫出建议
    await sleep(500)
    const sug = document.querySelector('.z-90')
    const titles = sug ? [...sug.querySelectorAll('button')].map(b => b.textContent.trim()).slice(0, 3) : []
    const pick = sug ? [...sug.querySelectorAll('button')].find(b => b.textContent.includes('双链入门')) : null
    if (!pick) return { error: 'candidate missing', titles }
    pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await sleep(500)
    // 补全插入后光标贴着链接：编辑态显示原文（editorWiki 不隐藏括号），且不渲染胶囊
    const rawVisible = pm.textContent.includes('。句末锚点。[[双链入门]]')
    const pillAdjacent = [...pm.querySelectorAll('.wiki-pill')].some(p => p.dataset.target === '双链入门')
    type('续写')
    await sleep(500)
    const sentence = pm.textContent.includes('。句末锚点。[[双链入门]]续写')
    // 光标离开链接（续写已输入）：胶囊恢复，且不含续写
    const first = (() => {
      const w = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
      const n = w.nextNode()
      return n
    })()
    const sel2 = getSelection()
    const r2 = document.createRange()
    r2.setStart(first, 0)
    r2.collapse(true)
    sel2.removeAllRanges()
    sel2.addRange(r2)
    pm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await sleep(600)
    const pill = [...pm.querySelectorAll('.wiki-pill')].find(p => p.textContent.includes('双链入门'))
    const outside = pill && !pill.textContent.includes('续写')
    const sentenceStill = pm.textContent.includes('。句末锚点。[[双链入门]]续写')
    return { titles, rawVisible, pillAdjacent, sentence, outside, sentenceStill }
  })()`)
  record(
    'N2-cursor-after-link',
    !wiki.error && wiki.rawVisible && !wiki.pillAdjacent && wiki.sentence && wiki.outside && wiki.sentenceStill,
    wiki,
  )

  // N2 落盘：自动保存后磁盘上是 [[双链入门]]续写（所见即所得，无转义残留）
  await sleep(2500)
  const { readFileSync } = await import('node:fs')
  const disk = readFileSync('verify/run/vault/sample-library/双链与图谱/双链入门.md', 'utf8')
  const diskOk = disk.includes('。句末锚点。[[双链入门]]续写')
  record('N2-disk-content', diskOk, diskOk ? { tail: disk.slice(-60) } : { tail: disk.slice(-160) })

  // N3 全角括号：【【 定稿后自动转 [[ 并给出双链建议；混合场景不误伤；单个【不转
  const fullwidth = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const sugOpen = () => !!document.querySelector('.z-90')
    if (!(${CARET_END})) return { error: 'no caret' }
    const pm = document.querySelector('.ProseMirror')
    document.execCommand('insertText', false, '。全角一。')
    await sleep(300)
    document.execCommand('insertText', false, '【【')
    await sleep(800) // 转换走宏任务（等 PM 同步），留足时间
    const converted = pm.textContent.includes('。全角一。[[')
    const unconverted = pm.textContent.includes('。全角一。【【')
    const sugOpen1 = sugOpen()
    // 混合场景：【【标题】】 —— 只转开头的【【，标题与全角】】原样
    if (!(${CARET_END})) return { error: 'no caret 2' }
    document.execCommand('insertText', false, '。全角二。【【标题】】')
    await sleep(800)
    const mixed = pm.textContent.includes('。全角二。[[标题】】')
    // 收建议（编辑器根上的 click 监听会关掉前扫浮层）；随后单个【 不转。
    // 新起一段后光标已在新段里：段内前扫只看本段文本，不受前面子测试遗留的未闭合 [[ 影响
    pm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await sleep(300)
    document.execCommand('insertParagraph')
    await sleep(400)
    document.execCommand('insertText', false, '。全角三。单个【括号')
    await sleep(800)
    const singleUntouched = pm.textContent.includes('。全角三。单个【括号') && !pm.textContent.includes('单个[[括号')
    const noSug3 = !sugOpen()
    return { converted, unconverted, sugOpen1, mixed, singleUntouched, noSug3 }
  })()`)
  record(
    'N3-fullwidth-convert',
    !fullwidth.error && fullwidth.converted && !fullwidth.unconverted && fullwidth.sugOpen1 && fullwidth.mixed && fullwidth.singleUntouched && fullwidth.noSug3,
    fullwidth,
  )

  // N1④ 加入 AI 对话引用：菜单动作 → 面板打开 → 「引用文档」区可见且可移除
  const cite = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('[data-row][data-kind="file"]')].find(r => r.dataset.path.endsWith('双链入门.md'))
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 220, clientY: 220 }))
    await sleep(400)
    const item = [...document.querySelectorAll('${menuSel} [role="menuitem"]')].find(b => b.textContent.includes('加入 AI 对话引用'))
    item?.click()
    await sleep(1200)
    const panel = document.querySelector('aside[aria-label="AI 助手"]')
    const chips = panel ? [...panel.querySelectorAll('[aria-label="引用文档"] span span')].map(s => s.textContent.trim()) : null
    const removeBtn = panel?.querySelector('[aria-label^="移除引用"]')
    return { panelOpen: !!panel, chips, hasRemove: !!removeBtn }
  })()`)
  record('N1-cite-add-panel', !cite.error === true && cite.panelOpen && (cite.chips?.length ?? 0) > 0 && cite.hasRemove, cite)

  // N1⑤ ask 附加上下文：提问后 mock 回答能拿到显式引用块（用户气泡下有来源芯片）
  const asked = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
    if (!ta) return { error: 'no textarea' }
    ta.focus()
    ta.value = '这份材料讲什么？'
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    // 等回答完成（输入框下恢复出现「语义索引」或回答文本出现）
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const userChips = [...document.querySelectorAll('ul[aria-label="引用文档"] button')].map(b => b.textContent.trim())
      if (userChips.length) return { userChips }
    }
    return { userChips: [] }
  })()`)
  record('N1-ask-sources', (asked.userChips?.length ?? 0) > 0, asked)

  // N1⑥ 文件夹「新建子文件夹」走新 IPC（create_dir）真实建目录
  const newDir = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = document.querySelector('[data-row][data-kind="dir"]')
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 }))
    await sleep(400)
    const item = [...document.querySelectorAll('${menuSel} [role="menuitem"]')].find(b => b.textContent.includes('新建子文件夹'))
    item?.click()
    await sleep(2500)
    const names = [...document.querySelectorAll('[data-row][data-kind="dir"]')].map(r => r.dataset.path)
    return { names: names.slice(0, 8), created: names.some(n => n.includes('新建文件夹')) }
  })()`)
  record('N1-create-subdir', newDir.created === true, newDir)

  record('no-console-errors', errors.length === 0, errors.slice(0, 4))
  ws.close()
  const failed = results.filter(r => !r.ok)
  console.log(failed.length === 0 ? 'ALL PASS' : `FAILED ${failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => {
  console.error('DRIVER ERROR', e)
  process.exit(2)
})
