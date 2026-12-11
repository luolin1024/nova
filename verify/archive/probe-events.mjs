// 探针 2：真实鼠标事件到页面的投递取证——监听 mousedown/mouseup/selectionchange，逐步快照
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'
import http from 'node:http'

const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const PORT = 18641
const BASE = `http://127.0.0.1:${PORT}`
const dir = import.meta.dirname
try { fs.rmSync(`${dir}/run2`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run2/home`, { recursive: true })
fs.mkdirSync(`${dir}/run2/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run2/vault/pages/主页.md`, `# 主页\n\n[真实特征页](http://127.0.0.1:${PORT}/real)\n`)
fs.writeFileSync(`${dir}/run2/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run2/vault`, recent_vaults: [`${dir}/run2/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(fs.readFileSync(`${dir}/realpage.html`))
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run2/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run2/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
child.stdout?.on('data', d => process.stdout.write('[main] ' + d))
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('真实特征页'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
await new Promise(r => setTimeout(r, 2000))

const id = await app.evaluate(({ webContents }, base) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
  return wc ? wc.id : null
}, BASE)
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 页内事件日志
await execIn(`(() => {
  window.__log = []
  for (const t of ['mousedown','mousemove','mouseup','click','selectionchange']) {
    document.addEventListener(t, e => {
      if (t !== 'mousemove' || window.__log.length < 400) window.__log.push(t + '@' + Math.round(e.clientX ?? -1) + ',' + Math.round(e.clientY ?? -1))
    }, true)
  }
  return true
})()`)
console.log('LOG-INSTALLED')

await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (cmd, p) => app.evaluate(({ webContents }, [wid, c, pp]) => webContents.fromId(wid).debugger.sendCommand(c, pp), [id, cmd, p])
const snap = tag => execIn(`JSON.stringify({
  hits: document.elementFromPoint(196, 162)?.tagName,
  sel: (() => { const s = document.getSelection(); return { collapsed: s.isCollapsed, text: s.toString().slice(0, 12) } })(),
})`).then(v => console.log(`${tag}: ${v}`))

await snap('拖选前')
await mouse('Input.dispatchMouseEvent', { type: 'mousePressed', x: 196, y: 162, button: 'left', buttons: 1, clickCount: 1 })
await sleep(200); await snap('按下后')
for (let i = 1; i <= 6; i++) {
  await mouse('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 196 + i * 16, y: 162, buttons: 1 })
  await sleep(60)
}
await snap('拖动中')
await mouse('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 292, y: 162, button: 'left', buttons: 1, clickCount: 1 })
await sleep(400); await snap('释放后')
const log = await execIn(`JSON.stringify(window.__log.slice(0, 60))`)
console.log('PAGE-EVENTS:', log)
killPid(); server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
setTimeout(() => { killPid(); setTimeout(() => process.exit(1), 3000) }, 90000).unref()
