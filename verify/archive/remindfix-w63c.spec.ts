// FunTestW6 打回② 精确复刻：W6-3c 原样（verify/e2e/functest-w6.spec.ts:825-935）+ 容器在场看门狗。
// 差异仅两处：launchApp 后注入 WATCHDOG；关键步后 drain 事件落 run 目录。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, sleep } from '../e2e/helpers'

const RUN = path.resolve(__dirname)
// 后端 journal 走本地日期（today_iso）：跨零点跑时 UTC 口径会错日
const TODAY = (() => { const d = new Date(); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` })()
const stageW = (name: string) => {
  const dir = `${RUN}/stage-spec-${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, db: `${dir}/vault/.nova/index.db` }
}

const NOTIF_WRAP = `(() => {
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
  return 'ok'
})()`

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
    dialog: [...document.querySelectorAll('[role="dialog"]')].map(d => d.getAttribute('aria-label') || d.id).slice(0, 3),
    focus: document.activeElement ? (document.activeElement.getAttribute('aria-label') || document.activeElement.tagName + (document.activeElement.type ? ':' + document.activeElement.type : '')) : null,
    nav: performance.getEntriesByType('navigation').map(e => e.type).join(','),
    rootText: (document.querySelector('main')?.textContent ?? document.body.textContent ?? '').slice(0, 100),
  })
  const check = () => {
    const now = !!document.querySelector(sel)
    if (now !== present) { present = now; window.__wd.events.push(snap(now ? 'back' : 'gone')) }
  }
  new MutationObserver(check).observe(document.documentElement, { childList: true, subtree: true })
  setInterval(check, 150)
  return 'ok'
})()`

/** React 受控输入安全赋值：元素缺失即抛出带选择器的可读错误 */
function setVal(page: Page, selector: string, value: string) {
  return page.evaluate(`((sel, val) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('元素不存在：' + sel)
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    try {
      el.focus(); setter.call(el, val); el.dispatchEvent(new Event('input', { bubbles: true }))
    } catch (e) {
      throw new Error('赋值失败 ' + el.tagName + '/' + (el.type ?? '') + '/disabled=' + el.disabled + '：' + String(e) + ' | ' + el.outerHTML.slice(0, 120))
    }
    return el.value
  })(${JSON.stringify(selector)}, ${JSON.stringify(value)})`)
}

async function untilFile(path_: string, test_: (s: string) => boolean, ms = 20000): Promise<string | null> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    let s = ''
    try { s = fs.readFileSync(path_, 'utf8') } catch {}
    if (test_(s)) return s
    await sleep(300)
  }
  return null
}

async function pickPort(base: number): Promise<number> {
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${base + i}/json/version`, { signal: AbortSignal.timeout(600) }) } catch { return base + i }
    await sleep(50)
  }
  throw new Error(`${base}+ 无空闲端口`)
}

let WD_LOG = `${RUN}/watchdog-spec.jsonl`
const drain = async (page: Page, label: string) => {
  const evs = (await page.evaluate(`window.__wd ? window.__wd.events.splice(0) : []`).catch(() => [])) as unknown[]
  for (const e of evs) fs.appendFileSync(WD_LOG, JSON.stringify({ label, ...(e as object) }) + '\n')
}

test('W6-3c 精确复刻 @HH:MM', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9560)
  const { dir, home, userdata, db } = stageW('t3c')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(WATCHDOG)
    await page.evaluate(NOTIF_WRAP)
    await drain(page, 'boot')
    let opened = false
    for (let i = 0; i < 3 && !opened; i++) {
      await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
      opened = !!(await until(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 20000, 300))
    }
    await drain(page, 'open-view')
    if (!opened) {
      const dump = await page.evaluate(`(() => ({
        ribbon: [...document.querySelectorAll('[aria-label="工作模式"] button')].map(b => b.getAttribute('aria-label')),
        ribbonPressed: [...document.querySelectorAll('[aria-label="工作模式"] button[aria-pressed="true"]')].map(b => b.getAttribute('aria-label')),
        tabs: [...document.querySelectorAll('[role="tab"]')].map(t => t.getAttribute('aria-label') + (t.getAttribute('aria-selected') === 'true' ? '*' : '')),
        bodyHead: document.body.textContent?.slice(0, 200),
        url: location.href,
      }))()`)
      fs.appendFileSync(WD_LOG, JSON.stringify({ label: 'open-fail-dump', dump }) + '\n')
      try { fs.writeFileSync(`${RUN}/open-fail.png`, await page.screenshot({ timeout: 10000 })) } catch {}
    }
    expect(opened, '任务清单视图打开').toBeTruthy()

    const setDraft = async (text: string) => {
      await until(page, `!!document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')`, 10000, 300)
      await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', text)
    }
    await setDraft('提醒缺省任务')
    await page.keyboard.press('Enter')
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 10000, 300)
    await drain(page, 'create-default')
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 提醒缺省任务') && !/提醒缺省任务 @\d\d:\d\d/.test(s), 15000), '缺省任务行不落 @HH:MM').toBeTruthy()
    let remindDb = ''
    for (let t = 0; t < 10000 && !remindDb; t += 400) {
      try {
        const r = execFileSync('python', ['-c', `import sqlite3,json,sys
c=sqlite3.connect(${JSON.stringify(db)}, timeout=15)
c.execute("PRAGMA busy_timeout=12000")
print(json.dumps([list(x) for x in c.execute("SELECT remind FROM todos WHERE text='提醒缺省任务'").fetchall()]))`]).toString()
        remindDb = JSON.parse(r)[0]?.[0] ?? ''
      } catch { await sleep(400) }
    }
    expect(remindDb, 'SQLite remind 缺省为空').toBe('')

    const setRemind = async (task: string, hhmm: string, due?: string) => {
      let cardOpen = false
      for (let i = 0; i < 3 && !cardOpen; i++) {
        await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="编辑 ${task}"]')?.click()`)
        cardOpen = !!(await until(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 5000, 200))
      }
      expect(cardOpen, `编辑卡打开：${task}；行清单=[${await page.evaluate(`[...document.querySelectorAll('div[aria-label="任务清单"] [aria-label^="编辑 "]')].map(b => b.getAttribute('aria-label')).join(' / ')`)}]；视图=${(await page.evaluate(`document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''`).then(t => (t ?? '').slice(0, 150)))}`).toBeTruthy()
      if (due) await setVal(page, '[aria-label="编辑任务"] [aria-label="截止日"]', due)
      expect(await setVal(page, '[aria-label="编辑任务"] [aria-label="提醒时刻"]', hhmm), `提醒已填：${task}`).toBe(hhmm)
      await page.evaluate(`[...document.querySelectorAll('[aria-label="编辑任务"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
      const closed = await until(page, `!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200)
      await drain(page, `saved:${task}`)
      if (!closed) {
        const cardText = await page.evaluate(`document.querySelector('[aria-label="编辑任务"]')?.textContent ?? ''`)
        throw new Error(`保存后编辑卡未关闭：${task} | 卡面=${cardText.slice(0, 200)}`)
      }
    }
    await setRemind('提醒缺省任务', '09:30')
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('@09:30'), 15000), 'time input 写回 @09:30').toBeTruthy()
    await drain(page, 'remind-0930')

    const pad = (n: number) => String(n).padStart(2, '0')
    const now = new Date(Date.now() + 120_000)
    const future = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    const past = new Date(Date.now() - 120_000)
    const pastHm = `${pad(past.getHours())}:${pad(past.getMinutes())}`
    const tomorrow = (() => { const d = new Date(Date.now() + 86400_000); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` })()
    const createWith = async (text: string, due?: string) => {
      await setDraft(text)
      if (due) await setVal(page, 'div[aria-label="新建任务"] input[aria-label="截止日"]', due)
      await page.evaluate(`document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')?.focus()`)
      await page.keyboard.press('Enter')
      await sleep(1000)
      await drain(page, `created:${text}`)
    }
    await createWith('无截止未来提醒')
    await createWith('截止今天补响任务', TODAY)
    await createWith('截止明天不响任务', tomorrow)
    await setRemind('无截止未来提醒', future)
    await setRemind('截止今天补响任务', pastHm)
    await setRemind('截止明天不响任务', future)
    const md = await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('@09:30') && s.includes(`@${future}`) && s.includes(`@${pastHm}`), 20000)
    expect(md, '三条提醒时刻均落 md 行').toContain(`@${future}`)
    await drain(page, 'reminds-set')

    const deadline = Date.now() + 210_000
    let gotA = false, gotB = false
    while (Date.now() < deadline && !(gotA && gotB)) {
      const list = (await page.evaluate(`window.__w6notif ?? []`).catch(() => [])) as { body: string }[]
      gotA = gotA || list.some(n => n.body.includes('无截止未来提醒'))
      gotB = gotB || list.some(n => n.body.includes('截止今天补响任务'))
      await drain(page, 'poll')
      await sleep(2000)
    }
    const notifs = (await page.evaluate(`window.__w6notif ?? []`)) as { title: string; body: string }[]
    expect(gotA, '无截止=当天该时刻响').toBe(true)
    expect(gotB, '有截止=逾期当天补响').toBe(true)
    expect(notifs.some(n => n.body.includes('截止明天不响任务')), '截止明天今天不响').toBe(false)
  } finally {
    const all = await page.evaluate(`window.__wd ? window.__wd.events : []`).catch(() => [])
    fs.appendFileSync(WD_LOG, JSON.stringify({ label: 'END', all }) + '\n')
    await stopAll()
  }
})
