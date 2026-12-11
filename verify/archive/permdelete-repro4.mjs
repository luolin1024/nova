// 永删卡死探针 #4：最小复现 + 实时取证。
// 场景：删除 big 目录（3000 文件）→ 若 8s 未删：采样 CPU/热点线程 → 期间验证其他 invoke 是否还能响应（点开欢迎笔记）。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9463
const VAULT = `${OUT}/stage4/vault`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.rmSync(`${OUT}/stage4`, { recursive: true, force: true })
const home = `${OUT}/stage4/home`, userdata = `${OUT}/stage4/userdata`
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/big/deep`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
for (let i = 0; i < 2000; i++) fs.writeFileSync(`${VAULT}/big/f${i}.bin`, Buffer.alloc(64, i & 0xff))
for (let i = 0; i < 1000; i++) fs.writeFileSync(`${VAULT}/big/deep/d${i}.bin`, Buffer.alloc(64, i & 0xff))
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
const PID = child.pid
const ev = (page, expr, ms = 5000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: 1, v }), e => ({ ok: 0, e: String(e).slice(0, 60) })),
  sleep(ms).then(() => ({ ok: 0, e: 'EVAL_TIMEOUT' })),
])
const cpuOf = () => new Promise(res => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `Write-Output (Get-Process -Id ${PID} -ErrorAction SilentlyContinue).CPU`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let o = ''; p.stdout.on('data', d => (o += d)); p.on('close', () => res(parseFloat(o) || 0))
})
const hotThreads = async () => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `
    $p = Get-Process -Id ${PID}
    $t1 = $p.Threads | Select-Object Id,@{N='C';E={$_.TotalProcessorTime.TotalMilliseconds}}
    Start-Sleep -Seconds 2
    $p2 = Get-Process -Id ${PID}
    $t2 = $p2.Threads | Select-Object Id,@{N='C';E={$_.TotalProcessorTime.TotalMilliseconds}}
    $m=@{}; foreach($t in $t1){$m[$t.Id]=$t.C}
    foreach($t in $t2){ $d=[int]($t.C - $m[$t.Id]); if($d -gt 300){ Write-Output ("tid=" + $t.Id + " d=" + $d) } }`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let o = ''; p.stdout.on('data', d => (o += d)); p.on('close', () => res2(o))
  const r = await new Promise(done => { res2 = done }); return r
  let res2
}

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
  // 等树渲染 + 关同意弹窗
  for (let i = 0; i < 60; i++) {
    await ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
    if ((await ev(page, `!!document.querySelector('[data-row][data-path="big"]')`, 1500)).v) break
    await sleep(500)
  }
  log('tree ready, big row visible')
  log('invoke patch:', JSON.stringify(await ev(page, `(() => { const ti = window.__TAURI_INTERNALS__; if (!ti?.invoke) return 'NONE'; window.__inv = []; const raw = ti.invoke.bind(ti); ti.invoke = (c, a, o) => { window.__inv.push(c + '@' + (Date.now() - ${t0})); return raw(c, a, o) }; return 'PATCHED' })()`, 3000)))

  await page.locator(`[data-row][data-path="big"]`).first().click({ button: 'right', timeout: 10000 })
  await sleep(400)
  await page.locator('button', { hasText: '删除' }).first().click({ timeout: 5000 })
  await sleep(500)
  log('dialog:', JSON.stringify(await ev(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 2000)))
  log('confirm click:', JSON.stringify(await ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除')?.click()`, 3000)))
  log('confirmed; cpu0=', await cpuOf())

  let hung = false
  for (let i = 0; i < 30; i++) {
    await sleep(700)
    const gone = !fs.existsSync(`${VAULT}/big`)
    const inv = (await ev(page, `window.__inv.join(',')`, 2500)).v
    log(`t+${(i * 0.7 + 0.7).toFixed(1)}s fs_gone=${gone} inv=[${inv}]`)
    if (!gone && i === 10) { hung = true; break }
    if (gone) break
  }
  if (hung) {
    log('HUNG — sampling hot threads ×3:')
    for (let k = 0; k < 3; k++) log('hot:', await hotThreads(), 'cpu=', await cpuOf())
    // 冻结期间其他 invoke 是否还能走通：点开欢迎.md
    log('other row click:', JSON.stringify(await ev(page, `[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'pages/欢迎.md')?.querySelector('button')?.click()`, 3000)))
    await sleep(1500)
    log('欢迎 opened?', JSON.stringify(await ev(page, `document.body.innerText.includes('正文')`, 3000)))
    log('inv after other click:', JSON.stringify(await ev(page, `window.__inv.join(',')`, 2500)))
  }
  await page.screenshot({ path: `${OUT}/probe4.png`, timeout: 5000 }).catch(() => {})
  log('DONE hung=' + hung)
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(PID)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
