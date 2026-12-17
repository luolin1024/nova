// W8 UIUX 检查驱动（UiuxW8，只审不改）：隔离 Electron 实例 × 3 场景，截图 + DOM 断言落 results-<scene>.json。
// 用法：node driver.mjs settings|update|clarify
import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const ROOT = 'D:/Projects/2070/nova'
const RUN = path.join(ROOT, 'verify/run-w8uiux-1218')
const SHOTS = path.join(RUN, 'shots')
fs.mkdirSync(SHOTS, { recursive: true })
const require2 = createRequire(path.join(ROOT, 'verify/e2e/package.json'))
const { chromium } = require2('playwright')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ELECTRON = path.join(ROOT, 'desktop/node_modules/electron/dist/electron.exe')
const MAIN = path.join(ROOT, 'desktop/out/main/index.js')
const CORE = path.join(ROOT, 'app/src-tauri/target/debug/nova-core.exe')
const R = { checks: [] }
const ok = (name, cond, detail = '') => { R.checks.push({ name, pass: !!cond, detail: String(detail).slice(0, 300) }); console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${detail}`) }
const shot = async (page, name) => { fs.writeFileSync(path.join(SHOTS, `${name}.png`), await page.screenshot({ timeout: 15000 })); console.log('shot', name) }

async function freePort(start) {
  for (let p = start; p < start + 10; p++) { try { await fetch(`http://127.0.0.1:${p}/json/list`) } catch { return p } }
  throw new Error('no free port')
}

const child2pid = new Map()
function killTree(pid) { try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {} }

async function launch(port, home, userdata, extraEnv = {}) {
  const log = fs.openSync(path.join(RUN, `electron-${port}.log`), 'a')
  const child = spawn(ELECTRON, [`--remote-debugging-port=${port}`, `--user-data-dir=${userdata}`, MAIN], {
    cwd: path.join(ROOT, 'desktop'), detached: true, stdio: ['ignore', log, log],
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: CORE, ...extraEnv },
  })
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      if (list.some(t => t.type === 'page')) {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        const ctx = browser.contexts()[0]
        const page = ctx.pages()[0] ?? await ctx.newPage()
        child2pid.set(port, child.pid)
        return { child, browser, page, pid: child.pid }
      }
    } catch {}
    await sleep(1000)
  }
  killTree(child.pid)
  throw new Error(`CDP ${port} 90s 未就绪`)
}

function stage(name) {
  const dir = path.join(RUN, `stage-${name}`)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, vault }
}

const until = async (page, expr, ms = 20000, step = 400) => {
  for (let t = 0; t < ms; t += step) {
    const v = await page.evaluate(expr).catch(() => null)
    if (v) return v
    await sleep(step)
  }
  return null
}
const bodyHas = t => `document.body.innerText.includes(${JSON.stringify(t)})`
const dismissConsent = async page => {
  await until(page, `(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (!d) return false; [...d.querySelectorAll('button')].find(b => b.textContent.trim() === '继续')?.click(); return true })()`, 5000, 200)
  await sleep(400)
}
const typeDock = async (page, text) => page.evaluate(`(() => {
  const ta = [...document.querySelectorAll('aside textarea, section textarea')].find(t => t.offsetParent !== null)
  if (!ta) return false
  ta.focus()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)})
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  return true
})()`)
const clickBtn = (page, text) => page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(text)} && x.offsetParent !== null); b?.click(); return !!b })()`)

// ---------- 假 feed（更新场景）：latest.yml 即回；安装包 12s 滴流给截图窗口 ----------
function startFeed(port, version, dripMs) {
  // 安装包文件名带时间戳：electron-updater 按 pending/<文件名> 全局缓存，同名会直接跳过下载（上次踩坑）
  const exeName = `fake-installer-${Date.now()}.exe`
  const pending = 'C:/Users/jasper.luo/AppData/Local/nova-updater/pending'
  try { for (const f of fs.readdirSync(pending)) if (f.startsWith('fake-installer')) fs.rmSync(path.join(pending, f), { force: true }) } catch {}
  const pkg = fs.readFileSync('C:/Windows/System32/where.exe')
  const sha512 = crypto.createHash('sha512').update(pkg).digest('base64')
  const yml = ['version: ' + version, `path: ${exeName}`, `sha512: ${sha512}`, "releaseDate: '2026-12-18T00:00:00.000Z'", 'files:', `  - url: ${exeName}`, `    sha512: ${sha512}`, `    size: ${pkg.length}`].join('\n')
  const hits = { yml: 0, exe: 0 }
  const srv = http.createServer((req, res) => {
    if (req.url?.includes('latest.yml')) { hits.yml++; res.writeHead(200); res.end(yml); return }
    hits.exe++
    res.writeHead(200, { 'content-length': pkg.length })
    let i = 0
    const t = setInterval(() => {
      if (i >= pkg.length) { clearInterval(t); res.end(); return }
      const n = Math.min(Math.ceil(pkg.length / 10), pkg.length - i)
      res.write(pkg.subarray(i, i + n)); i += n
    }, dripMs)
    res.on('close', () => clearInterval(t))
  })
  return new Promise(resolve => srv.listen(port, '127.0.0.1', () => resolve({ srv, hits })))
}

// ---------- 假 AI（澄清场景）：首轮拆解=澄清；带回答的拆解延迟 25s 再出子问题（留给杀进程窗口） ----------
function startAiMock(port) {
  const log = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url.endsWith('/embeddings')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return }
      if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = c => (typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => x?.text ?? JSON.stringify(x)).join('') : String(c ?? ''))
      const user = msgs.filter(m => m.role === 'user').map(m => flat(m.content)).join('\n')
      let answer = '这是普通回答。'
      if (user.includes('写一份研究报告')) answer = '## 研究结论\n\n澄清回答后正常推进：增量索引只重算变化的文件 [1]。\n\n相关笔记见 [[索引原理]]。'
      else if (user.includes('拆成 3 到') && user.includes('用户对上一轮澄清的回答')) {
        log.push({ kind: 'breakdown2' })
        answer = JSON.stringify(['知识库迁移的常见路径', '批量导出工具对比', '双链保真方案'])
      } else if (user.includes('拆成 3 到')) { log.push({ kind: 'breakdown1' }); answer = '{"clarify":"想迁移知识库的话，你当前用哪款工具、笔记大概多少篇？"}' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`)
      const delay = log.at(-1)?.kind === 'breakdown2' ? 25000 : 0
      let i = 0
      const timer = setInterval(() => {
        if (Date.now() < startAt + delay) return
        if (i >= answer.length) { clearInterval(timer); send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }); res.write('data: [DONE]\n\n'); res.end(); return }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] }); i += 12
      }, 8)
      const startAt = Date.now()
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise(resolve => srv.listen(port, '127.0.0.1', () => resolve({ srv, log })))
}

function startSearchMock(port) {
  const queries = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      try { queries.push(JSON.parse(body || '{}').query ?? '') } catch { queries.push('') }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ results: [{ title: '本地优先知识库的增量索引', url: 'https://example.com/', content: '占位正文。' }, { title: '双链与反链的实践', url: 'https://www.iana.org/', content: '占位正文。' }] }))
    })
  })
  return new Promise(resolve => srv.listen(port, '127.0.0.1', () => resolve({ srv, queries })))
}

const cardExpr = `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c ? c.getAttribute('aria-label') : null })()`

async function openResearchDock(page) {
  await page.keyboard.press('Control+j')
  ok('坞打开', await until(page, `!!document.querySelector('aside textarea')`, 20000, 300))
  await page.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  ok('研究开关就绪', await until(page, `(() => { const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究'); return sw && !sw.className.includes('text-faint') ? 'ok' : null })()`, 15000, 400))
}

// ---------- 场景 1：设置更新区 + 面板重复触发（同实例，假 feed 同版本=静默） ----------
async function sceneSettings() {
  const feedPort = 18698
  const feed = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      // yml 延迟 2.5s 应答：让手动「检查更新」的检查中态可见可拍（真实网络下同理有时延）
      setTimeout(() => { res.writeHead(200); res.end('version: 0.1.0\npath: x.exe\nsha512: abc\nfiles:\n  - url: x.exe\n    sha512: abc\n    size: 1') }, req.url?.includes('latest.yml') ? 2500 : 0)
    })
    srv.listen(feedPort, '127.0.0.1', () => resolve(srv))
  })
  const st = stage('settings')
  const port = await freePort(9471)
  const app = await launch(port, st.home, st.userdata, { NOVA_UPDATE_ENDPOINT: `http://127.0.0.1:${feedPort}/latest.yml` })
  const { page } = app
  try {
    ok('挂载', await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500))
    await dismissConsent(page)
    await sleep(1500)
    ok('同版本零打扰', !(await page.evaluate(bodyHas('发现新版本'))))

    // -- 设置：关于组 --
    await page.keyboard.press('Control+,')
    ok('设置开', await until(page, `!!document.querySelector('[role="dialog"]')`, 8000, 300))
    ok('导航到关于', await clickBtn(page, '关于'))
    await until(page, bodyHas('自动更新'), 5000, 200)
    await sleep(300)
    await shot(page, 's1-about-default')
    const geo = await page.evaluate(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const rowOf = n => [...dlg.querySelectorAll('p.text-body-lg')].find(p => p.textContent.trim() === n)?.closest('div.items-start')
      const names = ['版本', '自动更新', '自动安装', '更新源']
      return names.map(n => {
        const row = rowOf(n)
        const r = row?.getBoundingClientRect()
        const labCol = row?.querySelector('div.w-64')?.getBoundingClientRect()
        const ctl = row?.querySelector('.min-w-0.max-w-md')?.getBoundingClientRect()
        const seg = row?.querySelector('[role="radiogroup"]')
        const sg = seg?.getBoundingClientRect()
        const radios = seg ? [...seg.querySelectorAll('[role="radio"]')].map(b => ({ t: b.textContent.trim(), on: b.getAttribute('aria-checked') === 'true' })) : null
        return { n, rowH: r ? Math.round(r.height) : null, py: row ? getComputedStyle(row).paddingTop + '/' + getComputedStyle(row).paddingBottom : null, labW: labCol ? Math.round(labCol.width) : null, ctlX: ctl ? Math.round(ctl.left) : null, segH: sg ? Math.round(sg.height) : null, radios }
      })
    })()`)
    const byName = Object.fromEntries(geo.map(g => [g.n, g]))
    ok('自动更新两档radio(开启态)', byName['自动更新']?.radios?.length === 2 && byName['自动更新'].radios.find(r => r.t === '开启')?.on === true, JSON.stringify(byName['自动更新']))
    ok('自动安装两档radio(开启态)', byName['自动安装']?.radios?.length === 2 && byName['自动安装'].radios.find(r => r.t === '开启')?.on === true, JSON.stringify(byName['自动安装']))
    ok('更新源同构对照', byName['更新源']?.radios?.length === 2, JSON.stringify(byName['更新源']))
    const lw = geo.map(g => g.labW)
    const cx = geo.map(g => g.ctlX)
    const sh = geo.filter(g => g.radios).map(g => g.segH)
    ok('左标签列等宽', lw.every(w => w === lw[0]), JSON.stringify(lw))
    ok('控件列左缘对齐', cx.every(x => x === cx[0]), JSON.stringify(cx))
    ok('两档盒等高', sh.length >= 2 && Math.max(...sh) - Math.min(...sh) <= 2, JSON.stringify(sh))
    ok('行padding一致', geo.every(g => g.py === geo[0].py), JSON.stringify(geo.map(g => g.py)))

    // 开关态反馈：自动安装 关→开（aria-checked 迁移 + 选中样式变化）
    const clickRadio = (rowName, opt) => page.evaluate(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const row = [...dlg.querySelectorAll('p.text-body-lg')].find(p => p.textContent.trim() === ${JSON.stringify(rowName)})?.closest('div.items-start')
      const b = [...(row?.querySelectorAll('[role="radio"]') ?? [])].find(x => x.textContent.trim() === ${JSON.stringify(opt)})
      if (!b) return null
      const before = { checked: b.getAttribute('aria-checked'), lit: b.className.includes('bg-accent-soft') }
      b.click()
      return before
    })()`)
    const beforeOff = await clickRadio('自动安装', '关闭')
    await sleep(400)
    await shot(page, 's2-install-off')
    const offState = await page.evaluate(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const row = [...dlg.querySelectorAll('p.text-body-lg')].find(p => p.textContent.trim() === '自动安装').closest('div.items-start')
      return [...row.querySelectorAll('[role="radio"]')].map(b => ({ t: b.textContent.trim(), on: b.getAttribute('aria-checked') === 'true', lit: b.className.includes('bg-accent-soft'), dim: b.className.includes('text-muted') }))
    })()`)
    ok('自动安装切到关闭：aria+样式双反馈', offState.find(r => r.t === '关闭')?.on === true && offState.find(r => r.t === '关闭')?.lit === true && offState.find(r => r.t === '开启')?.lit === false, JSON.stringify({ beforeOff, offState }))
    const clickRadio2 = (rowName, opt) => page.evaluate(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const row = [...dlg.querySelectorAll('p.text-body-lg')].find(p => p.textContent.trim() === ${JSON.stringify(rowName)}).closest('div.items-start')
      ;[...row.querySelectorAll('[role="radio"]')].find(x => x.textContent.trim() === ${JSON.stringify(opt)}).click()
      return true
    })()`)
    await clickRadio2('自动安装', '开启')
    await sleep(300)
    ok('切回开启', await page.evaluate(`(() => { const dlg = document.querySelector('[role="dialog"]'); const row = [...dlg.querySelectorAll('p.text-body-lg')].find(p => p.textContent.trim() === '自动安装').closest('div.items-start'); return [...row.querySelectorAll('[role="radio"]')].find(b => b.textContent.trim() === '开启').getAttribute('aria-checked') === 'true' })()`))

    // 手动检查（同版本 → 已是最新，不弹错）；feed 延迟应答 → 检查中态可拍
    await clickBtn(page, '检查更新')
    await sleep(500)
    const checking = await page.evaluate(bodyHas('检查中'))
    await shot(page, 's3-checking')
    const btnState = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[role="dialog"] button')].find(x => x.textContent.includes('检查')); return b ? { t: b.textContent.trim(), disabled: b.disabled, busy: b.getAttribute('aria-busy') } : null })()`)
    ok('检查中反馈(按钮禁用+文案)', checking && btnState?.disabled === true, JSON.stringify(btnState))
    ok('检查完成落note', await until(page, bodyHas('已是最新'), 30000, 500))
    await sleep(300)
    await shot(page, 's4-checked')

    // 对照组：外观组行（布局一致性参照；导航项动态取，无「通用」项）
    const navPicked = await page.evaluate(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const names = [...dlg.querySelectorAll('button')].map(b => b.textContent.trim())
      const pick = names.includes('外观') ? '外观' : names.find(n => n !== '关于' && n && n !== '取消' && n !== '保存' && n !== '检查更新')
      ;[...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === pick)?.click()
      return pick
    })()`)
    await sleep(500)
    await shot(page, 's5-general-baseline')
    ok('对照组组打开', navPicked != null, `picked=${navPicked}`)
    await page.keyboard.press('Escape')
    await sleep(400)
    ok('设置关', await until(page, `!document.querySelector('[role="dialog"]')`, 5000, 200))

    // -- 面板重复触发 --
    await page.keyboard.press('Control+Shift+P')
    ok('面板开', await until(page, `(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !!i && i.offsetParent !== null })()`, 6000, 200))
    ok('命令模式播种 >', (await page.evaluate(`document.querySelector('input[placeholder^="搜索笔记"]')?.value`)) === '>')
    await page.keyboard.type('net')
    await sleep(200)
    await shot(page, 'p1-open-typed-net')
    const listBefore = await page.evaluate(`(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); let e = i; for (let k = 0; k < 6 && e; k++) { e = e.parentElement; if (e && e.innerText.includes('Enter 打开')) break } return e?.innerText })()`)
    await page.keyboard.press('Control+Shift+P')
    await sleep(250)
    await shot(page, 'p2-retrigger-reset')
    const valAfter = await page.evaluate(`document.querySelector('input[placeholder^="搜索笔记"]')?.value`)
    const stillOpen = await page.evaluate(`(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !!i && i.offsetParent !== null })()`)
    const listAfter = await page.evaluate(`(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); let e = i; for (let k = 0; k < 6 && e; k++) { e = e.parentElement; if (e && e.innerText.includes('Enter 打开')) break } return e?.innerText })()`)
    ok('AC1 再触发输入重置为 >', valAfter === '>', `val=${JSON.stringify(valAfter)}`)
    ok('AC1 面板保持开启', stillOpen)
    ok('AC1 列表随重置刷新', listBefore !== listAfter, JSON.stringify({ before: listBefore?.slice(0, 120), after: listAfter?.slice(0, 120) }))
    // AC2：命令模式(Ctrl+K)→搜索空前缀；输入后再 Ctrl+Shift+P→回 >
    await page.keyboard.press('Control+K')
    await sleep(250)
    const vSearch = await page.evaluate(`document.querySelector('input[placeholder^="搜索笔记"]')?.value`)
    ok('AC2 Ctrl+K→搜索模式空前缀', vSearch === '', `val=${JSON.stringify(vSearch)}`)
    await page.keyboard.type('索引')
    await sleep(400)
    await shot(page, 'p3-search-typed')
    await page.keyboard.press('Control+Shift+P')
    await sleep(250)
    await shot(page, 'p4-search-to-cmd')
    ok('AC2 搜索中再触发→重置为 >', (await page.evaluate(`document.querySelector('input[placeholder^="搜索笔记"]')?.value`)) === '>')
    await page.keyboard.press('Escape')
    ok('Esc 收面板', await until(page, `(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !i || i.offsetParent === null })()`, 4000, 150))
  } finally {
    killTree(app.pid)
    await sleep(2500)
    feed.close()
    fs.writeFileSync(path.join(RUN, 'results-settings.json'), JSON.stringify(R, null, 2))
    console.log('RESULT', JSON.stringify({ pass: R.checks.filter(c => c.pass).length, fail: R.checks.filter(c => !c.pass).length }))
  }
}

// ---------- 场景 2：自动下载三态（下载中/完成/toast/徽章） ----------
async function sceneUpdate() {
  // 滴流 20×1.5s=30s：给「下载中行」留足截图窗口；ready toast 在完成瞬间出现（5s 窗）
  const feed = await startFeed(18699, '99.99.99', 1500)
  const st = stage('update')
  const port = await freePort(9472)
  const app = await launch(port, st.home, st.userdata, { NOVA_UPDATE_ENDPOINT: 'http://127.0.0.1:18699/latest.yml' })
  const { page } = app
  try {
    // 发现 toast：App 挂载即拉 update_auto_state 弹出（5s 窗）——必须赶在挂载等待前开始轮询
    const toastPoll = until(page, bodyHas('发现新版本'), 25000, 150)
    ok('挂载', await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500))
    await dismissConsent(page)
    const toastSeen = await toastPoll
    await sleep(150)
    await shot(page, 'u1-found-toast')
    ok('发现 toast', toastSeen)
    // 徽章：窗口三键盒 ⬇（title=下载更新 v99.99.99）
    const badge = await until(page, `(() => { const b = [...document.querySelectorAll('button')].find(x => (x.title ?? '').includes('下载更新') || (x.getAttribute('aria-label') ?? '').includes('下载更新')); return b ? (b.title || b.getAttribute('aria-label')) : null })()`, 15000, 300)
    ok('chrome 更新徽章出现', badge, String(badge))
    await sleep(300)
    await shot(page, 'u2-badge')
    // 立刻进设置看下载中行（滴流 30s 窗内）
    await page.keyboard.press('Control+,')
    await clickBtn(page, '关于')
    await until(page, bodyHas('自动更新'), 5000, 200)
    const dl = await until(page, bodyHas('后台下载中'), 20000, 300)
    await sleep(200)
    await shot(page, 'u3-downloading-row')
    ok('下载中行呈现', dl)
    const pct = await page.evaluate(`(document.body.innerText.match(/后台下载中 (\\d+)%/) ?? [])[1]`)
    ok('进度百分比可见', pct != null, `pct=${pct}`)
    await sleep(1500)
    await shot(page, 'u3b-downloading-progress')
    // 等完成行（仍在设置内），随即收面板抓 ready toast（完成瞬间弹出）
    const done = await until(page, bodyHas('已下载完成'), 60000, 400)
    ok('完成行呈现', done)
    await page.keyboard.press('Escape')
    await sleep(300)
    const toastDone = await until(page, bodyHas('已下载完成，重启 Nova 时自动安装'), 40000, 200)
    await sleep(200)
    await shot(page, 'u4-downloaded-toast')
    ok('完成 toast', toastDone)
    // 重开设置拍完成行 + 徽章余态
    await page.keyboard.press('Control+,')
    await clickBtn(page, '关于')
    await until(page, bodyHas('自动更新'), 5000, 200)
    await sleep(300)
    await shot(page, 'u5-downloaded-row')
    const badgeAfter = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.title ?? '').includes('下载更新') || (x.getAttribute('aria-label') ?? '').includes('下载更新')); return b ? (b.title || b.getAttribute('aria-label')) : 'gone' })()`)
    ok('完成后徽章余态记录', true, String(badgeAfter))
  } finally {
    killTree(app.pid) // 不走 quit 链：避免触发静默安装
    await sleep(2500)
    feed.srv.close()
    fs.writeFileSync(path.join(RUN, 'results-update.json'), JSON.stringify(R, null, 2))
    console.log('RESULT', JSON.stringify({ pass: R.checks.filter(c => c.pass).length, fail: R.checks.filter(c => !c.pass).length }))
  }
}

// ---------- 场景 3：澄清卡多挂载面 + 重启回放 ----------
async function sceneClarify() {
  const ai = await startAiMock(18655)
  const search = await startSearchMock(18656)
  const st = stage('clarify')
  const port = await freePort(9473)
  const seedAi = {
    ai_connections: [{ id: 'c1', name: 'E2E 连接', base_url: 'http://127.0.0.1:18655/v1', api_protocol: 'openai' }],
    ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }],
    active_chat_model_id: 'm1',
  }
  fs.writeFileSync(path.join(st.home, 'settings.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(st.home, 'settings.json'), 'utf8')), ...seedAi }))
  fs.writeFileSync(path.join(st.home, 'ai.json'), JSON.stringify({ research: { provider: 'tavily', max_sub_questions: 5, max_sources: 10, tavily_base_url: 'http://127.0.0.1:18656', brave_base_url: '' } }))
  let app = await launch(port, st.home, st.userdata)
  let page = app.page
  const pidFile = path.join(st.dir, 'pid.txt')
  try {
    ok('挂载', await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500))
    await dismissConsent(page)
    await openResearchDock(page)
    await typeDock(page, '/knowledge-research 调研知识库迁移方案')
    await clickBtn(page, '发送')
    // 等澄清卡（等澄清）
    const card1 = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c && c.innerText.includes('等澄清') ? 'ok' : null })()`, 60000, 600)
    ok('澄清卡出现(等澄清)', card1)
    await sleep(400)
    await shot(page, 'c1-dock-clarify')
    const qShown = await page.evaluate(`(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c?.innerText.includes('想迁移知识库的话') })()`)
    ok('澄清问题呈现', qShown)
    ok('回答输入+按钮在', await page.evaluate(`(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return !!c.querySelector('input[aria-label="澄清回答"]') && [...c.querySelectorAll('button')].some(b => b.textContent.trim() === '继续研究') })()`))
    // 空输入时 继续研究 应禁用
    ok('空回答禁用继续', await page.evaluate(`(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return [...c.querySelectorAll('button')].find(b => b.textContent.trim() === '继续研究').disabled })()`))

    // 挂载面 2：AI 标签
    const modeBtns = await page.evaluate(`(() => { const bar = document.querySelector('[aria-label="工作模式"]'); return bar ? [...bar.querySelectorAll('button')].map(b => b.textContent.trim() || b.getAttribute('aria-label')) : [] })()`)
    R.modeButtons = modeBtns
    const aiBtn = await page.evaluate(`(() => { const bar = document.querySelector('[aria-label="工作模式"]'); const b = [...bar.querySelectorAll('button')].find(x => (x.textContent.trim() === 'AI' || (x.getAttribute('aria-label') ?? '').includes('AI'))); b?.click(); return b ? b.textContent.trim() : null })()`)
    await until(page, `!!document.querySelector('section textarea') && !document.querySelector('aside textarea')`, 8000, 300).catch(() => {})
    await sleep(600)
    const cardInMode = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null && x.innerText.includes('等澄清')); return c ? 'ok' : null })()`, 10000, 400)
    ok('AI 标签面澄清卡', cardInMode, `aiBtn=${aiBtn} modes=${JSON.stringify(modeBtns)}`)
    await shot(page, 'c2-mode-clarify')

    // 就在 AI 标签面作答（多挂载面可答 + 跨面状态一致）；答后回 running（拆解 25s 窗）
    const typed = await page.evaluate(`(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); const i = c?.querySelector('input[aria-label="澄清回答"]'); if (!i) return false; i.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '从 Notion 迁移，大约 500 篇，双链要保真'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    ok('AI 标签面可作答', typed)
    await sleep(200)
    await clickBtn(page, '继续研究')
    const running = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c && (c.innerText.includes('进行中') || c.innerText.includes('拆解')) ? 'ok' : null })()`, 20000, 300)
    ok('答后回 running', running)
    await sleep(500)
    await shot(page, 'c3-running')
    fs.writeFileSync(pidFile, String(app.pid))
  } finally {
    killTree(app.pid)
    await sleep(3000)
  }
  // 重启同库 → 回放
  app = await launch(port + 1, st.home, st.userdata)
  page = app.page
  try {
    ok('重启挂载', await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500))
    await dismissConsent(page)
    await page.keyboard.press('Control+j')
    await until(page, `!!document.querySelector('aside textarea')`, 15000, 300)
    const replay = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c && c.innerText.includes('澄清问题') && c.innerText.includes('你的回答') ? 'ok' : null })()`, 30000, 500)
    ok('重启回放 澄清问题+你的回答', replay)
    await sleep(400)
    await shot(page, 'c4-replay-dock')
    const txt = await page.evaluate(`(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c ? c.innerText.slice(0, 600) : null })()`)
    ok('回放含 Q 与 A 原文', txt?.includes('想迁移知识库的话') && txt?.includes('从 Notion 迁移'), txt?.slice(0, 200))
    ok('中断副文案', txt?.includes('中断'))
    // 回放面在 AI 标签同样一致
    await page.evaluate(`(() => { const bar = document.querySelector('[aria-label="工作模式"]'); [...bar.querySelectorAll('button')].find(x => (x.textContent.trim() === 'AI' || (x.getAttribute('aria-label') ?? '').includes('AI')))?.click(); return true })()`)
    await sleep(800)
    const replayMode = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null); return c && c.innerText.includes('你的回答') ? 'ok' : null })()`, 10000, 400)
    ok('AI 标签回放一致', replayMode)
    await shot(page, 'c5-replay-mode')
  } finally {
    killTree(app.pid)
    await sleep(2500)
    ai.srv.close(); search.srv.close()
    fs.writeFileSync(path.join(RUN, 'results-clarify.json'), JSON.stringify(R, null, 2))
    console.log('RESULT', JSON.stringify({ pass: R.checks.filter(c => c.pass).length, fail: R.checks.filter(c => !c.pass).length, aiCalls: ai.log.length, queries: search.queries.length }))
  }
}

// ---------- 场景 4：专注浮层挂载面（回放卡一致性补拍；复用 clarify 的库） ----------
async function sceneOverlay() {
  const st = { home: path.join(RUN, 'stage-clarify/home'), userdata: path.join(RUN, 'stage-clarify/userdata') }
  const port = await freePort(9474)
  const app = await launch(port, st.home, st.userdata)
  const { page } = app
  try {
    ok('挂载', await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500))
    await dismissConsent(page)
    await page.keyboard.press('Control+Shift+Enter') // 进入专注模式
    await sleep(600)
    await page.keyboard.press('Control+j') // 专注浮层 AI（Ctrl+J 收回）
    const overlay = await until(page, `(() => { const t = [...document.querySelectorAll('span')].find(x => x.textContent.includes('专注浮层')); return t && t.offsetParent !== null ? 'ok' : null })()`, 8000, 300)
    ok('专注浮层打开', overlay)
    const card = await until(page, `(() => { const c = [...document.querySelectorAll('[aria-label^="研究任务"]')].find(x => x.offsetParent !== null && x.innerText.includes('你的回答')); return c ? 'ok' : null })()`, 10000, 400)
    ok('浮层内回放卡', card)
    await sleep(400)
    await shot(page, 'c6-replay-overlay')
  } finally {
    killTree(app.pid)
    await sleep(2500)
    fs.writeFileSync(path.join(RUN, 'results-overlay.json'), JSON.stringify(R, null, 2))
    console.log('RESULT', JSON.stringify({ pass: R.checks.filter(c => c.pass).length, fail: R.checks.filter(c => !c.pass).length }))
  }
}

const scene = process.argv[2]
if (scene === 'settings') await sceneSettings()
else if (scene === 'update') await sceneUpdate()
else if (scene === 'clarify') await sceneClarify()
else if (scene === 'overlay') await sceneOverlay()
else console.log('usage: node driver.mjs settings|update|clarify|overlay')
