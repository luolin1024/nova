// E2E 公共基建：沿既有 CDP 套件（w4-check / skills-slash-check / anthropic-check）的环境约定——
// 每实例独立 NOVA_HOME / WEBVIEW2_USER_DATA_FOLDER / NOVA_CDP_PORT（94xx 段）；
// 只杀本套件 spawn 的 pid（登记 pids.json，teardown 兜底）；UI 驱动走 evaluate（与既有套件同一套命中方式）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page, Browser, ElectronApplication, TestInfo } from '@playwright/test'
import crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import { chromium } from '@playwright/test'

/** 仓库根按本文件位置解析（目录改名/搬迁不再失效；曾硬编码 navo 路径，重命名 nova 后失效） */
export const ROOT = path.resolve(__dirname, '../..')
/** Electron 壳（阶段 3 起，Tauri QA exe 已随壳退役）：desktop 生产构建 out/main/index.js */
const ELECTRON = path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe')
const DESKTOP_MAIN = path.join(ROOT, 'desktop', 'out', 'main', 'index.js')
export const OUT = `${ROOT}/verify/run-review/e2e`
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
export const sha256 = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

const PIDS_FILE = `${OUT}/pids.json`
/** 本 worker 存活实例（workers=1，单进程串行） */
const live: { child: ChildProcess; browser: Browser | null }[] = []

function recordPid(pid: number) {
  fs.mkdirSync(OUT, { recursive: true })
  const arr: { pid: number }[] = fs.existsSync(PIDS_FILE) ? JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8')) : []
  arr.push({ pid })
  fs.writeFileSync(PIDS_FILE, JSON.stringify(arr))
}

/** 场景隔离目录：每次全清重建（场景独立可重跑） */
export function stage(name: string) {
  const dir = `${OUT}/${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata-a`, { recursive: true })
  return {
    dir,
    home: `${dir}/home`,
    userdata: `${dir}/userdata-a`,
    userdataB: `${dir}/userdata-b`,
  }
}

export function writeHomeConfig(home: string, vault: string, extraSettings: object = {}) {
  fs.writeFileSync(
    `${home}/settings.json`,
    JSON.stringify({ last_vault: vault, recent_vaults: [vault], theme: 'light', pages_folder: 'pages', mode: 'vault', ...extraSettings }),
  )
}

/** AI 种子（T-109 连接制）：端点/模型直接写 settings.json 的 ai_connections/ai_models/active ids。
 * 旧 writeAiJson（ai.json 的 base_url/chat_model/embed_model/offline）随读弃退役（ai/mod.rs GlobalAi
 * 只再读 research 段）。loopback 端点免 Key（usable 口径），E2E 全程零钥匙串触碰；
 * 与 writeHomeConfig 任意先后（read-modify-write 合并，不冲掉库路径等既有键） */
export function seedAi(home: string, obj: { base_url: string; chat_model: string; embed_model?: string; api_protocol?: string; research?: object }) {
  const settingsPath = `${home}/settings.json`
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  settings.ai_connections = [{ id: 'c1', name: 'E2E 连接', base_url: obj.base_url, api_protocol: obj.api_protocol ?? 'openai' }]
  const models = [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: obj.chat_model, thinking: 'off', ctx_limit: 0 }]
  if (obj.embed_model) models.push({ id: 'm2', connection_id: 'c1', kind: 'embed', model: obj.embed_model, thinking: 'off', ctx_limit: 0 })
  settings.ai_models = models
  settings.active_chat_model_id = 'm1'
  settings.active_embed_model_id = obj.embed_model ? 'm2' : null
  fs.writeFileSync(settingsPath, JSON.stringify(settings))
  if (obj.research) fs.writeFileSync(`${home}/ai.json`, JSON.stringify({ research: obj.research }))
}

export interface App {
  child: ChildProcess
  browser: Browser
  page: Page
  port: number
  home: string
}

/** 启动隔离 Electron 实例并经 CDP 取页面（remote-debugging-port 与 Tauri 的 NOVA_CDP_PORT 同通道语义；
 * 页面对象来自浏览器既有 target，不新开标签）。sidecar = 隔离构建 nova-core（NOVA_E2E_CORE 可覆盖）。
 * extraEnv：场景级环境注入（s11 假 claude PATH 前插 / s31 NOVA_UPDATE_ENDPOINT） */
export async function launchApp(port: number, home: string, userdata: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = []): Promise<App> {
  const stderrLog = fs.openSync(`${ROOT}/verify/run-review/e2e/electron-stderr-${port}.log`, 'a')
  const child = spawn(ELECTRON, [`--remote-debugging-port=${port}`, `--user-data-dir=${userdata}`, ...extraArgs, DESKTOP_MAIN], {
    cwd: path.join(ROOT, 'desktop'),
    detached: true,
    stdio: ['ignore', stderrLog, stderrLog],
    env: { ...process.env, NOVA_HOME: home, NOVA_CORE_CMD: process.env.NOVA_E2E_CORE ?? 'D:/navo-target-qa/debug/nova-core.exe', ...extraEnv },
  })
  recordPid(child.pid)
  for (let i = 0; i < 90; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      if (list.some((t: { type: string }) => t.type === 'page')) {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        const ctx = browser.contexts()[0]
        const page = ctx.pages()[0] ?? (await ctx.newPage())
        const app: App = { child, browser, page, port, home }
        live.push({ child, browser })
        return app
      }
    } catch {}
    await sleep(1000)
  }
  killPid(child.pid)
  throw new Error(`CDP ${port} 90s 未就绪`)
}

export function killPid(pid: number) {
  try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {}
}

/** 收尾全部本套件实例（只杀自建 pid）；强杀窗口给足 3s 让 WebView2 子进程退出 */
export async function stopAll() {
  const all = [...live]
  live.length = 0
  for (const a of all) { try { await a.browser?.close() } catch {} }
  for (const a of all) killPid(a.child.pid)
  await sleep(3000)
}

// ---------- UI 驱动（与既有 CDP 套件同一套 evaluate 形状） ----------

export async function until<T = unknown>(page: Page, expr: string, ms = 20000, step = 400): Promise<T | null> {
  for (let t = 0; t < ms; t += step) {
    const v = (await page.evaluate(expr).catch(() => null)) as T | null
    if (v) return v
    await sleep(step)
  }
  return null
}

export const clickButton = (page: Page, text: string, scope = 'document') =>
  page.evaluate(`[...${scope}.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === ${JSON.stringify(text)})?.click()`)

/** 等应用挂载（工作模式栏出现）：CDP target 先于 React 挂载就绪，挂载前点击会静默扑空 */
export async function waitMounted(page: Page) {
  const ok = await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 20000, 150)
  if (!ok) throw new Error('应用 20s 未挂载（工作模式栏未出现）')
}

/** 遥测同意弹窗：出现才点「继续」。国内口径（2026-12-15）不弹隐私提示——3s 内不出现即过（兼容旧包与关提示构建） */
export async function dismissConsent(page: Page) {
  await until(
    page,
    `(() => {
      const d = document.querySelector('[aria-labelledby="nova-consent-title"]')
      if (!d) return false
      ;[...d.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '继续')?.click()
      return true
    })()`,
    3000,
    150,
  )
  await sleep(400)
}

export async function openDock(page: Page) {
  // 工作模式重构：右栏 AI 按钮改为切 AI 会话模式，坞的规范入口 = Ctrl+J（知识库模式）
  await page.keyboard.press('Control+j')
  const ok = await until(page, `!!document.querySelector('aside textarea')`, 20000)
  if (!ok) throw new Error('AI 坞未打开')
}

/** 坞输入框（React 受控 textarea 走原生 setter + input 事件） */
export async function typeInDock(page: Page, text: string) {
  await page.evaluate(`(() => {
    const ta = document.querySelector('aside textarea')
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(text)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

/** 正文编辑器里插文本（execCommand 走 PM 输入管线，触发既有 input/补全检测） */
export async function typeInEditor(page: Page, text: string) {
  await page.evaluate(`(() => {
    const pm = document.querySelector('.ProseMirror')
    pm.focus()
    document.execCommand('insertText', false, ${JSON.stringify(text)})
    return true
  })()`)
}

export async function shot(page: Page, name: string) {
  try {
    const buf = await page.screenshot({ timeout: 15000 })
    fs.mkdirSync(`${OUT}/shots`, { recursive: true })
    fs.writeFileSync(`${OUT}/shots/${name}.png`, buf)
  } catch {}
}

// ---------- 对话表面（s20/s21：坞 aside 与会话窗格 section 可能同时挂载，一律取「可见的那个」） ----------

/** 向当前可见的对话 composer 输入（坞与窗格共用一套口径） */
export async function typeInChat(page: Page, text: string) {
  await page.evaluate(`(() => {
    const ta = [...document.querySelectorAll('aside[aria-label="AI 坞"] textarea, section[aria-label="会话"] textarea')].find(t => t.offsetParent !== null)
    if (!ta) return false
    ta.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(ta, ${JSON.stringify(text)})
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
}

/** 点当前可见表面的「发送」 */
export async function chatSend(page: Page) {
  await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').trim() === '发送' && b.offsetParent !== null)
    btn?.click()
    return !!btn
  })()`)
}

/** 可见的 AI 坞 aside 是否存在（s20.1：对话目的地内不可见；默认知识库视图可见） */
export const dockVisible = `(() => { const a = document.querySelector('aside[aria-label="AI 坞"]'); return !!a && a.offsetParent !== null })()`

/** 会话窗格（section）当前可见（对话目的地中央 / 右列） */
export const paneVisible = `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`

/** 失败取证：截图进报告附件 + artifacts；trace/screenshot 由 playwright 配置自动收 */
export async function attachOnFailure(page: Page | null, testInfo: TestInfo) {
  if (!page) return
  try {
    const buf = await page.screenshot({ timeout: 10000 })
    await testInfo.attach('failure-last-state', { body: buf, contentType: 'image/png' })
  } catch {}
}

// ---------- 假模型 / 假搜索（w1-check 形状：拆解/报告按提示词识别，报告带 [n] 与 [[双链]]） ----------

export interface AiCall { kind: 'chat' | 'breakdown' | 'report' | 'plan' | 'learn' | 'learning_plan' | 'learning_quiz'; system: string; user: string }

export function startMockAI(port: number, opts: { chatAnswer?: string; /** 按发起顺序逐条取的 chat 回答（s20/s21：同一实例跑多轮、每轮回答不同） */ chatAnswers?: string[]; reportAnswer?: string; /** 流式节奏（毫秒/12 字，默认 8；s20.2 调大以留出「流式中切换会话」的窗口） */ streamDelay?: number } = {}) {
  const log: AiCall[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      if (req.url!.endsWith('/embeddings')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
        return
      }
      if (req.url!.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-chat' }] }))
        return
      }
      const msgs = JSON.parse(body || '{}').messages ?? []
      const flat = (c: unknown) => (typeof c === 'string' ? c : (Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? JSON.stringify(x)).join('') : String(c ?? '')))
      const system = msgs.filter((m: { role: string }) => m.role === 'system').map((m: { content: unknown }) => flat(m.content)).join('\n')
      const user = msgs.filter((m: { role: string }) => m.role === 'user').map((m: { content: unknown }) => flat(m.content)).join('\n')
      // ChatReview s15（工具环演示）：第一轮回 tool_calls（nova__search_notes），工具结果回传后（第二轮）再给正文
      const hasToolResult = msgs.some((m: { role: string }) => m.role === 'tool')
      if (user.includes('工具环演示') && !hasToolResult) {
        log.push({ kind: 'chat', system, user })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_nova_1', type: 'function', function: { name: 'nova__search_notes', arguments: '{"query":' } }] } }] })
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"增量索引"}' } }] } }] })
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      let answer: string
      if (hasToolResult) {
        log.push({ kind: 'chat', system, user })
        answer = '已经翻出旧笔记：增量索引只重算变化的文件，检索先向量后全文 [1]。'
      } else if (user.includes('压缩成一份摘要')) {
        // ChatReview s15：/compact 的摘要生成（一次性补全）
        log.push({ kind: 'chat', system, user })
        answer = '压缩摘要：此前讨论了增量索引的原理（只重算变化的文件）与向量全文两路检索的配合。'
      } else if (user.includes('旁注问题')) {
        // ChatReview s15：/btw 旁注快问（一次性补全）
        log.push({ kind: 'chat', system, user })
        answer = '旁注回答：索引是检索的地基，增量更新省时间。'
      } else if (user.includes('请针对')) {
        // ChatReview s16：划线场景的行批注反馈（custom 指令重跑，回答与第一轮不同以断言「diff 更新」）
        log.push({ kind: 'chat', system, user })
        answer = '按批注重写后的这一段：增量索引只重算变化的文件，一句话讲完。'
      } else if (user.includes('拆成 3 到 8 条')) {
        log.push({ kind: 'breakdown', system, user })
        answer = JSON.stringify(['本地优先知识库的索引机制是什么', '有哪些公开资料介绍双链与反链', '增量索引与全文检索如何配合'])
      } else if (user.includes('产出执行计划')) {
        // Work OS 第一闭环（s10）：Orchestrator 的 Plan 生成（Rust run_plan 发起的这一次补全）
        log.push({ kind: 'plan', system, user })
        answer = JSON.stringify({
          goal: '迁移读取路径到增量索引',
          steps: [
            { title: '梳理现状', detail: '读取现有索引实现' },
            { title: '实施改造', detail: '改写读取路径并自测' },
          ],
          expected: '读取路径迁移完成',
          verify: '回归压测通过',
          risks: '无',
        })
      } else if (user.includes('提炼成经验卡')) {
        // Work OS 第一闭环（s10）：Learn 段的经验卡提炼（确认前零落库）
        log.push({ kind: 'learn', system, user })
        answer = JSON.stringify({
          title: '增量索引先补切片再查询',
          body: '## 问题现象\n检索漏掉新文档。\n\n## 根因\n切片滞后于正文。\n\n## 方案\n查询前先 sync_stale 再走向量与全文两路。\n\n## 适用条件\n本地优先知识库的混合检索。\n\n## 关联\n索引重构项目',
          tags: ['索引'],
        })
      } else if (user.includes('组织成学习里程碑')) {
        // Learning Center（s13）：学习计划生成（Rust learning_plan_generate 发起的补全）
        log.push({ kind: 'learning_plan', system, user })
        answer = JSON.stringify({
          goal: '理解增量索引的原理',
          steps: [
            { title: '里程碑一：通读第一章', detail: '覆盖第一章，跟着讲解过一遍概念' },
            { title: '里程碑二：读完第二章并测一章', detail: '覆盖第二章，用问答题检验掌握' },
          ],
          expected: '两章都测到 good',
          verify: '掌握度概览全绿',
          risks: '无',
        })
      } else if (user.includes('四选一选择题')) {
        // Learning Center（s13，T-59 选择题）：章节测验出题（3 道四选一，答案下标 0/1/2 供 spec 逐题点选）
        log.push({ kind: 'learning_quiz', system, user })
        answer = JSON.stringify({
          questions: [
            { q: '增量索引为什么只重算变化的文件？', options: ['省算力且结果等价', '因为全文检索更快', '因为向量库自动更新', '为了绕过缓存'], answer: 0 },
            { q: '切片在检索里承担什么角色？', options: ['加密单元', '检索单元', '存储单元', '展示单元'], answer: 1 },
            { q: '全书检索走哪两条路？', options: ['向量与倒排', '标题与正文', '缓存与磁盘', '索引与日志'], answer: 2 },
          ],
        })
      } else if (user.includes('写一份研究报告')) {
        log.push({ kind: 'report', system, user })
        answer = opts.reportAnswer ?? [
          '## 研究结论',
          '',
          '增量索引只重算变化的文件，未变化的不重新分词 [1]。',
          '',
          '双链与反链是本地知识库的基本连接方式 [2]。',
          '',
          '相关笔记见 [[索引原理]]。',
        ].join('\n')
      } else {
        const n = log.filter(c => c.kind === 'chat').length
        log.push({ kind: 'chat', system, user })
        answer = opts.chatAnswers?.[n] ?? opts.chatAnswer ?? '这是技能回答正文，只作回复展示。'
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      let i = 0
      const timer = setInterval(() => {
        if (i >= answer.length) {
          clearInterval(timer)
          send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        send({ choices: [{ index: 0, delta: { content: answer.slice(i, i + 12) } }] })
        i += 12
      }, opts.streamDelay ?? 8)
      res.on('close', () => clearInterval(timer))
    })
  })
  return new Promise<{ server: http.Server; log: AiCall[] }>(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, log }))
  })
}

export function startSearchMock(port: number) {
  const queries: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      try { queries.push(JSON.parse(body || '{}').query ?? '') } catch { queries.push('') }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        results: [
          { title: '本地优先知识库的增量索引', url: 'https://example.com/', content: 'example.com 官方页面的占位正文。' },
          { title: '双链与反链的实践', url: 'https://www.iana.org/', content: 'IANA 官网首页占位正文。' },
        ],
      }))
    })
  })
  return new Promise<{ server: http.Server; queries: string[] }>(resolve => {
    server.listen(port, '127.0.0.1', () => resolve({ server, queries }))
  })
}

// ---------- Electron 壳驱动（REBUILD-PLAN v2 阶段 1 起：嵌入式浏览器面只在 Electron 壳） ----------

export interface DesktopApp {
  app: ElectronApplication
  win: Page
  close(): Promise<void>
}

/** 启动 desktop 壳（生产构建 out/ + app/dist）：每实例独立 userData 与 NOVA_HOME；
 *  sidecar = 隔离构建目录的 nova-core.exe（NOVA_E2E_CORE 可覆盖）。close = 按进程树硬杀
 *  （app.close() 的优雅退出在隔离 nova-core + WebContentsView 面前会挂，沿 Tauri harness 同一 killPid 口径） */
export async function launchDesktop(home: string, extraEnv: Record<string, string> = {}): Promise<DesktopApp> {
  const { _electron } = await import('@playwright/test')
  const app = await _electron.launch({
    args: ['--user-data-dir=' + path.join(os.tmpdir(), `nova-desktop-e2e-${crypto.randomBytes(4).toString('hex')}`), path.join(ROOT, 'desktop', 'out', 'main', 'index.js')],
    cwd: path.join(ROOT, 'desktop'),
    env: {
      ...process.env,
      NOVA_HOME: home,
      NOVA_CORE_CMD: process.env.NOVA_E2E_CORE ?? 'D:/navo-target-qa/debug/nova-core.exe',
      ...extraEnv,
    },
    executablePath: path.join(ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe'),
  })
  const win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
  return {
    app,
    win,
    close: () => {
      const pid = app.process()?.pid
      if (pid) killPid(pid)
      return sleep(1500)
    },
  }
}
