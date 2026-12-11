// 场景三十三（划线收藏真页口径，阶段 2 实测缺陷修复批切片 A）：
// 负责人报告「真实页面划线无反应」而 s32 fixture 全绿——本场景把真实站特征固化进验收：
// ① 真实用户路径（CDP Input 真实鼠标拖选 + 真实点击微钮，非程序化选区/点击）在带严格 CSP 头
//    （style-src 无 unsafe-inline）+ 框架特征（sticky 头/iframe/外链 bundle/异步水合）页面全链路成锚；
// ② 加载中开划线模式（导航未 commit 即点开关）→ 种子路径把模式带进运行时，选区即现微钮；
// ③ SPA pushState 软导航：路由甲建锚 → 软导航路由乙建锚 → 按路由分键落盘（两文件）→
//    软导航回甲 → 甲高亮还原（did-navigate-in-page 重灌口径）；
// ④ 硬重载同路由还原 100%（矩形逐一对齐）。
// 页面内驱动沿用 s32 口径（主进程 wc.executeJavaScript）；真实鼠标经 wc.debugger CDP Input 域。
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { expect, test, type Page } from '@playwright/test'
import { stage, launchDesktop, dismissConsent, until, sleep, shot, attachOnFailure, writeHomeConfig, ROOT, type DesktopApp } from './helpers'
const FIXTURES = `${ROOT}/desktop/fixtures`
const ART = 18638
const BASE = `http://127.0.0.1:${ART}`
const URL_A = `${BASE}/spa-a`
const URL_B = `${BASE}/spa-b`
const keyOf = (url: string) => crypto.createHash('sha256').update(url).digest('hex').slice(0, 16)
const P_A = '第一处划线目标短语'
const P_B = '第二处划线目标短语'

// 真实站口径服务端：严格 CSP（无 unsafe-inline——隔离世界脚本/样式注入不受页 CSP 限的回归哨兵）
let hits: string[] = [] // fixture 服务端命中取证（超时诊断用）
function startServer(port: number): Promise<http.Server> {
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'"
  const server = http.createServer((req, res) => {
    hits.push(`${new Date().toISOString()} ${req.url}`)
    const url = (req.url ?? '').split('?')[0]
    const head = [['Content-Security-Policy', CSP]]
    if (url === '/spa-a' || url === '/spa-b') {
      res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']]).end(fs.readFileSync(`${FIXTURES}/anno-spa.html`))
      return
    }
    if (url === '/spa.js') {
      res.writeHead(200, [...head, ['content-type', 'text/javascript']]).end(fs.readFileSync(`${FIXTURES}/anno-spa.js`))
      return
    }
    if (url === '/site.css') {
      res.writeHead(200, [...head, ['content-type', 'text/css']]).end(fs.readFileSync(`${FIXTURES}/anno-spa.css`))
      return
    }
    if (url === '/embed') {
      res.writeHead(200, [...head, ['content-type', 'text/html; charset=utf-8']]).end('<!doctype html><html><body><p>嵌入组件占位</p></body></html>')
      return
    }
    res.writeHead(404).end('nope')
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}

// ---------- 视图内驱动 ----------
function execIn(app: DesktopApp, code: string): Promise<unknown> {
  return app.app.evaluate(({ webContents }, [base, expr]) => {
    const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
    if (!wc) throw new Error('划线视图不存在')
    return wc.executeJavaScript(expr)
  }, [`${BASE}/spa`, code])
}
async function untilView(app: DesktopApp, code: string, ms = 20000, step = 300): Promise<unknown> {
  const end = Date.now() + ms
  for (;;) {
    const v = await execIn(app, code).catch(() => null)
    if (v !== null && v !== undefined && v !== false) return v
    if (Date.now() > end) {
      const urls = await app.app.evaluate(({ webContents }) => webContents.getAllWebContents().map(w => ({ url: w.getURL() || '(empty)', loading: w.isLoading() }))).catch(() => 'evaluate 失败')
      const views = await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(wd => wd.contentView.children.map(v => ({ visible: v.getVisible(), bounds: v.getBounds() })))).catch(e => `views 失败：${String(e).slice(0, 150)}`)
      const bar = await app.win.evaluate(`(() => { const i = document.querySelector('[aria-label="网页地址"]'); return JSON.stringify({ addr: i ? i.value : null }) })()`).catch(() => 'win evaluate 失败')
      throw new Error(`untilView 超时：${code}；webContents：${JSON.stringify(urls)}；views：${JSON.stringify(views)}；renderer：${bar}；serverHits：${JSON.stringify(hits)}`)
    }
    await sleep(step)
  }
}

// 真实鼠标（CDP Input 域）：拖选与点击都走浏览器输入管线，非 evaluate 伪造
let wid: number | null = null
async function attachMouse(app: DesktopApp): Promise<void> {
  wid = (await app.app.evaluate(({ webContents }, base) => {
    const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').startsWith(base))
    if (!wc) throw new Error('视图不存在')
    wc.debugger.attach('1.3')
    return wc.id
  }, `${BASE}/spa`)) as number
}
const mouse = (type: string, p: Record<string, unknown>): Promise<unknown> =>
  app0.app.evaluate(({ webContents }, [w, t, pp]) => webContents.fromId(w)!.debugger.sendCommand('Input.dispatchMouseEvent', { type: t, button: 'left', clickCount: 1, ...pp }), [wid, type, p])
let app0: DesktopApp
const dragSelect = async (x1: number, y1: number, x2: number, y2: number): Promise<void> => {
  await mouse('mousePressed', { x: x1 - 2, y: y1, buttons: 1 })
  for (let i = 1; i <= 6; i++) {
    await mouse('mouseMoved', { x: x1 + ((x2 - x1) * i) / 6, y: y1, buttons: 1 })
    await sleep(40)
  }
  await mouse('mouseReleased', { x: x2 + 2, y: y1, buttons: 1 })
  await sleep(600)
}
/** 选区 → 真实点击「划线」微钮（mouseMoved→pressed→released）→ 返回是否点成 */
async function clickPillReal(): Promise<boolean> {
  const pill = JSON.parse((await execIn(app0, `JSON.stringify((() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())`)) as string | 'null')
  if (!pill) return false
  await mouse('mouseMoved', { x: pill.x, y: pill.y })
  await mouse('mousePressed', { x: pill.x, y: pill.y, buttons: 1 })
  await sleep(80)
  await mouse('mouseReleased', { x: pill.x, y: pill.y, buttons: 0 })
  await sleep(1000)
  return true
}
/** 真实拖选短语 → 真实点击微钮 → 等 overlay 成锚 */
async function highlightReal(app: DesktopApp, phrase: string): Promise<void> {
  const pos = JSON.parse((await untilView(app, `(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let n
    while ((n = w.nextNode())) {
      const i = (n.textContent || '').indexOf(${JSON.stringify(phrase)})
      if (i >= 0) {
        const r1 = document.createRange(); r1.setStart(n, i); r1.setEnd(n, i)
        const r2 = document.createRange(); r2.setStart(n, i); r2.setEnd(n, i + ${phrase.length})
        const a = r1.getBoundingClientRect(), b = r2.getBoundingClientRect()
        if (a.top > 40 && a.top < 600 && b.width > 0) return JSON.stringify({ x1: a.left, y1: a.top + a.height / 2, x2: b.right, y2: b.top + b.height / 2 })
      }
    }
    return 'null'
  })()`)) as string)
  await dragSelect(pos.x1, pos.y1, pos.x2, pos.y2)
  const clicked = await clickPillReal()
  expect(clicked, `「${phrase}」拖选后微钮未出现`).toBe(true)
  await untilView(app, `document.querySelectorAll('#nova-anno-layer [data-anno]').length > 0 ? 'ok' : null`)
}
const COUNT = `(() => { const n = document.querySelectorAll('#nova-anno-layer [data-anno]').length; return n === 0 ? 'zero' : n })()`
const RECTS = `JSON.stringify([...document.querySelectorAll('#nova-anno-layer [data-anno]')].map(d => { const r = d.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }))`

const goto = async (page: Page, url: string): Promise<void> => {
  await page.evaluate(`(() => {
    const input = document.querySelector('[aria-label="网页地址"]')
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(url)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await page.keyboard.press('Enter')
}

test('s33 划线真页口径：真实鼠标成锚（严格 CSP）/加载中开模式/软导航分键与还原/硬重载还原', async ({}, testInfo) => {
  test.setTimeout(300_000)
  const { home, dir: runDir } = stage('s33')
  const VAULT = `${runDir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/主页.md`, `# 主页\n\n[真实特征SPA](${URL_A})\n`)
  writeHomeConfig(home, VAULT)
  const server = await startServer(ART)
  let app: DesktopApp | null = null
  try {
    app = await launchDesktop(home)
    app0 = app
    app.app.process().stdout?.on('data', d => process.stdout.write('[main] ' + d))
    app.app.process().stderr?.on('data', d => process.stdout.write('[main-err] ' + d))
    await app.app.evaluate(({ webContents }) => {
      for (const w of webContents.getAllWebContents()) {
        w.on('did-fail-load', (_e, code, desc, url) => console.log(`[did-fail-load] ${code} ${desc} ${url}`))
        w.on('did-navigate', url => console.log(`[did-navigate] ${url}`))
        w.on('did-start-loading', () => console.log('[did-start-loading]'))
        w.on('did-stop-loading', () => console.log('[did-stop-loading]'))
      }
    })
    const page = app.win
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC0：编辑器外链 → web 标签 + BrowserBar（划线钮在位）----
    for (let i = 0; i < 10; i++) {
      await page.evaluate(`[...document.querySelectorAll('.ProseMirror a')].find(a => (a.textContent ?? '').includes('真实特征SPA'))?.click()`)
      if (await page.evaluate(`!!document.querySelector('[aria-label="网页地址"]')`).catch(() => false)) break
      await sleep(1000)
    }
    expect(await until(page, `!!document.querySelector('[aria-label="划线模式"]')`, 15000, 300), '划线模式钮在位').toBe(true)
    await untilView(app, `document.readyState === 'complete' && document.querySelectorAll('#view p').length > 0 ? 'ok' : null`, 60000, 300)

    // ---- AC1：严格 CSP 页 + 真实鼠标路径（拖选→微钮→真实点击→成锚落盘）----
    await attachMouse(app)
    await page.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return true })()`)
    await until(page, `document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed') === 'true'`, 15000, 200)
    await highlightReal(app, P_A)
    expect(await untilView(app, COUNT), '真实鼠标路径成锚').toBe(1)
    await shot(page, 's33-realpath-drawn')
    const annoA = `${VAULT}/.nova/web-annotations/${keyOf(URL_A)}.json`
    const endA = Date.now() + 15000
    for (;;) {
      if (fs.existsSync(annoA) && JSON.parse(fs.readFileSync(annoA, 'utf8')).annotations.length === 1) break
      if (Date.now() > endA) throw new Error(`路由甲落盘超时：${annoA}`)
      await sleep(200)
    }

    // ---- AC2：加载中开模式（先导航再点开关）→ 种子带模式 → 选区即现微钮 ----
    await goto(page, URL_B)
    await page.evaluate(`(() => { const b = document.querySelector('[aria-label="划线模式"]'); if (b && b.getAttribute('aria-pressed') !== 'true') b.click(); return true })()`)
    await untilView(app, `document.readyState === 'complete' && (document.body.textContent || '').includes('${P_B}') ? 'ok' : null`, 20000, 300)
    await highlightReal(app, P_B)
    expect(await untilView(app, COUNT), '加载中开模式：软导航后仍可成锚').toBe(1)
    await shot(page, 's33-toggle-during-load')

    // ---- AC3：软导航分键落盘（两文件）+ 软导航回甲还原 ----
    const annoB = `${VAULT}/.nova/web-annotations/${keyOf(URL_B)}.json`
    const endB = Date.now() + 15000
    for (;;) {
      if (fs.existsSync(annoB) && JSON.parse(fs.readFileSync(annoB, 'utf8')).annotations.length === 1) break
      if (Date.now() > endB) throw new Error(`路由乙落盘超时：${annoB}`)
      await sleep(200)
    }
    expect(fs.existsSync(annoA) && fs.existsSync(annoB), '软导航按路由分键：两文件在位').toBe(true)
    await execIn(app, `document.querySelector('[data-route="/spa-a"]').click(); 'ok'`)
    await untilView(app, `location.pathname === '/spa-a' && document.querySelectorAll('#nova-anno-layer [data-anno]').length === 1 ? 'ok' : null`, 20000, 300)
    await shot(page, 's33-softnav-restore')

    // ---- AC4：硬重载同路由还原 100%（矩形逐一对齐）----
    const rectsBefore = JSON.parse((await execIn(app, RECTS)) as string)
    await goto(page, URL_A)
    await untilView(app, `document.readyState === 'complete' && document.querySelectorAll('#view p').length > 0 && document.querySelectorAll('#nova-anno-layer [data-anno]').length === 1 ? 'ok' : null`, 20000, 300)
    expect(await untilView(app, COUNT), '硬重载还原：一处在位').toBe(1)
    const rectsAfter = JSON.parse((await execIn(app, RECTS)) as string)
    expect(rectsAfter, '硬重载还原 100%：矩形逐一对齐').toEqual(rectsBefore)
    await shot(page, 's33-hard-reload-restore')
  } catch (e) {
    if (app) await attachOnFailure(app.win, testInfo)
    throw e
  } finally {
    server.close()
    if (app) await app.close()
  }
})
