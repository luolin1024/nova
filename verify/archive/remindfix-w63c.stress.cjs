// FunTestW6 打回② 压力复现：同一实例内 N 轮 新建+编辑提醒 循环，200ms 看门狗抓容器消失瞬间
// 用法：node stress.cjs <标签> [轮数=8]；产物 stress-<标签>.json / gone-<标签>-*.png
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { chromium } = require('D:/Projects/2070/nova/app/node_modules/playwright')

const RUN = __dirname
const TAG = process.argv[2] || 's1'
const CYCLES = Number(process.argv[3] || 8)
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
async function setVal(page, sel, val) {
  return page.evaluate(`((sel, val) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('元素不存在：' + sel)
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    el.focus(); setter.call(el, val); el.dispatchEvent(new Event('input', { bubbles: true }))
    return el.value
  })(${JSON.stringify(sel)}, ${JSON.stringify(val)})`)
}
async function untilFile(file, test_, ms = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    let s = ''
    try { s = fs.readFileSync(file, 'utf8') } catch {}
    if (test_(s)) return s
    await sleep(250)
  }
  return null
}

const WATCHDOG = `(() => {
  if (window.__wd) return 'already'
  window.__wd = { events: [] }
  const sel = 'div[aria-label="任务清单"]'
  let present = !!document.querySelector(sel)
  const snap = why => ({
    why, gone: !present, at: Date.now(),
    activeTab: document.querySelector('[aria-label="主列标签"] [aria-selected="true"]')?.textContent ?? null,
    tabs: [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent),
    prose: !!document.querySelector('.ProseMirror'),
    graph: !!document.querySelector('.react-flow, [aria-label="全局图谱"]'),
    home: !!document.querySelector('[aria-label="主页"], [data-nova-home]'),
    timers: !!document.querySelector('[aria-label="自动化"]'),
    aiPanel: !!document.querySelector('[aria-label="AI 助手"], [data-nova-ai]'),
    palette: !!document.querySelector('[aria-label="命令面板"]'),
    settings: !!document.querySelector('[aria-label="设置"]'),
    dialog: [...document.querySelectorAll('[role="dialog"]')].map(d => d.getAttribute('aria-label') || d.id).slice(0, 3),
    toasts: [...document.querySelectorAll('[aria-label="提示"], [data-nova-toast]')].map(t => t.textContent?.slice(0, 60)),
    focus: document.activeElement ? (document.activeElement.getAttribute('aria-label') || document.activeElement.tagName + (document.activeElement.type ? ':' + document.activeElement.type : '')) : null,
    nav: performance.getEntriesByType('navigation').map(e => e.type).join(','),
    rootText: (document.querySelector('main')?.textContent ?? document.body.textContent ?? '').slice(0, 120),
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
  const port = await pickPort(9520)
  const child = spawn('D:/Projects/2070/nova/desktop/node_modules/electron/dist/electron.exe',
    [`--remote-debugging-port=${port}`, `--user-data-dir=${dir}/userdata`, 'D:/Projects/2070/nova/desktop/out/main/index.js'],
    { cwd: 'D:/Projects/2070/nova/desktop', detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NOVA_HOME: `${dir}/home`, NOVA_CORE_CMD: 'D:/navo-target-qa/debug/nova-core.exe', ELECTRON_RENDERER_URL: 'http://localhost:1420' } })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d })
  const out = { tag: TAG, port, cycles: [], events: [], fatal: [] }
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
    await page.evaluate(`(() => { const d = document.querySelector('[aria-labelledby="nova-consent-title"]'); if (d) [...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click(); return !!d })()`)
    const wrap = await page.evaluate(WATCHDOG)
    out.perm = wrap === 'ok' ? (await page.evaluate('window.__w6perm ?? "unset"')) : wrap

    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    if (!(await untilPage(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 15000))) throw new Error('任务清单视图打开失败')

    const drain = async label => {
      const evs = await page.evaluate('window.__wd ? window.__wd.events.splice(0) : []')
      for (const e of evs) out.events.push({ ...e, after: label })
      if (evs.some(e => e.gone)) {
        try { fs.writeFileSync(path.join(RUN, `gone-${TAG}-${label}.png`), await page.screenshot({ timeout: 8000 })) } catch {}
      }
    }

    const pad = n => String(n).padStart(2, '0')
    for (let i = 1; i <= CYCLES; i++) {
      const t0 = Date.now()
      const name = `c${i}`
      try {
        const text = `压力任务${i}`
        const withDue = i % 2 === 0 ? TODAY : ''
        // 新建
        await untilPage(page, `!!document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')`, 10000)
        await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', text)
        if (withDue) await setVal(page, 'div[aria-label="新建任务"] input[aria-label="截止日"]', withDue)
        await page.evaluate(`document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')?.focus()`)
        await page.keyboard.press('Enter')
        const liOk = await untilPage(page, `!![...document.querySelectorAll('div[aria-label="任务清单"] li p')].find(p => p.textContent === ${JSON.stringify(text)})`, 10000)
        await drain(name + ':created')
        // 编辑卡改提醒
        let cardOpen = false
        for (let k = 0; k < 3 && !cardOpen; k++) {
          await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="编辑 ${text}"]')?.click()`)
          cardOpen = !!(await untilPage(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 5000, 200))
        }
        if (!cardOpen) throw new Error(`编辑卡未开：${text}`)
        const hhmm = `${pad((new Date().getHours() + 1) % 24)}:${pad(new Date().getMinutes())}`
        await setVal(page, '[aria-label="编辑任务"] [aria-label="提醒时刻"]', hhmm)
        await page.evaluate(`[...document.querySelectorAll('[aria-label="编辑任务"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
        const closed = await untilPage(page, `!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200)
        await drain(name + ':saved')
        const mdOk = await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes(`压力任务${i} @${hhmm}`) || (withDue && s.includes(`压力任务${i} @${TODAY} @${hhmm}`)), 15000)
        await drain(name + ':md')
        out.cycles.push({ c: i, liOk, closed: !!closed, mdOk: !!mdOk, ms: Date.now() - t0 })
      } catch (e) {
        await drain(name + ':error')
        out.cycles.push({ c: i, err: String(e).slice(0, 200), ms: Date.now() - t0 })
        break
      }
    }
    const rows = await page.evaluate(`[...document.querySelectorAll('div[aria-label="任务清单"] [aria-label^="编辑 "]')].map(b => b.getAttribute('aria-label')).join(' / ')`).catch(() => '容器不在')
    out.finalRows = rows
  } catch (e) {
    out.fatal.push(String(e).slice(0, 400))
  } finally {
    out.stderrTail = stderr.slice(-1500)
    fs.writeFileSync(path.join(RUN, `stress-${TAG}.json`), JSON.stringify(out, null, 2))
    try { if (browser) await browser.close() } catch {}
    try { spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
    await sleep(3000)
    console.log(JSON.stringify({ cycles: out.cycles, events: out.events, fatal: out.fatal, finalRows: out.finalRows }, null, 1))
  }
}
main()
