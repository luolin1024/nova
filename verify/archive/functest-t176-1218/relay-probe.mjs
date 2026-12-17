// T-176 直连探针：绕过壳与渲染层，行协议直戳 QA core 的 ai_relay。
// 判定：core 能否把 mock 的 ~160 块全部吐到 stdout（首块后冻结 = core/环境层问题；全量到达 = 问题在壳/渲染层）。
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CORE = 'D:/navo-target-qa/debug/nova-core.exe'
const PORT = 18901
const CHUNKS = 160
const CHUNK_TEXT = '苹果通常在秋季成熟，早晚温差利于上色。' // 18 字 → 160 块 ≈ 2880 字

const seen = { status: 0, chunk: 0, end: 0, other: 0 }
let firstChunkAt = 0
let lastChunkAt = 0
const t0 = Date.now()

// ① 本地 mock（openai SSE：160 块，块间 5ms，再 [DONE]）
const mock = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    let i = 0
    const timer = setInterval(() => {
      if (i < CHUNKS) {
        send({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: CHUNK_TEXT } }] })
        i++
      } else {
        clearInterval(timer)
        send({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {} }] })
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }, 5)
  })
})
mock.listen(PORT, '127.0.0.1', () => console.log(`mock up :${PORT}`))

// ② 隔离 NOVA_HOME（active chat 连接指向 mock）
const home = mkdtempSync(join(tmpdir(), 'nova-relay-probe-'))
writeFileSync(join(home, 'settings.json'), JSON.stringify({
  ai_connections: [{ id: 'c1', name: '探针连接', base_url: `http://127.0.0.1:${PORT}/v1`, api_protocol: 'openai' }],
  ai_models: [{ id: 'm1', connection_id: 'c1', kind: 'chat', model: 'mock-chat', thinking: 'off', ctx_limit: 0 }],
  active_chat_model_id: 'm1',
}))

// ③ 行协议直戳 ai_relay
const child = spawn(CORE, [], { env: { ...process.env, NOVA_HOME: home, NOVA_CORE_LOG: 'off' }, stdio: ['pipe', 'pipe', 'pipe'] })
child.stdout.setEncoding('utf8')
let buf = ''
child.stdout.on('data', d => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { seen.other++; continue }
    if (msg.event === 'ai-relay') {
      const p = msg.payload ?? {}
      if (p.status !== undefined) seen.status++
      else if (p.data !== undefined) { seen.chunk++; if (!firstChunkAt) firstChunkAt = Date.now() - t0; lastChunkAt = Date.now() - t0 }
      else if (p.end) seen.end++
    } else if (msg.id !== undefined) {
      console.log('response:', line.slice(0, 200))
    } else seen.other++
  }
})
child.stderr.on('data', d => console.log('stderr:', String(d).slice(0, 200)))

setTimeout(() => {
  const body = JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true })
  const req = JSON.stringify({ id: 1, method: 'ai_relay', params: { profile: 'chat', path: '/v1/chat/completions', body, stream_key: 7 } })
  child.stdin.write(req + '\n')
  console.log('request sent')
}, 1500)

setTimeout(() => {
  console.log(`RESULT chunks=${seen.chunk}/${CHUNKS} status=${seen.status} end=${seen.end} other=${seen.other}`)
  console.log(`timing firstChunk=${firstChunkAt}ms lastChunk=${lastChunkAt}ms wall=${Date.now() - t0}ms`)
  child.kill()
  mock.close()
  rmSync(home, { recursive: true, force: true })
  process.exit(seen.chunk >= CHUNKS ? 0 : 1)
}, 20000)
