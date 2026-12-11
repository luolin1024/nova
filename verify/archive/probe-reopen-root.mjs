// 探针（reviewer 终验，归档 verify/archive/）：CR-1 复核——`case 'open'` 丢弃 args.root 后，
// 同 URL 关标签重开（新 key）是否丢还原 + popover 空清单。走生产命令面
// （renderer __TAURI_INTERNALS__.invoke('plugin:browser|open', {url, root})），不绕过 switch。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { _electron } from '../e2e/node_modules/playwright/index.mjs'

const ROOT = path.resolve(import.meta.dirname, '../..')
const dir = `${ROOT}/verify/run-review/e2e/probe-reopen`
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/home`, { recursive: true })
fs.mkdirSync(`${dir}/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/vault/pages/主页.md`, `# 主页\n\n[划线验证页](http://127.0.0.1:18637/annotate)\n`)
fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: `${dir}/vault`, recent_vaults: [`${dir}/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const URL0 = 'http://127.0.0.1:18637/annotate'
const P1 = '跨会话还原'
const ROOT_ = `${dir}/vault`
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
const annoPath = `${ROOT_}/.nova/web-annotations/${(await import('node:crypto')).createHash('sha256').update(URL0).digest('hex').slice(0, 16)}.json`
let key2 = null
try {
  await win.waitForLoadState('domcontentloaded')
  await win.waitForSelector('.ProseMirror', { timeout: 60000 })
  await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
  for (let i = 0; i < 10; i++) {
    await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('划线验证页'))?.click()`)
    if (await win.evaluate(`!!document.querySelector('[aria-label="划线模式"]')`).catch(() => false)) break
    await new Promise(r => setTimeout(r, 1000))
  }
  console.log('TAB1:', await win.evaluate(`!!document.querySelector('[aria-label="划线模式"]')`))
  await win.evaluate(`document.querySelector('[aria-label="划线模式"]').click()`)
  for (let i = 0; i < 50 && !(await win.evaluate(`document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed') === 'true'`)); i++) await new Promise(r => setTimeout(r, 200))

  const counts = async () => app.evaluate(({ webContents }) => Promise.all(
    webContents.getAllWebContents().filter(w => (w.getURL() || '').includes('/annotate'))
      .map(async w => ({ id: w.id, n: await w.executeJavaScript(`(() => { const n = document.querySelectorAll('#nova-anno-layer [data-anno]').length; return n === 0 ? 'zero' : n })()`).catch(e => 'err:' + e.message.slice(0, 40)) }))
  ))
  // 选区 → 微钮 → 划线（tab1，走 annot-mode 已 set root 的正常链路）
  let viewReady = false
  for (let i = 0; i < 60 && !viewReady; i++) {
    viewReady = await app.evaluate(({ webContents }) => !!webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate'))).catch(() => false)
    if (!viewReady) await new Promise(r => setTimeout(r, 500))
  }
  await new Promise(r => setTimeout(r, 2500))
  console.log('VIEW_READY:', viewReady)
  const SELECT = `(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n
    while ((n = w.nextNode())) {
      const i = (n.textContent || '').indexOf('跨会话还原')
      if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 5)
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return true }
    } return false })()`
  await app.evaluate(({ webContents }, expr) => webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate')).executeJavaScript(expr), SELECT)
  let clicked = false
  for (let i = 0; i < 50 && !clicked; i++) {
    clicked = await app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate'))
      return wc.executeJavaScript(`(() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return false; b.click(); return true })()`)
    }).catch(() => false)
    if (!clicked) await new Promise(r => setTimeout(r, 120))
  }
  const end = Date.now() + 15000
  while (Date.now() < end && (!fs.existsSync(annoPath) || JSON.parse(fs.readFileSync(annoPath, 'utf8')).annotations.length !== 1)) await new Promise(r => setTimeout(r, 200))
  console.log('TAB1_BEFORE:', JSON.stringify(await counts()), 'FILE:', fs.existsSync(annoPath) ? JSON.parse(fs.readFileSync(annoPath, 'utf8')).annotations.length : 'missing')

  // 重开同 URL：生产路径 webOpen(url, root) → main case 'open'
  const r = await win.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:browser|open', { url: ${JSON.stringify(URL0)}, root: ${JSON.stringify(ROOT_)} })`)
  const unwrapped = r && typeof r === 'object' && 'value' in r ? r.value : r
  key2 = unwrapped?.key
  console.log('KEY2:', key2, 'raw:', JSON.stringify(r).slice(0, 120))
  const e2 = Date.now() + 20000
  while (Date.now() < e2 && (await counts()).length < 2) await new Promise(rr => setTimeout(rr, 300))
  await new Promise(r2 => setTimeout(r2, 2500)) // 等新视图 onPageLoad 灌运行时+种子
  const after = await counts()
  console.log('AFTER_REOPEN:', JSON.stringify(after))
  const old = after.length > 1 ? after[0] : after[0]
  const list2 = await win.evaluate(`window.__TAURI_INTERNALS__.invoke('plugin:browser|annot-list', { key: ${JSON.stringify(key2)} })`)
  const lv = list2 && typeof list2 === 'object' && 'value' in list2 ? list2.value : list2
  console.log('POPOVER_ON_NEW_KEY: annotations =', lv?.annotations?.length, 'rendered =', lv?.rendered, 'missed =', lv?.missed)
  const zero = after.filter(x => x.n === 'zero').length
  console.log(zero > 0 ? 'BUG CONFIRMED: 重开视图高亮 zero（还原丢失）' : 'NO BUG: 重开视图有高亮')
} catch (e) {
  console.error('PROBE ERROR:', e.message)
} finally {
  const pid = app.process()?.pid
  if (pid) { const { spawn } = await import('node:child_process'); spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) }
  server.close()
}
