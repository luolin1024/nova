// T-176 最小复现探针：真壳 + 页面直调 ai_relay（不经 AIPanel/UI），数流到渲染层的 delta 块数。
// 判定：delta ≥160 = 壳→渲染层管道健康（复现失败在更高层）；=1 = 壳→渲染回调断（首块后摘除类缺陷）。
import fs from 'node:fs'
import type { Server } from 'node:http'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { launchApp, stopAll, sleep, ROOT } from './helpers'

const RUN = path.resolve(ROOT, 'verify/run-convsicon-1218')
const PORT = 18902
let mock: Server | null = null

const CHUNKS = 160
const TEXT = '苹果通常在秋季成熟，早晚温差利于上色。'

test('ai_relay 直调：渲染层应收满 160 块 delta', async () => {
  const dir = `${RUN}/stage`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(`${dir}/home`, { recursive: true })
  fs.mkdirSync(`${dir}/userdata`, { recursive: true })
  const vault = `${dir}/vault`.replace(/\\/g, '/')
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/a.md`, '# a\n')

  mock = (await import('node:http')).createServer((req, res) => {
    void req
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const timer = setInterval(() => {
      if (i < CHUNKS) {
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: TEXT } }] })}\n\n`)
        i++
      } else {
        clearInterval(timer)
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }, 5)
  })
  await new Promise<void>(r => mock!.listen(PORT, '127.0.0.1', r))
  fs.writeFileSync(`${dir}/home/settings.json`, JSON.stringify({
    ai_connections: [{ id: 'c1', name: '探针', base_url: `http://127.0.0.1:${PORT}/v1`, api_protocol: 'openai' }],
    ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }],
    active_chat_model_id: 'm1',
  }))

  const app = await launchApp(await pickPort(9460), `${dir}/home`, `${dir}/userdata`)
  try {
    const page = app.page
    // 等 window.nova 桥就绪（不需要库装载，IPC 面与库无关）
    await page.waitForFunction(() => 'nova' in window, undefined, { timeout: 30000 })
    const body = JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true })
    const result = await page.evaluate(async arg => {
      // 裸桥面：不经任何应用模块，preload 的 transformCallback + invoke 直调（产物渲染层可跑）
      const nova = (window as unknown as { nova: { invoke(cmd: string, args?: unknown): Promise<unknown>; transformCallback(cb: (p: unknown) => void, once?: boolean): number } }).nova
      const deltas: number[] = []
      let end = false
      const samples: string[] = []
      let callbacks = 0
      const cbid = nova.transformCallback((p: unknown) => {
        callbacks++
        if (samples.length < 4) samples.push(JSON.stringify(p)?.slice(0, 160) ?? 'null')
        // 通知 payload 形状来自 ai-relay 通知行（RelayEvent + stream_key），in 收窄防形状漂移
        if (p && typeof p === 'object' && 'data' in p) deltas.push(1)
        if (p && typeof p === 'object' && 'end' in p) end = true
      })
      const t0 = performance.now()
      await nova.invoke('ai_relay', { profile: 'chat', path: '/v1/chat/completions', body: arg.body, streamKey: 9, onEvent: `__CHANNEL__:${cbid}` })
      const wall = performance.now() - t0
      return { deltas: deltas.length, end, wall: Math.round(wall), callbacks, samples }
    }, { body })
    console.log('PAGE RESULT', JSON.stringify(result, null, 1))
    expect(result.deltas, '渲染层 delta 块数（=1 即壳→渲染回调断）').toBeGreaterThanOrEqual(CHUNKS)
    expect(result.end, 'End 事件到达').toBe(true)
  } finally {
    await stopAll()
    mock?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

async function pickPort(base: number): Promise<number> {
  for (let p = base; p < base + 50; p++) {
    try { await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(500) }); continue } catch {}
    return p
  }
  throw new Error(`${base}+ 无空闲端口`)
}
