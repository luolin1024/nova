// CDP 实证（reviewer 修复①证据）：插件 iframe 内网络零直连、桥照常可用。
// 前置：
//   1) NOVA_HOME 隔离目录里预置 plugin-data/webdav.json = {"enabled":true}（官方插件随包补装后直接启用）
//   2) app.exe 以隔离 NOVA_HOME/WEBVIEW2_USER_DATA_FOLDER 启动，CDP 端口经 verify/tauri.verify.json
//      合并配置注入（additionalBrowserArgs --remote-debugging-port=9343）
// 用法：node verify/plugin-sandbox-check.mjs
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
        else if (m.result.exceptionDetails) reject(new Error('page eval: ' + JSON.stringify(m.result.exceptionDetails).slice(0, 400)))
        else resolve(m.result.result?.value)
      }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
  })
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws._nextId = 1
    ws.onopen = () => resolve(ws)
    ws.onerror = () => reject(new Error('ws 连接失败'))
  })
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
  const ws = await connect(page.webSocketDebuggerUrl)

  // 0. 首启的遥测同意框（localStorage 未决）：点「继续」按拒绝处理，不挡后面的取证
  const consent = await evalJs(ws, `(() => {
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '继续' && b.closest('[role="dialog"]'))
    if (btn) { btn.click(); return 'dismissed' }
    return 'absent'
  })()`)
  console.log('[consent]', consent)
  await sleep(800)

  // 1. 等插件 iframe 挂载（webdav 已随包安装且被种子数据启用）
  const frame = await evalJs(ws, `(async () => {
    for (let i = 0; i < 40; i++) {
      const f = document.querySelector('iframe[title="WebDAV 同步 面板"]')
      if (f) return { src: f.src, sandbox: f.getAttribute('sandbox') }
      await new Promise(r => setTimeout(r, 400))
    }
    return null
  })()`)
  console.log('[iframe]', JSON.stringify(frame))
  if (!frame) throw new Error('插件 iframe 未挂载（确认 plugin-data/webdav.json 种子与设置页插件状态）')
  if (frame.sandbox !== 'allow-scripts') throw new Error('sandbox 属性异常：' + frame.sandbox)

  // 2. 附到插件 iframe 的独立 target（OOPIF），在它的世界里测 fetch / XHR / 桥
  let iframeTarget = null
  for (let i = 0; i < 20 && !iframeTarget; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    iframeTarget = targets.find(t => (t.type === 'iframe' || t.type === 'page') && t.url.includes('nova-plugin')) ?? null
    if (!iframeTarget) await sleep(500)
  }
  if (!iframeTarget) throw new Error('没有插件 iframe 的 CDP target')
  const iws = await connect(iframeTarget.webSocketDebuggerUrl)
  await evalJs(iws, '1 + 1') // 就绪探针

  let probe = {}
  for (let i = 0; i < 20; i++) {
    probe = await evalJs(iws, `(async () => {
    const out = {}
    out.bridgeLoaded = typeof window.__nova === 'object' && typeof window.__nova.request === 'function'
    out.origin = String(location.origin)
    try {
      const r = await fetch('https://example.com/', { mode: 'no-cors' })
      out.fetchExternal = 'ALLOWED status=' + r.status
    } catch (e) { out.fetchExternal = 'BLOCKED: ' + String(e && e.message || e).slice(0, 140) }
    try {
      const r = await fetch('/__bridge.js')
      out.fetchSelf = 'ALLOWED status=' + r.status
    } catch (e) { out.fetchSelf = 'BLOCKED: ' + String(e && e.message || e).slice(0, 140) }
    out.xhr = await new Promise(resolve => {
      try {
        const x = new XMLHttpRequest()
        x.open('GET', 'https://example.com/')
        x.onload = () => resolve('ALLOWED status=' + x.status)
        x.onerror = () => resolve('BLOCKED')
        x.timeout = 8000
        x.ontimeout = () => resolve('TIMEOUT')
        x.send()
      } catch (e) { resolve('THROWN: ' + String(e && e.message || e).slice(0, 140)) }
    })
    try {
      const cfg = await window.__nova.request('webdav.getConfig')
      out.bridgeRpc = 'OK base_url=' + JSON.stringify(cfg.base_url) + ' password_set=' + cfg.password_set
    } catch (e) { out.bridgeRpc = 'FAIL: ' + String(e && e.message || e).slice(0, 160) }
    return out
  })()`)
    if (probe.bridgeLoaded && probe.fetchExternal) break
    await sleep(500)
  }
  console.log('[probe]', JSON.stringify(probe, null, 2))

  const blocked = v => typeof v === 'string' && (v.startsWith('BLOCKED') || v.startsWith('THROWN') || v.includes('CSP') || v.includes('Refused to connect'))
  if (!probe.bridgeLoaded) throw new Error('桥客户端未加载')
  if (!blocked(probe.fetchExternal)) throw new Error('外网 fetch 未被拒绝：' + probe.fetchExternal)
  if (!blocked(probe.fetchSelf)) throw new Error('同协议 fetch 未被拒绝（connect-src 应为 none）：' + probe.fetchSelf)
  if (!blocked(probe.xhr)) throw new Error('XHR 未被拒绝：' + probe.xhr)
  if (!String(probe.bridgeRpc).startsWith('OK')) throw new Error('桥 RPC 不可用：' + probe.bridgeRpc)
  // entry.js 在 CSP（style-src 只认本协议主机）下正常渲染：配置表单在 DOM 里
  const ui = await evalJs(iws, `!!document.getElementById('wv-url') && !!document.querySelector('link[rel="stylesheet"]')`)
  console.log('[plugin-ui]', ui)
  if (!ui) throw new Error('插件 UI 未渲染（entry.js 或 style.css 未加载）')
  console.log('VERIFY_OK 插件 iframe 网络零直连（fetch/XHR 全被拒），桥 RPC 照常工作，UI 正常渲染')
  try { ws.close() } catch {}
  try { iws.close() } catch {}
}

main().then(
  async () => { await sleep(200); process.exit(0) },
  async e => { console.error('VERIFY_FAIL:', e.message); await sleep(200); process.exit(1) },
)
