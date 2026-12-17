// T-176 FunTest 探针#2（临时）：同拍采样 DOM transcript 长度 vs store 句柄消息长度，
// 并用 setAiOverride（思考深度下拉 DOM 值）作金丝雀判定 page.evaluate 的 import 是否同一模块实例。
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, type App, ROOT } from './helpers'
import type { ChildProcess } from 'node:child_process'

const RUN = path.resolve(ROOT, 'verify/run-sessionbg-1218')
const VITE_PORT = 14580
const AI_PORT = 18771
const OUT = path.resolve(ROOT, 'verify/run-functest-t176-1218/probe2.json')

const Q_A = '请给我讲讲苹果的成熟季节'
const ANSWER_A = '答A。' + '苹果通常在秋季成熟，早晚温差利于上色。'.repeat(120)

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
      const answer = body.includes('香蕉的保存方法') ? '答B。' : body.includes('苹果的成熟季节') ? ANSWER_A : '收到。'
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

const sample = (page: Page) =>
  page.evaluate(async () => {
    const m = await import('/src/lib/store.ts')
    const s = m.getState()
    const handles: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(s.aiSessions)) {
      handles[k] = { streaming: v.streaming, last: v.messages.at(-1)?.content?.length ?? 0, n: v.messages.length }
    }
    const t = [...document.querySelectorAll('[aria-label="会话流"]')].find(x => x.offsetParent !== null)
    return { handles, domLen: t?.textContent?.length ?? -1, active: s.aiActiveId }
  })

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}

let vite: ChildProcess | null = null
let ai: http.Server | null = null

test.beforeAll(async () => {
  ai = await startMock(AI_PORT)
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'pipe' })
  vite.stdout?.on('data', d => process.stdout.write(`[vite] ${d}`))
  vite.stderr?.on('data', d => process.stdout.write(`[vite-err] ${d}`))
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`http://localhost:${VITE_PORT}/`)).ok } catch {}
    if (!up) await sleep(500)
  }
  if (!up) throw new Error('vite dev 未就绪')
})

test.afterAll(async () => {
  await stopAll()
  vite?.kill()
  ai?.close()
})

test('probe2 DOM vs store 分叉', async () => {
  const dir = `${RUN}/e2e-stage/tprobe2`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/索引原理.md`, '# 索引原理\n\n增量索引只重算变化的文件。\n')
  writeHomeConfig(`${dir}/home`, vault)
  seedAi(`${dir}/home`, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat', embed_model: 'mock-embed' })
  const app: App = await launchApp(await pickPort(9440), `${dir}/home`, `${dir}/userdata`, { ELECTRON_RENDERER_URL: `http://localhost:${VITE_PORT}` })
  const page = app.page
  await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
  await dismissConsent(page)
  expect(await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300), '库装载完成').toBe('ok')

  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  expect(await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300), 'AI 标签打开').toBe(true)

  // 金丝雀：经 evaluate-import 的 store 改思考深度，看 DOM 下拉值是否跟变
  const activeKey0 = (await sample(page)).active
  await page.evaluate(k => { (async () => { const m = await import('/src/lib/store.ts'); m.setAiOverride(Number(k), { thinkingOverride: 'high' }) })() }, String(activeKey0))
  await sleep(600)
  const selVal = await page.evaluate(`(() => { const s = [...document.querySelectorAll('select[aria-label="思考深度"]')].find(x => x.offsetParent !== null); return s ? s.value : null })()`)
  const canary = { activeKey0: String(activeKey0), selectValue: selVal }

  await page.evaluate(`(() => { const t = [...document.querySelectorAll('textarea')].find(x => x.offsetParent !== null); t.focus(); document.execCommand('insertText', false, '${Q_A}') })()`)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null); b?.click() })()`)
  expect(await until(page, `(() => [...document.querySelectorAll('section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), 'A 流式开始').toBe(true)

  const samples: unknown[] = []
  for (let i = 0; i < 10; i++) {
    await sleep(500)
    samples.push({ t: i * 0.5, ...(await sample(page)) })
  }
  fs.writeFileSync(OUT, JSON.stringify({ canary, samples }, null, 1))
  console.log('PROBE2_OUT=' + OUT)
})
