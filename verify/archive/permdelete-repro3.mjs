// 永删卡死探针 #3：仅场景 A「删除当前打开的活动笔记」，重点取证：
// ①invoke 是否发出（patch __TAURI_INTERNALS__.invoke 记录）②renderer 是否冻死（evaluate 3s 超时）③进程 CPU/线程取证。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9462
const VAULT = `${OUT}/stage3/vault`
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

fs.rmSync(`${OUT}/stage3`, { recursive: true, force: true })
const home = `${OUT}/stage3/home`, userdata = `${OUT}/stage3/userdata`
for (const d of [home, userdata, `${VAULT}/pages`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
fs.writeFileSync(`${VAULT}/open-me.md`, '# 要被永删的打开笔记\n\n正在编辑的内容。\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })

const ev = (page, expr, ms = 4000) => Promise.race([
  page.evaluate(expr).then(v => ({ ok: true, v }), e => ({ ok: false, e: String(e).slice(0, 80) })),
  sleep(ms).then(() => ({ ok: false, e: 'EVAL_TIMEOUT(main-thread-frozen?)' })),
])
const procStat = () => new Promise(res => {
  const p = spawn('powershell', ['-NoProfile', '-Command',
    `Get-Process app -ErrorAction SilentlyContinue | Select-Object Id,CPU,Threads,Handles | Format-List`], { stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  p.stdout.on('data', d => (out += d))
  p.on('close', () => res(out.trim()))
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
  log('app up')
  const r1 = await ev(page, `!!document.querySelector('.ProseMirror')`, 60000)
  log('editor ready:', JSON.stringify(r1))
  await ev(page, `[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`)
  await sleep(400)

  // invoke 记录器
  const patched = await ev(page, `(() => {
    const ti = window.__TAURI_INTERNALS__
    if (!ti || !ti.invoke) return 'NO_TAURI_INTERNALS'
    window.__inv = []
    const raw = ti.invoke.bind(ti)
    ti.invoke = (cmd, args, opts) => { window.__inv.push({ cmd, t: Date.now(), path: args && args.path, root: args && !!args.root }); return raw(cmd, args, opts) }
    return 'PATCHED'
  })()`)
  log('invoke patch:', JSON.stringify(patched))

  // 打开 open-me.md
  await ev(page, `[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'open-me.md')?.querySelector('button')?.click()`)
  await sleep(1500)
  log('opened:', JSON.stringify(await ev(page, `document.body.innerText.includes('要被永删的打开笔记')`)))

  // 右键 → 菜单删除 → 弹窗
  await page.locator(`[data-row][data-path="open-me.md"]`).first().click({ button: 'right', timeout: 10000 })
  await sleep(400)
  log('menu 删除 click:', await page.locator('button', { hasText: '删除' }).first().click({ timeout: 5000 }).then(() => 'ok', e => 'FAIL:' + String(e).slice(0, 60)))
  await sleep(600)
  log('dialog:', JSON.stringify(await ev(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`)))
  log('inv after dialog:', JSON.stringify(await ev(page, `window.__inv?.map(i => i.cmd)`, 2000)))

  // 点「永久删除」
  log('confirm click:', await page.locator('button', { hasText: '永久删除' }).first().click({ timeout: 5000 }).then(() => 'ok', e => 'FAIL:' + String(e).slice(0, 60)))
  log('proc@0s:', (await procStat()).replace(/\n/g, ' '))
  const t = Date.now()
  let frozen = false
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const gone = !fs.existsSync(`${VAULT}/open-me.md`)
    const inv = await ev(page, `window.__inv?.map(i => i.cmd + '@' + (i.t - ${t0}) + 'ms').join(',') ?? '-'`, 3000)
    const dlg = inv.ok ? await ev(page, `!!document.querySelector('[aria-labelledby="nova-delete-title"]')`, 2000) : { e: 'skip' }
    if (!inv.ok || !dlg.ok) frozen = true
    log(`t+${((Date.now() - t) / 1000).toFixed(1)}s fs_gone=${gone} inv=${JSON.stringify(inv.e ?? inv.v)} dlg=${JSON.stringify(dlg.e ?? dlg.v)}`)
    if (frozen || (gone && dlg.v === false)) break
  }
  log('frozen:', frozen, '| proc@post:', (await procStat()).replace(/\n/g, ' '))
  await page.screenshot({ path: `${OUT}/probe3-final.png`, timeout: 5000 }).catch(e => log('screenshot fail:', String(e).slice(0, 60)))
  log('DONE frozen=' + frozen)
} catch (e) {
  log('PROBE ERROR:', String(e).slice(0, 200))
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
