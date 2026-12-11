// s28 步骤②单步取证：设置→回收站→rowPurge('旧文件.md') 两击，抓 ipc + msg + 按钮态。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9467
const VAULT = `${OUT}/stage8/vault`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.rmSync(`${OUT}/stage8`, { recursive: true, force: true })
const home = `${OUT}/stage8/home`, userdata = `${OUT}/stage8/userdata`
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/.trash`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
fs.writeFileSync(`${VAULT}/.trash/旧文件.md`, '# 旧\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault', delete_mode: 'permanent', delete_confirm: true }))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
const ev = (page, expr, ms = 6000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: 1, v }), e => ({ ok: 0, e: String(e).slice(0, 80) })),
  sleep(ms).then(() => ({ ok: 0, e: 'EVAL_TIMEOUT' })),
])

let browser, page
try {
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); page = browser.contexts()[0].pages()[0]; break }
    } catch {}
    await sleep(1000)
  }
  for (let i = 0; i < 60; i++) {
    await ev(page, `[...document.querySelectorAll('button')].find(b => ['继续','同意'].includes((b.textContent ?? '').trim()))?.click()`)
    if ((await ev(page, `!!document.querySelector('[data-row][data-path="pages/欢迎.md"]')`, 1200)).v) break
    await sleep(500)
  }
  log('ready')
  await ev(page, `(() => { window.__ipc = []; const fr = window.fetch?.bind(window); if (fr) window.fetch = (u, ...a) => { try { const s = String(u); if (s.includes('ipc')) window.__ipc.push(s.replace('http://ipc.localhost/', '') + '@' + (Date.now() - ${t0})) } catch {}; return fr(u, ...a) }; return 1 })()`)
  await ev(page, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
  await sleep(600)
  await ev(page, `[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`)
  await sleep(1200)
  log('trash listed:', JSON.stringify(await ev(page, `document.body.innerText.includes('旧文件')`, 3000)))

  const rowState = () => ev(page, `(() => { const li = [...document.querySelectorAll('li')].find(x => (x.textContent ?? '').includes('旧文件.md')); return li ? [...li.querySelectorAll('button')].map(b => (b.textContent ?? '').trim() + (b.disabled ? ':off' : ':on')).join(' | ') : 'NO_LI' })()`, 3000)
  log('row before:', JSON.stringify(await rowState()))
  const rowPurge = `(() => { const li = [...document.querySelectorAll('li')].find(x => (x.textContent ?? '').includes('旧文件.md') && [...x.querySelectorAll('button')].some(b => ['彻底删除', '再点一次确认'].includes((b.textContent ?? '').trim()))); if (!li) return false; [...li.querySelectorAll('button')].find(x => ['彻底删除', '再点一次确认'].includes((x.textContent ?? '').trim()))?.click(); return true })()`
  log('click1:', JSON.stringify(await ev(page, rowPurge, 3000)))
  await sleep(400)
  log('row mid:', JSON.stringify(await rowState()))
  log('click2:', JSON.stringify(await ev(page, rowPurge, 3000)))
  await sleep(1200)
  log('row after:', JSON.stringify(await rowState()))
  log('fs gone:', !fs.existsSync(`${VAULT}/.trash/旧文件.md`))
  log('msg:', JSON.stringify(await ev(page, `[...document.querySelectorAll('[role="status"]')].map(p => p.textContent).join(' / ')`, 3000)))
  log('ipc:', JSON.stringify((await ev(page, `window.__ipc.join(' | ')`, 3000)).v))
  log('trash status line:', JSON.stringify(await ev(page, `document.body.innerText.match(/已彻底删除[^\\n]*|正在[^\\n]*/)?.[0] ?? ''`, 3000)))
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
