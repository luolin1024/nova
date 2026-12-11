// 场景三十二（划线收藏，REBUILD-PLAN v2 阶段 2）：
// ① 划线模式开关门控选区微钮（关=无钮，开=选区即现「划线」微钮）；
// ② 两处划线 → `.nova/web-annotations/<url-hash>.json` 落盘（TextPosition+TextQuote 双 selector + quote/color/createdAt）；
// ③ 同 URL 重开还原 100%（高亮数量/位置逐矩形一致）；
// ④ DOM 变化（同 URL 服务端变体）：广告段撑开 → TextPosition 漂移走 TextQuote 模糊回退（矩形随之下移=重定位成功）；
//    段落删除 → 锚点失效静默跳过并计数（popover「另有 N 条…」）；
// ⑤ 划线清单 popover：列表/批注（可选）落盘/跳转/删除；
// ⑥ 划线入库 → Markdown（引用块+source+锚点引用）落库根目录 + 打开笔记标签；
// ⑦ 损坏文件回落：重建不拖垮（页面可用、写回即重建）。
// 视图内页面（划线层/选区）不经 renderer，统一走主进程 wc.executeJavaScript 驱动与断言。
import fs from 'node:fs'
import crypto from 'node:crypto'
import http from 'node:http'
import { test, expect } from '@playwright/test'
import { stage, launchDesktop, dismissConsent, until, writeHomeConfig, sleep, shot, attachOnFailure, ROOT, type DesktopApp, type Page } from './helpers'

const FIXTURES = `${ROOT}/desktop/fixtures`
const ART = 18637
const URL0 = `http://127.0.0.1:${ART}/annotate`
const KEY = crypto.createHash('sha256').update(URL0).digest('hex').slice(0, 16)
const P1 = '跨会话还原'
const P2 = '位置漂移回退'

// 服务端变体：同 URL 下发不同 DOM（不改存储键）——orig=原始 / ad=广告段撑开（偏移漂移）/ drop=删 p3（锚点失效）
let variant: { ad?: number; drop?: string } = {}
function startFixtureServer(port: number): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0]
    if (url.startsWith('/variant/')) {
      variant = url === '/variant/ad' ? { ad: 3 } : url === '/variant/drop' ? { drop: 'p3' } : {}
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
      return
    }
    if (url === '/annotate' && fs.existsSync(`${FIXTURES}/annotate.html`)) {
      const html = fs.readFileSync(`${FIXTURES}/annotate.html`, 'utf8').replace('data-variant=""', `data-variant='${JSON.stringify(variant)}'`)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
      return
    }
    res.writeHead(404).end('nope')
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}

// ---------- 视图内驱动（主进程侧） ----------
function execIn(app: DesktopApp, code: string): Promise<unknown> {
  return app.app.evaluate(({ webContents }, expr) => {
    const wc = webContents.getAllWebContents().find(w => (w.getURL() || '').includes('/annotate'))
    if (!wc) throw new Error('划线视图不存在')
    return wc.executeJavaScript(expr)
  }, code)
}

async function untilView(app: DesktopApp, code: string, ms = 20000, step = 300): Promise<unknown> {
  const end = Date.now() + ms
  for (;;) {
    const v = await execIn(app, code).catch(() => null)
    if (v !== null && v !== undefined && v !== false) return v
    if (Date.now() > end) throw new Error(`untilView 超时：${code}`)
    await sleep(step)
  }
}

/** 程序化选区（主世界选区对隔离世界 selectionchange 可见） */
const SELECT = (phrase: string) => `(() => {
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let n
  while ((n = w.nextNode())) {
    const i = (n.textContent || '').indexOf(${JSON.stringify(phrase)})
    if (i >= 0) {
      const r = document.createRange()
      r.setStart(n, i)
      r.setEnd(n, i + ${JSON.stringify(phrase)}.length)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
      return true
    }
  }
  return false
})()`
const CLICK_BTN = `(() => { const b = document.getElementById('nova-anno-btn'); if (!b || b.style.display !== 'block') return false; b.click(); return true })()`
const BTN_VISIBLE = `(() => { const b = document.getElementById('nova-anno-btn'); return !!b && b.style.display === 'block' })()`
const COUNT = `(() => { const n = document.querySelectorAll('#nova-anno-layer [data-anno]').length; return n === 0 ? 'zero' : n })()`
const RECTS = `JSON.stringify([...document.querySelectorAll('#nova-anno-layer [data-anno]')].map(d => { const r = d.getBoundingClientRect(); return { id: d.getAttribute('data-anno'), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }))`

/** 选区 → 等微钮出现 → 点击生成划线（完整链路：selectionchange→微钮→emit→main 落盘→页内 overlay） */
async function highlight(app: DesktopApp, phrase: string): Promise<void> {
  await untilView(app, SELECT(phrase))
  const end = Date.now() + 10000
  for (;;) {
    if (await execIn(app, CLICK_BTN).catch(() => false)) return
    if (Date.now() > end) throw new Error(`划线微钮未出现：${phrase}`)
    await sleep(120)
  }
}

// ---------- renderer 侧驱动 ----------
async function goto(page: Page, url: string): Promise<void> {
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
const waitLoaded = (page: Page) => until(page, `!!document.querySelector('[aria-label="重新加载"]')`, 20000, 300)
const openPopover = (page: Page) => page.evaluate(`document.querySelector('[aria-label="划线清单"]').click()`)
const closePopover = (page: Page) => page.evaluate(`document.querySelector('[aria-label="关闭划线清单"]').click()`)
const popRows = `document.querySelectorAll('[role="dialog"][aria-label="划线清单"] [aria-label="划线批注"]').length`
const missedText = `(() => { const d = document.querySelector('[role="dialog"][aria-label="划线清单"]'); const m = d && d.innerText.match(/另有 (\\d+) 条划线因页面变化未能定位/); return m ? m[1] : null })()`

test('s32 划线收藏：模式开关/双 selector 落盘/重开还原/DOM 变化回退与静默跳过/清单 popover/入库/损坏回落', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, dir } = stage('s32')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  await sleep(1200)
  fs.writeFileSync(`${VAULT}/pages/主页.md`, `# 主页\n\n划线验收材料见 [划线验证页](${URL0})。\n`)
  writeHomeConfig(home, VAULT)
  const annoPath = `${VAULT}/.nova/web-annotations/${KEY}.json`
  const waitAnnos = async (n: number): Promise<{ url: string; title: string; annotations: { id: string; quote: string; note?: string; selectors: { type: string }[] }[] }> => {
    const end = Date.now() + 15000
    for (;;) {
      if (fs.existsSync(annoPath)) {
        try {
          const doc = JSON.parse(fs.readFileSync(annoPath, 'utf8'))
          if (doc.annotations.length === n) return doc
        } catch {
          // 损坏窗口期：等写回重建
        }
      }
      if (Date.now() > end) throw new Error(`等待注解 ${n} 条超时：${annoPath}`)
      await sleep(200)
    }
  }

  const server = await startFixtureServer(ART)
  let app: DesktopApp | null = null
  try {
    app = await launchDesktop(home)
    const page = app.win
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC1：编辑器外链 → web 标签 + BrowserBar（划线三钮在位）----
    // 编辑器链接处理器随 vault 索引/编辑器挂载就绪有秒级延迟（s25 前置设置操作天然等待）：点击重试到标签出现
    const clickLink = async (): Promise<boolean> => {
      await page.evaluate(`(() => {
        const a = [...document.querySelectorAll('.ProseMirror a')].find(el => (el.textContent ?? '').includes('划线验证页'))
        a?.click()
        return !!a
      })()`)
      const tab = await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('/annotate')) ?? null`, 4000, 300)
      return tab !== null
    }
    for (let i = 0; i < 10 && !(await clickLink()); i++) await sleep(500)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('/annotate')) ?? null`, 20000, 400), '标签条出现 web 伪标签').toBeTruthy()
    expect(await until(page, `!!document.querySelector('[aria-label="网页地址"]')`, 15000, 300), 'BrowserBar 在位').toBe(true)
    await waitLoaded(page)
    expect(await until(page, `!!document.querySelector('[aria-label="划线模式"]') && !!document.querySelector('[aria-label="划线清单"]') && !!document.querySelector('[aria-label="划线入库"]')`, 15000, 300), '划线三钮在位').toBe(true)

    // ---- AC2：模式关门控——选区不出现微钮；开启后选区即现并成划线 ----
    await execIn(app, SELECT(P1))
    await sleep(1200)
    expect(await execIn(app, BTN_VISIBLE), '划线模式关：选区无微钮').toBeFalsy()
    await page.evaluate(`document.querySelector('[aria-label="划线模式"]').click()`)
    await until(page, `document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed') === 'true'`, 15000, 200)
    await highlight(app, P1)
    expect(await untilView(app, COUNT), '第一处划线 overlay').toBe(1)
    await highlight(app, P2)
    expect(await untilView(app, COUNT), '两处划线共存').toBe(2)
    await shot(page, 's32-anno-drawn')

    // ---- AC3：锚点落盘 `.nova/web-annotations/<url-hash>.json`（双 selector + 元数据）----
    const saved = await waitAnnos(2)
    expect(saved.url, '存储 url').toBe(URL0)
    expect(saved.title, '存储 title').toBe('划线验证页')
    expect(saved.annotations.map(a => a.quote).sort(), '两条 quote').toEqual([P1, P2].sort())
    for (const a of saved.annotations) {
      expect(a.selectors.map(s => s.type).sort(), 'TextPosition+TextQuote 双保险').toEqual(['TextPositionSelector', 'TextQuoteSelector'])
    }
    const idOf = (q: string) => saved.annotations.find(a => a.quote === q)!.id

    // ---- AC4：同 URL 重开还原 100%（数量+位置逐矩形一致）----
    const rectsBefore = JSON.parse((await execIn(app, RECTS)) as string) as { id: string; x: number; y: number; w: number; h: number }[]
    await goto(page, URL0)
    await waitLoaded(page)
    expect(await untilView(app, COUNT), '重开还原：两处高亮').toBe(2)
    const rectsAfter = JSON.parse((await execIn(app, RECTS)) as string)
    expect(rectsAfter, '重开还原 100%：位置逐矩形一致').toEqual(rectsBefore)
    await shot(page, 's32-anno-restored')

    // ---- AC4.5：关标签 → 重开同 URL（全新视图 key，主进程零 annot 命令历史）→ 还原 100% ----
    // 严格口径：url-hash 键恒定，root 随 open 下发（CR-1 修复面）——关标签后新 key 不带任何模式/清单状态
    await page.evaluate(`(() => {
      const tab = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').includes('/annotate'))
      tab?.querySelector('[aria-label="关闭"]')?.click()
      return !!tab
    })()`)
    expect(await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('/annotate')) ? null : 'gone'`, 15000, 300), 'web 标签已关').toBe('gone')
    for (let i = 0; i < 10 && !(await clickLink()); i++) await sleep(500)
    expect(await untilView(app, COUNT), '新 key 重开还原：两处高亮').toBe(2)
    await openPopover(page)
    expect(await until(page, `${popRows} === 2 ? 'ok' : null`, 15000, 300), '新 key 清单两条在位').toBe('ok')
    await closePopover(page)
    await shot(page, 's32-anno-reopen-key')
    // 新 key 模式复位为关（主进程事实源按 key）：后续创建段先重新开启
    await page.evaluate(`document.querySelector('[aria-label="划线模式"]').click()`)
    await until(page, `document.querySelector('[aria-label="划线模式"]')?.getAttribute('aria-pressed') === 'true'`, 15000, 200)
    // ---- AC5：DOM 变化（广告段撑开，同 URL）→ TextPosition 漂移走 TextQuote 模糊回退 ----
    await execIn(app, `fetch('/variant/ad')`)
    await goto(page, URL0)
    await waitLoaded(page)
    expect(await untilView(app, COUNT), '偏移漂移后仍全部还原（模糊回退）').toBe(2)
    const rectsShifted = JSON.parse((await execIn(app, RECTS)) as string) as { id: string; x: number; y: number }[]
    for (const q of [P1, P2]) {
      const before = rectsBefore.find(r => r.id === idOf(q))!
      const after = rectsShifted.find(r => r.id === idOf(q))!
      expect(after.y, `「${q}」随广告段下移=模糊重定位成功`).toBeGreaterThan(before.y)
    }
    await shot(page, 's32-anno-drift')

    // ---- AC6：锚点失效（段落删除，同 URL）→ 静默跳过并计数，存储仍保留 ----
    await execIn(app, `fetch('/variant/drop')`)
    await goto(page, URL0)
    await waitLoaded(page)
    expect(await untilView(app, COUNT), '仅第一处可定位').toBe(1)
    await openPopover(page)
    await until(page, `${popRows} === 2 ? 'ok' : null`, 15000, 300)
    expect(await until(page, missedText, 15000, 300), '失效计数在位（静默跳过不报错）').toBe('1')
    await shot(page, 's32-anno-missed')
    await closePopover(page)

    // ---- AC7：划线入库 → Markdown（引用块+source+锚点引用）落库根目录 + 打开笔记标签 ----
    await page.evaluate(`document.querySelector('[aria-label="划线入库"]').click()`)
    await until(page, `(() => { const pm = document.querySelector('.ProseMirror'); return pm && pm.textContent.includes('${P1}') ? 'ok' : null })()`, 30000, 400)
    const mdPath = `${VAULT}/划线 · 划线验证页.md`
    expect(fs.existsSync(mdPath), '划线入库落库根目录').toBe(true)
    const md = fs.readFileSync(mdPath, 'utf8')
    expect(md.includes(`> ${P1}`) && md.includes(`> ${P2}`), '引用块逐条').toBe(true)
    expect(md.includes(`source: ${URL0}`), '来源 URL').toBe(true)
    expect(md.includes(`anchors: .nova/web-annotations/${KEY}.json`), '锚点文件引用').toBe(true)
    expect(md.includes('来源：[划线验证页]'), '来源行').toBe(true)
    await shot(page, 's32-anno-imported')

    // ---- AC8：划线清单管理：批注落盘 / 跳转 / 删除（页内 overlay 同步摘除）----
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').includes('/annotate'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="划线清单"]')`, 15000, 300)
    await openPopover(page)
    await until(page, `${popRows} === 2 ? 'ok' : null`, 15000, 300)
    await page.evaluate(`(() => {
      const i = document.querySelectorAll('[role="dialog"][aria-label="划线清单"] [aria-label="划线批注"]')[0]
      i.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(i, '划线重点批注')
      i.dispatchEvent(new Event('input', { bubbles: true }))
      i.blur()
      return true
    })()`)
    const noteEnd = Date.now() + 10000
    let note: string | null | undefined = undefined
    while (Date.now() < noteEnd) {
      const doc = JSON.parse(fs.readFileSync(annoPath, 'utf8'))
      note = doc.annotations.find((a: { quote: string; note?: string }) => a.quote === P1)?.note ?? null
      if (note === '划线重点批注') break
      await sleep(200)
    }
    expect(note, '可选批注落盘').toBe('划线重点批注')
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"][aria-label="划线清单"] [title="跳转到划线"]')][0].click()`)
    await until(page, `!document.querySelector('[role="dialog"][aria-label="划线清单"]') ? 'ok' : null`, 10000, 200)
    await openPopover(page)
    await until(page, `${popRows} === 2 ? 'ok' : null`, 15000, 300)
    await page.evaluate(`document.querySelectorAll('[role="dialog"][aria-label="划线清单"] [title="删除"]')[1].click()`)
    const afterDel = await waitAnnos(1)
    expect(afterDel.annotations[0].quote, '删除第二处后仅存第一处').toBe(P1)
    expect(await untilView(app, COUNT), '页内 overlay 同步摘除').toBe(1)
    await closePopover(page)

    // ---- AC9：损坏文件回落：还原为空不拖垮，写回即重建（回到原始变体）----
    await execIn(app, `fetch('/variant/orig')`)
    fs.writeFileSync(annoPath, 'corrupt{{{ 不是 JSON')
    await goto(page, URL0)
    await waitLoaded(page)
    expect(await untilView(app, COUNT), '损坏回落：还原为空').toBe('zero')
    await highlight(app, P2)
    const rebuilt = await waitAnnos(1)
    expect(rebuilt.annotations[0].quote, '损坏重建').toBe(P2)
    await shot(page, 's32-anno-rebuilt')
  } catch (e) {
    if (app) await attachOnFailure(app.win, testInfo)
    throw e
  } finally {
    server.close()
    if (app) await app.close()
  }
})
