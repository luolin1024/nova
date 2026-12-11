// 探针 4：真站口径——example.com 全用户路径（地址栏导航/真实拖选/双击选词/真实点击微钮/高亮 overlay）
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'

const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const dir = import.meta.dirname
try { fs.rmSync(`${dir}/run4`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run4/home`, { recursive: true })
fs.mkdirSync(`${dir}/run4/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run4/vault/pages/主页.md`, `# 主页\n\n[example](https://example.com)\n`)
fs.writeFileSync(`${dir}/run4/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run4/vault`, recent_vaults: [`${dir}/run4/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run4/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run4/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('example'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
await new Promise(r => setTimeout(r, 6000))
const id = await app.evaluate(({ webContents }, base) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
  return wc ? wc.id : null
}, 'https://example.com')
console.log('VIEW:', id)
if (!id) process.exit(1)
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const sleep = ms => new Promise(r => setTimeout(r, ms))
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (type, p) => app.evaluate(({ webContents }, [wid, t, pp]) => webContents.fromId(wid).debugger.sendCommand('Input.dispatchMouseEvent', { type: t, button: 'left', clickCount: 1, ...pp }), [id, type, p])
const snap = tag => execIn(`JSON.stringify({
  ready: document.readyState,
  sel: (() => { const s = document.getSelection(); return { collapsed: s.isCollapsed, text: s.toString().slice(0, 16) } })(),
  pill: (() => { const b = document.getElementById('nova-anno-btn'); return b ? { display: b.style.display, x: Math.round(b.getBoundingClientRect().x), y: Math.round(b.getBoundingClientRect().y) } : null })(),
  annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length,
})`).then(v => console.log(`${tag}: ${v}`))

// 「Example Domain」标题短语坐标
const pos = JSON.parse(await execIn(`(() => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n
  while ((n = w.nextNode())) {
    const t = (n.textContent || '').trim()
    if (t.length >= 8) {
      const i = (n.textContent || '').indexOf(t.trim()[0])
      const r1 = document.createRange(); r1.setStart(n, i); r1.setEnd(n, i)
      const r2 = document.createRange(); r2.setStart(n, i); r2.setEnd(n, i + 6)
      const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect()
      if (b.width > 0) return JSON.stringify({ x1: a.left, y1: a.top + a.height / 2, x2: b.right, y2: b.top + b.height / 2, phrase: t.slice(0, 8) })
    }
  }
  return 'null'
})()`))
console.log('POS:', pos, 'title:', await execIn(`document.title`))
await app.evaluate(({ webContents }, [wid, on]) => {
  const wc = webContents.fromId(wid)
  return wc.executeJavaScriptInIsolatedWorld(9021, [{ code: `window.__novaAnno && window.__novaAnno.setMode(${on})` }], false)
}, [id, true])
await win.evaluate(`document.querySelector('[aria-label="划线模式"]').click()`)
await sleep(1000)
// ① 拖选
await mouse('mousePressed', { x: pos.x1 - 2, y: pos.y1, buttons: 1 })
for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', { x: pos.x1 + ((pos.x2 - pos.x1) * i) / 6, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 }); await sleep(40) }
await mouse('mouseReleased', { x: pos.x2 + 2, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 })
await sleep(600)
await snap('① 拖选后')
// ② 双击选词（clickCount:2）
await execIn(`document.getSelection().removeAllRanges(); 'ok'`)
await sleep(200)
await mouse('mousePressed', { x: pos.x1, y: pos.y1, buttons: 1, clickCount: 1 })
await mouse('mouseReleased', { x: pos.x1, y: pos.y1, buttons: 1, clickCount: 1 })
await sleep(150)
await mouse('mousePressed', { x: pos.x1, y: pos.y1, buttons: 1, clickCount: 2 })
await mouse('mouseReleased', { x: pos.x1, y: pos.y1, buttons: 1, clickCount: 2 })
await sleep(600)
await snap('② 双击选词后')
// ③ 真实点击微钮（若在）
const pill = JSON.parse(await execIn(`JSON.stringify((() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())`))
if (pill) {
  await mouse('mouseMoved', { x: pill.x, y: pill.y })
  await mouse('mousePressed', { x: pill.x, y: pill.y, buttons: 1, clickCount: 1 })
  await sleep(80)
  await mouse('mouseReleased', { x: pill.x, y: pill.y, buttons: 0, clickCount: 1 })
  await sleep(1000)
  await snap('③ 真实点击微钮后')
} else {
  console.log('③ 微钮未出现，无法点击')
}
// ④ 落盘取证
const fs2 = await import('node:fs')
const annoDir = `${dir}/run4/vault/.nova/web-annotations`
setTimeout(() => { try { console.log('④ 落盘:', fs2.readdirSync(annoDir).map(f => fs2.readFileSync(`${annoDir}/${f}`, 'utf8').slice(0, 200))) } catch (e) { console.log('④ 落盘: 无目录', String(e).slice(0, 80)) } killPid(); server_close(); process.exit(0) }, 2500)
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
function server_close() {}
setTimeout(() => { killPid(); process.exit(1) }, 60000).unref()
