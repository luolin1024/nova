// T-176 FunTest 探针（临时，跑完归档 verify/archive/）：复刻 sessionbg BG-①②⑤，
// 采样 A 句柄消息轨迹（切换前/后），失败点 dump 全量 store 状态。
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
const OUT = path.resolve(ROOT, 'verify/run-functest-t176-1218/probe-bg.json')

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

const deepProbe = (page: Page) =>
  page.evaluate(async () => {
    const m = await import('/src/lib/store.ts')
    const s = m.getState()
    const handles: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(s.aiSessions)) {
      handles[k] = {
        conv: v.conversationId,
        streaming: v.streaming,
        error: v.error,
        msgs: (v.messages ?? []).map(m2 => ({ role: m2.role, len: (m2.content ?? '').length })),
      }
    }
    return { active: s.aiActiveId, handles, convs: s.aiConvs.map(c => ({ id: c.id, t: c.title })), convsErr: s.aiConvsError }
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

test('probe BG-①②⑤ 轨迹', async () => {
  const dir = `${RUN}/e2e-stage/tprobe`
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
  await page.evaluate(`(() => { const t = [...document.querySelectorAll('textarea')].find(x => x.offsetParent !== null); t.focus(); document.execCommand('insertText', false, '${Q_A}') })()`)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null); b?.click() })()`)
  expect(await until(page, `(() => [...document.querySelectorAll('section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答A')) ? true : null`, 20000, 300), 'A 流式开始').toBe(true)
  const aKey = Object.entries((await deepProbe(page)).handles as Record<string, { streaming: boolean }>).find(([, h]) => h.streaming)?.[0] ?? ''

  // 切换前采样 4s：应持续增长
  const before: unknown[] = []
  for (let i = 0; i < 8; i++) {
    await sleep(500)
    const p = (await deepProbe(page)).handles[aKey] as { streaming: boolean; msgs: { role: string; len: number }[] }
    before.push({ t: i * 0.5, streaming: p.streaming, msgs: p.msgs.map(x => `${x.role}:${x.len}`) })
  }

  await page.evaluate(`(() => { const b = [...document.querySelectorAll('aside[aria-label="AI 坞"] button, section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '＋ 新对话' && x.offsetParent !== null); b?.click() })()`)
  await until(page, `(() => { const t = document.querySelector('[aria-label="会话流"]'); return t && t.offsetParent !== null && !t.textContent.includes('答A') })()`, 10000, 200)
  await page.evaluate(`(() => { const t = [...document.querySelectorAll('textarea')].find(x => x.offsetParent !== null); t.focus(); document.execCommand('insertText', false, '${Q_B}') })()`)
  await page.evaluate(`(() => { const b = [...document.querySelectorAll('section[aria-label="会话"] button')].find(x => (x.textContent ?? '').trim() === '发送' && x.offsetParent !== null); b?.click() })()`)
  expect(await until(page, `(() => [...document.querySelectorAll('section[aria-label="会话"] [aria-label="会话流"]')].find(t => t.offsetParent !== null)?.textContent?.includes('答B')) ? true : null`, 20000, 300), 'B 流式开始').toBe(true)

  // 切换后采样 6s：断言点（a1/a2）发生在头 2.5s 内
  const after: unknown[] = []
  for (let i = 0; i < 12; i++) {
    await sleep(500)
    const p = (await deepProbe(page)).handles as Record<string, { streaming: boolean; msgs: { role: string; len: number }[] }>
    after.push({ t: i * 0.5, [aKey]: p[aKey] && { streaming: p[aKey].streaming, msgs: p[aKey].msgs.map(x => `${x.role}:${x.len}`) }, keys: Object.keys(p) })
  }
  const final = await deepProbe(page)
  fs.writeFileSync(OUT, JSON.stringify({ aKey, before, after, final }, null, 2))
  console.log('PROBE_OUT=' + OUT)
})
