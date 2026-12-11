// 探针（归档 verify/archive/）：s32 AC2 微钮未现排查——隔离世界运行时是否装上（layer/btn 元素为共享 DOM 可见）
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { _electron } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '../..')
const dir = `${ROOT}/verify/run-review/e2e/probe-s32`
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/home`, { recursive: true })
fs.mkdirSync(`${dir}/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/vault/pages/主页.md`, `# 主页\n\n[划线验证页](http://127.0.0.1:18637/annotate)\n`)
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(fs.readFileSync(`${ROOT}/desktop/fixtures/annotate.html`))
})
await new Promise(r => server.listen(18637, '127.0.0.1', r))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
child.stdout?.on('data', d => process.stdout.write('[main] ' + d))
child.stderr?.on('data', d => process.stdout.write('[main-err] ' + d))
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
// consent
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)

// 打开 web 标签（重试）
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('划线验证页'))?.click()`)
  const ok = await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)
  if (ok) break
  await new Promise(r => setTimeout(r, 1000))
}
console.log('TAB:', await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`))
await new Promise(r => setTimeout(r, 3000))

const execIn = code => app.evaluate(({ webContents }, expr) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate'))
  if (!wc) throw new Error('view missing')
  return wc.executeJavaScript(expr)
}, code)
// 隔离世界自检：NS 存在？直接 setMode(true) 后主世界派发 selectionchange，微钮是否点亮（区分 监听/事件投递/模式 三层）
const iso = code => app.evaluate(({ webContents }, expr) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate'))
  return wc.executeJavaScriptInIsolatedWorld(9021, [{ code: expr }], false)
}, code)
console.log('ISO-NS:', await iso(`JSON.stringify({ ns: !!window.__novaAnno, sel: (() => { const s = document.getSelection(); return s ? { collapsed: s.isCollapsed, text: s.toString().slice(0, 10) } : null })() })`))
console.log('ISO-SETMODE:', await iso(`window.__novaAnno.setMode(true); 'ok'`))
await execIn(`document.dispatchEvent(new Event('selectionchange'))`)
await new Promise(r => setTimeout(r, 800))
console.log('AFTER-DISPATCH:', await execIn(`JSON.stringify({ display: document.getElementById('nova-anno-btn')?.style.display ?? null })`))

console.log('BEFORE-MODE:', await execIn(`JSON.stringify({ layer: !!document.getElementById('nova-anno-layer'), btn: !!document.getElementById('nova-anno-btn'), ready: document.readyState })`))
// 开划线模式（走主进程命令面）
await win.evaluate(`document.querySelector('[aria-label="划线模式"]').click()`)
await new Promise(r => setTimeout(r, 1500))
console.log('AFTER-MODE:', await execIn(`JSON.stringify({ layer: !!document.getElementById('nova-anno-layer'), btn: !!document.getElementById('nova-anno-btn') })`))
// 选区
console.log('SELECT:', await execIn(`(() => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n
  while ((n = w.nextNode())) {
    const i = (n.textContent || '').indexOf('跨会话还原')
    if (i >= 0) {
      const r = document.createRange()
      r.setStart(n, i)
      r.setEnd(n, i + 5)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
      return true
    }
  }
  return false
})()`))
await new Promise(r => setTimeout(r, 1500))
console.log('AFTER-SELECT:', await execIn(`JSON.stringify({ btn: !!document.getElementById('nova-anno-btn'), display: document.getElementById('nova-anno-btn')?.style.display ?? null })`))
await app.close().catch(() => {})
server.close()
process.on('exit', () => { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} })
