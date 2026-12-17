// T-171 AI 会话生命周期重构 真机验收（2026-12-18 批）：
// ①全局模式后台续跑 ②切回不串流 ③文档右侧面板同语义 ④完成未读绿点/点开即读
// ⑤运行中三点动画 ⑥重启状态持久 ⑦报障路径（开机死面板）不再复现 ⑧本仓回归另跑 functest-w6 子集 + s31
// 形态：真实 Electron 壳（launchApp）+ 本仓 vite dev（ELECTRON_RENDERER_URL 指路，store 可页内直读）
// + 本地假模型（按问题关键词路由回答，慢流留后台续跑窗口）。截图进 verify/run-sessionbg-1218/shots/。
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, killPid, typeInChat, chatSend, type App, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-sessionbg-1218')
const SHOTS = `${RUN}/shots`
const VITE_PORT = 14580
const AI_PORT = 18771
for (const d of [SHOTS, `${RUN}/e2e-stage`]) fs.mkdirSync(d, { recursive: true })

const shot = (page: Page, name: string) =>
  page.screenshot({ path: `${SHOTS}/${name}.png`, timeout: 15000 }).catch(() => {})

/** 回答按问题关键词路由（顺序无关，多实例共用一个假模型不串台） */
const Q_A = '请给我讲讲苹果的成熟季节'
const Q_B = '请给我讲讲香蕉的保存方法'
const ANSWER_A = '答A。' + '苹果通常在秋季成熟，早晚温差利于上色。'.repeat(120)
const ANSWER_B = '答B。' + '香蕉室温存放即可，冷藏会加速表皮变黑。'.repeat(12)
function startMock(port: number) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }))
      }
      if (req.url!.endsWith('/embeddings')) {
        const input = JSON.parse(body || '{}').input || ['']
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: input.map((t: string, i: number) => ({ index: i, embedding: [1, 0] })) }))
      }
      const answer = body.includes('香蕉的保存方法') ? ANSWER_B : body.includes('苹果的成熟季节') ? ANSWER_A : '收到。'
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 12) } }] })}\n\n`)
        i += 12
      }, 100)
      res.on('close', () => clearInterval(timer))
    })
  })
  const { promise, resolve } = Promise.withResolvers<void>()
  server.listen(port, '127.0.0.1', () => resolve())
  return promise.then(() => server)
}

/** 页内 store 读数（vite dev 下 /src 直 import 页面活体模块——动态 import 是本断言的目的本身；
 *  真机壳 + 真实 sidecar 不变） */
const storeProbe = (page: Page) =>
  page.evaluate(async () => {
    const m = await import('/src/lib/store.ts')
    const s = m.getState()
    const handles: Record<string, { conv: number | null; streaming: boolean; last: number }> = {}
    for (const [k, v] of Object.entries(s.aiSessions)) {
      handles[k] = { conv: v.conversationId, streaming: v.streaming, last: v.messages.at(-1)?.content?.length ?? 0 }
    }
    return { root: s.root, aiActiveId: s.aiActiveId, handles, convs: s.aiConvs.map(c => c.id) }
  })
/** 点当前可见表面的按钮（坞隐藏挂载与 AI 标签同文案按钮并存，隐藏实例不接单） */
const clickVisible = (page: Page, text: string) =>
  page.evaluate(t => {
    const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button, section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === t && x.offsetParent !== null)
    b?.click()
    return !!b
  }, text)
const transcript = (page: Page) =>
  page.evaluate(() => {
    const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
    return root?.querySelector('[aria-label="会话流"]')?.textContent ?? ''
  })

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

/** 独立实例：隔离 NOVA_HOME/userdata + 两篇笔记的库；返回实例与库路径 */
async function boot(name: string): Promise<{ app: App; vault: string; home: string }> {
  const dir = `${RUN}/e2e-stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  fs.writeFileSync(`${vault}/pages/双链实践.md`, '# 双链实践\n\n双链与反链是本地知识库的基本连接。\n')
  writeHomeConfig(`${dir}/home`, vault)
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const app = await launchApp(await pickPort(9440), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  await until(app.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
  await dismissConsent(app.page)
  // openVault 的标签恢复在尾段 set：等 booted+root 落位再驱动表面（中途开的工具标签会被布局恢复洗掉）
  expect(await until(app.page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载完成').toBe('ok')
  return { app, vault, home: `${dir}/home` }
}

/** 打开 AI 标签（会话模式整屏，左栏列表在 [aria-label="会话列表"]） */
async function openAiTab(page: Page) {
  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 标签打开').toBe(true)
}
/** 打开坞（文档右侧面板） */
async function openDock(page: Page) {
  await page.keyboard.press('Control+j')
  expect(await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null && !!a.querySelector('textarea') })()`, 15000, 300), '坞打开').toBe(true)
}
const dockHistory = (page: Page) =>
  page.evaluate(() => {
    const aside = [...document.querySelectorAll('aside[aria-label="AI 坞"]')].find(a => a.offsetParent !== null)
    ;[...(aside?.querySelectorAll('button') ?? [])].find(b => (b.textContent ?? '').includes('历史对话') || (b.textContent ?? '').includes('▾'))?.click()
    return !!aside
  })
const menuRows = (page: Page) =>
  page.evaluate(() => {
    const menu = document.querySelector('[role="menu"][aria-label="历史对话"]')
    if (!menu) return null
    return [...menu.querySelectorAll('[role="menuitem"]')].map(b => ({
      title: b.textContent ?? '',
      // 状态图标在行容器（menuitem 的兄弟节点），不在按钮内
      running: !!b.parentElement?.querySelector('[aria-label="运行中"]'),
      unread: !!b.parentElement?.querySelector('[aria-label="未读"]'),
    }))
  })
const listRows = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector('aside[aria-label="会话列表"]')
    if (!list) return null
    return [...list.querySelectorAll('button[title]')].map(b => ({
      title: b.getAttribute('title') ?? '',
      running: !!b.querySelector('[aria-label="运行中"]'),
      unread: !!b.querySelector('[aria-label="未读"]'),
    }))
  })
/** 等流式结束（假模型答完 = 停止钮退场） */
const waitIdle = (page: Page) => until(page, `(() => { const b = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '停止'); return !b || b.offsetParent === null })()`, 30000, 300)

let vite: ReturnType<typeof spawn> | null = null
let ai: http.Server | null = null

test.beforeAll(async () => {
  ai = await startMock(AI_PORT)
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
    if (!up) await sleep(500)
  }
  if (!up) throw new Error('vite dev 未就绪（本仓前端）')
})

test.afterAll(async () => {
  await stopAll()
  vite?.kill()
  ai?.close()
})

test('BG-⑦ 报障路径回归：开机即开坞/发消息不再卡死（挂载面必有活跃会话）', async () => {
  const { app } = await boot('t7-bootrace')
  const { page } = app
  // 开机窗口内立刻开坞并发第一条消息（修复前：effect 先于 root 落位跑空，面板永停 sessionKey=-1，一切写入被静默丢弃）
  await page.keyboard.press('Control+j')
  await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 20000, 100)
  await typeInChat(page, Q_A)
  await chatSend(page)
  // 会话句柄在位（不变量）：面板可见 ⇒ aiActiveId 非空
  const st = await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.aiActiveId !== null && Object.keys(s.aiSessions).length > 0 })()`, 10000, 200)
  expect(st, '坞可见 ⇒ 活跃会话句柄在位').toBe(true)
  // 消息进界面且答完（修复前：ghost 回合——库里存了、界面全无）
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('索引原理')) ? true : null`, 10000, 200), '用户消息进 transcript').toBe(true)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 30000, 400), '回答流式呈现（不再无响应）').toBe(true)
  await waitIdle(page)
  await shot(page, '07-t7-bootrace-ok')
})

test('BG-①②⑤ 全局模式：A 后台续跑、＋新对话即见列表行、切回不串流', async () => {
  const { app } = await boot('t12-global')
  const { page } = app
  await openAiTab(page)
  await typeInChat(page, Q_A)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), 'A 流式开始').toBe(true)
  const aKey = Object.entries((await storeProbe(page)).handles).find(([, h]) => h.streaming)?.[0] ?? ''
  await shot(page, '01-t2-a-streaming')
  // ⑤ 列表行：未落库活动会话在列且标运行中（三点动画）
  const rowsA = await until(page, `(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); return l && l.textContent.includes('苹果的成熟季节') && l.querySelector('[aria-label="运行中"]') ? 'ok' : null })()`, 10000, 200)
  expect(rowsA, '未落库 A 行在列且标运行中').toBe('ok')
  // ＋新对话 → B 成为当前，A 不中断
  expect(await clickVisible(page, '＋ 新对话'), '＋新对话可点').toBe(true)
  await until(page, `(() => { const t = document.querySelector('[aria-label="会话流"]'); return t && t.offsetParent !== null && !t.textContent.includes('答A') })()`, 10000, 200)
  const st1 = await storeProbe(page)
  expect(st1.handles[aKey], 'A 句柄仍在（后台）').toBeTruthy()
  expect(st1.handles[aKey].streaming, 'A 仍在流式').toBe(true)
  await typeInChat(page, Q_B)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答B')) ? true : null`, 20000, 300), 'B 流式开始').toBe(true)
  await shot(page, '02-t2-b-active-a-background')
  // ① A 的输出在后台持续增长（间隔采样，截图带时间差）
  const a1 = (await storeProbe(page)).handles[aKey].last
  await sleep(2500)
  const a2 = (await storeProbe(page)).handles[aKey].last
  await shot(page, '03-t2-a-grew-in-background')
  expect(a2, 'A 后台续跑：输出持续增长').toBeGreaterThan(a1)
  // 两轮都收尾
  await waitIdle(page)
  await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return Object.values(s.aiSessions).every(h => !h.streaming) })()`, 30000, 400)
  // ② 切回 A：内容完整、无 B 串流
  expect(await until(page, `(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); return l && [...l.querySelectorAll('button[title]')].some(b => (b.getAttribute('title') ?? '').includes('苹果的成熟季节')) })()`, 15000, 300), 'A 已落库进列表').toBe(true)
  await page.evaluate(`(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); [...l.querySelectorAll('button[title]')].find(b => (b.getAttribute('title') ?? '').includes('苹果的成熟季节'))?.click() })()`)
  await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 15000, 300)
  const t = await transcript(page)
  expect(t).toContain('答A')
  expect(t.length, 'A 回答完整（收全 2200+ 字）').toBeGreaterThan(2200)
  expect(t).not.toContain('答B')
  await shot(page, '04-t2-back-to-a-full')
  // B 完好
  await page.evaluate(`(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); [...l.querySelectorAll('button[title]')].find(b => (b.getAttribute('title') ?? '').includes('香蕉的保存方法'))?.click() })()`)
  await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答B')) ? true : null`, 15000, 300)
  expect(await transcript(page)).not.toContain('答A')
})

test('BG-③④ 文档右侧面板：同隔离语义 + 完成未读绿点、点开即读（两模式通用）', async () => {
  const { app } = await boot('t34-dock')
  const { page } = app
  await openDock(page)
  await typeInChat(page, Q_A)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), '坞 A 流式开始').toBe(true)
  const aKey = Object.entries((await storeProbe(page)).handles).find(([, h]) => h.streaming)?.[0] ?? ''
  // 老对话跑着 → 完全新开对话框（同 2 的隔离语义）
  expect(await clickVisible(page, '＋ 新对话'), '＋新对话可点').toBe(true)
  await typeInChat(page, Q_B)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答B')) ? true : null`, 20000, 300), '坞 B 流式开始').toBe(true)
  // 老的继续执行（store 采样增长）
  const st1 = await storeProbe(page)
  const g1 = st1.handles[aKey].last
  await sleep(2000)
  const g2 = (await storeProbe(page)).handles[aKey].last
  expect(g2, '坞里的老对话后台续跑').toBeGreaterThan(g1)
  await waitIdle(page)
  await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return Object.values(s.aiSessions).every(h => !h.streaming) })()`, 30000, 400)
  // ④ A 完成（在 B 上收的尾）→ 坞历史下拉绿点
  await dockHistory(page)
  const rows1 = await until(page, `(() => { const m = document.querySelector('[role="menu"][aria-label="历史对话"]'); return m && m.textContent.includes('苹果的成熟季节') ? 'ok' : null })()`, 8000, 300)
  expect(rows1, '历史下拉在列').toBe('ok')
  const drows = await menuRows(page)
  const aRow = drows?.find(r => r.title.includes('苹果的成熟季节'))
  expect(aRow?.unread, 'A 完成未读 = 绿点').toBe(true)
  expect(aRow?.running, '已完成不再标运行中').toBe(false)
  await shot(page, '05-t4-dock-unread-dot')
  // 点开 A = 已读，绿点消失
  await page.evaluate(`(() => { const m = document.querySelector('[role="menu"][aria-label="历史对话"]'); [...m.querySelectorAll('[role="menuitem"]')].find(b => (b.textContent ?? '').includes('苹果的成熟季节'))?.click() })()`)
  await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 15000, 300)
  await dockHistory(page)
  await until(page, `(() => document.querySelector('[role="menu"][aria-label="历史对话"]')) ? 'open' : null`, 8000, 300)
  const aRow2 = (await menuRows(page))?.find(r => r.title.includes('苹果的成熟季节'))
  expect(aRow2?.unread, '点开后绿点熄灭（已读）').toBe(false)
  await page.keyboard.press('Escape')
  // 两模式通用：AI 标签左栏同一状态
  await openAiTab(page)
  const lrows = await until(page, `(() => { const l = document.querySelector('aside[aria-label="会话列表"]'); return l && l.textContent.includes('苹果的成熟季节') ? 'ok' : null })()`, 10000, 300)
  expect(lrows, 'AI 标签列表同步').toBe('ok')
  await shot(page, '06-t4-ai-tab-list')
})

test('BG-⑥ 重启持久：未读绿点与已读标记随设置落盘', async () => {
  const first = await boot('t6-restart-a')
  const { app, home } = first
  const { page } = app
  await openAiTab(page)
  await typeInChat(page, Q_A)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), 'A 流式开始').toBe(true)
  await clickVisible(page, '＋ 新对话') // 切走：A 在后台完成 = 完成未读
  await typeInChat(page, Q_B)
  await chatSend(page)
  await waitIdle(page)
  await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return Object.values(s.aiSessions).every(h => !h.streaming) && s.aiConvs.length > 1 })()`, 30000, 400)
  const dotBefore = await until(page, `(() => document.querySelector('aside[aria-label="会话列表"] [aria-label="未读"]') ? 'dot' : null)()`, 10000, 300)
  expect(dotBefore, '重启前：A 绿点在列').toBe('dot')

  // 杀进程重启（同 home/userdata，新 CDP 端口）；boot() 换目录名 = 新库，所以这里直接 launchApp 同 home
  killPid(app.child.pid)
  await sleep(3000)
  await stopAll()
  const app2 = await launchApp(await pickPort(9440), home, `${RUN}/e2e-stage/t6-restart-a/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  await until(app2.page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
  await dismissConsent(app2.page)
  // 已读标记持久化取证
  // 已读标记持久化取证：settings.json（sidecar 已带 ai_read_at 字段，整对象回写不再剥键）
  const settings = JSON.parse(fs.readFileSync(`${home}/settings.json`, 'utf8')) as { ai_read_at?: Record<string, number> }
  expect(Object.keys(settings.ai_read_at ?? {}).length, '已读标记随设置落盘（重启可恢复）').toBeGreaterThan(0)
  await openAiTab(app2.page)
  const dotAfter = await until(app2.page, `(() => document.querySelector('aside[aria-label="会话列表"] [aria-label="未读"]') ? 'dot' : null)()`, 15000, 300)
  expect(dotAfter, '重启后：未读绿点还在（状态持久）').toBe('dot')
  await shot(app2.page, '08-t6-restart-dot-persist')
  // 点开 → 熄灭（行渲染与清单刷新异步，重试点击直到 transcript 真的呈现 A）
  await until(app2.page, `(() => {
    const l = document.querySelector('aside[aria-label="会话列表"]')
    const row = [...(l?.querySelectorAll('button[title]') ?? [])].find(b => (b.getAttribute('title') ?? '').includes('苹果的成熟季节'))
    row?.click()
    const t = [...document.querySelectorAll('aside[aria-label="AI 坞"] [aria-label="会话流"], section[aria-label="会话"] [aria-label="会话流"]')].find(x => x.offsetParent !== null)
    return t?.textContent?.includes('答A') ? 'open' : null
  })()`, 20000, 500)
  expect(await until(app2.page, `(() => !document.querySelector('aside[aria-label="会话列表"] [aria-label="未读"]')) ? 'clean' : null`, 20000, 300), '重启后点开同样即读').toBe('clean')
})

test('BG-⑧a 停止钮与不堆叠（会话生命周期回归小集）', async () => {
  const { app } = await boot('t8-regression')
  const { page } = app
  await openAiTab(page)
  await typeInChat(page, Q_A)
  await chatSend(page)
  expect(await until(page, `(() => [...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null)) ? true : null`, 15000, 200), '流式中停止钮在位').toBe(true)
  expect(await clickVisible(page, '停止'), '停止可点').toBe(true)
  // 停止钮退场（满载下 abort 传播有延迟：退场即重试点击，30s 窗口）
  expect(await until(page, `(() => ![...document.querySelectorAll('button')].some(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null)) ? true : null`, 30000, 300), '停止后按钮退场').toBe(true)
  const st = await storeProbe(page)
  expect(Object.values(st.handles).every(h => !h.streaming), '停止后全部句柄停流').toBe(true)
  // 连续两次新对话 = 呈现同一个干净空句柄（不堆叠，T-145 语义保持；dev StrictMode 可能多一个死空白句柄，按活跃指针断言）
  expect(await clickVisible(page, '＋ 新对话'), '＋新对话可点').toBe(true)
  const active1 = (await storeProbe(page)).aiActiveId
  expect(await clickVisible(page, '＋ 新对话'), '＋新对话可点').toBe(true)
  const st2 = await storeProbe(page)
  expect(st2.aiActiveId, '连续两次新对话仍是同一空会话（不堆叠）').toBe(active1)
  expect(Object.values(st2.handles)[Object.keys(st2.handles).findIndex(k => Number(k) === st2.aiActiveId)], '当前呈现的是空会话').toEqual({ conv: null, streaming: false, last: 0 })
})
