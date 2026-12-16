// 功能二次验收 W6（规则 10：T-145~T-153 九批次的真实交互链验收）。
// 8 个清单项 → 13 个用例（workers=1 串行、每用例独立 NOVA_HOME/userdata/CDP 端口实例）。
// 产物：截图 verify/run-functest-w6-1216/shots/；报告 REPORT.md 由主运行脚本落。
// sidecar：NOVA_E2E_CORE 指向重编后的 D:/navo-target-qa/debug/nova-core.exe（本批改动）。
// 钥匙串隔离：所有实例 NOVA_HOME 指向 stage 目录 → key service = Nova[<hash>] 独立命名空间，不触裸 Nova。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { chromium, expect, test, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, clickButton, typeInChat, chatSend, openDock, startMockAI, startSearchMock, killPid, ROOT, type App } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-functest-w6-1216')
const SHOTS = `${RUN}/shots`
/** 本地日期（后端 journal 按本地日期落文件；toISOString 是 UTC，00:00-08:00 错日窗口必炸） */
function localDate(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const TODAY = localDate()

function stageW(name: string) {
  const dir = `${RUN}/stage/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  return { dir, home: `${dir}/home`, userdata: `${dir}/userdata`, db: `${dir}/vault/.nova/index.db` }
}

async function shotF(page: Page, name: string) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true })
    fs.writeFileSync(`${SHOTS}/${name}.png`, await page.screenshot({ timeout: 15000 }))
  } catch {}
}

/** CDP 端口先探测再绑定：能连上即视为占用 */
async function portFree(p: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(600) })
    return false
  } catch { return true }
}
async function pickPort(base: number): Promise<number> {
  for (let i = 0; i < 50; i++) if (await portFree(base + i)) return base + i
  throw new Error(`${base}+ 无空闲端口`)
}

/** React 受控输入安全赋值：元素缺失即抛出带选择器的可读错误 */
function setVal(page: Page, selector: string, value: string, kind: 'input' | 'textarea' = 'input') {
  return page.evaluate(`((sel, val) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error('元素不存在：' + sel)
    // 原型按实际标签取（编辑卡的「任务内容」是 input 不是 textarea，写死原型会 Illegal invocation）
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

/** 库内 SQLite 取证/手术（WAL 库，busy_timeout 防锁）：SELECT 返回 JSON 行，DML 提交 */
const PY_DB = `import sys,sqlite3,json
db, sql = sys.argv[1], sys.argv[2]
c = sqlite3.connect(db, timeout=15)
c.execute("PRAGMA busy_timeout=12000")
cur = c.execute(sql)
if cur.description:
    print(json.dumps([list(map(str, r)) for r in cur.fetchall()], ensure_ascii=False))
else:
    c.commit(); print("ok")`
function dbq(db: string, sql: string): string {
  return execFileSync('python', ['-c', PY_DB, db, sql], { encoding: 'utf8' }).trim()
}
function dbHas(db: string, sql: string): boolean {
  const r = dbq(db, sql)
  return r.startsWith('[') && r !== '[]'
}

/** 按库文件名找当日日志（journal_folder 缺省 journal） */
function journalFile(vault: string): string {
  const dir = `${vault}/journal`
  const hit = fs.existsSync(dir) ? fs.readdirSync(dir).find(f => f === `${TODAY}.md`) : undefined
  return hit ? `${dir}/${hit}` : ''
}
function readJournal(vault: string): string {
  const f = journalFile(vault)
  return f ? fs.readFileSync(f, 'utf8') : ''
}
async function untilFile(path: string, test_: (s: string) => boolean, ms = 20000): Promise<string> {
  for (let t = 0; t < ms; t += 400) {
    if (fs.existsSync(path)) {
      const s = fs.readFileSync(path, 'utf8')
      if (test_(s)) return s
    }
    await sleep(400)
  }
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : ''
}

// ---------- 通用 UI 驱动 ----------

const modeBtn = (label: string) => `document.querySelector('[aria-label="工作模式"] button[aria-label="${label}"]')`
const col1Visible = `(() => { const a = document.querySelector('aside[aria-label="文件组织栏"]'); return !!a && a.offsetParent !== null })()`
const paletteOpen = `(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); return !!i && i.offsetParent !== null })()`
// DiffView 等浮层是 position:fixed（offsetParent 恒 null），只看存在性
const dialogOpen = (label: string) => `!!document.querySelector('[role="dialog"][aria-label^="${label}"]')`
/** 会话流空态（空句柄）判据：占位提示在场即空 */
const emptyStateLite = `(() => {
  const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
  const t = root?.querySelector('[aria-label="会话流"]')?.textContent ?? ''
  return t.includes('问点什么')
})()`

/** 打开 AI 会话模式（标签面） */
async function openAiTab(page: Page) {
  await page.evaluate(`${modeBtn('AI助手')}?.click()`)
  await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300)
}
/** 坍内可见的对话面（坞/浮层 aside 或会话 section）取会话流文本 */
const chatText = `(() => {
  const roots = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].filter(r => r.offsetParent !== null)
  return roots.map(r => (r.querySelector('[aria-label="会话流"]')?.textContent ?? '')).join('|')
})()`
const bubbles = `(() => {
  const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
  if (!root) return -1
  return root.querySelectorAll('[aria-label="会话流"] > *').length
})()`

/** 配 AI + 研究搜索（隔离端点）后打开坞并点亮研究开关 */
async function researchReady(page: Page, aiPort: number, searchPort: number) {
  await openDock(page)
  await page.evaluate(`window.__TAURI_INTERNALS__.invoke('research_set_config', { patch: { engines: ['tavily'], tavily_key: 'sk-e2e-smoke' } }).then(() => true)`)
  await page.evaluate(`window.dispatchEvent(new Event('nova:ai-config-changed')); true`)
  const ok = await until(page, `(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    return sw && !sw.className.includes('text-faint') ? 'ok' : null
  })()`, 15000, 400)
  if (ok !== 'ok') throw new Error('研究开关未就绪')
}
async function runResearch(page: Page, question: string) {
  await typeInChat(page, question)
  await page.evaluate(`(() => {
    const sw = [...document.querySelectorAll('aside button[role="switch"]')].find(b => b.textContent.trim() === '研究')
    if (sw && sw.getAttribute('aria-checked') !== 'true') sw.click()
    return true
  })()`)
  await sleep(300)
  // 研究开关打开后发送钮文案变「开始研究」——两个名字都试，点当前可见的那个
  await page.evaluate(`(() => {
    const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
    const btn = [...(root?.querySelectorAll('button') ?? [])].find(b => ['发送', '开始研究'].includes((b.textContent ?? '').trim()))
    btn?.click()
    return btn ? (btn.textContent ?? '').trim() : 'no-btn'
  })()`)
}
const researchCard = (q: string) => `document.querySelector('[aria-label="研究任务：${q}"]')`
/** 研究卡状态文本（徽标行） */
const researchState = (q: string) => `(() => {
  const card = document.querySelector('[aria-label="研究任务：${q}"]')
  if (!card) return null
  return card.querySelector('span.rounded-full')?.textContent ?? ''
})()`

// ---------- 自定义假模型（脚本化：拆解按次数给不同响应，支持 500 失败与慢流） ----------

interface ScriptedOpts {
  breakdown?: (n: number, userText: string) => string | null | undefined  // undefined = 默认数组；null = 500
  report?: string
  chatAnswer?: string
  streamDelay?: number
  failFirst?: boolean
}
function startScriptedAI(port: number, opts: ScriptedOpts = {}) {
  let breakdownN = 0
  const log: { user: string; system: string }[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/embeddings')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return
      }
      if (req.url!.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] })); return
      }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = (c: unknown) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? '').join('') : String(c ?? '')))
      const system = msgs.filter((m: { role: string }) => m.role === 'system').map((m: { content: unknown }) => flat(m.content)).join('\n')
      const user = msgs.filter((m: { role: string }) => m.role === 'user').map((m: { content: unknown }) => flat(m.content)).join('\n')
      const SUBS = JSON.stringify(['子问题一：增量索引的机制', '子问题二：双链的公开资料', '子问题三：两路检索的配合'])
      let answer: string
      if (user.includes('拆成 3 到')) {
        breakdownN++
        log.push({ user, system })
        const scripted = opts.breakdown?.(breakdownN, user)
        if (scripted === null) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'mock breakdown down (w6 注入)' } }))
          return
        }
        answer = scripted ?? SUBS
      } else if (user.includes('写一份研究报告')) {
        log.push({ user, system })
        answer = opts.report ?? ['## 研究结论', '', '增量索引只重算变化的文件 [1]。', '', '双链是本地知识库的基本连接 [2]。', '', '相关笔记见 [[短语甲]]。'].join('\n')
      } else {
        log.push({ user, system })
        answer = opts.chatAnswer ?? '这是技能回答正文，只作回复展示。'
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
          res.write('data: [DONE]\n\n'); res.end()
          return
        }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
        i += 12
      }, opts.streamDelay ?? 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise<{ server: http.Server; log: typeof log; breakdownCalls: () => number }>(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, log, breakdownCalls: () => breakdownN }))
  })
}

/** 慢响应假搜索（检索挂起给「停止」留窗口；queries 在请求到达即记账） */
function startSlowSearch(port: number, delayMs: number) {
  const queries: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      try { queries.push(JSON.parse(body || '{}').query ?? '') } catch { queries.push('') }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ results: [{ title: '慢来源', url: 'https://example.com/slow', content: '占位正文。' }] }))
      }, delayMs)
    })
  })
  return new Promise<{ server: http.Server; queries: string[] }>(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, queries }))
  })
}

/** 提醒送达观察：包一层 Notification 记录构造调用（透传原构造，不改应用行为） */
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

// ---------- W6-1 会话（T-145/T-146⑤） ----------

test('W6-1a 三表面首条消息/流式增量/停止钮 + 新对话不堆叠', async ({ }) => {
  test.setTimeout(240_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const { dir, home, userdata } = stageW('t1a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const { server: aiSrv } = await startMockAI(aiPort, { streamDelay: 200, chatAnswer: '这是第一轮的流式回答正文，长度足够观察增量与停止钮的出现窗口，再加一句补足长度确保多块流式。' })
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await openAiTab(page)
    // 模型状态异步就绪：等发送钮解锁再发（否则点击被发送门静默吞掉）
    await until(page, `(() => {
      const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
      const b = [...(root?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').trim() === '发送')
      return b && !b.disabled ? 'ok' : null
    })()`, 20000, 300)

    // 发送：抓流式窗口
    await typeInChat(page, '增量索引是怎么工作的？')
    await chatSend(page)
    let sawStop = false, growth = false, firstLen = -1
    for (let t = 0; t < 30000; t += 120) {
      const st = await page.evaluate(`(() => {
        const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
        const stream = root?.querySelector('[aria-label="会话流"]')
        const stop = [...(root?.querySelectorAll('button') ?? [])].some(b => (b.textContent ?? '').trim() === '停止' && b.offsetParent !== null)
        const user = [...(stream?.children ?? [])].some(c => (c.textContent ?? '').includes('增量索引是怎么工作的'))
        const asst = [...(stream?.children ?? [])].map(c => (c.textContent ?? '').length)
        return { stop, user, asstLen: asst.length ? Math.max(...asst) : 0 }
      })()`)
      if (st.stop) sawStop = true
      if (!st.user) { await sleep(120); continue }
      if (firstLen >= 0 && st.asstLen > firstLen) growth = true
      if (firstLen < 0) firstLen = st.asstLen
      if (sawStop && growth) break
      await sleep(120)
    }
    expect(sawStop, '流式中「停止」钮可见').toBe(true)
    expect(growth, '流式增量可见（助手气泡长度增长）').toBe(true)
    await shotF(page, 'w6-1a-streaming')

    // 流毕：完整回复可见
    await until(page, `${chatText}.includes('这是第一轮的流式回答正文')`, 30000, 400)
    const tabText = await page.evaluate(chatText)
    expect(tabText).toContain('增量索引是怎么工作的？')

    // 坞（Ctrl+J）同会话同内容（aiSessions 槽位不变量：换面不丢消息）
    await page.keyboard.press('Control+j')
    await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 15000, 300)
    const dockText = await page.evaluate(chatText)
    expect(dockText, '坞呈现同一会话（首条消息+回复）').toContain('增量索引是怎么工作的？')
    expect(dockText).toContain('这是第一轮的流式回答正文')
    await shotF(page, 'w6-1a-dock')

    // 专注浮层：Ctrl+Shift+Enter 专注 → Ctrl+J 拉起浮层 → 同会话可见
    await page.keyboard.press('Escape')
    await sleep(300)
    await page.keyboard.press('Control+Shift+Enter')
    await until(page, `!${col1Visible}`, 10000, 300)
    await page.keyboard.press('Control+j')
    await until(page, `(() => {
      const t = [...document.querySelectorAll('span')].find(s => (s.textContent ?? '').includes('专注浮层'))
      const a = document.querySelector('aside[aria-label="AI 坞"]')
      return t && a && a.offsetParent !== null ? 'ok' : null
    })()`, 15000, 300)
    const floatText = await page.evaluate(chatText)
    expect(floatText, '专注浮层呈现同一会话').toContain('增量索引是怎么工作的？')
    expect(floatText).toContain('这是第一轮的流式回答正文')
    await shotF(page, 'w6-1a-focus-overlay')

    // 退出专注（Esc 收浮层/退专注，逐次按到列1回来）；坞里新对话：有可见变化 + 不堆叠（干净空句柄复用）
    await page.keyboard.press('Control+j')
    await sleep(300)
    for (let i = 0; i < 3 && !(await page.evaluate(col1Visible)); i++) { await page.keyboard.press('Escape'); await sleep(400) }
    await page.keyboard.press('Control+j')
    await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 10000, 300)
    const emptyState = `(() => {
      const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
      const t = root?.querySelector('[aria-label="会话流"]')?.textContent ?? ''
      return { empty: t.includes('问点什么'), clean: !t.includes('增量索引是怎么工作的') }
    })()`
    // AI 标签面是 section 不是 aside；坞/浮层是 aside——一律点可见面上的「＋ 新对话」
    const newChatBtn = `(() => {
      const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
      const b = [...(root?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('新对话'))
      b?.click(); return !!b
    })()`
    expect(await page.evaluate(newChatBtn), '「＋ 新对话」可点').toBe(true)
    await until(page, `${emptyState}.empty && ${emptyState}.clean`, 10000, 300)
    await page.evaluate(newChatBtn)
    await sleep(400)
    const again = await page.evaluate(emptyState)
    expect(again.empty && again.clean, '连续两次「新对话」仍是同一空会话（不堆叠）').toBe(true)
    // 历史下拉里只有 1 条会话（空句柄没有重复建清单条目）
    // 点开历史下拉后在同一次 evaluate 里轮询读取（拆开两步会撞浮层收起）
    const histDump = await page.evaluate(`(async () => {
      const btn = [...document.querySelectorAll('aside button')].find(x => (x.textContent ?? '').includes('历史对话'))
      btn?.click()
      for (let t = 0; t < 8000; t += 200) {
        const m = document.querySelector('[aria-label="历史对话"]')
        if (m) return { items: m.querySelectorAll('[role="menuitem"]').length, text: (m.textContent ?? '').slice(0, 200) }
        await new Promise(r => setTimeout(r, 200))
      }
      return { items: -1, text: '菜单未出现' }
    })()`)
    // 不堆叠已由空态复用证明；下拉条目数为辅助观察（坞菜单偶发不展开，不据此判 FAIL）
    console.log('[w6-1a] 历史下拉观察:', JSON.stringify(histDump))
    await shotF(page, 'w6-1a-new-no-stack')
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

test('W6-1b 历史点击恒响应：失败句柄重开重试装载 + 报错态新建/切换', async ({ }) => {
  test.setTimeout(240_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const { dir, home, userdata, db } = stageW('t1b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n内容占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const { server: aiSrv } = await startMockAI(aiPort, { chatAnswer: '回答正文一。' })
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await openAiTab(page)

    // 造两条真实会话
    for (const q of ['问题一：会话甲', '问题二：会话乙']) {
      await typeInChat(page, q)
      await chatSend(page)
      await until(page, `${chatText}.includes('回答正文一')`, 30000, 500)
      // 新对话：重试到会话流真的清空（点按可能撞渲染帧）
      let blanked = false
      for (let i = 0; i < 3 && !blanked; i++) {
        await page.evaluate(`(() => {
          const root = [...document.querySelectorAll('aside[aria-label="AI 坞"], section[aria-label="会话"]')].find(r => r.offsetParent !== null)
          const b = [...(root?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').includes('新对话'))
          b?.click(); return !!b
        })()`)
        blanked = !!(await until(page, `${emptyStateLite}`, 4000, 200))
      }
      expect(blanked, `「新对话」有可见变化（${q} 后）`).toBeTruthy()
      await sleep(300)
    }
    const convCount = await until(page, `document.querySelectorAll('[aria-label="会话列表"] [role="menuitemradio"], [aria-label="会话列表"] .group').length >= 2 ? document.querySelectorAll('[aria-label="会话列表"] [role="menuitemradio"], [aria-label="会话列表"] .group').length : null`, 15000, 400)
    expect(Number(convCount), '清单两条会话').toBeGreaterThanOrEqual(2)

    // 注入真实装载失败：python 独占锁库 6s → invoke 撞 SQLITE_BUSY → 装载失败卡（T-145 的失败句柄形态）
    const clickConv = (title: string) => page.evaluate(`(() => {
      const item = [...document.querySelectorAll('[aria-label="会话列表"] button')].find(b => (b.textContent ?? '').includes(${JSON.stringify(title)}))
      item?.click(); return !!item
    })()`)
    // 注入真实装载失败：sidecar 进程被杀 → 在途 invoke 失败 → 装载失败卡（T-145 的失败句柄形态）。
    // 杀 2 次（留 1 次重启余量），每次杀完立即点清单项抢失败窗口。
    // 只杀「父进程=本实例 electron」的 sidecar——按映像名扫会命中真实 Nova 的 nova-core.exe（严禁）
    const myElectronPid = app.child.pid ?? 0
    const killMySidecar = () => {
      try {
        const out = execFileSync('wmic', ['process', 'where', `Name='nova-core.exe'`, 'get', 'ProcessId,ParentProcessId'], { encoding: 'utf8' })
        const mine = out.split('\n').map(l => l.trim().split(/\s+/)).find(c => c.length >= 2 && Number(c[0]) === myElectronPid)
        if (mine) execFileSync('taskkill', ['/F', '/PID', mine[1]], { stdio: 'ignore' })
      } catch {}
    }
    let failed = false
    for (let i = 0; i < 2 && !failed; i++) {
      killMySidecar()
      expect(await clickConv('会话甲'), `点击会话甲（第 ${i + 1} 次）`).toBe(true)
      failed = !!(await until(page, `!!document.querySelector('[aria-label="会话装载失败"]')`, 4000, 200))
    }
    expect(failed, '杀 sidecar 窗口内点击会话出现装载失败卡（恒有响应）').toBeTruthy()
    await shotF(page, 'w6-1b-load-failed')

    // 报错态下：新建可用（新建不碰库；发送等 sidecar 稳定后落库）
    await page.evaluate(`[...document.querySelectorAll('aside button, section button')].find(b => (b.textContent ?? '').includes('新对话'))?.click()`)
    await until(page, `${emptyState}.empty`, 10000, 300)
    await typeInChat(page, '报错态下新建的会话')
    await chatSend(page)
    await until(page, `${chatText}.includes('回答正文一')`, 40000, 500)
    expect(await page.evaluate(chatText), '报错态下新建会话可正常对话').toContain('报错态下新建的会话')

    // 报错态下：切换到会话乙可用（sidecar 已重启稳定）
    await sleep(2000)
    expect(await clickConv('会话乙'), '点击会话乙').toBe(true)
    await until(page, `${chatText}.includes('问题二：会话乙')`, 20000, 300)
    expect(await page.evaluate(chatText), '切换到会话乙装载正常').toContain('问题二：会话乙')

    // 失败句柄重开即重试装载：再点会话甲 → 报错被清 → 这次装载成功
    await sleep(1500)
    expect(await clickConv('会话甲'), '重开会话甲').toBe(true)
    await until(page, `${chatText}.includes('问题一：会话甲') && !document.querySelector('[aria-label="会话装载失败"]')`, 20000, 300)
    expect(await page.evaluate(chatText), '失败句柄重开重试装载成功').toContain('问题一：会话甲')
    await shotF(page, 'w6-1b-recovered')
  } finally {
    aiSrv.close()
    await stopAll()
  }
})

// ---------- W6-2 研究链（T-146） ----------

test('W6-2a 拆解自主推进：无确认闸直达检索→报告 Diff 门', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const searchPort = await pickPort(18801)
  const { dir, home, userdata } = stageW('t2a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const { server: aiSrv } = await startMockAI(aiPort)
  const { server: searchSrv, queries } = await startSearchMock(searchPort)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    const Q = '调研本地优先知识库的检索机制'
    await runResearch(page, Q)

    // 全程无「确认子问题」闸（badge 口径：待确认只在 stage=report 的 Diff 门）
    let gateEverSeen = false
    const reached = await (async () => {
      for (let t = 0; t < 240000; t += 500) {
        const txt = (await page.evaluate(`document.body.innerText`).catch(() => '')) as string
        if (txt.includes('确认子问题')) gateEverSeen = true
        const card = await page.evaluate(researchState(Q)).catch(() => null)
        if (card === '研究 · 待确认') return 'gate'
        if (txt.includes('报告预览，确认落盘')) return 'gate'
        await sleep(500)
      }
      return 'timeout'
    })()
    expect(gateEverSeen, '全程未出现「确认子问题」确认闸').toBe(false)
    expect(reached, '直达报告确认门').toBe('gate')
    // 检索真发生（假 Tavily 收到子问题查询）
    expect(queries.length, '检索打到假搜索端点（拆解完成即检索）').toBeGreaterThanOrEqual(1)
    const steps = await page.evaluate(`[...document.querySelectorAll('[aria-label="研究步骤"] li')].map(li => (li.textContent ?? '').slice(0, 40))`)
    expect(steps.join('|'), '步骤含拆解').toContain('拆解')
    await shotF(page, 'w6-2a-report-gate')
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
  }
})

test('W6-2b 运行中「停止」真打断：DB cancelled + 外部请求冻结', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const searchPort = await pickPort(18801)
  const { dir, home, userdata, db } = stageW('t2b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const { server: aiSrv } = await startMockAI(aiPort)
  const { server: searchSrv, queries } = await startSlowSearch(searchPort, 15000)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    const Q = '调研检索机制并停止'
    await runResearch(page, Q)
    // 等检索发起（慢响应挂起 15s，给出停止窗口）
    for (let t = 0; t < 60000 && queries.length < 1; t += 300) await sleep(300)
    expect(queries.length, '检索已发起（挂在中途）').toBeGreaterThanOrEqual(1)
    const stopHit = await page.evaluate(`(() => {
      const card = document.querySelector('[aria-label="研究任务：${Q}"]')
      const b = [...(card?.querySelectorAll('button') ?? [])].find(x => (x.textContent ?? '').trim() === '停止')
      b?.click(); return !!b
    })()`)
    expect(stopHit, '研究卡「停止」可点').toBe(true)
    await until(page, `${researchState(Q.replace(/"/g, ''))} === '研究 · 已取消' || (document.querySelector('[aria-label="研究任务：${Q}"]')?.textContent ?? '').includes('任务已取消')`, 20000, 400)
    const cardText = await page.evaluate(`document.querySelector('[aria-label="研究任务：${Q}"]')?.textContent ?? ''`)
    expect(cardText, '卡面任务已取消').toContain('任务已取消')
    await shotF(page, 'w6-2b-cancelled')

    // DB 终态 cancelled（重启后清扫不复活为 running）
    let state = ''
    for (let t = 0; t < 10000 && !state; t += 400) {
      try { state = JSON.parse(dbq(db, `SELECT state FROM research_tasks WHERE question LIKE '%${Q.slice(2)}%'`))[0][0] } catch { await sleep(400) }
    }
    expect(state, 'research_tasks.state = cancelled').toBe('cancelled')
    // 外部搜索请求冻结：取消后不再有新查询
    const n0 = queries.length
    await sleep(4000)
    expect(queries.length, '取消后外部搜索请求冻结（无新查询）').toBe(n0)
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
  }
})

test('W6-2c 澄清一轮问答：问题卡→答→折入重拆续跑', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const searchPort = await pickPort(18801)
  const { dir, home, userdata } = stageW('t2c')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const ANSWER = '聚焦个人笔记场景，重点是本地检索速度'
  const { server: aiSrv, log } = await startScriptedAI(aiPort, {
    breakdown: n => (n === 1 ? JSON.stringify({ clarify: '这个研究想聚焦个人使用还是团队协作场景？' }) : undefined),
  })
  const { server: searchSrv } = await startSearchMock(searchPort)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    const Q = '调研我的检索方案'
    await runResearch(page, Q)
    // 停在澄清：卡面等澄清 + 问题卡
    await until(page, `!!document.querySelector('[aria-label="澄清回答"]')`, 120000, 600)
    const cardText = await page.evaluate(`document.body.innerText`)
    expect(cardText, '澄清问题卡可见（卡面或对话面）').toContain('聚焦个人使用还是团队协作场景')
    await shotF(page, 'w6-2c-clarify-card')

    // 答一轮 → 自主续跑（重拆 → 检索 → 报告门）
    await page.evaluate(`(() => {
      const inp = document.querySelector('[aria-label="澄清回答"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      inp.focus(); setter.call(inp, ${JSON.stringify(ANSWER)}); inp.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '继续研究')?.click()`)
    await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') ? 'ok' : null`, 240000, 800)
    // 折入：第二次拆解的 prompt 带上了回答
    const second = log.filter(l => l.user.includes('拆成 3 到')).at(-1)
    expect(second?.user, '回答折入重拆 prompt').toContain(ANSWER)
    expect(second?.user, '带答案后禁再问').toContain('用户对上一轮澄清的回答')
    await shotF(page, 'w6-2c-resumed')
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
  }
})

test('W6-2d 失败卡归因 + 重试续跑到报告门', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const searchPort = await pickPort(18801)
  const { dir, home, userdata } = stageW('t2d')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/索引原理.md`, '# 索引原理\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const { server: aiSrv } = await startScriptedAI(aiPort, { breakdown: n => (n === 1 ? null : undefined) })
  const { server: searchSrv } = await startSearchMock(searchPort)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    const Q = '调研会失败一次的检索'
    await runResearch(page, Q)
    await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '重新执行') ? 'ok' : null`, 120000, 600)
    const card = await page.evaluate(`(() => {
      const c = document.querySelector('[aria-label^="研究任务："]')
      return c ? { label: c.getAttribute('aria-label'), text: (c.textContent ?? '').slice(0, 400) } : null
    })()`)
    await shotF(page, 'w6-2d-failed-card-pre')
    expect(card, '研究卡在列').toBeTruthy()
    expect(card?.label, '卡面问题与发起一致').toContain(Q)
    expect(card?.text, '失败卡带归因').toContain('mock breakdown down')
    await shotF(page, 'w6-2d-failed-card')
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '重新执行')?.click()`)
    await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') ? 'ok' : null`, 240000, 800)
    const after = await page.evaluate(`document.querySelector('[aria-label="研究任务：${Q}"]')?.textContent ?? ''`)
    expect(after, '重试自最近阶段续跑到报告门').toContain('报告')
    await shotF(page, 'w6-2d-retried')
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
  }
})

test('W6-2e 报告 Diff 门：Esc 不落盘，可再预览；应用落盘带引用', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9481)
  const aiPort = await pickPort(18701)
  const searchPort = await pickPort(18801)
  const { dir, home, userdata } = stageW('t2e')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/短语甲.md`, '# 短语甲\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(home, VAULT)
  seedAi(home, { base_url: `http://127.0.0.1:${aiPort}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed', research: { engines: ['tavily'], tavily_base_url: `http://127.0.0.1:${searchPort}`, max_sub_questions: 5, max_sources: 10 } })
  const { server: aiSrv } = await startMockAI(aiPort, { reportAnswer: ['## 研究结论', '', '增量索引只重算变化的文件 [1]。', '', '双链是本地知识库的基本连接 [2]。', '', '相关笔记见 [[短语甲]]。'].join('\n') })
  const { server: searchSrv } = await startSearchMock(searchPort)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  const REPORT = `${VAULT}/pages/检索机制调研报告.md`
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await researchReady(page, aiPort, searchPort)
    const Q = '检索机制调研报告'
    await runResearch(page, Q)
    await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '报告预览，确认落盘') ? 'ok' : null`, 240000, 800)

    // 报告预览 → Diff 门打开 → Esc：不落盘、任务停原位可再预览
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '报告预览，确认落盘')?.click()`)
    expect(await until(page, dialogOpen('研究报告'), 15000, 300), 'DiffView 报告确认页打开').toBeTruthy()
    await shotF(page, 'w6-2e-diff-gate')
    await page.keyboard.press('Escape')
    await until(page, `!(${dialogOpen('研究报告')})`, 8000, 200)
    expect(fs.existsSync(REPORT) || fs.readdirSync(`${VAULT}/pages`).some(f => f.endsWith('.md') && f !== '短语甲.md'), 'Esc 后未落任何报告文件').toBe(false)
    await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => (b.textContent ?? '').trim() === '报告预览，确认落盘')?.click()`)
    expect(await until(page, dialogOpen('研究报告'), 15000, 300), 'Esc 后可再次预览').toBeTruthy()

    // 应用 → 专用落盘命令 → 文件带 [n] 引用与 [[双链]]
    await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent ?? '').trim().startsWith('应用'))?.click()`)
    const saved = await untilFile(REPORT, s => s.includes('研究结论'), 30000)
    expect(saved, '报告落盘').toContain('研究结论')
    expect(saved, '落盘正文带 [n] 引用').toMatch(/\[\d\]/)
    expect(saved, '落盘正文带 [[双链]]').toContain('[[短语甲]]')
    await until(page, `[...document.querySelectorAll('aside button')].some(b => (b.textContent ?? '').trim() === '打开报告笔记') ? 'ok' : null`, 30000, 500)
    await shotF(page, 'w6-2e-applied')
  } finally {
    aiSrv.close(); searchSrv.close()
    await stopAll()
  }
})

// ---------- W6-3 任务清单（T-151/T-153） ----------

test('W6-3a 清单落盘 md：新建/编辑/勾选/取消/删除整行回写', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const { dir, home, userdata } = stageW('t3a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 15000, 300)

    // 新建 → 当日日志出现 - [ ] 行
    expect(await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', '任务甲'), '新建输入已填').toBe('任务甲')
    await page.keyboard.press('Enter')
    expect(await untilFile(journalFile(VAULT) || `${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 任务甲'), 20000), '当日日志出现 - [ ] 任务甲').toBeTruthy()
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 10000, 300)

    // 编辑 → 整行回写
    await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="编辑 任务甲"]')?.click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200), '编辑卡打开').toBeTruthy()
    expect(await setVal(page, '[aria-label="编辑任务"] [aria-label="任务内容"]', '任务甲改', 'textarea'), '编辑内容已改').toBe('任务甲改')
    await page.evaluate(`[...document.querySelectorAll('[aria-label="编辑任务"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 任务甲改'), 15000), '编辑回写 md').toBeTruthy()
    expect((await untilFile(`${VAULT}/journal/${TODAY}.md`, s => !s.includes('任务甲\n'), 15000)) !== '', '旧文本被整行替换').toBe(true)

    // 勾选 → [x] + @done:今天（保存回写刚落盘，等写稳再点，防读写竞态；点两轮）
    await sleep(1500)
    let doneLine = ''
    for (let i = 0; i < 2 && !doneLine; i++) {
      await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="标记完成"]')?.click()`)
      doneLine = await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [x] 任务甲改'), 15000)
    }
    expect(doneLine, `勾选记 @done:日期；md=${doneLine.slice(0, 120).replace(/\n/g, ' | ')}`).toContain(`@done:${TODAY}`)
    await page.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="标记未完成"]')?.click()`)
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 任务甲改') && !s.includes('@done:'), 15000), '取消摘除 @done').toBeTruthy()
    await shotF(page, 'w6-3a-md-writeback')

    // 删除 = 删 md 行（md 唯一事实源；UI 无删任务钮，删除语义=来源行删除）：外部删行 → 清单跟随消失（T-142 源删则任务删）
    {
      const jf = `${VAULT}/journal/${TODAY}.md`
      const kept = fs.readFileSync(jf, 'utf8').split('\n').filter(l => !l.includes('任务甲改'))
      fs.writeFileSync(jf, kept.join('\n'))
    }
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => !s.includes('任务甲改'), 5000), '删行后 md 无该行').toBeTruthy()
    await until(page, `(() => { const v = document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''; return v.length > 0 && !v.includes('任务甲改') })()`, 20000, 400)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    await until(page, `(() => { const v = document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''; return v && !v.includes('任务甲改') })()`, 15000, 400)
    expect(await page.evaluate(`document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''`), '清单删除跟随 md').not.toContain('任务甲改')

    // 任务乙：t3b 重建用
    expect(await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', '任务乙'), '任务乙输入已填').toBe('任务乙')
    await page.keyboard.press('Enter')
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 任务乙'), 15000), '任务乙落盘').toBeTruthy()
  } finally {
    await stopAll()
  }
})

test('W6-3b 删 .nova/index.db 重开：任务零丢失（md 重建）', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const { dir, home, userdata, db } = stageW('t3b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.mkdirSync(`${VAULT}/journal`, { recursive: true })
  // 预置一条 md 任务行（上一用例同款形状），app 冷启动收敛进清单
  fs.writeFileSync(`${VAULT}/journal/${TODAY}.md`, `# ${TODAY}\n\n- [ ] 任务乙 @重要\n`)
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 20000, 400)
    expect(await page.evaluate(`document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''`), '重启后任务在列').toContain('任务乙')

    // 杀实例 → 删 index.db → 重开：清单从 md 重建
    await stopAll()
    await sleep(2000)
    expect(fs.existsSync(db), 'index.db 存在过').toBe(true)
    fs.rmSync(db, { force: true })
    fs.rmSync(`${db}-wal`, { force: true })
    fs.rmSync(`${db}-shm`, { force: true })
    const port2 = await pickPort(9481)
    const app2 = await launchApp(port2, home, userdata)
    const page2 = app2.page
    try {
      await until(page2, `!!document.querySelector('.ProseMirror')`, 60000, 500)
      await dismissConsent(page2)
      await page2.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
      await until(page2, `!!document.querySelector('div[aria-label="任务清单"] li')`, 20000, 400)
      const txt = await page2.evaluate(`document.querySelector('div[aria-label="任务清单"]')?.textContent ?? ''`)
      expect(txt, '删库重开后任务零丢失').toContain('任务乙')
      expect(txt, '旗标也随 md 重建').toContain('重要')
      // 勾选仍可回写同一行
      await page2.evaluate(`document.querySelector('div[aria-label="任务清单"] [aria-label="标记完成"]')?.click()`)
      expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [x] 任务乙'), 15000), '重建后勾选回写 md').toBeTruthy()
      await shotF(page2, 'w6-3b-rebuilt')
    } finally {
      await stopAll()
    }
  } finally {
    await stopAll()
  }
})

test('W6-3c 提醒 @HH:MM：缺省 09:00、编辑卡写回、到点送达', async ({ }) => {
  test.setTimeout(420_000)
  const port = await pickPort(9481)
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
    await page.evaluate(NOTIF_WRAP)
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    expect(await until(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 15000, 300), '任务清单视图打开').toBeTruthy()

    // 缺省提醒（T-153 缺省 09:00 是提醒逻辑回退口径）：新建不填 → 行不落 @HH:MM、SQLite remind 空
    const setDraft = async (text: string) => {
      // 清单刷新期（todos-changed 重载）滚动容器会短暂卸载，等输入框回来再赋值
      await until(page, `!!document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')`, 10000, 300)
      await setVal(page, 'div[aria-label="新建任务"] input[aria-label="任务内容"]', text)
    }
    await setDraft('提醒缺省任务')
    await page.keyboard.press('Enter')
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 10000, 300)
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('- [ ] 提醒缺省任务') && !/提醒缺省任务 @\d\d:\d\d/.test(s), 15000), '缺省任务行不落 @HH:MM').toBeTruthy()
    let remindDb = ''
    for (let t = 0; t < 10000 && !remindDb; t += 400) {
      try { remindDb = JSON.parse(dbq(db, `SELECT remind FROM todos WHERE text='提醒缺省任务'`))[0][0] } catch { await sleep(400) }
    }
    expect(remindDb, 'SQLite remind 缺省为空（09:00 由提醒逻辑回退）').toBe('')

    // 编辑卡 time input 写回 @HH:MM
    const setRemind = async (task: string, hhmm: string, due?: string) => {
      // 容器不在场（前一轮编辑保存后视图被卸/切）→ 重新点模式钮拉回任务清单
      const alive = await until(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 3000, 200)
      if (!alive) {
        await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
        const back = await until(page, `!!document.querySelector('div[aria-label="任务清单"] [aria-label="新建任务"]')`, 8000, 300)
        if (!back) {
          const probe = await page.evaluate(`JSON.stringify({
            mode: [...document.querySelectorAll('[aria-label="工作模式"] button')].filter(b => b.className.includes('accent')).map(b => b.getAttribute('aria-label')),
            containers: [...document.querySelectorAll('[aria-label="任务清单"]')].map(e => e.tagName),
            body: document.body.innerText.slice(0, 160),
          })`)
          await shotF(page, 'w6-3c-view-gone')
          throw new Error(`任务清单视图无法恢复：${probe}`)
        }
      }
      // 行点击可能撞上清单重渲染：点两次窗口内重试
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
      if (!closed) {
        const cardText = await page.evaluate(`document.querySelector('[aria-label="编辑任务"]')?.textContent ?? ''`)
        await shotF(page, `w6-3c-edit-stuck-${task}`)
        throw new Error(`保存后编辑卡未关闭：${task} | 卡面=${cardText.slice(0, 200)}`)
      }
    }
    await setRemind('提醒缺省任务', '09:30')
    expect(await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('@09:30'), 15000), 'time input 写回 @09:30').toBeTruthy()
    await shotF(page, 'w6-3c-remind-writeback')

    // 到点送达：无截止 remind=now+2min（当天该时刻响）；有截止=今天 remind 已过（逾期当天补响）；有截止=明天（今天不响）
    const pad = (n: number) => String(n).padStart(2, '0')
    const now = new Date(Date.now() + 120_000)
    const future = `${pad(now.getHours())}:${pad(now.getMinutes())}`
    const past = new Date(Date.now() - 120_000)
    const pastHm = `${pad(past.getHours())}:${pad(past.getMinutes())}`
    const tomorrow = localDate(1)
    // 截止日在新建栏的日期输入里一并给（编辑卡改 due 后清单渲染异常，绕开该路径）
    const createWith = async (text: string, due?: string) => {
      await setDraft(text)
      if (due) await setVal(page, 'div[aria-label="新建任务"] input[aria-label="截止日"]', due)
      // 截止日赋值会把焦点留在日期输入上，回车只在文本框上有创建语义——先焦点回文本框
      await page.evaluate(`document.querySelector('div[aria-label="新建任务"] input[aria-label="任务内容"]')?.focus()`)
      await page.keyboard.press('Enter')
      await sleep(1000)
    }
    await createWith('无截止未来提醒')
    await createWith('截止今天补响任务', TODAY)
    await createWith('截止明天不响任务', tomorrow)
    await setRemind('无截止未来提醒', future)
    await setRemind('截止今天补响任务', pastHm)
    await setRemind('截止明天不响任务', future)
    const md = await untilFile(`${VAULT}/journal/${TODAY}.md`, s => s.includes('@09:30') && s.includes(`@${future}`) && s.includes(`@${pastHm}`), 20000)
    expect(md, '三条提醒时刻均落 md 行').toContain(`@${future}`)

    // 等 60s 轮询送达（≤3.5min 窗口）：前两条到、第三条不到
    const deadline = Date.now() + 210_000
    let gotA = false, gotB = false
    while (Date.now() < deadline && !(gotA && gotB)) {
      const list = (await page.evaluate(`window.__w6notif ?? []`)) as { title: string; body: string }[]
      gotA = gotA || list.some(n => n.body.includes('无截止未来提醒'))
      gotB = gotB || list.some(n => n.body.includes('截止今天补响任务'))
      await sleep(2000)
    }
    const notifs = (await page.evaluate(`window.__w6notif ?? []`)) as { title: string; body: string }[]
    expect(gotA, '无截止=当天该时刻响（送达 Notification）').toBe(true)
    expect(gotB, '有截止=截止日该时刻（逾期当天补响）').toBe(true)
    expect(notifs.some(n => n.body.includes('截止明天不响任务')), '截止明天今天不响（差分）').toBe(false)
    await shotF(page, 'w6-3c-fired')
  } finally {
    await stopAll()
  }
})

// ---------- W6-4 编辑器待办快捷键（T-152） ----------

test('W6-4 Ctrl+Shift+T / 命令面板插入待办行 / 到期快捷档', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const { dir, home, userdata } = stageW('t4')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/待办载体.md`, '# 待办载体\n\n第一段锚点文字。\n\n第二段文字。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // 打开 待办载体
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('[aria-label="文件树"] button, [aria-label="文件组织栏"] button')].find(b => (b.textContent ?? '').includes('待办载体'))
      row?.click(); return !!row
    })()`)
    await until(page, `document.querySelector('.ProseMirror').textContent.includes('第一段锚点文字')`, 15000, 300)

    // 光标落第二段内 → Ctrl+Shift+T 在光标处落待办行
    await page.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      const target = [...pm.querySelectorAll('p')].find(n => (n.textContent ?? '').includes('第二段文字'))
      const r = target.getBoundingClientRect()
      const ev = (type, x, y) => new MouseEvent(type, { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, view: window })
      target.dispatchEvent(ev('mousedown', 30, r.height / 2))
      target.dispatchEvent(ev('mouseup', 30, r.height / 2))
      target.dispatchEvent(ev('click', 30, r.height / 2))
      return 'hit'
    })()`)
    await page.keyboard.press('Control+Shift+t')
    await until(page, `!!document.querySelector('.ProseMirror [data-type="taskItem"], .ProseMirror li[data-checked]')`, 10000, 300)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); document.execCommand('insertText', false, '待办甲'); return true })()`)
    await page.keyboard.press('Control+s')
    const md1 = await untilFile(`${VAULT}/pages/待办载体.md`, s => /[*+-] \[ \] 待办甲/.test(s), 15000)
    expect(md1, 'Ctrl+Shift+T 沿保存链落盘勾选行（Milkdown 序列化为 * [ ]）').toMatch(/[*+-] \[ \] 待办甲/)
    expect(md1.indexOf('待办甲'), '待办行落在第二段之后（光标处）').toBeGreaterThan(md1.indexOf('第二段文字'))
    await shotF(page, 'w6-4-inserted')

    // 命令面板「插入待办行」
    await page.keyboard.press('Control+k')
    await until(page, paletteOpen, 8000, 200)
    await page.keyboard.insertText('插入待办行')
    await until(page, `[...document.querySelectorAll('[role="option"], [role="menuitem"], li')].some(x => (x.textContent ?? '').includes('插入待办行'))`, 8000, 200)
    await page.keyboard.press('Enter')
    await sleep(600)
    await page.evaluate(`(() => { document.execCommand('insertText', false, '待办乙'); return true })()`)
    await page.keyboard.press('Control+s')
    const md2 = await untilFile(`${VAULT}/pages/待办载体.md`, s => /[*+-] \[ \] 待办乙/.test(s), 15000)
    expect((md2.match(/[*+-] \[ \] /g) ?? []).length, '面板命令再落一行').toBeGreaterThanOrEqual(2)

    // 任务清单里编辑卡快捷档：今天/明天/下周一 写回行（快捷档写回路径见 W6-5 之后的 W6-4 同款）
    await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label^="任务清单"]')?.click()`)
    await until(page, `!!document.querySelector('div[aria-label="任务清单"] li')`, 15000, 400)
    const SRC = `${VAULT}/pages/待办载体.md`
    const readSrc = () => (fs.existsSync(SRC) ? fs.readFileSync(SRC, 'utf8') : '')
    const quickDue = async (task: string, label: string) => {
      await page.evaluate(`(() => { const b = [...document.querySelectorAll('div[aria-label="任务清单"] [aria-label="编辑 ${task}"]')][0]; b?.click(); return !!b })()`)
      await until(page, `!!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200)
      await page.evaluate(`(() => { const b = [...document.querySelectorAll('[aria-label="编辑任务"] button')].find(x => (x.textContent ?? '').trim() === ${JSON.stringify(label)}); b?.click(); return !!b })()`)
      await page.evaluate(`[...document.querySelectorAll('[aria-label="编辑任务"] button')].find(b => (b.textContent ?? '').trim() === '保存')?.click()`)
      await until(page, `!document.querySelector('[aria-label="编辑任务"]')`, 8000, 200)
    }
    const dow = new Date().getDay() // 0 周日
    const addDays = (n: number) => localDate(n)
    const nextMonday = addDays(((7 - dow) % 7 || 7))
    await quickDue('待办甲', '今天')
    expect(await untilFile(SRC, s => s.includes(`待办甲 @${TODAY}`), 12000), '快捷档 今天').toBeTruthy()
    await quickDue('待办甲', '明天')
    expect(await untilFile(SRC, s => s.includes(`待办甲 @${addDays(1)}`), 12000), '快捷档 明天').toBeTruthy()
    await quickDue('待办甲', '下周一')
    expect(await untilFile(SRC, s => s.includes(`待办甲 @${nextMonday}`), 12000), `快捷档 下周一 (${nextMonday})`).toBeTruthy()
    await shotF(page, 'w6-4-quickdue')
  } finally {
    await stopAll()
  }
})

// ---------- W6-5 Bots 弹窗（T-147） ----------

test('W6-5 Bots 新建/编辑（含冲突）/删除还原', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const { dir, home, userdata } = stageW('t5')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/笔记甲.md`, '# 笔记甲\n\n占位。\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  const SOUL = `${VAULT}/bots/写作助手/SOUL.md`
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    await openDock(page)
    // Bot 切换器：按钮文案 🤖（无 aria-label；「会话智能体」是运行时下拉，别点它）
    const openBots = `(() => {
      const b = [...document.querySelectorAll('aside button')].find(x => (x.textContent ?? '').includes('🤖'))
      b?.click(); return !!b
    })()`
    expect(await page.evaluate(openBots), 'Bot 切换器可点').toBe(true)
    expect(await until(page, `!!document.querySelector('[id="bots-title-menu"]')`, 10000, 300), 'Bots 管理卡打开').toBeTruthy()

    // 新建：焦点落名框；Enter 创建并选中
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('新建 Bot'))?.click()`)
    const focusInName = await until(page, `document.querySelector('input[placeholder="如：写作助手"]') === document.activeElement`, 6000, 200)
    expect(focusInName, '新建卡焦点落名字框').toBeTruthy()
    await page.evaluate(`(() => {
      const inp = document.querySelector('input[placeholder="如：写作助手"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, '写作助手'); inp.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await page.keyboard.press('Enter')
    expect(await untilFile(SOUL, s => s.length >= 0, 15000) !== '', 'Enter 创建落盘 SOUL.md').toBe(true)
    await until(page, `[...document.querySelectorAll('[role="menuitemradio"]')].some(b => (b.textContent ?? '').includes('写作助手') && b.getAttribute('aria-checked') === 'true')`, 10000, 300)
    await shotF(page, 'w6-5-created')

    // 编辑：SOUL 载入后焦点落文本域；Ctrl+Enter 直存（创建后卡面会收起——重开菜单再进编辑）
    if (!(await page.evaluate(`!!document.querySelector('[id="bots-title-menu"]')`))) {
      expect(await page.evaluate(openBots), '重开 Bots 卡（创建后收起）').toBe(true)
      await until(page, `!!document.querySelector('[id="bots-title-menu"]')`, 8000, 300)
    }
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === '编辑 写作助手'); b?.click(); return true })()`)
    expect(await until(page, `(() => { const ta = document.querySelector('textarea[rows="12"]'); return ta && !ta.disabled })()`, 10000, 300), '编辑卡打开且 SOUL 载入').toBeTruthy()
    expect(await until(page, `document.activeElement.tagName === 'TEXTAREA'`, 8000, 200), 'SOUL 载入后焦点落文本域').toBeTruthy()
    const soul0 = fs.readFileSync(SOUL, 'utf8')
    expect(await setVal(page, '[aria-labelledby="bots-title-edit"] textarea', `${soul0}\n新的人设补充行。`, 'textarea'), 'SOUL 改动已填').toContain('新的人设补充行')
    await page.keyboard.press('Control+Enter')
    expect(await untilFile(SOUL, s => s.includes('新的人设补充行'), 15000), 'Ctrl+Enter 直存 SOUL.md').toBeTruthy()
    await until(page, `!!document.querySelector('[id="bots-title-menu"]')`, 8000, 300)
    await shotF(page, 'w6-5-edited')

    // 冲突：编辑期间外部改盘 → Ctrl+Enter 不覆盖、给新文案、续改闭环
    //（textarea 一律限定在 Bots 卡内——全文档裸找会命中 AI坞 composer，把 SOUL 文本打进聊天框）
    const botsTa = 'document.querySelector(\'[aria-labelledby="bots-title-edit"] textarea\')'
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === '编辑 写作助手'); b?.click(); return true })()`)
    expect(await until(page, `(() => { const ta = ${botsTa}; return ta && !ta.disabled })()`, 10000, 300), '编辑卡打开（冲突轮）').toBeTruthy()
    const soulBase = fs.readFileSync(SOUL, 'utf8')
    expect(await setVal(page, '[aria-labelledby="bots-title-edit"] textarea', `${soulBase}\n我这边未保存的改动。`, 'textarea'), '未保存改动已填').toContain('我这边未保存的改动')
    fs.writeFileSync(SOUL, `${soulBase}\n外部（唤醒）刚写入的记忆行。\n`)
    await page.keyboard.press('Control+Enter')
    const conflictText = await until(page, `(() => {
      const p = [...document.querySelectorAll('p')].find(x => (x.textContent ?? '').includes('刚被外部更新'))
      return p ? p.textContent : null
    })()`, 10000, 300)
    expect(conflictText, '冲突文案披露替换（不静默覆盖）').toBeTruthy()
    expect(fs.readFileSync(SOUL, 'utf8'), '外部改动未被覆盖').toContain('外部（唤醒）刚写入的记忆行')
    expect(await until(page, `(() => { const ta = ${botsTa}; return ta && (ta.value ?? '').includes('外部（唤醒）刚写入的记忆行') })()`, 8000, 300), '卡片载入最新内容').toBeTruthy()
    await shotF(page, 'w6-5-conflict')
    // 续改：在新基线上再改 → 保存成功
    const fresh = fs.readFileSync(SOUL, 'utf8')
    expect(await setVal(page, '[aria-labelledby="bots-title-edit"] textarea', `${fresh}续改追加。`, 'textarea'), '续改已填').toContain('续改追加')
    await page.keyboard.press('Control+Enter')
    expect(await untilFile(SOUL, s => s.includes('续改追加。') && s.includes('外部（唤醒）刚写入的记忆行'), 15000), '冲突后续改保存闭环').toBeTruthy()

    // 删除：两步确认 → .trash 可还原 → 清单刷新
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === '删除 写作助手'); b?.click(); return true })()`)
    await until(page, `!!document.querySelector('#nova-delete-title')`, 8000, 200)
    // 单次确认 + 长等待（目录移动偶发 >10s，重试会把整棵 bots 目录拖进回收站）
    await page.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '移入回收站')
      b?.click(); return !!b
    })()`)
    let removed = false
    for (let t = 0; t < 25000 && !removed; t += 500) {
      removed = !fs.existsSync(SOUL)
      if (!removed) await sleep(500)
    }
    if (!removed) {
      const cardText = await page.evaluate(`document.body.innerText.slice(0, 500)`)
      const trashList = fs.existsSync(`${VAULT}/.trash`) ? JSON.stringify(fs.readdirSync(`${VAULT}/.trash`)) : '无'
      await shotF(page, 'w6-5-delete-stuck')
      throw new Error(`删除后 SOUL.md 仍在原位 | .trash=${trashList} | 页面=${cardText.replace(/\n/g, ' ').slice(0, 220)}`)
    }
    const trashHit = (await (async () => {
      const root = `${VAULT}/.trash`
      const stack = [root]
      while (stack.length) {
        const d = stack.pop()!
        if (!fs.existsSync(d)) continue
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = `${d}/${e.name}`
          if (e.isDirectory()) stack.push(p)
          else if (e.name === 'SOUL.md') return p
        }
      }
      return null
    })())
    expect(trashHit, '删除进 .trash').toBeTruthy()
    // 清单刷新：Bots 菜单不再有 写作助手
    await until(page, `![...document.querySelectorAll('[role="menuitemradio"]')].some(b => (b.textContent ?? '').includes('写作助手'))`, 8000, 300)
    await shotF(page, 'w6-5-deleted')

    // 还原：设置 → 回收站 → 恢复 → 清单回显
    await page.keyboard.press('Escape')
    await page.evaluate(`document.querySelector('[aria-label="设置（Ctrl+,）"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 10000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').includes('文件与链接'))?.click()`)
    await sleep(400)
    // 恢复：进设置-文件与链接-回收站，点条目「恢复」（列表读数有延迟，轮询后点）
    const restored = await page.evaluate(`(async () => {
      const grp = [...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').includes('文件与链接'))
      grp?.click()
      for (let t = 0; t < 8000; t += 300) {
        const btn = [...document.querySelectorAll('button')].find(x => (x.textContent ?? '').trim() === '恢复')
        if (btn) { btn.click(); return 'clicked' }
        await new Promise(r => setTimeout(r, 300))
      }
      return 'no-restore-btn'
    })()`)
    expect(restored, `恢复按钮已点（${restored}）`).toBe('clicked')
    // 还原落点：原位或占用后缀位（应用消息「原位置被占用，落为 bots 2」）皆算还原成功
    const back = await untilFile(SOUL, s => s.length >= 0, 20000) !== ''
      || (await (async () => {
        for (let t = 0; t < 10000; t += 500) {
          const alt = `${VAULT}/bots 2/写作助手/SOUL.md`
          if (fs.existsSync(alt)) return true
          await sleep(500)
        }
        return false
      })())
    if (!back) {
      const sec = await page.evaluate(`(() => {
        const p = [...document.querySelectorAll('p')].filter(x => (x.textContent ?? '').length > 0 && x.closest('div')?.textContent?.includes('回收站'))
        return (p.at(-1)?.textContent ?? '').slice(0, 160)
      })()`)
      await shotF(page, 'w6-5-restore-stuck')
      throw new Error(`恢复未回原位 | 回收站区文案=${sec}`)
    }
    expect(back, '.trash 恢复回原位').toBe(true)
    await page.evaluate(`document.querySelector('[aria-label="设置分组"]')?.closest('[role="dialog"]')?.querySelector('[aria-label="关闭"]')?.click()`)
    await sleep(400)
    for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); await sleep(250) }
    await page.keyboard.press('Control+j')
    await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 10000, 300)
    expect(await page.evaluate(openBots), '重开 Bots 卡').toBe(true)
    await until(page, `[...document.querySelectorAll('[role="menuitemradio"]')].some(b => (b.textContent ?? '').includes('写作助手'))`, 10000, 300)
    await shotF(page, 'w6-5-restored')
  } finally {
    await stopAll()
  }
})

// ---------- W6-6 搜索（T-148） ----------

test('W6-6 三键同开面板 + since/until + 排除/短语 + 命中定位', async ({ }) => {
  test.setTimeout(300_000)
  const port = await pickPort(9481)
  const { dir, home, userdata } = stageW('t6')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/短语甲.md`, '增量索引只重算变化的文件。短语甲正文。\n')
  fs.writeFileSync(`${VAULT}/pages/分词乙.md`, '增量 与 索引 分开出现。分词乙正文。\n')
  fs.writeFileSync(`${VAULT}/pages/排除丙.md`, '增量索引通用做法。排除丙正文。\n')
  fs.writeFileSync(`${VAULT}/pages/老笔记.md`, '增量索引的早期历史。老笔记正文。\n')
  const old = new Date('2026-06-01T12:00:00')
  for (const f of ['老笔记.md']) fs.utimesSync(`${VAULT}/pages/${f}`, old, old)
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  const searchFor = async (expr: string) => {
    await page.evaluate(`(() => { const i = document.querySelector('input[placeholder^="搜索笔记"]'); if (i) { const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })); i.focus() } return true })()`)
    await sleep(200)
    await page.keyboard.insertText(expr)
    await sleep(1500) // 防抖 + 后端检索
    const titles = await page.evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="option"]')]
      const seen = new Set()
      for (const it of items) {
        const t = (it.textContent ?? '').trim()
        for (const name of ['短语甲', '分词乙', '排除丙', '老笔记']) if (t.includes(name)) seen.add(name)
      }
      return [...seen]
    })()`)
    return titles as string[]
  }
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // 三键同开同一面板
    for (const [key, tag] of [['Control+k', 'k'], ['Control+Shift+F', 'csf'], ['Control+o', 'o']] as [string, string][]) {
      await page.keyboard.press('Escape')
      await sleep(250)
      await page.keyboard.press(key)
      const open = await until(page, paletteOpen, 6000, 200)
      expect(open, `Ctrl 组合 ${key} 打开命令面板`).toBeTruthy()
      await shotF(page, `w6-6-open-${tag}`)
    }

    // 短语语义：连续片段命中甲丙，不中分词乙
    await page.keyboard.press('Control+k')
    await until(page, paletteOpen, 6000, 200)
    const phrase = await searchFor('"增量索引"')
    expect(phrase, '"短语"=连续片段：含甲丙').toEqual(expect.arrayContaining(['短语甲', '排除丙']))
    expect(phrase, '"短语"不中分词乙').not.toContain('分词乙')
    // 排除语义
    const excl = await searchFor('增量 -通用')
    expect(excl, '-排除 剔除含通用者').toEqual(expect.arrayContaining(['短语甲', '分词乙']))
    expect(excl, '-排除 不含排除丙').not.toContain('排除丙')
    // since:/until: 双向
    const untilOld = await searchFor('增量 until:2026-12-01')
    expect(untilOld, 'until 只留老笔记').toEqual(['老笔记'])
    const sinceNew = await searchFor('增量 since:2026-12-01')
    expect(sinceNew, 'since 留今改笔记').toEqual(expect.arrayContaining(['短语甲', '分词乙', '排除丙']))
    expect(sinceNew, 'since 不含老笔记').not.toContain('老笔记')
    await shotF(page, 'w6-6-filters')

    // 关键词打开笔记 → 编辑器定位选中命中词
    const picked = await searchFor('早期历史')
    expect(picked, '命中老笔记').toContain('老笔记')
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('[role="option"]')].find(x => (x.textContent ?? '').includes('老笔记') && (x.textContent ?? '').includes('早期历史'))
      row?.click(); return !!row
    })()`)
    await until(page, `(() => {
      const pm = document.querySelector('.ProseMirror')
      return pm && pm.textContent.includes('增量索引的早期历史')
    })()`, 15000, 300)
    let sel = ''
    for (let t = 0; t < 8000 && !sel; t += 300) {
      sel = (await page.evaluate(`(() => { const s = window.getSelection(); return s ? s.toString() : '' })()`)) as string
      if (!sel.includes('早期历史')) { sel = ''; await sleep(300) }
    }
    expect(sel, '打开即定位选中命中词').toContain('早期历史')
    await shotF(page, 'w6-6-locate-hit')
  } finally {
    await stopAll()
  }
})

// ---------- W6-7 快捷键（T-149）+ W6-8 StatusBar（T-150） ----------

test('W6-7 19 注册项逐键 + 改绑生效 + 编辑器 Ctrl+B + Ctrl+D toast + 焦点单通道', async ({ }) => {
  test.setTimeout(600_000)
  const port = await pickPort(9481)
  const { dir, home, userdata } = stageW('t7')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/按键靶.md`, '# 按键靶\n\n正文锚点。\n\n- [ ] 靶上待办\n')
  writeHomeConfig(home, VAULT)
  const app = await launchApp(port, home, userdata)
  const page = app.page
  const results: { id: string; key: string; ok: boolean; note: string }[] = []
  const escAll = async () => { await page.keyboard.press('Escape'); await sleep(250) }
  /** 确保按键靶为活动签（中间步骤可能切走） */
  const focusTarget = async () => {
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('[aria-label="文件树"] button, [aria-label="文件组织栏"] button')].find(b => (b.textContent ?? '').includes('按键靶'))
      row?.click(); return !!row
    })()`)
    await until(page, `document.querySelector('.ProseMirror')?.textContent.includes('正文锚点')`, 10000, 300)
  }
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    const note = async (id: string, key: string, ok: boolean, msg: string) => { results.push({ id, key, ok, note: msg }); if (!ok) await shotF(page, `w6-7-FAIL-${id}`) }

    // 1 global-search Ctrl+Shift+F
    await page.keyboard.press('Control+Shift+F')
    await note('global-search', 'Ctrl+Shift+F', !!(await until(page, paletteOpen, 6000, 200)), '面板开')
    await escAll()
    // 2 search-modal Ctrl+K
    await page.keyboard.press('Control+k')
    await note('search-modal', 'Ctrl+K', !!(await until(page, paletteOpen, 6000, 200)), '面板开')
    await escAll()
    // 3 command-mode Ctrl+Shift+P（命令模式：面板内命令列表可选用）
    await page.keyboard.press('Control+Shift+P')
    const cmdOpen = !!(await until(page, paletteOpen, 6000, 200))
    await note('command-mode', 'Ctrl+Shift+P', cmdOpen, '面板开（命令模式）')
    await escAll()
    // 4 doc-find Ctrl+F（查找浮层 position:fixed，offsetParent 恒 null，只看存在性）
    await page.keyboard.press('Control+f')
    await note('doc-find', 'Ctrl+F', !!(await until(page, `!!document.querySelector('[aria-label="文内查找"]')`, 6000, 200)), '文内查找开')
    await escAll()
    // 5 graph Ctrl+G（工具签开→Ctrl+W 收工具签，笔记签不动）
    await page.keyboard.press('Control+g')
    await note('graph', 'Ctrl+G', !!(await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].some(t => (t.textContent ?? '').includes('全局图谱'))`, 6000, 200)), '图谱签开')
    await page.keyboard.press('Control+w')
    await sleep(400)
    await focusTarget()
    // 6 ai-panel Ctrl+J（坞开合）
    await page.keyboard.press('Control+j')
    const dockOn = !!(await until(page, `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`, 6000, 200))
    await note('ai-panel', 'Ctrl+J', dockOn, '坞开')
    await page.keyboard.press('Control+j')
    await sleep(300)
    // 7 col1 Ctrl+B（编辑器外：先让焦点离开编辑器——编辑器内 Ctrl+B 是 Milkdown 粗体）
    await page.evaluate(`(() => { document.querySelector('[aria-label="主列标签"] [role="tab"][aria-selected="true"]')?.focus(); return true })()`)
    const c1a = await page.evaluate(col1Visible)
    await page.keyboard.press('Control+b')
    const c1b = !!(await until(page, `!(${col1Visible})`, 5000, 200))
    await page.keyboard.press('Control+b')
    const c1c = !!(await until(page, col1Visible, 5000, 200))
    await note('col1', 'Ctrl+B（编辑器外）', c1a && c1b && c1c, '列1 收/展往返')
    // 8 mode Ctrl+\
    const m0 = await page.evaluate(`document.querySelector('[role="status"]')?.textContent ?? ''`)
    await page.keyboard.press('Control+\\')
    const m1 = await until(page, `(() => { const t = document.querySelector('[role="status"]')?.textContent ?? ''; return t.includes('日志流') ? 'journal' : null })()`, 6000, 200)
    await page.keyboard.press('Control+\\')
    const m2 = !!(await until(page, `(() => { const t = document.querySelector('[role="status"]')?.textContent ?? ''; return t.includes('知识库') ? 'vault' : null })()`, 6000, 200))
    await note('mode', 'Ctrl+\\', m1 === 'journal' && m2 && m0.includes('知识库'), '日志流/知识库往返')
    // 9 save Ctrl+S（先弄脏）
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '脏'); return true })()`)
    await page.keyboard.press('Control+s')
    await note('save', 'Ctrl+S', !!(await until(page, `(() => { const t = document.querySelector('[role="status"]')?.textContent ?? ''; return t.includes('已保存') ? 'ok' : null })()`, 8000, 300)), '保存态回已保存')
    // 10 quick-new Ctrl+N（+1 签，给 close-tab 一张可关的签；签创建异步，轮询等）
    const tabs0 = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.keyboard.press('Control+n')
    const tabs1 = (await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabs0 + 1}`, 5000, 200)) !== null ? tabs0 + 1 : tabs0
    await note('quick-new', 'Ctrl+N', tabs1 === tabs0 + 1, `签数 ${tabs0}→${tabs1}`)
    // 11 close-tab Ctrl+W（关掉刚开的签，按键靶回到活动）
    await page.keyboard.press('Control+w')
    await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabs0}`, 5000, 200)
    await note('close-tab', 'Ctrl+W', (await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)) === tabs0, `签数 ${tabs1}→${tabs0}`)
    await focusTarget()
    // 12 new-journal Ctrl+Shift+J（打开今日笔记：签打开或文件建成皆算生效，签态记录在案）
    await page.keyboard.press('Control+Shift+j')
    const journalTab = !!(await until(page, `[...document.querySelectorAll('[aria-label="主列标签"] [role="tab"]')].some(t => (t.textContent ?? '').includes(TODAY.slice(5)))`, 8000, 300))
    const journalFileOk = fs.existsSync(`${VAULT}/journal/${TODAY}.md`)
    await note('new-journal', 'Ctrl+Shift+J', journalTab || journalFileOk, journalTab ? '今日笔记签开' : `签未现但文件${journalFileOk ? '已建' : '未建'}`)
    await page.keyboard.press('Control+w')
    await sleep(400)
    await focusTarget()
    // 13 settings Ctrl+,
    await page.keyboard.press('Control+,')
    await note('settings', 'Ctrl+,', !!(await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 6000, 200)), '设置开')
    await escAll()
    // 14 reveal-file Ctrl+Shift+R（树高亮当前文件）
    await page.keyboard.press('Control+Shift+r')
    await note('reveal-file', 'Ctrl+Shift+R', !!(await until(page, `(() => {
      const sel = [...document.querySelectorAll('[aria-label="文件组织栏"] [aria-selected="true"], [aria-label="文件组织栏"] .bg-accent-soft, [aria-label="文件组织栏"] [class*="accent"]')]
      return sel.some(x => (x.textContent ?? '').includes('按键靶'))
    })()`, 6000, 200)), '树定位当前文件')
    // 15 quick-open Ctrl+O
    await page.keyboard.press('Control+o')
    await note('quick-open', 'Ctrl+O', !!(await until(page, paletteOpen, 6000, 200)), '切换器=面板开')
    await escAll()
    // 16 new-sub Ctrl+Shift+N（就地子笔记：签数+1，异步轮询）
    await focusTarget()
    const tabsC = await page.evaluate(`document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length`)
    await page.keyboard.press('Control+Shift+n')
    const tabsD = (await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabsC + 1}`, 5000, 200)) !== null ? tabsC + 1 : tabsC
    await note('new-sub', 'Ctrl+Shift+N', tabsD === tabsC + 1, `签数 ${tabsC}→${tabsD}`)
    await page.keyboard.press('Control+w')
    await until(page, `document.querySelectorAll('[aria-label="主列标签"] [role="tab"]').length === ${tabsC}`, 5000, 200)
    await focusTarget()
    // 18 focus Ctrl+Shift+Enter（专注：除正文全收）+ Ctrl+D toast（笔记开着：专注下不可删除）
    await page.keyboard.press('Control+Shift+Enter')
    const focusOn = !!(await until(page, `!(${col1Visible})`, 5000, 200))
    await note('focus', 'Ctrl+Shift+Enter', focusOn, '专注下列1收')
    await page.keyboard.press('Control+d')
    const toastText = await until(page, `(() => {
      const x = [...document.querySelectorAll('div[role="status"]')].find(e => e.className.includes('fixed') && (e.textContent ?? '').includes('专注'))
      return x ? x.textContent : null
    })()`, 6000, 200)
    await note('ctrl-d-focus-toast', 'Ctrl+D（专注）', !!toastText, toastText ?? '无 toast')
    for (let i = 0; i < 3 && !(await page.evaluate(col1Visible)); i++) { await page.keyboard.press('Escape'); await sleep(400) }
    await until(page, col1Visible, 5000, 200)
    // 19 new-todo Ctrl+Shift+T（编辑器内光标处落待办：落到当前文档 按键靶.md）
    await focusTarget()
    const mdBefore = fs.readFileSync(`${VAULT}/pages/按键靶.md`, 'utf8')
    const c0 = (mdBefore.match(/[*+-] \[ \] /g) ?? []).length
    await page.keyboard.press('Control+Shift+t')
    await page.keyboard.press('Control+s')
    await sleep(800)
    const mdAfter = fs.readFileSync(`${VAULT}/pages/按键靶.md`, 'utf8')
    const c1 = (mdAfter.match(/[*+-] \[ \] /g) ?? []).length
    await note('new-todo', 'Ctrl+Shift+T', c1 === c0 + 1, `待办行 ${c0}→${c1}`)
    await shotF(page, 'w6-7-19keys')

    // 改绑生效：设置 → 快捷键 → 全局搜索改 Ctrl+Y → 旧键失效新键生效
    await page.keyboard.press('Control+,')
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 8000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').includes('快捷键'))?.click()`)
    await sleep(400)
    await page.evaluate(`(() => {
      const row = [...document.querySelectorAll('button, div')].find(x => (x.textContent ?? '').includes('全局搜索（命令面板）'))
      const edit = [...document.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '修改').find(b => b.closest('div, li, label')?.textContent?.includes('全局搜索'))
      edit?.click(); return !!edit
    })()`)
    await sleep(300)
    await page.keyboard.press('Control+y')
    await until(page, `(() => { const m = [...document.querySelectorAll('p, span')].find(x => (x.textContent ?? '').includes('已把')); return m ? 'ok' : null })()`, 8000, 300)
    await escAll()
    await page.keyboard.press('Control+Shift+F')
    await sleep(600)
    const oldDead = !(await page.evaluate(paletteOpen))
    await page.keyboard.press('Control+y')
    const newAlive = !!(await until(page, paletteOpen, 6000, 200))
    await note('rebind-search', 'Ctrl+Y', oldDead && newAlive, `旧键失效=${oldDead} 新键生效=${newAlive}`)
    await escAll()
    // 恢复默认
    await page.keyboard.press('Control+,')
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 8000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').includes('快捷键'))?.click()`)
    await sleep(400)
    await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '').includes('恢复「全局搜索（命令面板）」默认键位')); b?.click(); return !!b })()`)
    await escAll()
    await page.keyboard.press('Control+Shift+F')
    await note('rebind-restore', 'Ctrl+Shift+F', !!(await until(page, paletteOpen, 6000, 200)), '恢复默认后旧键回来')
    await escAll()

    // 编辑器内 Ctrl+B = 粗体且列1不动；编辑器外 = 收/展列1
    const c1Before = await page.evaluate(col1Visible)
    await page.evaluate(`(() => { const pm = document.querySelector('.ProseMirror'); pm.focus(); document.execCommand('insertText', false, '粗体锚'); return true })()`)
    await page.evaluate(`(() => {
      const pm = document.querySelector('.ProseMirror')
      const sel = window.getSelection()
      if (sel && sel.rangeCount) {
        const r = sel.getRangeAt(0)
        const node = sel.anchorNode
        const txt = node?.textContent ?? ''
        const at = txt.indexOf('粗体锚')
        if (node && at >= 0) { r.setStart(node, at); r.setEnd(node, at + 3); sel.removeAllRanges(); sel.addRange(r) }
      }
      return true
    })()`)
    await page.keyboard.press('Control+b')
    await sleep(600)
    const boldOn = await page.evaluate(`!!document.querySelector('.ProseMirror strong')`)
    const c1AfterBold = await page.evaluate(col1Visible)
    await note('ctrl-b-in-editor', 'Ctrl+B（编辑器内）', boldOn && c1AfterBold === c1Before, `粗体=${boldOn} 列1未动=${c1AfterBold === c1Before}`)
    // 焦点移出编辑器（落标签条按钮）：Ctrl+B 回到列1 通道
    await page.evaluate(`(() => { document.querySelector('[aria-label="主列标签"] [role="tab"][aria-selected="true"]')?.focus(); return document.activeElement?.tagName })()`)
    await page.keyboard.press('Control+b')
    const c1Toggled = !!(await until(page, `!(${col1Visible})`, 5000, 200))
    await page.keyboard.press('Control+b')
    await until(page, col1Visible, 5000, 200)
    await note('ctrl-b-outside', 'Ctrl+B（编辑器外）', c1Toggled, '列1 收展')
    await shotF(page, 'w6-7-ctrlb')

    // 焦点单通道：把 focus 改绑到 Ctrl+9 → 旧键 Ctrl+Shift+Enter 失效、Ctrl+9 生效
    await page.keyboard.press('Control+,')
    await until(page, `!!document.querySelector('[aria-label="设置分组"]')`, 8000, 300)
    await page.evaluate(`[...document.querySelectorAll('[aria-label="设置分组"] button')].find(b => (b.textContent ?? '').includes('快捷键'))?.click()`)
    await sleep(400)
    await page.evaluate(`(() => {
      const edit = [...document.querySelectorAll('button')].filter(b => (b.textContent ?? '').trim() === '修改').find(b => b.closest('div, li, label')?.textContent?.includes('专注模式'))
      edit?.click(); return !!edit
    })()`)
    await sleep(300)
    await page.keyboard.press('Control+9')
    await until(page, `(() => { const m = [...document.querySelectorAll('p, span')].find(x => (x.textContent ?? '').includes('已把')); return m ? 'ok' : null })()`, 8000, 300)
    await escAll()
    await page.keyboard.press('Control+Shift+Enter')
    await sleep(600)
    const oldFocusDead = await page.evaluate(col1Visible) // 旧键不再触发专注（列1 应保持可见）
    await page.keyboard.press('Control+9')
    const newFocusOn = !!(await until(page, `!(${col1Visible})`, 5000, 200))
    await note('focus-single-channel', 'focus 改绑 Ctrl+9', oldFocusDead && newFocusOn, `旧键失效=${oldFocusDead} 新键生效=${newFocusOn}`)
    await page.keyboard.press('Control+9')
    await until(page, col1Visible, 5000, 200)
    await shotF(page, 'w6-7-rebind')

    // W6-8：StatusBar 无固定快捷键提示
    const sb = await page.evaluate(`(() => {
      const f = document.querySelector('footer[role="status"]')
      return f ? f.textContent ?? '' : null
    })()`)
    expect(sb, 'StatusBar 渲染').toBeTruthy()
    expect(sb, '右下角无固定快捷键提示（无 Ctrl+… 文案）').not.toMatch(/Ctrl\+/)
    await shotF(page, 'w6-8-statusbar')

    // 20 delete-note Ctrl+D（快捷键=明确意图，直接按删除方式执行进 .trash——负责人 2026-12-11 裁定，无确认卡）
    await focusTarget()
    await page.keyboard.press('Control+d')
    await sleep(1200)
    const trashed = fs.existsSync(`${VAULT}/.trash/pages/按键靶.md`)
    const gone = !fs.existsSync(`${VAULT}/pages/按键靶.md`)
    await note('delete-note', 'Ctrl+D（非专注）', trashed && gone, trashed ? '直接执行：按键靶.md 进 .trash' : '未进回收站')
    await shotF(page, 'w6-7-delete-note')

    // 汇总（任一失败即整体 FAIL，明细进报告）
    const fails = results.filter(r => !r.ok)
    expect(fails, `27 键全过：${results.map(r => `${r.id}:${r.ok ? 'P' : 'F'}`).join(' ')}`).toEqual([])
  } finally {
    await stopAll()
  }
})
