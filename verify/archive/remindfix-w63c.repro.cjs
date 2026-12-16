// FunTestW6 打回② 复现驱动（W6-3c 同链路 + 清单容器在场观察器）
// 用法：node repro.cjs <轮次标签>；产物与本文件同目录 repro-<标签>.json / stuck-<标签>-*.png
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { chromium } = require('D:/Projects/2070/nova/app/node_modules/playwright')

const MAIN = 'D:/Projects/2070/nova'
const RUN = __dirname
const TAG = process.argv[2] || 'r1'
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function portFree(p) {
  try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(600) }); return false } catch { return true }
}
async function pickPort(base) {
  for (let i = 0; i < 50; i++) if (await portFree(base + i)) return base + i
  throw new Error('无空闲端口')
}
async function untilPage(page, expr, ms, step = 300) {
  for (let t = 0; t < ms; t += step) {
    const v = await page.evaluate(expr).catch(() => null)
    if (v) return v
    await sleep(step)
  }
  return null
}
/** React 受控输入安全赋值（与 functest-w6 setVal 同形） */
async function setVal(page, sel, val) {
  return page.evaluate(`((sel, val) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('元素不存在：' + sel)
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    try { el.focus(); setter.call(el, val); el.dispatchEvent(new Event('input', { bubbles: true })) } catch (e) {
      throw new Error('赋值失败 ' + el.tagName + '/' + (el.type ?? '') + '：' + String(e))
    }
    return el.value
  })(${JSON.stringify(sel)}, ${JSON.stringify(val)})`)
}
async function untilFile(file, test_, ms = 20000) {
  const t0 = Date.now()
  let s = ''
  while (Date.now() - t0 < ms) {
    try { s = fs.readFileSync(file, 'utf8') } catch { s = '' }
    if (test_(s)) return s
    await sleep(300)
  }
  return null
}

const WATCHDOG = `(() => {
  if (window.__wd) return 'already'
  window.__wd = { events: [], nav0: performance.getEntriesByType('navigation').map(e => e.type).join(',') }
  const sel = 'div[aria-label="任务清单"]'
  let present = !!document.querySelector(sel)
  const snap = why => ({
    why, gone: !present, at: Date.now(),
    activeTab: document.querySelector('[aria-label="主列标签"] [aria-selected="true"]')?.textContent ?? null,
    tabCount: document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length,
    prose: !!document.querySelector('.ProseMirror'),
    focus: document.activeElement ? (document.activeElement.getAttribute('aria-label') || document.activeElement.tagName + (document.activeElement.type ? ':' + document.activeElement.type : '')) : null,
    nav: performance.getEntriesByType('navigation').map(e => e.type).join(','),
    todosSeg: [...document.querySelectorAll('[aria-label="视图"] button')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent).join('/'),
  })
  const check = () => {
    const now = !!document.querySelector(sel)
    if (now !== present) { present = now; window.__wd.events.push(snap(now ? 'back' : 'gone')) }
  }
  new MutationObserver(check).observe(document.documentElement, { childList: true, subtree: true })
  setInterval(check, 200)
  return 'ok'
})()`

async function main() {
  const dir = path.join(RUN, `stage-${TAG}`)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n占位。\n')
  const TODAY = new Date().toISOString().slice(0, 10)
  fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({ last_vault: VAULT, recent_vaults: [VAULT], theme: 'light', pages_folder: 'pages', mode: 'vault' }))
  const port = await pickPort(9490)
  const env = {
    ...process.env,
    NOVA_HOME: `${dir}/home`,
    NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe',
    ELECTRON_RENDERER_URL: 'http://localhost:1420',
  }
  const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe',
    [`--remote-debugging-port=${port}`, `--user-data-dir=${dir}/userdata`, 'D:/Projects/2070/nova/desktop/out/main/index.js'],
    { cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: ['ignore', 'pipe', 'pipe'], env })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d })
  const out = { tag: TAG, port, steps: [], events: [], errors: [] }
  let browser = null
  try {
    let page = null
    for (let i = 0; i < 90 && !page; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        if (list.some(t => t.type === 'page')) {
          browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
          page = browser.contexts()[0].pages()[0] ?? (await browser.contexts()[0].newPage())
        }
      } catch {}
      if (!page) await sleep(1000)
    }
    if (!page) throw new Error('CDP 未就绪')
    await untilPage(page, `!!document.querySelector('.ProseMirror')`, 90000, 500)
    out.steps.push({ step: 'boot', ms: Date.now() })
    await page.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (d) [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return !!d })()`)
    await page.evaluate(WATCHDOG)
    await page.evaluate(`(() => {
      if (window.__w6notif) return 'already'
      window.__w6notif = []
      const Orig = window.Notification
      const Wrapped = function (title, opts) {
        window.__w6notif.push({ title: String(title), body: String(opts?.body ?? ''), at: Date.now() })
        return new Orig(title, opts)
      }
      Wrapped.prototype = Orig.prototype
      for (const k of Object.getOwnPropertyNames(Orig)) { try { Wrapped[k] = Orig[k] } catch {} }
      Object.defineProperty(Wrapped, 'permission', { get: () => Orig.permission })
      window.Notification = Wrapped
      window.__w6perm = Orig.permission
      return String(Orig.permission)
    })()`)

    const step = async (name, fn) => {
      const t0 = Date.now()
      try { await fn(); out.steps.push({ step: name, ms: Date.now() - t0, ok: true }) } catch (e) {
        out.steps.push({ step: name, ms: Date.now() - t0, ok: false, err: String(e).slice(0, 300) })
        try { fs.writeFileSync(path.join(RUN, `stuck-${TAG}-${name.replace(/[^\w-]/g, '')}.png`), await page.screenshot({ timeout: 10000 })) } catch {}
      }
      const evs = await page.evaluate('window.__wd.events.splice(0)')
      for (const e of evs) out.events.push({ ...e, after: name })
    }

    // 打开任务清单
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    if (!(await untilPage(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 15000))) throw new Error('任务清单视图打开失败')

    const setDraft = async text => {
      await untilPage(page, `!!document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')`, 10000)
      await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', text)
    }
    const setRemind = async (task, hhmm, due) => {
      let cardOpen = false
      for (let i = 0; i < 3 && !cardOpen; i++) {
        await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="编辑 ${task}"]')?.click()`)
        cardOpen = !!(await untilPage(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 5000, 200))
      }
      if (!cardOpen) {
        const rows = await page.evaluate(`[...document.querySelectorAll('div[aria-label="任务清单"] [aria-label^="编辑 "]')].map(b => b.getAttribute('aria-label')).join(' / ')`)
        const view = await page.evaluate(`document.querySelector('div[aria-label="任务清单"]')?.textContent.slice(0, 100) ?? '【容器不在】'`)
        throw new Error(`编辑卡打开失败：${task}；行=[${rows}]；视图=${view}`)
      }
      if (due) await setVal(page, '[aria-label="编辑任务"] [aria-label="截止日"]', due)
      const got = await setVal(page, '[aria-label="编辑任务"] [aria-label="提醒时刻"]', hhmm)
      if (got !== hhmm) throw new Error(`提醒未填：${task}`)
      await page.evaluate(`[...document.querySelectorAll('[aria-label="编辑任务"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
      if (!(await untilPage(page, `!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200))) throw new Error(`保存后编辑卡未关闭：${task}`)
    }
    const createWith = async (text, due) => {
      await setDraft(text)
      if (due) await setVal(page, 'div[aria-label="新建任务"] input[aria-label="截止日"]', due)
      await page.evaluate(`document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')?.focus()`)
      await page.keyboard.press('Enter')
      await sleep(1000)
    }

    await step('create-default', async () => {
      await setDraft('提醒缺省任务')
      await page.keyboard.press('Enter')
      if (!(await untilPage(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 10000))) throw new Error('缺省任务未上清单')
    })
    await step('remind-0930', async () => {
      await setRemind('提醒缺省任务', '09:30')
      if (!(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('@09:30'), 15000))) throw new Error('@09:30 未落盘')
    })
    await step('create-3', async () => {
      const pad = n => String(n).padStart(2, '0')
      const now = new Date(Date.now() + 120000)
      const future = `${pad(now.getHours())}:${pad(now.getMinutes())}`
      const pastHm = `${pad(new Date(Date.now() - 120000).getHours())}:${pad(new Date(Date.now() - 120000).getMinutes())}`
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
      await createWith('无截止未来提醒')
      await createWith('截止今天补响任务', TODAY)
      await createWith('截止明天不响任务', tomorrow)
      out.times = { future, pastHm, tomorrow }
      const rows = await page.evaluate(`[...document.querySelectorAll('div[aria-label="任务清单"] [aria-label^="编辑 "]')].map(b => b.getAttribute('aria-label')).join(' / ')`)
      out.rowsAfterCreate = rows
    })
    await step('remind-future', async () => setRemind('无截止未来提醒', out.times.future))
    await step('remind-past-today', async () => setRemind('截止今天补响任务', out.times.pastHm))
    await step('remind-tomorrow', async () => setRemind('截止明天不响任务', out.times.future))
    await step('wait-delivery', async () => {
      const deadline = Date.now() + 210000
      let gotA = false, gotB = false
      while (Date.now() < deadline && !(gotA && gotB)) {
        const list = (await page.evaluate(`window.__w6notif ?? []`).catch(() => []))
        gotA = gotA || list.some(n => n.body.includes('无截止未来提醒'))
        gotB = gotB || list.some(n => n.body.includes('截止今天补响任务'))
        await sleep(2000)
      }
      const md = fs.readFileSync(`${VAULT}/journal/${TODAY}.md`, 'utf8')
      out.mdFinal = md
      out.notifs = await page.evaluate(`window.__w6notif ?? []`).catch(() => [])
      out.gotA = gotA; out.gotB = gotB
    })
  } catch (e) {
    out.errors.push(String(e).slice(0, 500))
    try { fs.writeFileSync(path.join(RUN, `stuck-${TAG}-fatal.png`), await (browser?.contexts()[0]?.pages()[0] ?? null)?.screenshot({ timeout: 10000 }) ?? Buffer.alloc(0)) } catch {}
  } finally {
    out.stderrTail = stderr.slice(-2000)
    fs.writeFileSync(path.join(RUN, `repro-${TAG}.json`), JSON.stringify(out, null, 2))
    try { if (browser) await browser.close() } catch {}
    try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
    await sleep(3000)
    console.log(JSON.stringify({ steps: out.steps, events: out.events, errors: out.errors, rowsAfterCreate: out.rowsAfterCreate, gotA: out.gotA, gotB: out.gotB }, null, 1))
  }
}
main()
