// T-179 会话切换失效复现探针：列表点另一条会话 → 断言 store.aiActiveId 换了且视图 transcript 跟上。
// 两层读数分叉定断点：store 换了视图没换 = 渲染订阅断；store 没换 = handler/store 链断。
// 真机：隔离 Electron（独立 NOVA_HOME/userdata/CDP）+ vite dev + QA sidecar + 本地假模型（逐条取答）。
import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { chromium, expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, killPid, until, dismissConsent, writeHomeConfig, seedAi, startMockAI, typeInChat, chatSend, sleep, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-switch-179b')  // 179 根目录被 EDR 锁死（崩实例 crashpad），整体换根
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14582
const AI_PORT = 18772

let vite: ChildProcess | null = null
let packagedChild: ChildProcess | null = null

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

/** 列表行读数：title + active 样式（button[aria-current] 或父行 class 含选中态；读不到 = null） */
const rowState = `(title) => {
  const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
  if (!aside) return null
  const row = [...aside.querySelectorAll('div.group')].find(r => r.querySelector('button')?.getAttribute('title')?.includes(title))
  if (!row) return null
  return { title: row.querySelector('button')?.getAttribute('title') ?? '', cls: row.className }
}`

/** transcript 可见文本读数（主面板消息流） */
const transcriptText = `(() => {
  const el = document.querySelector('[aria-label="会话消息"], [aria-label="对话消息"], section [class*="transcript"], [data-session-transcript]')
  const scope = el ?? [...document.querySelectorAll('main section, main div')].find(x => x.offsetParent !== null && /秋天|夏天/.test(x.textContent ?? ''))
  return scope ? (scope.textContent ?? '').slice(0, 500) : (document.querySelector('main')?.textContent ?? '').includes('秋天') ? 'MAIN_HAS_A' : (document.querySelector('main')?.textContent ?? '').includes('夏天') ? 'MAIN_HAS_B' : 'NONE'
})()`

/** store 级读数：aiActiveId + 各句柄（conversationId/消息数/首条用户消息） */
const storeSnap = `(async () => {
  const m = await import('/src/lib/store.ts')
  const s = m.getState()
  return {
    activeId: s.aiActiveId,
    sessions: Object.entries(s.aiSessions).map(([k, v]) => ({ k: Number(k), cid: v.conversationId, msgs: v.messages.length, firstUser: (v.messages.find(x => x.role === 'user')?.content ?? '').slice(0, 12) })),
  }
})()`

/** 打包产物启动器：win-unpacked Nova.exe 直启（bundled 渲染层，无 vite），隔离 userdata/NOVA_HOME 不碰用户数据 */
async function launchPackaged(port: number, home: string, userdata: string): Promise<App> {
  const log = fs.openSync(`${RUN}/packaged-stderr.log`, 'a')
  const child = spawn('D:/navo-target-qa/dist/win-unpacked/Nova.exe', [`--remote-debugging-port=${port}`, `--user-data-dir=${userdata}`], {
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, NOVA_HOME: home },
  })
  packagedChild = child
  for (let i = 0; i < 120; i++) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      const ctx = browser.contexts()[0]
      const page = ctx.pages()[0] ?? (await ctx.newPage())
      return { child, browser, page, port, home }
    } catch {}
    await sleep(1000)
  }
  killPid(child.pid)
  throw new Error(`打包产物 CDP ${port} 120s 未就绪`)
}
const tabState = `(() => ({
  modeBar: !!document.querySelector('[aria-label="工作模式"]'),
  aiBtn: !!document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]'),
  sessSection: !!document.querySelector('section[aria-label="会话"]'),
  tabTexts: [...document.querySelectorAll('[role="tablist"] [role="tab"], [class*="tab"]')].map(t => (t.textContent ?? '').slice(0, 20)).filter(Boolean).slice(0, 6),
  boundary: document.querySelector('[class*="error-boundary"], [class*="ErrorBoundary"]')?.textContent?.slice(0, 120) ?? null,
  bodyTail: (document.body.textContent ?? '').slice(-200),
}))()`

async function openAiTab(page: Page, tag: string) {
  const before = await page.evaluate(tabState)
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  const opened = await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300)
  if (!opened) {
    const after = await page.evaluate(tabState)
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/openai-fail-${tag}.json`, JSON.stringify({ before, after }, null, 1))
    fs.writeFileSync(`${SHOTS}/openai-fail-${tag}.png`, await page.screenshot({ timeout: 15000 }))
  }
  expect(opened, 'AI 标签打开').toBe(true)
}

async function runScenario(mode: 'dev' | 'packaged'): Promise<void> {
  const dir = `${RUN}/stage-${mode}`  // 分模式隔离：EDR 扫描会锁住刚崩过实例的目录，换路即绕
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 目录不存在/EDR 扫描锁：新建即绕，mkdir 失败会报真错 */ }
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(`${dir}/home`, vault)
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: ['苹果在秋天成熟。', '香蕉在夏天成熟。'] })
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  if (mode === 'dev') {
    vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
    let up = false
    for (let i = 0; i < 30 && !up; i++) {
      await sleep(1000)
      try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
    }
    expect(up, 'vite dev 未就绪').toBe(true)
  }
  const errors: string[] = []
  const app: App = mode === 'dev'
    ? await launchApp(await pickPort(9450), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
    : await launchPackaged(await pickPort(9490), `${dir}/home`, `${dir}/userdata`)
  app.page.on('pageerror', e => errors.push(String(e)))
  app.page.on('console', msg => { if (msg.type() === 'error') errors.push('[console] ' + msg.text().slice(0, 300)) })
  fs.mkdirSync(SHOTS, { recursive: true })
  try {
    const page = app.page
    await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
    await dismissConsent(page)
    if (mode === 'dev') {
      expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载完成').toBe('ok')
    } else {
      // 打包面无 /src（bundled），boot 门 = 启动自动打开的种子笔记标签页就绪
      expect(await until(page, `(() => { const t = [...document.querySelectorAll('[role="tab"]')].find(x => (x.textContent ?? '').includes('索引原理') && x.offsetParent !== null); return t ? 'ok' : null })()`, 30000, 300), '库装载完成（DOM 门）').toBe('ok')
    }
    await openAiTab(page, mode)

    // 会话 A：苹果 → 落库进列表
    await typeInChat(page, '苹果什么时候成熟')
    await chatSend(page)
    expect(await until(page, `(() => { const a = [...document.querySelectorAll('aside[aria-label="会话列表"] div.group')].find(r => r.querySelector('button')?.getAttribute('title')?.includes('苹果')); return !!a })()`, 30000, 400), '会话 A 落库').toBe(true)

    // 会话 B：新对话 → 香蕉 → 落库；此时活跃 = B
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    await typeInChat(page, '香蕉什么时候成熟')
    await chatSend(page)
    expect(await until(page, `(() => { const a = [...document.querySelectorAll('aside[aria-label="会话列表"] div.group')].find(r => r.querySelector('button')?.getAttribute('title')?.includes('香蕉')); return !!a })()`, 30000, 400), '会话 B 落库').toBe(true)

    // ★ 用户报障场景原样：会话 B 落库后点「＋新对话」→ 视图应立刻切到空会话（不再显示旧内容）
    await page.evaluate(`document.querySelector('aside[aria-label="会话列表"] button[aria-label="新建会话"]')?.click()`)
    if (mode === 'dev') {
      expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.aiSessions[s.aiActiveId]?.conversationId === null && s.aiActiveId !== null ? 'ok' : null })()`, 8000, 300), '新对话激活（store）').toBe('ok')
    } else {
      let opened: string | null = null
      for (let t = 0; t < 15000 && !opened; t += 500) {
        opened = await page.evaluate(`(() => { const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null); const row = aside ? [...aside.querySelectorAll('div.group')].find(r => r.className.includes('bg-accent-soft')) : null; return row && (row.querySelector('button')?.getAttribute('title') ?? '').includes('新对话') ? 'ok' : null })()`).catch(e => { console.log('poll-err', t, String(e).slice(0, 80)); return null })
        if (t % 3000 === 0) {
          const probe = await page.evaluate(`(() => { const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')]; return { asides: aside.length, vis: aside.findIndex(a => a.offsetParent !== null), rows: aside.map(a => [...a.querySelectorAll('div.group')].map(r => ({ t: r.querySelector('button')?.getAttribute('title') ?? '', a: r.className.includes('bg-accent-soft') }))) } })()`).catch(e => String(e).slice(0, 60))
          console.log('poll@', t, JSON.stringify(probe))
        }
        await sleep(500)
      }
      if (!opened) {
        const dump = await page.evaluate(`(() => { const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null); return { rows: aside ? [...aside.querySelectorAll('div.group')].map(r => ({ title: r.querySelector('button')?.getAttribute('title') ?? '', active: r.className.includes('bg-accent-soft'), cls: r.className.slice(0, 80) })) : null, text: (document.querySelector('main')?.textContent ?? '').slice(-120) } })()`)
        fs.writeFileSync(`${SHOTS}/newconv-fail-packaged.json`, JSON.stringify(dump, null, 1))
        fs.writeFileSync(`${SHOTS}/newconv-fail-packaged.png`, await page.screenshot({ timeout: 15000 }))
      }
      expect(opened, '新对话激活（DOM 激活行）').toBe('ok')
    }
    const newView = await page.evaluate(`(() => {
      // 只读可见面：offsetParent 过滤（隐藏的滚动位保持层不算视图）
      const els = [...document.querySelectorAll('body *')].filter(e => (e.textContent ?? '').includes('秋天') && e.children.length === 0)
      const ctx = els.map(e => ({ visible: e.offsetParent !== null, cls: String(e.className).slice(0, 60), tag: e.tagName, parent: e.parentElement?.className?.toString().slice(0, 60) ?? '' }))
      const visibleText = [...document.querySelectorAll('main *')].filter(e => e.offsetParent !== null && e.children.length === 0).map(e => e.textContent).join('|')
      return { ctx, visibleText: visibleText.slice(-160), hasAVisible: visibleText.includes('秋天'), hasBVisible: visibleText.includes('夏天') }
    })()`) as { ctx: { visible: boolean; cls: string; tag: string; parent: string }[]; visibleText: string; hasAVisible: boolean; hasBVisible: boolean }
    fs.writeFileSync(`${SHOTS}/newview-${mode}.json`, JSON.stringify(newView, null, 1))
    expect(newView.hasAVisible, '可见视图不再显示会话 A 内容（新对话后）').toBe(false)
    expect(newView.hasBVisible, '可见视图不再显示会话 B 内容（新对话后）').toBe(false)

    const domSnap = `(async () => {
      const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
      const rows = aside ? [...aside.querySelectorAll('div.group')].map(r => ({ title: r.querySelector('button')?.getAttribute('title') ?? '', active: r.className.includes('bg-accent-soft') })) : []
      const text = (document.querySelector('main')?.textContent ?? '')
      return { activeRow: rows.find(r => r.active)?.title ?? null, rows, hasA: text.includes('秋天'), hasB: text.includes('夏天') }
    })()`
    const beforeSnap = mode === 'dev'
      ? await page.evaluate(storeSnap) as { activeId: number; sessions: { k: number; cid: number | null; msgs: number; firstUser: string }[] }
      : await page.evaluate(domSnap)
    fs.writeFileSync(`${SHOTS}/before-click.png`, await page.screenshot({ timeout: 15000 }))

    // ★ 被测动作：点会话 A 的行
    await page.evaluate(`(() => {
      const aside = [...document.querySelectorAll('aside[aria-label="会话列表"]')].find(a => a.offsetParent !== null)
      const row = [...aside.querySelectorAll('div.group')].find(r => r.querySelector('button')?.getAttribute('title')?.includes('苹果'))
      row?.querySelector('button')?.click()
    })()`)
    await sleep(1200)

    const afterSnap = mode === 'dev'
      ? await page.evaluate(storeSnap) as { activeId: number; sessions: { k: number; cid: number | null; msgs: number; firstUser: string }[] }
      : await page.evaluate(domSnap)
    const aRow = await page.evaluate(rowState, '苹果') as { title: string; cls: string } | null
    const bRow = await page.evaluate(rowState, '香蕉') as { title: string; cls: string } | null
    const text = await page.evaluate(transcriptText) as string
    fs.writeFileSync(`${SHOTS}/after-click.png`, await page.screenshot({ timeout: 15000 }))
    fs.writeFileSync(`${SHOTS}/snap.json`, JSON.stringify({ beforeSnap, afterSnap, aRow, bRow, text, errors }, null, 1))

    if (mode === 'dev') {
      const b = beforeSnap as { activeId: number }
      const a = afterSnap as { activeId: number; sessions: { k: number; firstUser: string }[] }
      expect(a.activeId, 'aiActiveId 已切换（≠点击前的活跃）').not.toBe(b.activeId)
      const active = a.sessions.find(x => x.k === a.activeId)
      expect(active?.firstUser, '活跃句柄首条用户消息 = 会话 A 的苹果').toContain('苹果')
      expect(text, '视图 transcript = 会话 A 内容（秋天）').toContain('秋天')
      expect(text, '视图不再显示会话 B 内容（夏天）').not.toContain('夏天')
    } else {
      const b = beforeSnap as { activeRow: string | null }
      const a = afterSnap as { activeRow: string | null; hasA: boolean; hasB: boolean }
      expect(a.activeRow, '激活行 = 会话 A（苹果）').toContain('苹果')
      expect(a.activeRow, '激活行不再是会话 B').not.toBe(b.activeRow)
      expect(a.hasA, '视图出现会话 A 回答（秋天）').toBe(true)
      expect(a.hasB, '视图不再显示会话 B 回答（夏天）').toBe(false)
    }

    expect(errors, '全程零 JS 错误').toEqual([])
  } finally {
    await stopAll()
    if (packagedChild) { killPid(packagedChild.pid); packagedChild = null }
    vite?.kill()
    vite = null
    try { const { promise, resolve } = Promise.withResolvers<void>(); aiSrv.close(() => resolve()); await promise } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* EDR 扫描锁：留存现场，批次收官统一清 */ }
  }
}

test('T-179a 会话切换（dev 面）：点历史行 → store.activeId 与视图同步切换', async () => { await runScenario('dev') })

test('T-179b 会话切换（打包产物面）：同场景跑 bundled 渲染层', async () => { await runScenario('packaged') })
