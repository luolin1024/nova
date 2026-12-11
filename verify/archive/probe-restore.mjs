// 探针：硬重载后 SPA 水合窗口的 restore 重试是否落地（隔离世界内直查）
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'
import http from 'node:http'
const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const PORT = 18647
const BASE = `http://127.0.0.1:${PORT}`
const dir = import.meta.dirname
const FIXTURES = path.join(ROOT, 'desktop', 'fixtures')
try { fs.rmSync(`${dir}/run7`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run7/home`, { recursive: true })
fs.mkdirSync(`${dir}/run7/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run7/vault/pages/主页.md`, `# 主页\n\n[真实特征SPA](${BASE}/spa-a)\n`)
fs.writeFileSync(`${dir}/run7/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run7/vault`, recent_vaults: [`${dir}/run7/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'"
const server = http.createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0]
  const head = [['Content-Security-Policy', CSP]]
  if (url === '/spa-a' || url === '/spa-b') return void (res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']]), res.end(fs.readFileSync(`${FIXTURES}/anno-spa.html`)))
  if (url === '/spa.js') return void (res.writeHead(200, [...head, ['content-type', 'text/javascript']]), res.end(fs.readFileSync(`${FIXTURES}/anno-spa.js`)))
  if (url === '/site.css') return void (res.writeHead(200, [...head, ['content-type', 'text/css']]), res.end(fs.readFileSync(`${FIXTURES}/anno-spa.css`)))
  if (url === '/embed') return void (res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']]), res.end('<!doctype html><html><body><p>嵌入组件占位</p></body></html>'))
  res.writeHead(404).end('nope')
})
await new Promise(r => server.listen(PORT, '127.0.0.1', r))
const app = await _electron.launch({
  args: ['--user-data-dir=' + path.join(dir, 'run7/ud'), path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run7/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
await win.waitForLoadState('domcontentloaded')
const sleep = ms => new Promise(r => setTimeout(r, ms))
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('真实特征SPA'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
let id = null
for (let i = 0; i < 15 && !id; i++) {
  await sleep(1000)
  id = await app.evaluate(({ webContents }, base) => {
    const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
    return wc ? wc.id : null
  }, BASE)
}
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const iso = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScriptInIsolatedWorld(9021, [{ code: expr }], false), [id, code])
await win.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return true })()`)
await sleep(3000)
// 程序化建锚（等价 s32 口径）后硬重载
const ok = await execIn(`(() => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n
  while ((n = w.nextNode())) {
    const i = (n.textContent || '').indexOf('第一处划线目标短语')
    if (i >= 0) {
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 9)
      const s = window.getSelection(); s.removeAllRanges(); s.addRange(r)
      const b = document.getElementById('nova-anno-btn'); if (!b) return 'no-pill'
      b.click(); return 'clicked'
    }
  }
  return 'no-text'
})()`)
console.log('CREATE:', ok, 'ANNOS:', await execIn(`document.querySelectorAll('#nova-anno-layer [data-anno]').length`))
await sleep(1500)
console.log('DISK:', fs.existsSync(`${dir}/run7/vault/.nova/web-annotations`) ? fs.readdirSync(`${dir}/run7/vault/.nova/web-annotations`) : 'none')
// 硬重载
await execIn(`location.reload(); 'ok'`)
for (let t = 0; t < 30; t++) {
  await sleep(500)
  const state = await execIn(`JSON.stringify({ ready: document.readyState, ps: document.querySelectorAll('#view p').length, annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length })`).catch(() => null)
  if (state) console.log(`t+${(t + 1) * 500}ms:`, state)
  const parsed = state && JSON.parse(state)
  if (parsed && parsed.annos >= 1) break
}
console.log('ISO-NS:', await iso(`JSON.stringify({ ns: !!window.__novaAnno })`).catch(e => String(e).slice(0, 80)))
try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
server.close()
setTimeout(() => process.exit(0), 1500)
setTimeout(() => process.exit(1), 8000).unref()
