// 永删卡死探针 #6：大 .trash（15000 条）下的设置弹窗回收站链路。
// ①打开设置→文件与链接组→TrashSection 渲染 15000 行：renderer 延迟/冻结取证 ②彻底删除一条 ③清空回收站。
// 观察：evaluate 往返延迟、渲染耗时、msedgewebview2 CPU、fs 变化。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9465
const VAULT = `${OUT}/stage6/vault`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.rmSync(`${OUT}/stage6`, { recursive: true, force: true })
const home = `${OUT}/stage6/home`, userdata = `${OUT}/stage6/userdata`
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/.trash`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
// .trash：15000 条 md（每条一个文件，无子目录）
for (let i = 0; i < 15000; i++) fs.writeFileSync(`${VAULT}/.trash/j${i}.md`, `# 旧笔记 ${i}\n\n内容 ${i}。\n`)
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
const ev = (page, expr, ms = 8000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: 1, v }), e => ({ ok: 0, e: String(e).slice(0, 60) })),
  sleep(ms).then(() => ({ ok: 0, e: 'EVAL_TIMEOUT(main-frozen?)' })),
])
const webviewCpu = () => new Promise(res => {
  const p = spawn('powershell', ['-NoProfile', '-Command', `(Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '${PORT}' } | Measure-Object CPU -Sum).Sum`], { stdio: ['ignore', 'pipe', 'ignore'] })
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
  log('tree ready')

  // 打开设置（Ribbon 按钮 aria-label 含「设置」）
  await ev(page, `[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
  await sleep(600)
  // 切到 文件与链接 组
  log('group click:', JSON.stringify(await ev(page, `[...document.querySelectorAll('button,h2,h3,[role="tab"],a,span')].find(e => (e.textContent ?? '').trim() === '文件与链接')?.click()`, 3000)))
  const s = Date.now()
  let last = ''
  for (let i = 0; i < 40; i++) {
    await sleep(1500)
    const st = await ev(page, `(() => { const rows = document.body.innerText.match(/j\\d+\\.md/g); return { n: rows ? rows.length : 0, dialog: !!document.querySelector('[aria-labelledby],.nova-fade-in') } })()`, 5000)
    const cpu = await webviewCpu()
    log(`t+${((Date.now() - s) / 1000).toFixed(0)}s rendered=${JSON.stringify(st)} wv_cpu=${cpu.toFixed(1)}`)
    if (i === 2) last = 'sampled'
    if (st.ok && st.v?.n > 10000) { log('LIST FULLY RENDERED'); break }
    if (i === 39) log('NEVER FULLY RENDERED')
  }
  // 彻底删除第一条
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '彻底删除'); if (b) { b.click(); return true } return false })()`)
  await sleep(400)
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '再点一次确认'); if (b) { b.click(); return true } return false })()`)
  log('purge clicked; cpu=', await webviewCpu())
  const t = Date.now()
  for (let i = 0; i < 30; i++) {
    await sleep(1000)
    const cnt = fs.readdirSync(`${VAULT}/.trash`).length
    if (i % 3 === 0) log(`purge t+${((Date.now() - t) / 1000).toFixed(0)}s trash_count=${cnt} wv_cpu=${(await webviewCpu()).toFixed(1)}`)
    if (cnt < 15000) { log('PURGE LANDED'); break }
  }
  // 清空
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '清空回收站'); if (b) { b.click(); return true } return false })()`)
  await sleep(400)
  await ev(page, `(() => { const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站'); const scope = head?.closest('div.py-2') ?? document; const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '再点一次确认清空（不可恢复）'); if (b) { b.click(); return true } return false })()`)
  log('clear clicked; cpu=', await webviewCpu())
  const t2 = Date.now()
  let done = -1
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    done = fs.readdirSync(`${VAULT}/.trash`).length
    if (i % 5 === 0) log(`clear t+${((Date.now() - t2) / 1000).toFixed(0)}s trash_left=${done} wv_cpu=${(await webviewCpu()).toFixed(1)}`)
    if (done === 0) { log('CLEAR DONE'); break }
  }
  // 冻结断言：清空后主线程可交互
  const lat = await ev(page, `1+1`, 3000)
  log('main thread after clear:', JSON.stringify(lat))
  await page.screenshot({ path: `${OUT}/probe6.png`, timeout: 5000 }).catch(() => {})
  log('DONE trash_left=' + done)
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
