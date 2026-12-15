// 探针 v4（T-AC8 孤儿分支取证终版）：隔离副本壳 + 主进程 IPC trace（sidecar.invoke 包装）。
// 产物：ipc-trace.log（每次 sidecar 调用的 call/ok/err）+ probe-out.json（时间线/终态）。
'use strict'
const { createRequire } = require('node:module')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const req = createRequire('D:/Projects/2070/nova/verify/e2e/probe.js')
const { chromium } = req('@playwright/test')

const MAIN = 'D:/Projects/2070/nova'
const ELECTRON = path.join(MAIN, 'desktop/node_modules/electron/dist/electron.exe')
const DESKTOP_MAIN = path.join(__dirname, 'shell/desktop/out/main/index.js')
const SIDECAR = 'D:/navo-target-functest-1215/release/nova-core.exe'
const RUN = __dirname
const STAGE = path.join(RUN, 'stage')
const HOME = path.join(STAGE, 'home')
const USERDATA = path.join(STAGE, 'userdata')
const VAULT = path.join(STAGE, '演示库')
const TRACE = path.join(RUN, 'ipc-trace.log')
const PORT = 9468
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function until(page, expr, ms = 20000, step = 400) {
  for (let t = 0; t < ms; t += step) {
    const v = await page.evaluate(expr).catch(() => null)
    if (v) return v
    await sleep(step)
  }
  return null
}

async function main() {
  fs.rmSync(TRACE, { force: true })
  fs.rmSync(STAGE, { recursive: true, force: true })
  fs.mkdirSync(path.join(VAULT, 'pages'), { recursive: true })
  fs.mkdirSync(HOME, { recursive: true })
  fs.mkdirSync(USERDATA, { recursive: true })
  fs.writeFileSync(path.join(HOME, 'settings.json'), JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
  fs.writeFileSync(path.join(VAULT, 'pages', '孤儿源.md'), '# 孤儿源\n\n- [ ] 孤儿勾选任务丁\n')

  const stderr = fs.openSync(path.join(RUN, 'electron-stderr.log'), 'a')
  const child = spawn(ELECTRON, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${USERDATA}`, DESKTOP_MAIN], {
    cwd: path.join(__dirname, 'shell/desktop'),
    detached: true,
    stdio: ['ignore', stderr, stderr],
    env: { ...process.env, NOVA_HOME: HOME, NOVA_CORE_CMD: SIDECAR, NOVA_IPC_TRACE: TRACE },
  })
  let browser = null
  const timeline = []
  let t0 = 0
  try {
    for (let i = 0; i < 90; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
        if (list.some(t => t.type === 'page')) break
      } catch {}
      await sleep(1000)
    }
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    const ctx = browser.contexts()[0]
    const page = ctx.pages()[0] ?? (await ctx.newPage())
    await until(page, `!!document.querySelector('.ProseMirror')`, 90000, 500)
    await until(page, `(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return true })()`, 15000, 300)
    await sleep(1000)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click()`)
    const liIn = await until(page, `(() => { const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('孤儿勾选任务丁')); return li ? li.innerText : null })()`, 90000, 500)
    const direct = `window.__TAURI_INTERNALS__.invoke('read_note', { root: ${JSON.stringify(VAULT)}, path: 'pages/孤儿源.md' }).then(r => 'OK:' + JSON.stringify(r).slice(0, 200), e => 'ERR:' + String(e))`
    const before = await page.evaluate(direct)
    t0 = Date.now()
    fs.rmSync(path.join(VAULT, 'pages', '孤儿源.md'))
    const after = await page.evaluate(direct)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="知识库"]')?.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="任务清单"]')?.click()`)
    let clicked = false
    for (let i = 0; i < 40; i++) {
      const s = await page.evaluate(`(() => {
        const li = [...document.querySelectorAll('[aria-label="任务清单"] li')].find(l => l.textContent.includes('孤儿勾选任务丁'))
        const t = document.body.innerText
        return { present: !!li, pill: li ? (li.textContent.includes('孤儿') && !li.textContent.includes('孤儿勾选') ? 'orphan' : li.textContent.includes('pages/') ? 'path' : 'title') : null, checked: li ? !!li.querySelector('input[type="checkbox"]')?.checked : null, toast: ['已被改动', '回写失败', '被外部修改过'].filter(k => t.includes(k)).join(',') || null }
      })()`)
      timeline.push({ dt: Date.now() - t0, ...s })
      if (i === 9 && s.present && !clicked) {
        clicked = true
        const li = page.locator('[aria-label="任务清单"] li', { hasText: '孤儿勾选任务丁' }).first()
        await li.locator('input[type="checkbox"]').click().catch(e => console.log('click fail:', String(e).slice(0, 120)))
        timeline.push({ dt: Date.now() - t0, event: 'click#1' })
      }
      await sleep(300)
    }
    const fileBack = fs.existsSync(path.join(VAULT, 'pages', '孤儿源.md'))
    try { await browser.close() } catch {}
    browser = null
    spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
    await sleep(4000)
    const trace = fs.existsSync(TRACE) ? fs.readFileSync(TRACE, 'utf8') : '(none)'
    fs.writeFileSync(path.join(RUN, 'probe-out.json'), JSON.stringify({ liIn, before, after, clicked, fileBack, timeline }, null, 2))
    console.log('liIn :', JSON.stringify(liIn))
    console.log('before:', before)
    console.log('after :', after)
    for (const t of timeline) if (t.event || t.toast || t.pill !== (timeline[timeline.indexOf(t) - 1] || {}).pill || JSON.stringify(t) !== JSON.stringify(timeline[timeline.indexOf(t) - 1])) console.log(JSON.stringify(t))
    console.log('fileBack:', fileBack)
    console.log('--- trace (todo/read/save/list 相关) ---')
    console.log(trace.split('\n').filter(l => /todo|read_note|save_note|list_notes|index|trash/.test(l)).join('\n'))
  } finally {
    try { await browser?.close() } catch {}
    try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
    await sleep(2000)
  }
}

main().catch(e => { console.error('PROBE FAILED:', e); process.exitCode = 1 })
