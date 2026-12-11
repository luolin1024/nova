// 永删卡死探针 #5：完整复刻 probe2 时序（A 删除打开的笔记 → B 删 big → C 回收站），
// 每步前后采样 app CPU + 热点线程，IPC 记录走 postMessage/fetch 双补丁。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9464
const VAULT = `${OUT}/stage5/vault`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.rmSync(`${OUT}/stage5`, { recursive: true, force: true })
const home = `${OUT}/stage5/home`, userdata = `${OUT}/stage5/userdata`
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/big/deep`, `${VAULT}/.trash/junk`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
fs.writeFileSync(`${VAULT}/open-me.md`, '# 要被永删的打开笔记\n\n正在编辑的内容。\n')
for (let i = 0; i < 2000; i++) fs.writeFileSync(`${VAULT}/big/f${i}.bin`, Buffer.alloc(64, i & 0xff))
for (let i = 0; i < 1000; i++) fs.writeFileSync(`${VAULT}/big/deep/d${i}.bin`, Buffer.alloc(64, i & 0xff))
for (let i = 0; i < 3000; i++) fs.writeFileSync(`${VAULT}/.trash/junk/j${i}.md`, '# J\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
const PID = child.pid
const ev = (page, expr, ms = 6000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: 1, v }), e => ({ ok: 0, e: String(e).slice(0, 60) })),
  sleep(ms).then(() => ({ ok: 0, e: 'EVAL_TIMEOUT' })),
])
const cpuOf = () => new Promise(res => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `Write-Output (Get-Process -Id ${PID} -ErrorAction SilentlyContinue).CPU`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let o = ''; p.stdout.on('data', d => (o += d)); p.on('close', () => res(parseFloat(o) || 0))
})
const cpu = async tag => log(`cpu[${tag}]=${await cpuOf()}`)

let browser, page
try {
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); page = browser.contexts()[0].pages()[0]; break }
    } catch {}
    await sleep(1000)
  }
  if (!page) throw new Error('CDP 未就绪')
  for (let i = 0; i < 60; i++) {
    await ev(page, `[...document.querySelectorAll('button')].find(b => ['继续','同意'].includes((b.textContent ?? '').trim()))?.click()`)
    if ((await ev(page, `!!document.querySelector('[data-row][data-path="big"]')`, 1200)).v) break
    await sleep(500)
  }
  log('tree ready'); await cpu('boot')
  log('ipc patch:', JSON.stringify(await ev(page, `(() => {
    window.__ipc = []
    const wv = window.chrome?.webview
    if (wv?.postMessage) { const raw = wv.postMessage.bind(wv); wv.postMessage = m => { try { window.__ipc.push((m?.cmd ?? m?.method ?? 'msg') + '@' + (Date.now() - ${t0})) } catch {} ; return raw(m) } }
    const fr = window.fetch?.bind(window)
    if (fr) { window.fetch = (u, ...a) => { try { const s = String(u); if (s.includes('ipc')) window.__ipc.push(s.slice(0, 60) + '@' + (Date.now() - ${t0})) } catch {}; return fr(u, ...a) } }
    return (wv?.postMessage ? 'WV' : '') + (fr ? '+FETCH' : '')
  })()`, 3000)))

  const rightClickJS = async path => {
    await ev(page, `document.querySelector('[data-row][data-path="${path}"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`)
    await sleep(400)
    await ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '删除')?.click()`)
    await sleep(500)
  }
  const confirmJS = async () => ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除')?.click()`)

  // ---- A：打开 open-me.md 再永删它 ----
  log('--- A')
  await ev(page, `[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'open-me.md')?.querySelector('button')?.click()`)
  await sleep(1500)
  await cpu('A-opened')
  await rightClickJS('open-me.md')
  log('A dialog:', JSON.stringify(await ev(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 2000)))
  await confirmJS(); await cpu('A-confirmed')
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const gone = !fs.existsSync(`${VAULT}/open-me.md`)
    if (i % 4 === 0) log(`A t+${(i * 0.5).toFixed(1)}s fs_gone=${gone}`)
    if (gone) break
    if (i === 39) { log('A STILL THERE — sampling'); for (let k = 0; k < 2; k++) { log('cpuSample=', await cpuOf()); await sleep(2000) } }
  }
  await cpu('A-end')
  log('ipc:', JSON.stringify((await ev(page, `window.__ipc.slice(-12)`, 2000)).v))

  // ---- B：删 big ----
  log('--- B')
  await rightClickJS('big')
  log('B dialog:', JSON.stringify(await ev(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 2000)))
  await confirmJS(); await cpu('B-confirmed')
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    const gone = !fs.existsSync(`${VAULT}/big`)
    if (i % 4 === 0) log(`B t+${(i * 0.5).toFixed(1)}s fs_gone=${gone}`)
    if (gone) break
  }
  await cpu('B-end')

  // ---- C：设置弹窗回收站 purge/clear ----
  log('--- C')
  await ev(page, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
  await sleep(1000)
  const trashClick = async t => ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(t)}); if (b) { b.click(); return true } return false })()`)
  log('C trash UI:', JSON.stringify(await ev(page, `document.body.innerText.includes('回收站')`, 2000)))
  await cpu('C-opened')
  await trashClick('彻底删除'); await sleep(400); await trashClick('再点一次确认')
  await cpu('C-purge-clicked')
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const gone = !fs.existsSync(`${VAULT}/.trash/junk`)
    if (i % 4 === 0) log(`C-purge t+${(i * 0.5).toFixed(1)}s fs_gone=${gone}`)
    if (gone) break
  }
  await cpu('C-purge-end')
  await trashClick('清空回收站'); await sleep(400); await trashClick('再点一次确认清空（不可恢复）')
  await cpu('C-clear-clicked')
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const left = fs.readdirSync(`${VAULT}/.trash`).length
    if (i % 4 === 0) log(`C-clear t+${(i * 0.5).toFixed(1)}s trash_left=${left}`)
    if (left === 0) break
  }
  await cpu('C-clear-end')
  log('ipc tail:', JSON.stringify((await ev(page, `window.__ipc.slice(-20)`, 2000)).v))
  await page.screenshot({ path: `${OUT}/probe5.png`, timeout: 5000 }).catch(() => {})
  log('DONE')
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(PID)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
