// 永久删除卡死复现探针（临时）：真机 QA exe + CDP 驱动。
// 场景：①右键目录（含子目录）→删除→弹窗→永久删除 ②右键单文件同链 ③回收站彻底删除/清空。
// 观测：fs 轮询真删、页面主线程延迟探针（evaluate 往返 ms）、弹窗/树/toast DOM、console 报错、CPU。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9460
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const dir = `${OUT}/stage`
fs.rmSync(OUT, { recursive: true, force: true })
const home = `${dir}/home`, userdata = `${dir}/userdata`, VAULT = `${dir}/vault`
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/proj/sub`, `${VAULT}/.trash`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
fs.writeFileSync(`${VAULT}/proj/a.md`, '# A\n')
fs.writeFileSync(`${VAULT}/proj/sub/b.md`, '# B\n')
fs.writeFileSync(`${VAULT}/proj/img.png`, Buffer.from([0x89, 0x50]))
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))
// .trash 预置：单文件 + 子目录
fs.writeFileSync(`${VAULT}/.trash/旧笔记.md`, '# 旧\n')
fs.mkdirSync(`${VAULT}/.trash/旧目录`, { recursive: true })
fs.writeFileSync(`${VAULT}/.trash/旧目录/x.md`, '# X\n')

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })
fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(`${OUT}/pids.json`, JSON.stringify([{ pid: child.pid }]))

let browser, page
try {
  let ready = false
  for (let i = 0; i < 90 && !ready; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
        page = browser.contexts()[0].pages()[0]
        ready = true
      }
    } catch {}
    if (!ready) await sleep(1000)
  }
  if (!ready) throw new Error('CDP 90s 未就绪')
  log('app up')
  await page.waitForSelector('.ProseMirror', { timeout: 60000 }).catch(() => log('NO EDITOR — tree-only view?'))
  // 同意弹窗
  await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`).catch(() => {})
  await sleep(500)

  // 主线程延迟探针
  let latency = []
  let probing = true
  const probeLoop = (async () => {
    while (probing) {
      const s = Date.now()
      try { await Promise.race([page.evaluate('1+1'), sleep(3000).then(() => 'TIMEOUT')]) } catch { latency.push(9999); continue }
      latency.push(Date.now() - s)
      await sleep(150)
    }
  })()

  const latSummary = tag => {
    const recent = latency.slice(-12)
    const bad = recent.filter(v => v >= 500).length
    log(`latency[${tag}] last12=${recent.join(',')} stuck=${bad >= 8}`)
  }

  const rightClick = async path => {
    const row = page.locator(`[data-row][data-path="${path}"]`).first()
    await row.click({ button: 'right', timeout: 10000 })
    await sleep(300)
    const menuBtn = page.locator('button', { hasText: '删除' }).first()
    await menuBtn.click({ timeout: 5000 })
  }

  // ---- 场景①：目录（含子目录）永久删除 ----
  log('--- scenario1: permanent delete DIR proj')
  await rightClick('proj')
  await sleep(600)
  const dlgVisible1 = await page.evaluate(`!!document.querySelector('[role="dialog"][aria-labelledby="nova-delete-title"]')`)
  log('dialog visible:', dlgVisible1)
  latSummary('dialog-open')
  if (dlgVisible1) {
    const t = Date.now()
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除')?.click()`)
    log('clicked 永久删除')
    // 20s 观测窗：fs + 延迟 + DOM
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const gone = !fs.existsSync(`${VAULT}/proj`)
      const dlg = await page.evaluate(`!!document.querySelector('[aria-labelledby="nova-delete-title"]')`).catch(() => 'EVAL_FAIL')
      if (i % 4 === 0 || gone) log(`t+${((Date.now() - t) / 1000).toFixed(1)}s fs_gone=${gone} dialog=${dlg}`)
      if (gone && !dlg) break
    }
    latSummary('after-confirm')
    log('proj exists:', fs.existsSync(`${VAULT}/proj`), '| sub/b.md exists:', fs.existsSync(`${VAULT}/proj/sub/b.md`))
    const toast = await page.evaluate(`document.querySelector('[role="status"]')?.textContent ?? document.body.innerText.match(/删除失败[^\\n]*/)?.[0] ?? ''`).catch(() => '')
    log('toast/err:', JSON.stringify(String(toast).slice(0, 120)))
  }

  // ---- 场景②：单文件永久删除 ----
  latency = []
  log('--- scenario2: permanent delete FILE proj/a.md already gone; use pages/欢迎.md? no — 新建临时文件')
  // proj 已删；再造一个文件删
  fs.writeFileSync(`${VAULT}/tmp-file.md`, '# TMP\n')
  await sleep(1500) // 等 watcher 同步清单出现
  await page.evaluate(`location.reload()`); await sleep(2500)
  await page.waitForSelector('[data-row]', { timeout: 30000 }).catch(() => {})
  await rightClick('tmp-file.md')
  await sleep(400)
  if (await page.evaluate(`!!document.querySelector('[aria-labelledby="nova-delete-title"]')`)) {
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '永久删除')?.click()`)
    const t = Date.now()
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      const gone = !fs.existsSync(`${VAULT}/tmp-file.md`)
      const dlg = await page.evaluate(`!!document.querySelector('[aria-labelledby="nova-delete-title"]')`).catch(() => 'EVAL_FAIL')
      if (i % 4 === 0 || gone) log(`t+${((Date.now() - t) / 1000).toFixed(1)}s fs_gone=${gone} dialog=${dlg}`)
      if (gone && !dlg) break
    }
    latSummary('file-delete')
  } else log('scenario2 dialog did not open')

  // ---- 场景③：回收站 彻底删除 + 清空 ----
  log('--- scenario3: trash purge single + clear all')
  // 找回收站入口：左栏「回收站」标题下的按钮
  const purgeBtn = async text => page.evaluate(text2 => {
    const sec = [...document.querySelectorAll('p,span,button')].find(e => e.textContent?.trim() === '回收站')
    if (!sec) return false
    const scope = sec.closest('div')?.parentElement ?? document
    const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === text2)
    if (b) { b.click(); return true }
    return false
  }, text)
  const hasTrashUI = await page.evaluate(`document.body.innerText.includes('回收站')`)
  log('trash UI visible:', hasTrashUI)
  if (hasTrashUI) {
    await purgeBtn('彻底删除')
    await sleep(400)
    await purgeBtn('再点一次确认')
    const t = Date.now()
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      const gone = !fs.existsSync(`${VAULT}/.trash/旧笔记.md`)
      if (i % 4 === 0 || gone) log(`purge t+${((Date.now() - t) / 1000).toFixed(1)}s fs_gone=${gone}`)
      if (gone) break
    }
    latSummary('trash-purge')
    await purgeBtn('清空回收站')
    await sleep(400)
    await purgeBtn('再点一次确认清空（不可恢复）')
    const t2 = Date.now()
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      const left = fs.readdirSync(`${VAULT}/.trash`).length
      if (i % 4 === 0 || left === 0) log(`clear t+${((Date.now() - t2) / 1000).toFixed(1)}s trash_left=${left}`)
      if (left === 0) break
    }
    latSummary('trash-clear')
  }
  probing = false
  await probeLoop
  await page.screenshot({ path: `${OUT}/final.png` }).catch(() => {})
  log('DONE')
} catch (e) {
  log('PROBE ERROR:', e.message)
  await page?.screenshot({ path: `${OUT}/error.png` }).catch(() => {})
} finally {
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
