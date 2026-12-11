// 探针 5：负责人真实口径——百度搜索结果页划线全路径（真站、真框架、真交互）
import fs from 'node:fs'
import pw from 'file:///D:/Projects/2070/nova/verify/e2e/node_modules/@playwright/test/index.js'
import path from 'node:path'

const { _electron } = pw
const ROOT = path.resolve(import.meta.dirname, '../..')
const dir = import.meta.dirname
try { fs.rmSync(`${dir}/run5`, { recursive: true, force: true }) } catch {}
fs.mkdirSync(`${dir}/run5/home`, { recursive: true })
fs.mkdirSync(`${dir}/run5/vault/pages`, { recursive: true })
fs.writeFileSync(`${dir}/run5/vault/pages/主页.md`, `# 主页\n\n[百度](https://www.baidu.com)\n`)
fs.writeFileSync(`${dir}/run5/home/settings.json`, JSON.stringify({ last_vault: `${dir}/run5/vault`, recent_vaults: [`${dir}/run5/vault`], theme: 'light', pages_folder: 'pages', mode: 'vault' }))

const app = await _electron.launch({
  args: ['--user-data-dir=' + `${dir}/run5/ud`, path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
  cwd: path.join(ROOT, 'desktop'),
  env: { ...process.env, NOVA_HOME: `${dir}/run5/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe' },
  executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
})
const win = await app.firstWindow()
const child = app.process()
await win.waitForLoadState('domcontentloaded')
await win.waitForSelector('.ProseMirror', { timeout: 60000 })
await win.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`)
for (let i = 0; i < 10; i++) {
  await win.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('百度'))?.click()`)
  if (await win.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
  await new Promise(r => setTimeout(r, 1000))
}
await new Promise(r => setTimeout(r, 3000))
// 地址栏导航到搜索结果页
await win.evaluate(`(() => {
  const input = document.querySelector('[aria-label="网页地址"]')
  input.focus()
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(input, 'https://www.baidu.com/s?wd=%E4%B8%AD%E5%A4%AE%E5%AE%9A%E8%B0%83%E7%94%9F%E8%82%B2%E6%94%BF%E7%AD%96')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
await win.keyboard.press('Enter')
await new Promise(r => setTimeout(r, 8000))
const id = await app.evaluate(({ webContents }) => {
  const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').includes('baidu.com'))
  return wc ? wc.id : null
})
console.log('VIEW:', id, 'URL:', await app.evaluate(({ webContents }, wid) => webContents.fromId(wid)?.getURL().slice(0, 60), id))
if (!id) process.exit(1)
const execIn = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScript(expr), [id, code])
const iso = code => app.evaluate(({ webContents }, [wid, expr]) => webContents.fromId(wid).executeJavaScriptInIsolatedWorld(9021, [{ code: expr }], false), [id, code])
const sleep = ms => new Promise(r => setTimeout(r, ms))
await app.evaluate(({ webContents }, wid) => { webContents.fromId(wid).debugger.attach('1.3') }, id)
const mouse = (type, p) => app.evaluate(({ webContents }, [wid, t, pp]) => webContents.fromId(wid).debugger.sendCommand('Input.dispatchMouseEvent', { type: t, button: 'left', clickCount: 1, ...pp }), [id, type, p])
console.log('PAGE-READY:', await execIn(`JSON.stringify({ ready: document.readyState, body: (document.body?.textContent || '').length, title: document.title.slice(0, 20) })`))
console.log('ISO-NS:', await iso(`JSON.stringify({ ns: !!window.__novaAnno })`))
await win.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return !!b })()`)
await sleep(1200)
// 找结果标题里一段可拖文本
const pos = JSON.parse(await execIn(`(() => {
  const els = [...document.querySelectorAll('h3, .t, [class*="title"]')].filter(e => (e.textContent || '').trim().length > 6)
  for (const el of els) {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let n
    while ((n = w.nextNode())) {
      const t = (n.textContent || '').trim()
      if (t.length >= 8) {
        const r1 = document.createRange(); r1.setStart(n, 0); r1.setEnd(n, 0)
        const r2 = document.createRange(); r2.setStart(n, 0); r2.setEnd(n, 6)
        const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect()
        if (a.top > 80 && b.width > 0 && a.top < 500) return JSON.stringify({ x1: a.left, y1: a.top + a.height / 2, x2: b.right, y2: b.top + b.height / 2, phrase: t.slice(0, 10) })
      }
    }
  }
  return 'null'
})()`))
console.log('POS:', pos)
if (!pos) { console.log('无可定位结果文本（可能是验证页）'); killPid(); process.exit(2) }
await mouse('mousePressed', { x: pos.x1 - 2, y: pos.y1, buttons: 1 })
for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', { x: pos.x1 + ((pos.x2 - pos.x1) * i) / 6, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 }); await sleep(40) }
await mouse('mouseReleased', { x: pos.x2 + 2, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 })
await sleep(800)
console.log('拖选后:', await execIn(`JSON.stringify({
  sel: document.getSelection().toString().slice(0, 16),
  pill: (() => { const b = document.getElementById('nova-anno-btn'); return b ? { display: b.style.display, x: Math.round(b.getBoundingClientRect().x), y: Math.round(b.getBoundingClientRect().y) } : null })(),
  annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length,
})`))
const pill = JSON.parse(await execIn(`JSON.stringify((() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())`))
if (pill) {
  await mouse('mouseMoved', { x: pill.x, y: pill.y })
  await mouse('mousePressed', { x: pill.x, y: pill.y, buttons: 1, clickCount: 1 })
  await sleep(80)
  await mouse('mouseReleased', { x: pill.x, y: pill.y, buttons: 0, clickCount: 1 })
  await sleep(1500)
  console.log('点击微钮后:', await execIn(`JSON.stringify({ annos: document.querySelectorAll('#nova-anno-layer [data-anno]').length })`))
} else {
  console.log('FAIL: 微钮未出现')
}
setTimeout(() => {
  try {
    const annoDir = `${dir}/run5/vault/.nova/web-annotations`
    console.log('落盘:', fs.readdirSync(annoDir).map(f => fs.readFileSync(`${annoDir}/${f}`, 'utf8').slice(0, 150)))
  } catch (e) { console.log('落盘: 无目录', String(e).slice(0, 60)) }
  killPid(); process.exit(0)
}, 2000)
function killPid() { try { require('node:child_process').spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {} }
setTimeout(() => { killPid(); process.exit(1) }, 90000).unref()
