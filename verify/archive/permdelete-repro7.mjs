// 永删卡死探针 #7：验证「清空回收站（大 .trash）期间 = 后端串行慢删 + watcher 事件风暴 → sync 风暴 → renderer 冻结」。
// 复用 probe6 的 stage6 库（.trash 14999 条，app 已杀）。正确等待 busy 解除后再点清空。
// 取证：①trash_clear 期间 evaluate 往返延迟（renderer 冻结断言）②ipc 节奏（sync_vault 频率）③app.exe CPU ④fs 进度。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9466
const VAULT = `${OUT}/stage6/vault` // 复用：14999 条仍在
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const home = `${OUT}/stage6/home`, userdata = `${OUT}/stage6/userdata-b`
fs.rmSync(userdata, { recursive: true, force: true })

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
const ev = (page, expr, ms = 6000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: 1, v }), e => ({ ok: 0, e: String(e).slice(0, 60) })),
  sleep(ms).then(() => ({ ok: 0, e: 'EVAL_TIMEOUT' })),
])
const appCpu = () => new Promise(res => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `Write-Output (Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue).CPU`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let o = ''; p.stdout.on('data', d => (o += d)); p.on('close', () => res(parseFloat(o) || 0))
})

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
    if ((await ev(page, `!!document.querySelector('[data-row][data-path="pages/欢迎.md"]')`, 1200)).v) break
    await sleep(500)
  }
  log('tree ready; appCpu=', await appCpu())
  await ev(page, `(() => { window.__ipc = []; const fr = window.fetch?.bind(window); if (fr) window.fetch = (u, ...a) => { try { const s = String(u); if (s.includes('ipc')) window.__ipc.push(s.replace('http://ipc.localhost/', '') + '@' + (Date.now() - ${t0})) } catch {}; return fr(u, ...a) }; return 'FETCH_PATCHED' })()`)
  // 设置 → 文件与链接
  await ev(page, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
  await sleep(600)
  await ev(page, `[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`)
  await sleep(2500)
  log('trash rows rendered:', JSON.stringify(await ev(page, `(document.body.innerText.match(/j\\d+\\.md/g) ?? []).length`, 4000)))

  // 清空：先点清空回收站 → 等按钮变「再点一次确认清空（不可恢复）」→ 点它 → 开始计时
  const btnText = async () => (await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').includes('清空回收站') || (x.textContent ?? '').includes('再点一次确认清空')); return b ? (b.textContent ?? '').trim() + (b.disabled ? ':disabled' : ':enabled') : 'NONE' })()`, 4000)).v
  log('clear btn:', JSON.stringify(await btnText()))
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '清空回收站')?.click(); return 1 })()`)
  await sleep(500)
  log('after click1:', JSON.stringify(await btnText()))
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '再点一次确认清空（不可恢复）')?.click(); return 1 })()`)
  log('confirmed. appCpu=', await appCpu())

  // 观测 90s：fs 进度 + renderer 延迟 + ipc 频率 + app CPU
  const t = Date.now()
  let syncs0 = -1
  for (let i = 0; i < 30; i++) {
    await sleep(3000)
    const left = fs.readdirSync(`${VAULT}/.trash`).length
    const lat0 = Date.now()
    const latR = await ev(page, `1+1`, 4000)
    const lat = Date.now() - lat0
    const ipc = (await ev(page, `window.__ipc.length`, 3000)).v ?? -1
    const syncs = (await ev(page, `window.__ipc.filter(x => x.startsWith('sync_vault')).length`, 3000)).v ?? -1
    log(`t+${((Date.now() - t) / 1000).toFixed(0)}s trash_left=${left} evalLat=${lat}ms ipc=${ipc} syncs=${syncs} appCpu=${(await appCpu()).toFixed(1)}`)
    if (syncs0 < 0) syncs0 = syncs
    if (left === 0) { log('CLEAR DONE'); break }
  }
  // 清空后主线程可交互断言
  log('post-clear interactivity:', JSON.stringify(await ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '取消')?.click() ?? 'no-cancel-btn'`, 3000)))
  await page.screenshot({ path: `${OUT}/probe7.png`, timeout: 5000 }).catch(() => {})
  log('DONE')
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
