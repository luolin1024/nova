// T-176 FunTest 探针#3（临时）：抓页面 console/pageerror + mock 每 chunk 发送日志，
// 全量 dump 会话句柄与 transcript 原文，定位流在第几层断（SSE→Rust→IPC→store）。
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
const OUT = path.resolve(ROOT, 'verify/run-functest-t176-1218/probe3')

const Q_A = '请给我讲讲苹果的成熟季节'
const ANSWER_A = '答A。' + '苹果通常在秋季成熟，早晚温差利于上色。'.repeat(120)

function startMock(port: number, log: string[]) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      log.push(`${new Date().toISOString()} REQ ${req.url} ${body.slice(0, 200)}`)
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
          log.push(`${new Date().toISOString()} SEND finish+DONE (total ${i}/${answer.length})`)
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 12) } }] })}\n\n`)
        i += 12
        if (i % 600 === 0) log.push(`${new Date().toISOString()} SEND chunk#${i / 12} len=${i}`)
      }, 100)
      res.on('close', () => { clearInterval(timer); log.push(`${new Date().toISOString()} RES-CLOSE at ${i}/${answer.length}`) })
    })
  })
  const { promise, resolve } = Promise.withResolvers<void>()
  server.listen(port, '127.0.0.1', () => resolve())
  return promise.then(() => server)
}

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
  ai = await startMock(AI_PORT, MOCKLOG)
  vite = spawn('node', ['node_modules/vite/bin/vite.js', '--port', String(VITE_PORT), '--strictPort'], { cwd: path.join(ROOT, 'app'), stdio: 'ignore' })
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

const MOCKLOG: string[] = []

test('probe3 断流层定位', async () => {
  const dir = `${RUN}/e2e-stage/tprobe3`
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
  const consoleLog: string[] = []
  page.on('console', msg => consoleLog.push(`${new Date().toISOString()} [${msg.type()}] ${msg.text().slice(0, 500)}`))
  page.on('pageerror', err => consoleLog.push(`${new Date().toISOString()} [PAGEERROR] ${String(err).slice(0, 800)}`))
  await until(page, `!!document.querySelector('[aria-label="工作模式"]')`, 60000, 300)
  await dismissConsent(page)
  await until(page, `(async () => { const m = await import('/src/lib/store.ts'); const s = m.getState(); return s.booted && s.root !== null ? 'ok' : null })()`, 30000, 300)

  await page.evaluate(`document.querySelector('[aria-label="工作模式"] button[aria-label="AI助手"]')?.click()`)
  await until(page, `(() => { const s = document.querySelector('section[aria-label="会话"]'); return !!s && s.offsetParent !== null })()`, 15000, 300)

  await page.evaluate(`(() => { const t = [...document.querySelectorAll('textarea')].find(x => x.offsetParent !== null); t.focus(); document.execCommand('insertText', false, '${Q_A}') })()`)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null); b?.click() })()`)
  expect(await until(page, `(() => [...document.querySelectorAll('[aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), 'A 流式开始').toBe(true)
  await sleep(4000)

  const dump = await page.evaluate(async () => {
    const m = await import('/src/lib/store.ts')
    const s = m.getState()
    const t = [...document.querySelectorAll('[aria-label="会话流"]')].find(x => x.offsetParent !== null)
    return { transcript: t?.textContent ?? null, sessions: JSON.parse(JSON.stringify(s.aiSessions)), active: s.aiActiveId, convs: s.aiConvs.length }
  })
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(`${OUT}/dump.json`, JSON.stringify(dump, null, 1))
  fs.writeFileSync(`${OUT}/console.log`, consoleLog.join('\n'))
  fs.writeFileSync(`${OUT}/mock.log`, MOCKLOG.join('\n'))
  console.log('PROBE3_OUT=' + OUT)
})
