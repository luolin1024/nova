// 永久删除卡死复现探针 #2：锐化场景。
// A 永删「当前打开的活动笔记」 B 大目录（3000 文件）永删 C 大 .trash（3000 项）经设置弹窗 彻底删除+清空 D danger 组合（关确认）。
// 观测同 #1：fs 轮询 + 主线程延迟探针 + DOM 状态 + console 错误。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { chromium } from '@playwright/test'

const EXE = 'D:/navo-target-qa/debug/app.exe'
const OUT = 'D:/Projects/2070/nova/verify/run-permdelete-1209'
const PORT = 9461
const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now()
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a)

const dir = `${OUT}/stage2`
const home = `${dir}/home`, userdata = `${dir}/userdata`, VAULT = `${dir}/vault`
fs.rmSync(OUT + '/stage2', { recursive: true, force: true })
for (const d of [home, userdata, `${VAULT}/pages`, `${VAULT}/big`, `${VAULT}/big/deep`, `${VAULT}/.trash/junk`]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(`${VAULT}/pages/欢迎.md`, '# 欢迎\n\n正文。\n')
fs.writeFileSync(`${VAULT}/open-me.md`, '# 要被永删的打开笔记\n\n正在编辑的内容。\n')
// B：big 目录 3000 文件（2000 顶层 + 1000 deep）
for (let i = 0; i < 2000; i++) fs.writeFileSync(`${VAULT}/big/f${i}.bin`, Buffer.alloc(64, i & 0xff))
for (let i = 0; i < 1000; i++) fs.writeFileSync(`${VAULT}/big/deep/d${i}.bin`, Buffer.alloc(64, i & 0xff))
// C：.trash 3000 项
for (let i = 0; i < 3000; i++) fs.writeFileSync(`${VAULT}/.trash/junk/j${i}.md`, '# J\n')
fs.writeFileSync(`${home}/settings.json`, JSON.stringify({
  last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault',
  delete_mode: 'permanent', delete_confirm: true,
}))

const child = spawn(EXE, [], { cwd: 'D:/navo-target-qa/debug', detached: true, stdio: 'ignore',
  env: { ...process.env, NOVA_HOME: home, WEBVIEW2_USER_DATA_FOLDER: userdata, NOVA_CDP_PORT: String(PORT) } })

let browser, page
let probing = true
const lat = []
const probeLoop = (async () => {
  while (probing) {
    const s = Date.now()
    try { await Promise.race([page.evaluate('1+1'), sleep(4000).then(() => 'TO')]) } catch { lat.push(9999); continue }
    lat.push(Date.now() - s)
    await sleep(120)
  }
})()
const latMax = tag => log(`latency[${tag}] max(last40)=${Math.max(...lat.slice(-40))}ms samples=${lat.length}`)
const consoleErrs = []
try {
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      if (list.some(t => t.type === 'page')) { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); page = browser.contexts()[0].pages()[0]; break }
    } catch {}
    await sleep(1000)
  }
  if (!page) throw new Error('CDP 未就绪')
  page.on('console', m => { if (m.type() === 'error') consoleErrs.push(m.text().slice(0, 160)) })
  log('app up')
  await page.waitForSelector('.ProseMirror', { timeout: 60000 }).catch(() => {})
  await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()`).catch(() => {})
  await sleep(400)

  const rightClick = async path => {
    await page.locator(`[data-row][data-path="${path}"]`).first().click({ button: 'right', timeout: 15000 })
    await sleep(300)
    await page.locator('button', { hasText: '删除' }).first().click({ timeout: 5000 })
  }
  const confirmBtn = async text => page.evaluate(t => [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === t)?.click(), text)
  const dialogOpen = () => page.evaluate(`!!document.querySelector('[aria-labelledby="nova-delete-title"]')`)

  // ---- A：永删「当前打开的活动笔记」 ----
  log('--- A: delete the ACTIVE OPEN note')
  await page.evaluate(`[...document.querySelectorAll('[data-row]')].find(r => r.dataset.path === 'open-me.md')?.querySelector('button')?.click()`)
  await sleep(1200)
  log('open-me opened:', await page.evaluate(`document.body.innerText.includes('要被永删的打开笔记')`))
  await rightClick('open-me.md')
  await sleep(500)
  log('A dialog:', await dialogOpen())
  if (await dialogOpen()) {
    await confirmBtn('永久删除')
    const t = Date.now()
    for (let i = 0; i < 40; i++) {
      await sleep(400)
      const gone = !fs.existsSync(`${VAULT}/open-me.md`)
      const dlg = await dialogOpen().catch(() => 'EVAL_FAIL')
      if (i % 5 === 0 || gone) log(`A t+${((Date.now() - t) / 1000).toFixed(1)}s fs_gone=${gone} dialog=${dlg}`)
      if (gone && !dlg) break
    }
    latMax('A')
    log('A tabClosed:', !(await page.evaluate(`document.body.innerText.includes('要被永删的打开笔记')`)))
  }

  // ---- B：大目录（3000 文件）永删 ----
  log('--- B: permanent delete big dir (3000 files)')
  await sleep(2500) // 等索引清完再继续，隔离上一场景
  await rightClick('big')
  await sleep(500)
  log('B dialog:', await dialogOpen())
  if (await dialogOpen()) {
    await confirmBtn('永久删除')
    const t = Date.now()
    let lastLog = -1
    for (let i = 0; i < 120; i++) {
      await sleep(500)
      const gone = !fs.existsSync(`${VAULT}/big`)
      const dlg = await dialogOpen().catch(() => 'EVAL_FAIL')
      const sec = Math.floor((Date.now() - t) / 1000)
      if (sec !== lastLog && sec % 3 === 0) { lastLog = sec; log(`B t+${sec}s fs_gone=${gone} dialog=${dlg}`) }
      if (gone && !dlg) break
    }
    latMax('B')
    log('B big exists:', fs.existsSync(`${VAULT}/big`))
  }

  // ---- C：大 .trash 经设置弹窗：彻底删除一条 + 清空 ----
  log('--- C: trash purge/clear via settings dialog (3000 entries)')
  await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? '').includes('设置'))?.click()`)
  await sleep(800)
  const hasTrashUI = await page.evaluate(`document.body.innerText.includes('回收站')`)
  log('C trash UI:', hasTrashUI, '| list rendered:', await page.evaluate(`document.body.innerText.includes('junk')`))
  const clickInTrash = async text => page.evaluate(t => {
    const head = [...document.querySelectorAll('p')].find(e => e.textContent?.trim() === '回收站')
    const scope = head?.closest('div.py-2') ?? document
    const b = [...scope.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === t)
    if (b) { b.click(); return true }
    return false
  }, text)
  if (hasTrashUI) {
    // 彻底删除第一条（junk 目录）
    await clickInTrash('彻底删除')
    await sleep(400)
    await clickInTrash('再点一次确认')
    const t = Date.now()
    let done = false
    for (let i = 0; i < 90; i++) {
      await sleep(500)
      const gone = !fs.existsSync(`${VAULT}/.trash/junk`)
      const busy = await page.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>(x.textContent??'').includes('清空回收站')); return b ? b.disabled : null })()`).catch(() => null)
      const sec = Math.floor((Date.now() - t) / 1000)
      if (sec % 3 === 0) log(`C purge t+${sec}s fs_gone=${gone} clearBtnDisabled=${busy}`)
      if (gone && busy === false) { done = true; break }
      if (sec > 45) break
    }
    latMax('C-purge')
    log('C purge done:', done, '| junk exists:', fs.existsSync(`${VAULT}/.trash/junk`))
    // 清空
    await clickInTrash('清空回收站')
    await sleep(400)
    await clickInTrash('再点一次确认清空（不可恢复）')
    const t2 = Date.now()
    for (let i = 0; i < 90; i++) {
      await sleep(500)
      const left = fs.readdirSync(`${VAULT}/.trash`).length
      const sec = Math.floor((Date.now() - t2) / 1000)
      if (sec % 3 === 0) log(`C clear t+${sec}s trash_left=${left}`)
      if (left === 0) break
      if (sec > 45) break
    }
    latMax('C-clear')
  }
  // ---- D：danger 组合（关确认）只验 UI 打开路径不含删（已删光）----
  log('console errors:', consoleErrs.slice(0, 8))
  probing = false
  await probeLoop
  await page.screenshot({ path: `${OUT}/final2.png` }).catch(() => {})
  log('DONE')
} catch (e) {
  log('PROBE ERROR:', e.message)
  await page?.screenshot({ path: `${OUT}/error2.png` }).catch(() => {})
} finally {
  probing = false
  try { await browser?.close() } catch {}
  try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  await sleep(3000)
}
