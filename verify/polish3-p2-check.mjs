// P2 修复回归（打磨轮 3 N1 引用落库）：用户消息落库与展示只存紧凑标记 [引用:《标题》]，
// 引用全文只在发请求那一刻拼进上下文（citeContext 参数），重载后气泡为紧凑 chip，二次 ask 不重发旧全文。
// 先起 9346 调试端口的 app.exe（隔离 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER）与 mock-ai（18081）。
const PORT = 9346
const sleep = ms => new Promise(r => setTimeout(r, ms))
// 双链入门.md 正文独有的句子：若气泡露出它，说明引用全文进了落库消息
const BODY_PHRASE = '每个链接都应该回答'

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

  const ready = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      if (document.querySelector('.ProseMirror')?.textContent.length > 0) return true
    }
    return false
  })()`)
  record('vault-loaded', ready === true)

  // 切到知识库模式（示例库默认停在日志流）
  await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-pressed') !== null && b.textContent.trim() === '知识库')
    if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click()
    return true
  })()`)
  await sleep(800)

  // ① 加入引用 → ask → 用户气泡为紧凑正文 + chip，无引用全文
  const asked = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('[data-row][data-kind="file"]')].find(r => r.dataset.path.endsWith('双链入门.md'))
    if (!row) return { error: 'no row' }
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 220, clientY: 220 }))
    await sleep(400)
    const item = [...document.querySelectorAll('[role="menu"][aria-label="文件操作"] [role="menuitem"]')].find(b => b.textContent.includes('加入 AI 对话引用'))
    item?.click()
    await sleep(1200)
    const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
    if (!ta) return { error: 'no textarea' }
    ta.focus()
    ta.value = '这份材料讲什么？'
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const cites = [...document.querySelectorAll('ul[aria-label="引用"] button')]
      if (cites.length) {
        const userBubbles = [...document.querySelectorAll('div.bg-accent-soft')].map(d => d.textContent)
        const chips = [...document.querySelectorAll('ul[aria-label="引用文档"]')].map(ul => [...ul.children].map(c => c.textContent.trim()))
        return { userBubbles, chips }
      }
    }
    return { error: 'no answer' }
  })()`)
  record(
    'P2-ask-compact-live',
    !asked.error &&
      asked.userBubbles?.some(t => t.includes('这份材料讲什么？')) &&
      !asked.userBubbles.some(t => t.includes(BODY_PHRASE)) &&
      !asked.userBubbles.some(t => t.includes('[引用:')) &&
      asked.chips?.some(c => c.includes('双链入门')),
    asked,
  )

  // ② 重载：从历史对话列表点回该会话（内容来自后端落库），气泡仍为紧凑 chip
  const reloaded = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const closeBtn = document.querySelector('button[aria-label="关闭 AI 助手"]')
    closeBtn?.click()
    await sleep(600)
    const openBtn = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.title || '').includes('AI 助手'))
    openBtn?.click()
    await sleep(900)
    const histBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('历史对话'))
    histBtn?.click()
    await sleep(500)
    const conv = document.querySelector('[role="menu"][aria-label="历史对话"] [role="menuitem"]')
    conv?.click()
    await sleep(1200)
    const userBubbles = [...document.querySelectorAll('div.bg-accent-soft')].map(d => d.textContent)
    const chips = [...document.querySelectorAll('ul[aria-label="引用文档"]')].map(ul => [...ul.children].map(c => c.textContent.trim()))
    return { userBubbles, chips }
  })()`)
  record(
    'P2-reload-compact-chip',
    reloaded.userBubbles?.some(t => t.includes('这份材料讲什么？')) &&
      !reloaded.userBubbles.some(t => t.includes(BODY_PHRASE)) &&
      !reloaded.userBubbles.some(t => t.includes('[引用:')) &&
      reloaded.chips?.some(c => c.includes('双链入门')),
    reloaded,
  )

  // ③ 二次 ask（不带新引用）：回答照常返回，且新用户消息里没有旧引用全文重发痕迹
  const second = await evalJs(ws, `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const ta = [...document.querySelectorAll('textarea')].find(t => (t.placeholder || '').includes('提问'))
    if (!ta) return { error: 'no textarea' }
    ta.focus()
    ta.value = '第二条提问，不用引用材料。'
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const userBubbles = [...document.querySelectorAll('div.bg-accent-soft')].map(d => d.textContent)
      if (userBubbles.some(t => t.includes('第二条提问'))) {
        await sleep(1500)
        return { userBubbles: [...document.querySelectorAll('div.bg-accent-soft')].map(d => d.textContent) }
      }
    }
    return { error: 'second ask timeout' }
  })()`)
  record(
    'P2-second-ask-no-replay',
    !second.error &&
      second.userBubbles?.every(t => !t.includes(BODY_PHRASE)) &&
      second.userBubbles?.filter(t => t.includes('这份材料讲什么？')).length === 1,
    second,
  )

  ws.close()
  const failed = results.filter(r => !r.ok)
  console.log(failed.length === 0 ? 'ALL PASS' : `FAILED ${failed.length}/${results.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => {
  console.error('DRIVER ERROR', e)
  process.exit(2)
})
