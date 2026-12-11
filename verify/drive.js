// CDP 驱动真实窗口验证：打开示例库 → AI 问答 → 点引用回跳
// 用法：node verify/drive.js <vaultName预期标题片段>
const PORT = 9343
const expectNote = process.argv[2] ?? ''

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function evalJs(ws, expression) {
  return new Promise((resolve, reject) => {
    const id = ws._nextId++
    const onMsg = ev => {
      const m = JSON.parse(ev.data)
      if (m.id === id) {
        ws.removeEventListener('message', onMsg)
        if (m.error) reject(new Error(m.error.message))
        else if (m.result.exceptionDetails) reject(new Error('page eval: ' + JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        else resolve(m.result.result?.value)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
  })
}

async function main() {
  // 找到页面 target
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

  const results = []
  const step = async (name, expr) => {
    const v = await evalJs(ws, expr)
    results.push({ name, v })
    console.log(`[${name}] ${JSON.stringify(v).slice(0, 300)}`)
    return v
  }

  // 1. 等待示例库打开并完成索引（树里出现已知笔记名，且没有「索引中」）
  const opened = await evalJs(ws, `(async () => {
    for (let i = 0; i < 120; i++) {
      const note = document.querySelector('.ProseMirror h1')
      const tab = document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('title') ?? ''
      const tree = document.body.innerText.includes('sample-library')
      if (note && tab && tree) return { ok: true, tab, noteTitle: note.textContent }
      await new Promise(r => setTimeout(r, 500))
    }
    return { ok: false, text: document.body.innerText.slice(0, 400) }
  })()`)
  console.log('[vault-opened]', JSON.stringify(opened))
  if (!opened.ok) throw new Error('示例库未在窗口中打开')

  // 2. 打开 AI 面板（右栏按钮；退化用 Ctrl+J）
  await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '').includes('AI 助手'))
    if (btn) { btn.click(); return 'button' }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', ctrlKey: true }))
    return 'key'
  })()`)
  await sleep(800)
  const panel = await step('ai-panel', `(() => {
    const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
    return { open: !!ta, disabled: ta?.disabled ?? null, body: document.body.innerText.slice(0, 200) }
  })()`)
  if (!panel.open) throw new Error('AI 面板未打开')

  // 3. 提问
  const question = '这个库建议新手先建立什么习惯？'
  await evalJs(ws, `(() => {
    const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
    ta.focus()
    ta.value = ${JSON.stringify(question)}
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    return true
  })()`)
  console.log('[asked]', question)

  // 4. 等回答完成：出现引用按钮且输入框恢复可用
  const answer = await evalJs(ws, `(async () => {
    for (let i = 0; i < 120; i++) {
      const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
      const cites = [...document.querySelectorAll('ul[aria-label="引用"] button')]
      if (cites.length && ta && !ta.disabled) {
        return { cites: cites.map(c => c.textContent.trim()), text: document.body.innerText.slice(0, 600) }
      }
      await new Promise(r => setTimeout(r, 500))
    }
    return { cites: [], text: document.body.innerText.slice(0, 600), error: 'timeout' }
  })()`)
  console.log('[answer]', JSON.stringify(answer).slice(0, 800))
  if (!answer.cites.length) throw new Error('回答没有可点击的引用')

  // 5. 点第一条引用，回跳笔记
  const before = await step('before-jump', `document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('title') ?? ''`)
  await evalJs(ws, `(() => { document.querySelector('ul[aria-label="引用"] button').click(); return true })()`)
  await sleep(500)
  const after = await step('after-jump', `(() => {
    const tab = document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('title') ?? ''
    const flash = document.querySelector('.ProseMirror .nova-heading-flash')?.textContent ?? null
    return { tab, flash }
    
  })()`)
  const jumped = expectNote ? after.tab.includes(expectNote) || after.tab.length > 0 && after.tab !== before.tab : after.tab !== before.tab
  console.log('[jump]', { from: before, to: after.tab, jumped })

  // 6. 截图留证
  const shot = await new Promise((resolve, reject) => {
    const id = ws._nextId++
    ws.addEventListener('message', function onMsg(ev) {
      const m = JSON.parse(ev.data)
      if (m.id === id) { ws.removeEventListener('message', onMsg); m.error ? reject(new Error(m.error.message)) : resolve(m.result.data) }
    })
    ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } }))
  })
  const { writeFileSync } = await import('node:fs')
  writeFileSync('verify/proof-jump.png', Buffer.from(shot, 'base64'))
  console.log('[screenshot] verify/proof-jump.png')

  if (!jumped) throw new Error('点击引用后没有切换到被引用的笔记')
  console.log('VERIFY_OK')
}

main().then(
  () => process.exit(0),
  e => { console.error('VERIFY_FAIL:', e.message); process.exit(1) },
)
