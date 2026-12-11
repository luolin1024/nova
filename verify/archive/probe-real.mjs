// 探针：真实页复现「划线收藏无反应」——真实用户路径（真实鼠标拖选 + 真实点击微钮），
// CSP 头页面 vs 无 CSP 页面双口径。产物落位：verify/run-anno-fix（临时，批次收官清）。
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'
import http from 'node:http'
const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const PORT = 18640
const BASE = `http://127.0.0.1:${PORT}`
const dir = import.meta.dirname
try { fs.rmSync(`${dir}/run`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run/home`, { recursive: true })
fs.mkdirSync(`${dir}/run/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run/vault/pages/主页.md`, `# 主页\n\n[真实特征页](http://127.0.0.1:${PORT}/real)\n`)
fs.writeFileSync(`${dir}/run/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run/vault`, recent_vaults: [`${dir}/run/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

// 真实站口径：CSP 头（style-src 无 unsafe-inline——多数真实站的严格口径）+ 框架特征（iframe/外链 bundle）
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-src 'self'"
const server = http.createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0]
  const csp = url.startsWith('/plain') ? [] : [['Content-Security-Policy', CSP]]
  const html = (p) => {
    res.writeHead(200, [...csp, ['content-type', 'text/html; charset=utf-8']])
    res.end(fs.readFileSync(`${dir}/realpage.html`))
    void p
  }
  if (url === '/real' || url === '/plain') return html()
  if (url === '/embed') {
    res.writeHead(200, [...csp, ['content-type', 'text/html; charset=utf-8']])
    res.end('<!doctype html><html><body><p>嵌入组件占位（iframe，真实站评论挂件特征）</p></body></html>')
    return
  }
  if (url === '/app.js') {
    res.writeHead(200, [...csp, ['content-type', 'text/javascript']])
    res.end('document.getElementById("framework-header").dataset.ready = "1"')
    return
  }
  if (url === '/site.css') {
    res.writeHead(200, [...csp, ['content-type', 'text/css']])
    res.end('#framework-header{position:sticky;top:0;z-index:9999;background:#eee;height:40px}main{padding:12px}p{font-size:16px;line-height:1.8}iframe{width:100%;height:80px;border:1px solid #ccc}')
    return
  }
  res.writeHead(404).end('nope')
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
child.stdout?.on('data', d => process.stdout.write('[main] ' + d))
child.stderr?.on('data', d => process.stdout.write('[main-err] ' + d))
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('真实特征页'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
await new Promise(r => setTimeout(r, 2000))

const wcOf = () => app.evaluate(({ webContents }, base) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
  return wc ? wc.id : null
}, BASE)
const id = await wcOf()
if (!id) { console.log('FAIL: web view 不存在'); process.exit(1) }
// 挂 console 转发（抓 CSP violation）
await app.evaluate(({ webContents }, wid) => {
  const wc = webContents.fromId(wid)
  wc.on('console-message', (_e, _lvl, message, line, source) => console.log(`[view-console] ${source}:${line} ${message}`))
}, id)
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const iso = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScriptInIsolatedWorld(9021, [{ code: expr }], false), [id, code])
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 真实鼠标：CDP Input 域派发（press→move×N→release = 真实拖选；press/release = 真实点击）
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (cmd, p) => app.evaluate(({ webContents }, [wid, c, pp]) => webContents.fromId(wid).debugger.sendCommand(c, pp), [id, cmd, p])
const dragSelect = async (x1, y1, x2, y2) => {
  await mouse('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 })
  for (let i = 1; i <= 8; i++) {
    await mouse('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1 + ((x2 - x1) * i) / 8, y: y1 + ((y2 - y1) * i) / 8, button: 'left', buttons: 1, clickCount: 1 })
    await sleep(40)
  }
  await mouse('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 1, clickCount: 1 })
}
const realClick = async (x, y) => {
  await mouse('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await mouse('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(60)
  await mouse('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}
const snap = tag => execIn(`JSON.stringify({
  sel: (() => { const s = document.getSelection(); return { collapsed: s.isCollapsed, text: s.toString().slice(0, 12) } })(),
  pill: (() => { const b = document.getElementById('nova-anno-btn'); return b ? { display: b.style.display, x: b.getBoundingClientRect().x, y: b.getBoundingClientRect().y } : null })(),
  annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length,
})`).then(v => console.log(`${tag}: ${v}`))

for (const variant of ['/real', '/plain']) {
  const url = `${BASE}${variant}`
  console.log(`\n===== 变体 ${variant} =====`)
  await win.evaluate(`(() => {
    const input = document.querySelector('[aria-label="网页地址"]')
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(url)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await win.keyboard.press('Enter')
  await sleep(3000)
  await win.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return !!b })()`)
  await sleep(1200)
  console.log('MODE:', await win.evaluate(`document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed')`))
  console.log('ISO-NS:', await iso(`JSON.stringify({ ns: !!window.__novaAnno, mode: window.__novaAnno && !!document.getElementById('nova-anno-layer') })`))
  // 找「跨会话还原」短语坐标 → 真实拖选
  const pos = JSON.parse(await execIn(`(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let n
    while ((n = w.nextNode())) {
      const i = (n.textContent || '').indexOf('跨会话还原')
      if (i >= 0) {
        const r1 = document.createRange(); r1.setStart(n, i); r1.setEnd(n, i)
        const r2 = document.createRange(); r2.setStart(n, i); r2.setEnd(n, i + 6)
        const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect()
        return JSON.stringify({ x1: a.left, y1: a.top + a.height / 2, x2: b.right, y2: b.top + b.height / 2 })
      }
    }
    return 'null'
  })()`))
  console.log('DRAG:', pos, '→')
  await dragSelect(pos.x1 - 2, pos.y1, pos.x2 + 2, pos.y2)
  await sleep(800)
  await snap('拖选后')
  const pill = JSON.parse(await execIn(`JSON.stringify((() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())`))
  if (!pill) { console.log('FAIL: 真实拖选后微钮未出现'); continue }
  await realClick(pill.x, pill.y)
  await sleep(1200)
  await snap('真实点击微钮后')
  // 对照：程序化点击（fixture 测试口径）
  await execIn(`(() => { const b = document.getElementById('nova-anno-btn'); return b ? b.click() : null })()`)
  await sleep(800)
  await snap('程序化点击对照后')
}
killPid()
server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
setTimeout(() => { console.log('PROBE-TIMEOUT'); killPid(); setTimeout(() => process.exit(1), 3000) }, 150000).unref()
