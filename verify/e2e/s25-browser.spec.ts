// 场景二十五（嵌入式浏览器标签面，REBUILD-PLAN v2 阶段 1 / R2 处置裁定）：
// ① openLink 外链 → 应用内浏览器标签（web: 伪标签 + BrowserBar 工具栏）；
// ② 设置「网页打开方式」两档在位 + 持久化（缺省 应用内浏览器标签）；
import { stage, launchDesktop, dismissConsent, until, writeHomeConfig, sleep, shot, attachOnFailure, ROOT, type DesktopApp } from './helpers'
import fs from 'node:fs'
import http from 'node:http'
import { test, expect } from '@playwright/test'
const FIXTURES = `${ROOT}/desktop/fixtures`
const ART = 18636

/** fixture 服务（1863x 假网关纪律）：/spa /article /autodl /blanker /file.txt（附件） */
function startFixtureServer(port: number): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0]
    const send = (body: string | Buffer, type = 'text/html; charset=utf-8', attach = false) => {
      res.writeHead(200, { 'content-type': type, ...(attach ? { 'content-disposition': 'attachment; filename="file.txt"' } : {}) })
      res.end(body)
    }
    if (url === '/file.txt') return send('nova e2e download payload', 'text/plain', true)
    const file = (['/spa', '/article', '/autodl', '/blanker'].includes(url) ? `${FIXTURES}/${url.slice(1)}.html` : null)
    if (file && fs.existsSync(file)) return send(fs.readFileSync(file))
    res.writeHead(404).end('nope')
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}

test('s25 嵌入式浏览器：标签/工具栏/导航/下载/_blank/让位', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, dir } = stage('s25')
  const VAULT = `${dir}/vault`
  const DL = `${dir}/downloads`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  await sleep(1200)
  fs.writeFileSync(
    `${VAULT}/pages/主页.md`,
    `# 主页\n\n启动默认打开的笔记。网页手册见 [SPA 页面](http://127.0.0.1:${ART}/spa)。\n`,
  )
  writeHomeConfig(home, VAULT)

  const server = await startFixtureServer(ART)
  let app: DesktopApp | null = null
  try {
    app = await launchDesktop(home, { NOVA_DOWNLOAD_DIR: DL })
    const page = app.win
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC2：设置「网页打开方式」两档在位 + 缺省 browser + 持久化 ----
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 15000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').trim() === '文件与链接')?.click()`)
    const row = await until(page, `document.body.innerText.includes('网页打开方式')`, 15000, 300)
    expect(row, '设置「网页打开方式」行在位').toBeTruthy()
    const checked = `[...document.querySelectorAll('[aria-labelledby$="-openlinks"] [role="radio"]')]`
    expect(await page.evaluate(`(${checked}.find(b => b.getAttribute('aria-checked') === 'true')?.textContent ?? '').trim()`), '缺省 = 应用内浏览器标签').toBe('应用内浏览器标签')
    // 阅读视图档不存在（退役）
    expect(await page.evaluate(`${checked}.some(b => (b.textContent ?? '').includes('阅读视图'))`), '阅读视图档已退役').toBe(false)
    // 切系统浏览器 → 落盘持久化；切回 browser
    await page.evaluate(`${checked}.find(b => (b.textContent ?? '').trim() === '系统浏览器')?.click()`)
    await sleep(800)
    expect(JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')).open_links_in, 'open_links_in=system 落盘').toBe('system')
    await page.evaluate(`${checked}.find(b => (b.textContent ?? '').trim() === '应用内浏览器标签')?.click()`)
    await sleep(800)
    expect(JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')).open_links_in, 'open_links_in=browser 落盘').toBe('browser')
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(500)

    // ---- AC1：编辑器外链 → web: 伪标签 + BrowserBar（URL/工具钮在位）----
    await page.evaluate(`(() => {
      const a = [...document.querySelectorAll('.ProseMirror a')].find(el => (el.textContent ?? '').includes('SPA 页面'))
      a?.click()
      return !!a
    })()`)
    const tab = await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('127.0.0.1:${ART}/spa')) ?? null`, 20000, 400)
    expect(tab, '标签条出现 web 伪标签（去协议 URL）').toBeTruthy()
    await until(page, `!!document.querySelector('[aria-label="网页地址"]')`, 15000, 300)
    expect(await page.evaluate(`document.querySelector('[aria-label="网页地址"]').value`), 'URL 栏 = 当前地址').toBe(`http://127.0.0.1:${ART}/spa`)
    const loaded = await until(page, `!!document.querySelector('[aria-label="重新加载"]')`, 20000, 300)
    expect(loaded, '加载完成态：⟳ 在位（did-stop-loading 回推）').toBeTruthy()
    expect(await page.evaluate(`!!document.querySelector('[aria-label="存入知识库"]') && !!document.querySelector('[aria-label="在系统浏览器打开"]')`), '存入库 + 系统浏览器钮在位').toBeTruthy()
    await shot(page, 's25-browser-tab')

    // ---- AC3：URL 栏回车跳转 → 标签 path 跟随；后退 → 回到 /spa ----
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="网页地址"]')
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'http://127.0.0.1:${ART}/article')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.keyboard.press('Enter')
    const articleTab = await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('/article')) ?? null`, 20000, 400)
    expect(articleTab, '跳转 /article 后标签 path 跟随').toBeTruthy()

    // ---- AC2.5：「存入知识库」→ Readability+Turndown 提取 → .md 落库根目录（沿 s18 fs 直读口径）----
    await page.evaluate(`document.querySelector('[aria-label="存入知识库"]')?.click()`)
    const savedOpen = await until(page, `(() => { const pm = document.querySelector('.ProseMirror'); return pm && pm.textContent.includes('readability parser') ? 'ok' : null })()`, 30000, 400)
    expect(savedOpen, '保存后打开该文档标签（编辑器呈现正文）').toBe('ok')
    const savedPath = `${VAULT}/Poc Article Sample Journal.md`
    expect(fs.existsSync(savedPath), '.md 落库根目录（标题清洗：| 转空格）').toBe(true)
    const saved = fs.readFileSync(savedPath, 'utf8')
    expect(saved.startsWith('---\n'), 'frontmatter 收口').toBe(true)
    expect(saved.includes(`source: http://127.0.0.1:${ART}/article`), 'frontmatter 带 source').toBeTruthy()
    expect(/fetched: 2026-12-\d{2}T/.test(saved), 'frontmatter 带抓取时间').toBeTruthy()
    expect(saved.includes('# Poc Article | Sample Journal'), '标题 = 文章 title').toBeTruthy()
    expect(saved.includes('readability parser'), '正文段落落盘').toBeTruthy()
    await shot(page, 's25-browser-saved')

    // 存库后回到 web 标签再走后退断言（存库把激活标签切到了新文档）
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').includes('/article'))?.click()`)
    await until(page, `!!document.querySelector('[aria-label="网页后退"]')`, 15000, 300)
    await sleep(500)
    await page.evaluate(`document.querySelector('[aria-label="网页后退"]').click()`)
    const backTab = await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].map(t => t.textContent).find(s => s?.includes('/spa')) ?? null`, 20000, 400)
    expect(backTab, '视图内后退 → 回到 /spa（标签 path 跟随）').toBeTruthy()
    await shot(page, 's25-browser-navigate')

    // ---- AC4：下载 → 下载目录落盘 + toast ----
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="网页地址"]')
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'http://127.0.0.1:${ART}/autodl')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.keyboard.press('Enter')
    const toast = await until(page, `(() => { const t = document.body.innerText.match(/下载完成 → ([^\\n]+)/); return t ? t[0] : null })()`, 30000, 500)
    expect(toast, '下载 toast 在位').toBeTruthy()
    // 文件名随响应 Content-Disposition（Chromium 语义：CD filename 优先于 anchor download 属性），断言落盘内容而非具体文件名
    const dlFiles = fs.readdirSync(DL).filter(f => f.endsWith('.txt'))
    expect(dlFiles.length > 0, '下载落盘（NOVA_DOWNLOAD_DIR）').toBe(true)
    expect(fs.readFileSync(`${DL}/${dlFiles[0]}`, 'utf8'), '落盘内容一致').toBe('nova e2e download payload')

    // ---- AC5：_blank → 新 browser 标签（主进程自开，前端采纳）----
    const tabsBefore = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="网页地址"]')
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, 'http://127.0.0.1:${ART}/blanker')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.keyboard.press('Enter')
    // w1 已在 /blanker（AC5 前的跳转）；采纳的新标签 = /spa
    const adopted = await until(page, `(() => {
      const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]
      return tabs.length >= ${tabsBefore + 1} && tabs.some(t => (t.textContent ?? '').includes('/spa')) ? 'ok' : null
    })()`, 30000, 500)
    expect(adopted, '_blank 采纳为新标签（主进程自开 /spa）').toBe('ok')
    await shot(page, 's25-browser-blank')

    // ---- AC6：切回笔记标签 → 视图让位：真鼠标点击命中编辑器 DOM（若视图未让位，点击会被浮层吞掉）----
    await page.evaluate(`[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].find(t => (t.textContent ?? '').includes('主页'))?.click()`)
    await until(page, `!!document.querySelector('.ProseMirror')`, 15000, 300)
    await sleep(600)
    const box = await page.evaluate(`(() => { const r = document.querySelector('.ProseMirror').getBoundingClientRect(); return { x: r.x, y: r.y } })()`)
    await page.mouse.click(box.x + 200, Math.min(box.y + 60, 500))
    await page.keyboard.type('让位命中')
    const hit = await until(page, `document.querySelector('.ProseMirror').textContent.includes('让位命中') ? 'ok' : null`, 15000, 300)
    expect(hit, '视图已让位：鼠标/键盘直达编辑器').toBe('ok')
    // ---- 收尾：关闭 web 标签 → 标签条回落 ----
    const webGone = await until(page, `(() => {
      const tabs = [...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')]
      const web = tabs.filter(t => (t.textContent ?? '').includes('127.0.0.1:${ART}'))
      if (web.length > 0) web[0].querySelector('[aria-label="关闭"]')?.click()
      return web.length === 0 ? 'ok' : null
    })()`, 30000, 600)
    expect(webGone, 'web 标签全部关闭').toBe('ok')
  } catch (e) {
    if (app) await attachOnFailure(app.win, testInfo)
    throw e
  } finally {
    server.close()
    if (app) await app.close()
  }
})
