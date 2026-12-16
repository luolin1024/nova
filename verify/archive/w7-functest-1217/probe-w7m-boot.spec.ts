// 一次性探针（W7-M 补证②）：真配置（保存并连接→钥匙串）→ 重启 → 不开视图直接推消息 = 后台长连接自证
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import type { Socket } from 'node:net'
import crypto from 'node:crypto'
import { test, expect } from '@playwright/test'
import { ROOT, stage, launchApp, stopAll, until, dismissConsent, waitMounted, writeHomeConfig, seedAi, sleep, startMockAI, shot } from './helpers'

function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(len, 2)
  return Buffer.concat([header, payload])
}

function fakeFeishu() {
  type Feishu = { api: string; base: string; push(text: string, msgId: string): number; replies: { at: number; text: string }[]; close(): Promise<void> }
  const { promise, resolve } = Promise.withResolvers<Feishu>()
  const replies: { at: number; text: string }[] = []
  const sockets: Socket[] = []
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () => {
      const url = req.url ?? ''
      if (url.includes('/callback/ws/endpoint')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: { URL: `ws://127.0.0.1:${(srv.address() as { port: number }).port}/ws`, ServiceID: 12 } }))
      } else if (url.includes('/auth/v3/tenant_access_token')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-e2e' }))
      } else if (url.includes('/im/v1/messages')) {
        const payload = JSON.parse(body || '{}')
        replies.push({ at: Date.now(), text: payload.content ? String(JSON.parse(payload.content).text ?? '') : '' })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, data: {} }))
      } else {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
      }
    })
  })
  srv.on('upgrade', (req, socket: Socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    sockets.push(socket)
    socket.on('close', () => { const i = sockets.indexOf(socket); if (i >= 0) sockets.splice(i, 1) })
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 2) return
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + len) return
        let payload = buf.subarray(off + maskLen, off + maskLen + len)
        if (masked) {
          const mask = buf.subarray(off, off + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        }
        buf = buf.subarray(off + maskLen + len)
        if (opcode === 0x8) socket.end()
        if (opcode === 0x9) socket.write(Buffer.from([0x8a, 0x00]))
        if (opcode === 0x1) {
          try {
            const v = JSON.parse(payload.toString('utf8'))
            if (v.type === 'auth') socket.write(wsFrame(JSON.stringify({ type: 'auth', code: 0 })))
          } catch { /* 非 JSON 帧忽略 */ }
        }
      }
    })
  })
  srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as { port: number }).port
    resolve({
      api: `http://127.0.0.1:${port}`,
      base: `http://127.0.0.1:${port}`,
      push: (text, msgId) => {
        const at = Date.now()
        const frame = {
          type: 'event',
          headers: { event_type: 'im.message.receive_v1' },
          payload: { event: { sender: { sender_id: { open_id: 'ou_e2e' } }, message: { chat_type: 'p2p', chat_id: 'oc_e2e', message_id: msgId, message_type: 'text', content: JSON.stringify({ text }) } } },
        }
        const sock = sockets[sockets.length - 1]
        console.log('PROBE-PUSH >>> sockets at push time =', sockets.length)
        sock?.write(wsFrame(JSON.stringify(frame)))
        return at
      },
      replies,
      close: () => new Promise(r => srv.close(() => r())),
    })
  })
  return promise
}

const setInput = (label: string, value: string) => `(() => {
  const el = document.querySelector('[aria-label="${label}"]')
  if (!el) return false
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  set.call(el, ${JSON.stringify(value)})
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return true
})()`

test('probe w7m boot-reconnect v2', async () => {
  test.setTimeout(420_000)
  const AI_PORT = 18646
  const { home, userdata, dir } = stage('probe-w7m-boot2')
  const vault = `${dir}/vault`
  fs.mkdirSync(`${vault}/pages`, { recursive: true })
  fs.writeFileSync(`${vault}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHomeConfig(home, vault)
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: ['后台回答'] })
  const feishu = await fakeFeishu()
  const MY_CORE = path.join(ROOT, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe')
  const env = { NOVA_CORE_CMD: MY_CORE, NOVA_MSG_FEISHU_API: feishu.api, NOVA_MSG_FEISHU_WS: feishu.base }
  // 第一段：UI 配置飞书（凭据进钥匙串），确认已连接，退出
  const app1 = await launchApp(9483, home, userdata, env)
  const page1 = app1.page
  try {
    await until(page1, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page1)
    await page1.evaluate(`document.querySelector('[aria-label="消息通道"]')?.click()`)
    await until(page1, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000, 300)
    await page1.evaluate(`document.querySelector('[aria-label="健康条 飞书机器人"]').click()`)
    await until(page1, `!!document.querySelector('[aria-label="App ID"]')`, 10000, 300)
    await page1.evaluate(setInput('App ID', 'cli_a'))
    await page1.evaluate(setInput('App Secret', 's3cret'))
    await page1.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '保存并连接')?.click()`)
    expect(await until(page1, `document.body.textContent.includes('已连接')`, 30000, 500), '首次连接建立').toBeTruthy()
  } finally {
    await stopAll()
  }
  // 第二段：重启，全程不开消息视图，15s 后直接推
  const app2 = await launchApp(9483, home, userdata, env)
  const page2 = app2.page
  try {
    await until(page2, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page2)
    await sleep(15000)
    const t0 = feishu.push('后台连接探针二', 'om_boot_2')
    const deadline = t0 + 30000
    while (feishu.replies.length < 1 && Date.now() < deadline) await sleep(300)
    console.log('PROBE-BOOT-RECONNECT >>>', feishu.replies.length >= 1 ? `REPLIED in ${feishu.replies[0].at - t0}ms（重启后后台长连接自启，零视图交互）` : 'NO-REPLY（重启后长连接未自启）')
    await shot(page2, 'probe-w7m-boot2')
  } finally {
    aiSrv.close()
    await stopAll()
    await feishu.close()
  }
})
