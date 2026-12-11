// 探针 3：Electron WebContentsView 拖选失效归因——focus 前置 / 先真实点击聚焦 两个口径
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'
import http from 'node:http'

const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const PORT = 18643
const BASE = `http://127.0.0.1:${PORT}`
const dir = import.meta.dirname
try { fs.rmSync(`${dir}/run3`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run3/home`, { recursive: true })
fs.mkdirSync(`${dir}/run3/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run3/vault/pages/主页.md`, `# 主页\n\n[真实特征页](http://127.0.0.1:${PORT}/real)\n`)
fs.writeFileSync(`${dir}/run3/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run3/vault`, recent_vaults: [`${dir}/run3/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(fs.readFileSync(`${dir}/realpage.html`))
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run3/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run3/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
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
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (type, p) => app.evaluate(({ webContents }, [wid, t, pp]) => webContents.fromId(wid).debugger.sendCommand('Input.dispatchMouseEvent', { type: t, button: 'left', clickCount: 1, ...pp }), [id, type, p])
const drag = async () => {
  await mouse('mousePressed', { x: 196, y: 162, buttons: 1 })
  for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', { x: 196 + i * 16, y: 162, buttons: 1 }); await sleep(40) }
  await mouse('mouseReleased', { x: 292, y: 162, buttons: 1 })
  await sleep(300)
  return execIn(`document.getSelection().toString().slice(0, 12)`)
}
console.log('focus-state:', await app.evaluate(({ webContents }, wid) => {
  const wc = webContents.fromId(wid)
  return JSON.stringify({ isFocused: wc.isFocused(), url: wc.getURL().slice(0, 40) })
}, id))
console.log('A 无预聚焦拖选:', await drag())
console.log('B wc.focus() 后拖选:')
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).focus() }, id)
await sleep(300)
console.log('  focus-state:', await app.evaluate(({ webContents }, wid) => JSON.stringify({ isFocused: webContents.fromId(wid).isFocused() }), id))
console.log('  sel:', await drag())
console.log('C 先真实点击正文再拖选:')
await execIn(`document.getSelection().removeAllRanges(); 'ok'`)
await mouse('mouseMoved', { x: 500, y: 300 })
await mouse('mousePressed', { x: 500, y: 300, buttons: 1 })
await mouse('mouseReleased', { x: 500, y: 300, buttons: 1 })
await sleep(400)
console.log('  focus-state:', await app.evaluate(({ webContents }, wid) => JSON.stringify({ isFocused: webContents.fromId(wid).isFocused() }), id))
console.log('  sel:', await drag())
killPid(); server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
setTimeout(() => { killPid(); setTimeout(() => process.exit(1), 3000) }, 90000).unref()
