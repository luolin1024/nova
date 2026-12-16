// 场景三十七（T-163 消息通道 P1）：三渠道收敛 + md 归档 + 入口真桌面自证。
// s37a UI 面：AC1 命令面板「打开消息通道」/ AC7 顶栏一击 + 健康条 3 行 / 遗留渠道灰显可删 /
//          wecom 保存即测（env 缝假服务）+ 仅推送徽标 / 归档开关在位。
// s37b 全链：假飞书长连接（HTTP endpoint 申请 + 手写 WS 帧）→ 入站 → 假 AI 流式 → 回发捕获，
//          十轮实测端到端时延 p90（AC7 ≤10s）；AC2 归档文件/frontmatter/双消息/十轮十段无重复；
//          AC5 红线：除 消息/ 外零新增库文件（入站环不写盘，Diff 门回归面由 cargo
//          agent_gateway deny 清单单测钉死，见 REPORT）。
// mp/wxpersonal 渠道已删：旧 A2 三渠道表单规格（s37-msg-a2.spec.ts）随之退役。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import type { Socket } from 'node:net'
import crypto from 'node:crypto'
import { test, expect } from '@playwright/test'
import { ROOT, stage, launchApp, stopAll, until, dismissConsent, writeHomeConfig, seedAi, sleep, startMockAI, shot } from './helpers'

const PORT_A = 9444
const PORT_B = 9445
const AI_PORT = 18634
const MY_CORE = path.join(ROOT, 'app', 'src-tauri', 'target', 'debug', 'nova-core.exe')

/** 本地假 HTTP 服务（每连接一请求）：url→[状态码, JSON] 前缀匹配 */
function fake(handlers: Record<string, () => [number, string]>): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  const srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () => {
      const h = Object.entries(handlers).find(([p]) => (req.url ?? '').includes(p))
      const [code, out] = h ? h[1]() : [404, '{}']
      res.writeHead(code, { 'content-type': 'application/json', connection: 'close' })
      res.end(out)
    })
  })
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address()
    resolve(typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : '')
  })
  return promise
}

/** 手写 WS 文本帧（服务端出帧不掩码；小载荷单帧） */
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

/** 假飞书长连接：POST /callback/ws/endpoint 给 ws 地址；upgrade 握手后收 auth 发确认，
 *  push() 推 im.message.receive_v1 事件；/im/v1/messages 捕获回发（时间戳进 replies） */
function fakeFeishu(): Promise<{
  api: string
  base: string
  port: number
  push(text: string, msgId: string): number
  replies: { at: number; text: string }[]
  close(): Promise<void>
}> {
  const { promise, resolve } = Promise.withResolvers<{
    api: string
    base: string
    port: number
    push(text: string, msgId: string): number
    replies: { at: number; text: string }[]
    close(): Promise<void>
  }>()
  const replies: { at: number; text: string }[] = []
  let seq = 0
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
    socket.on('close', () => {
      const i = sockets.indexOf(socket)
      if (i >= 0) sockets.splice(i, 1)
    })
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
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          off = 10
        }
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
        if (opcode === 0x9) socket.write(Buffer.from([0x8a, 0x00])) // pong
        if (opcode === 0x1) {
          const text = payload.toString('utf8')
          try {
            const v = JSON.parse(text)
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
      port,
      push: (text, msgId) => {
        const at = Date.now()
        const sock = sockets[sockets.length - 1]
        const frame = {
          type: 'event',
          headers: { event_type: 'im.message.receive_v1' },
          payload: {
            event: {
              sender: { sender_id: { open_id: 'ou_e2e' } },
              message: { chat_type: 'p2p', chat_id: 'oc_e2e', message_id: msgId, message_type: 'text', content: JSON.stringify({ text }) },
            },
          },
        }
        sock?.write(wsFrame(JSON.stringify(frame)))
        return at
      },
      replies,
      close: () => new Promise(r => srv.close(() => r())),
    })
  })
  const sockets: Socket[] = []
  // upgrade 里拿不到外层数组引用前先建好：srv.on 回调闭包引用 sockets（声明提升顺序：数组在此）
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

const clickText = (text: string) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '${text}')?.click()`

test('s37a T-163：命令面板/顶栏入口 + 健康条 3 行 + 遗留渠道灰显可删 + wecom 仅推送保存即测', async ({}, testInfo) => {
  test.setTimeout(420_000)
  const { home, userdata, dir } = stage('s37a')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  // 存量残留：老库 mp 渠道配置（T-163 §7：灰显「已停止支持」，可删除，不静默删）
  writeHomeConfig(home, VAULT, {
    messaging_archive_enabled: false,
    channels: [{ id: 'ch9', kind: 'mp', name: '旧公众号', enabled: true, created_at: 1, last_active_at: null }],
  })
  const wecomApi = await fake({
    '/gettoken': () => [200, JSON.stringify({ access_token: 'wtok', expires_in: 7200 })],
    '/message/send': () => [200, JSON.stringify({ errcode: 0, errmsg: 'ok' })],
  })
  const app = await launchApp(PORT_A, home, userdata, { NOVA_CORE_CMD: MY_CORE, NOVA_MSG_WECOM_API: wecomApi })
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)

    // ---- AC1：命令面板输入「消息」命中「打开消息通道」，run 打开视图 ----
    await page.keyboard.press('Control+Shift+P')
    await until(page, `!!document.querySelector('[aria-label="命令面板"]')`, 15000, 300)
    await page.keyboard.type('消息')
    const option = await until(page, `[...document.querySelectorAll('[role="option"]')].some(o => o.textContent.trim() === '打开消息通道')`, 10000, 300)
    expect(option, '命令面板命中「打开消息通道」').toBeTruthy()
    await shot(page, 's37a-ac1-palette.png')
    await page.evaluate(`[...document.querySelectorAll('[role="option"]')].find(o => o.textContent.trim() === '打开消息通道').click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000, 300), '命令 run 打开视图').toBeTruthy()

    // ---- AC7：健康条渲染 3 行（支持渠道一行一渠道）；存量残留另有灰显行（PRD §7）----
    const healthRows = await page.evaluate(`[...document.querySelectorAll('[aria-label^="健康条 "]')].filter(b => !b.className.includes('opacity-60')).length`)
    expect(healthRows, `支持渠道健康条 3 行（实得 ${healthRows}）`).toBe(3)
    const labels = await page.evaluate(`[...document.querySelectorAll('[aria-label^="健康条 "]')].map(b => b.getAttribute('aria-label'))`)
    expect(labels.join('')).toContain('飞书机器人')
    expect(labels.join('')).toContain('QQ 机器人')
    expect(labels.join('')).toContain('企业微信')
    // 顶栏一击（order 12 既有入口，保留）：先切走再点回来
    await page.evaluate(`document.querySelector('[aria-label="主页"]').click()`)
    await page.evaluate(`document.querySelector('[aria-label="消息通道"]').click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000, 300), '顶栏一击进视图').toBeTruthy()
    await shot(page, 's37a-ac7-health.png')

    // ---- 遗留渠道：mp 行灰显「已停止支持」，展开仅删除，删后消失（不静默，用户手删）----
    const legacyRow = await page.evaluate(`(() => {
      const row = document.querySelector('[aria-label="健康条 公众号"]')
      return row ? row.textContent : null
    })()`)
    expect(legacyRow, 'mp 存量配置保留为灰显行').toBeTruthy()
    expect(legacyRow).toContain('已停止支持')
    await page.evaluate(`document.querySelector('[aria-label="健康条 公众号"]').click()`)
    expect(await until(page, `document.body.textContent.includes('已停止支持（不再可配置')`, 10000, 300), '遗留说明卡').toBeTruthy()
    await page.evaluate(clickText('删除'))
    await page.evaluate(clickText('确认删除？'))
    expect(await until(page, `!document.querySelector('[aria-label="健康条 公众号"]')`, 15000, 300), '遗留渠道删除收口').toBeTruthy()
    // 设置持久化：mp 行真的离开 channels 段（用户主动删，非 sanitize 静默删）
    const chans = await page.evaluate(`(async () => (await window.__TAURI_INTERNALS__.invoke('msg_channels', {})).channels.map(c => c.kind))()`)
    expect(chans.join(',')).not.toContain('mp')

    // ---- wecom：展开配置 → 三件凭据 → 保存并连接（保存即测真打假服务）→ 仅推送徽标 ----
    await page.evaluate(`document.querySelector('[aria-label="健康条 企业微信"]').click()`)
    expect(await until(page, `!!document.querySelector('[aria-label="企业 ID"]')`, 10000, 300), 'wecom 三件表单换面').toBeTruthy()
    expect(await page.evaluate(`!!document.querySelector('[aria-label="AgentId"]')`), 'AgentId 字段').toBeTruthy()
    await page.evaluate(setInput('企业 ID', 'corp1'))
    await page.evaluate(setInput('应用 Secret', 'sec'))
    await page.evaluate(setInput('AgentId', '1000002'))
    await page.evaluate(clickText('保存并连接'))
    expect(await until(page, `document.querySelectorAll('[aria-label="仅推送徽标"]').length >= 1`, 20000, 300), '通道卡出现（仅推送徽标）').toBeTruthy()
    expect(await until(page, `document.body.textContent.includes('仅推送：可推送通知')`, 15000, 300), '仅推送驻留状态上报').toBeTruthy()
    await page.evaluate(clickText('测试连接'))
    expect(await until(page, `document.body.textContent.includes('「企业微信」连接成功')`, 20000, 300), '测试连接真往返假服务（env 缝）').toBeTruthy()
    await shot(page, 's37a-wecom-push.png')

    // ---- 归档开关在位且默认关（AC4 UI 面；写入语义在 s37b/cargo 单测）----
    expect(await page.evaluate(`!!document.querySelector('[aria-label="消息归档开关"]')`), '归档开关在位').toBeTruthy()
    expect(await page.evaluate(`document.querySelector('[aria-label="消息归档开关"]').checked`), '默认关闭').toBe(false)
    expect(await page.evaluate(`!document.querySelector('[aria-label="健康条 个人微信"]') && !document.querySelector('[aria-label="健康条 公众号"]')`), '删除后 mp/wxpersonal 行不再出现').toBeTruthy()
  } finally {
    await stopAll()
  }
})

test('s37b T-163：假飞书全链十轮——归档 md/水位/无重复（AC2）+ 端到端时延 p90（AC7 ≤10s）+ 除 消息/ 零写盘（AC5）', async ({}, testInfo) => {
  test.setTimeout(600_000)
  const { home, userdata, dir } = stage('s37b')
  const VAULT = `${dir}/vault`
  fs.mkdirSync(`${VAULT}/pages`, { recursive: true })
  fs.writeFileSync(`${VAULT}/pages/主页.md`, '# 主页\n\n启动默认打开的笔记。\n')
  await sleep(1200)
  writeHomeConfig(home, VAULT, { messaging_archive_enabled: true })
  seedAi(home, { base_url: `http://127.0.0.1:${AI_PORT}/v1`, chat_model: 'mock-chat' })

  const ROUNDS = 10
  // 零填充：问题1 是 问题10 的子串——断言「恰一次」需要文本互不为子串
  const answers = Array.from({ length: ROUNDS }, (_, i) => `回答${String(i + 1).padStart(2, '0')}`)
  const { server: aiSrv } = await startMockAI(AI_PORT, { chatAnswers: answers, streamDelay: 5 })
  const feishu = await fakeFeishu()

  const app = await launchApp(PORT_B, home, userdata, {
    NOVA_CORE_CMD: MY_CORE,
    NOVA_MSG_FEISHU_API: feishu.api,
    NOVA_MSG_FEISHU_WS: feishu.base,
  })
  const page = app.page
  try {
    await until(page, `!!document.querySelector('.ProseMirror')`, 60000, 500)
    await dismissConsent(page)
    // AC5 基线：入站前的库文件快照
    const before = listFiles(VAULT)

    // 先配一个 feishu 通道（凭据走假服务，保存即测也应通过）
    await page.evaluate(`document.querySelector('[aria-label="消息通道"]')?.click()`)
    await until(page, `!!document.querySelector('[aria-label="消息通道视图"]')`, 15000, 300)
    await page.evaluate(`document.querySelector('[aria-label="健康条 飞书机器人"]').click()`)
    await until(page, `!!document.querySelector('[aria-label="App ID"]')`, 10000, 300)
    await page.evaluate(setInput('App ID', 'cli_a'))
    await page.evaluate(setInput('App Secret', 's3cret'))
    await page.evaluate(clickText('保存并连接'))
    // 长连接真建立：sidecar 状态卡上报「已连接」（ws 已连假服务）
    expect(await until(page, `document.body.textContent.includes('已连接')`, 30000, 500), '飞书长连接已建立（假服务）').toBeTruthy()

    // 十轮入站：推事件 → 等回发（假服务捕获）→ 记时延
    const latencies: number[] = []
    for (let i = 0; i < ROUNDS; i++) {
      const t0 = feishu.push(`问题${String(i + 1).padStart(2, '0')}`, `om_e2e_${i + 1}`)
      const deadline = t0 + 30000
      while (feishu.replies.length <= i && Date.now() < deadline) await sleep(200)
      expect(feishu.replies.length, `第 ${i + 1} 轮收到回发`).toBe(i + 1)
      expect(feishu.replies[i].text).toBe(answers[i])
      latencies.push(feishu.replies[i].at - t0)
    }
    latencies.sort((a, b) => a - b)
    const p90 = latencies[Math.ceil(0.9 * latencies.length) - 1]
    console.log('S37B-LATENCY', JSON.stringify({ latencies, p90 }))
    expect(p90, `端到端时延 p90=${p90}ms ≤ 10000ms`).toBeLessThanOrEqual(10000)
    await shot(page, 's37b-latency.png')

    // AC2：归档文件在位——frontmatter 五字段 + 十轮十段 + 无重复行
    const file = path.join(VAULT, '消息', '飞书机器人-ou_e2e.md')
    expect(fs.existsSync(file), `归档档在位：${file}`).toBeTruthy()
    const md = fs.readFileSync(file, 'utf-8')
    for (const key of ['source: messaging', 'channel: feishu', 'peer: oc_e2e', 'sender: ou_e2e', 'created: ']) {
      expect(md.includes(key), `frontmatter 含 ${key}`).toBeTruthy()
    }
    expect(md.match(/^### /gm)?.length, `十轮十段（实得 ${md.match(/^### /gm)?.length}）`).toBe(ROUNDS)
    for (let i = 0; i < ROUNDS; i++) {
      const q = `问题${String(i + 1).padStart(2, '0')}`
      expect(md.split(`> ${q}`).length, `${q} 恰一次（无重复行）`).toBe(2)
      expect(md.split(answers[i]).length).toBe(2)
    }
    expect(md.match(/^---$/gm)?.length).toBe(2, 'frontmatter 只有一份（append-only 不重写头）')

    // AC5 红线回归面：除 消息/ 归档外零新增库文件（入站 AI 环不写任何库文件）
    const after = listFiles(VAULT)
    const added = after.filter(f => !before.includes(f))
    expect(added.every(f => f.startsWith('消息/')), `除 消息/ 外零新增：${added.join(', ')}`).toBeTruthy()
  } finally {
    await stopAll()
    await feishu.close()
    aiSrv.close()
  }
})

/** 库内文件清单（相对路径，跳过 .nova 索引目录） */
function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.nova' || e.name.startsWith('.')) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(path.relative(root, p).replaceAll('\\', '/'))
    }
  }
  walk(root)
  return out
}
