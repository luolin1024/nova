// 探针 6：两个未钉维度——①加载中开模式（seed 路径）②pushState 软导航后建锚/还原（did-navigate-in-page 口径）
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'
import http from 'node:http'

const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const PORT = 18644
const BASE = `http://127.0.0.1:${PORT}`
const dir = import.meta.dirname
const FIXTURES = path.join(ROOT, 'desktop', 'fixtures')
try { fs.rmSync(`${dir}/run6`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run6/home`, { recursive: true })
fs.mkdirSync(`${dir}/run6/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run6/vault/pages/主页.md`, `# 主页\n\n[真实特征SPA](${BASE}/spa-a)\n`)
fs.writeFileSync(`${dir}/run6/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run6/vault`, recent_vaults: [`${dir}/run6/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'"
const server = http.createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0]
  const head = [['Content-Security-Policy', CSP]]
  if (url === '/spa-a' || url === '/spa-b') {
    res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']])
    res.end(fs.readFileSync(`${FIXTURES}/anno-spa.html`))
    return
  }
  if (url === '/spa.js') {
    res.writeHead(200, [...head, ['content-type', 'text/javascript']])
    res.end(fs.readFileSync(`${FIXTURES}/anno-spa.js`))
    return
  }
  if (url === '/site.css') {
    res.writeHead(200, [...head, ['content-type', 'text/css']])
    res.end(fs.readFileSync(`${FIXTURES}/anno-spa.css`))
    return
  }
  if (url === '/embed') {
    res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']])
    res.end('<!doctype html><html><body><p>嵌入组件占位</p></body></html>')
    return
  }
  res.writeHead(404).end('nope')
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run6/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run6/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('真实特征SPA'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
await new Promise(r => setTimeout(r, 2500))
const id = await app.evaluate(({ webContents }, base) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
  return wc ? wc.id : null
}, BASE)
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const iso = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScriptInIsolatedWorld(9021, [{ code: expr }], false), [id, code])
const sleep = ms => new Promise(r => setTimeout(r, ms))
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (type, p) => app.evaluate(({ webContents }, [wid, t, pp]) => webContents.fromId(wid).debugger.sendCommand('Input.dispatchMouseEvent', { type: t, button: 'left', clickCount: 1, ...pp }), [id, type, p])
const selPos = phrase => execIn(`(() => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n
  while ((n = w.nextNode())) {
    const i = (n.textContent || '').indexOf(${JSON.stringify(phrase)})
    if (i >= 0) {
      const r1 = document.createRange(); r1.setStart(n, i); r1.setEnd(n, i)
      const r2 = document.createRange(); r2.setStart(n, i); r2.setEnd(n, i + ${phrase.length})
      const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect()
      if (a.top > 40 && a.top < 600 && b.width > 0) return JSON.stringify({ x1: a.left, y1: a.top + a.height / 2, x2: b.right, y2: b.top + b.height / 2 })
    }
  }
  return 'null'
})()`)
const dragReal = async pos => {
  await mouse('mousePressed', { x: pos.x1 - 2, y: pos.y1, buttons: 1 })
  for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', { x: pos.x1 + ((pos.x2 - pos.x1) * i) / 6, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 }); await sleep(40) }
  await mouse('mouseReleased', { x: pos.x2 + 2, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(600)
}
const clickPillReal = async () => {
  const pill = JSON.parse(await execIn(`JSON.stringify((() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())`))
  if (!pill) return false
  await mouse('mouseMoved', { x: pill.x, y: pill.y })
  await mouse('mousePressed', { x: pill.x, y: pill.y, buttons: 1, clickCount: 1 })
  await sleep(80)
  await mouse('mouseReleased', { x: pill.x, y: pill.y, buttons: 0, clickCount: 1 })
  await sleep(1000)
  return true
}
const state = tag => execIn(`JSON.stringify({
  url: location.pathname,
  sel: document.getSelection().toString().slice(0, 12),
  pill: (() => { const b = document.getElementById('nova-anno-btn'); return b ? b.style.display : 'absent' })(),
  annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length,
})`).then(v => console.log(`${tag}: ${v}`))

// ---- ① 加载中开模式（先导航，立即点开关，页面尚在加载/水合）----
console.log('===== ① 加载中开模式 =====')
await win.evaluate(`(() => {
  const input = document.querySelector('[aria-label="网页地址"]')
  input.focus()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(input, ${JSON.stringify(`${BASE}/spa-a`)})
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await win.keyboard.press('Enter')
await win.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return true })()`)
await sleep(4000)
console.log('UI-pressed:', await win.evaluate(`document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed')`))
let pos = JSON.parse(await selPos('第一处划线目标短语'))
await dragReal(pos)
await state('拖选后')
console.log('真实点击微钮:', await clickPillReal())
await state('点击后')

// ---- ② pushState 软导航：路由乙建锚 → 回路由甲看还原 ----
console.log('===== ② 软导航 =====')
await execIn(`document.querySelector('[data-route="/spa-b"]').click(); 'ok'`)
await sleep(2000)
await state('软导航到乙后')
pos = JSON.parse(await selPos('第二处划线目标短语'))
await dragReal(pos)
await state('乙拖选后')
console.log('乙真实点击微钮:', await clickPillReal())
await state('乙点击后')
await execIn(`document.querySelector('[data-route="/spa-a"]').click(); 'ok'`)
await sleep(2000)
await state('软导航回甲后（还原断言）')
// 落盘分键断言
const annoDir = `${dir}/run6/vault/.nova/web-annotations`
const files = fs.existsSync(annoDir) ? fs.readdirSync(annoDir) : []
console.log('落盘文件数（期望 2）:', files.length, files.map(f => fs.readFileSync(`${annoDir}/${f}`, 'utf8').match(/"url": "[^"]+"/)?.[0]))
killPid(); server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
setTimeout(() => { console.log('PROBE-TIMEOUT'); killPid(); setTimeout(() => process.exit(1), 3000) }, 120000).unref()
