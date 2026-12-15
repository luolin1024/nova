import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
// 注：本模块刻意不 import electron（node --test 直跑）；壳 / 设置读取的工具住在这，
// electron 侧模块（loopback.ts）反向引用这里。
/** 设置里的 last_vault（只由 remember_vault 写入、必在授权历史名单）；读不到（无设置 / 坏 JSON）返回空串 */
export function readLastVault(novaHome: string): string {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(novaHome, 'settings.json'), 'utf8')) as { last_vault?: string }
    return settings.last_vault ?? ''
  } catch {
    return ''
  }
}
/** T-115 多窗口：nova-asset 回源根按请求窗解析——loopback 的 webRequest 打窗标 __nova_w=<webContentsId>，
 * serve() 据标取该窗 nova:vault-root 上报的库根；找不到窗（无标记 / 窗已关 / 非法标记）回落
 * last_vault，单窗行为与 Tauri 协议期不变。Rust 授权形状不变（root 仍必在授权名单内）。 */
export function assetVaultRoot(roots: Map<number, string>, marker: string | null, novaHome: string): string {
  const wcId = Number(marker)
  return (wcId > 0 && roots.get(wcId)) || readLastVault(novaHome)
}
/**
 * T-58 Webhook 外部事件源（沿剪藏 T-74 的 loopback+token 口径）：
 * 仅绑 127.0.0.1 + 随机端口（不跨机暴露）；token 只查存在性，常量时间比对在 Rust
 * （automation::token_eq 对工作流定义里的令牌逐一比对）；请求体限长 1MB（超限 413，
 * 与 dispatch WEBHOOK_BODY_MAX 同值双层各守一道）；非 POST 405；错路径 404；
 * token 不命中 401；JSON 解析失败 400；sidecar 不在 / 调用失败 503。
 * 一次 POST = 一条 webhook.triggered 事件（载荷 = 请求体 JSON），运行登记在 Rust 侧去重。
 */

/** nova-core sidecar 面的最小接口（结构化类型，测试可注入 mock） */
export interface WebhookSidecar {
  invoke(cmd: string, params: unknown): Promise<unknown>
}

export interface AutomationWebhook {
  /** 127.0.0.1 绑定端口（listening 前为 0） */
  port: number
  /** listening 已触发后 resolve */
  ready: Promise<number>
  close(): void
}

export const WEBHOOK_BODY_MAX = 1_000_000
export const WEBHOOK_PATH = '/automation/webhook'

export function startAutomationWebhook(sidecar: WebhookSidecar, novaHome: string): AutomationWebhook {
  let port = 0
  const server = http.createServer((req, res) => {
    void serve(sidecar, novaHome, req, res)
  })
  const { promise: ready, resolve } = Promise.withResolvers<number>()
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address()
    // listen('127.0.0.1') 的 address() 只会是 TCP 地址对象（null = 未监听，不发生于此回调）
    if (addr && typeof addr === 'object') port = addr.port
    resolve(port)
  })
  return { get port() { return port }, ready, close: () => server.close() }
}

async function serve(sidecar: WebhookSidecar, novaHome: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const raw = (req.url ?? '/').split('?')[0] ?? '/'
  try {
    if (req.method !== 'POST') {
      res.writeHead(raw === WEBHOOK_PATH ? 405 : 404, { Allow: 'POST' })
      res.end()
      return
    }
    if (raw !== WEBHOOK_PATH) {
      res.writeHead(404)
      res.end()
      return
    }
    // token 只查存在性（比对在 Rust；这里省一次 DB 扫描）
    if (!String(req.headers['x-nova-token'] ?? '').trim()) {
      res.writeHead(401)
      res.end()
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let replied = false
    const { promise: bodyPromise, resolve } = Promise.withResolvers<Buffer | null>()
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > WEBHOOK_BODY_MAX) {
        replied = true
        res.writeHead(413)
        res.end()
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(replied ? null : Buffer.concat(chunks)))
    req.on('error', () => resolve(null))
    const body: Buffer | null = await bodyPromise
    if (!body) return // 413 已应答
    let parsed: unknown
    try {
      parsed = JSON.parse(body.toString('utf8') || 'null')
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    // root 与 asset 回源同源：设置里的 last_vault（只由 remember_vault 写入、必在授权历史名单）
    const root = readLastVault(novaHome)
    // Ok(None) 在 dispatch 序列化为 null = token 不命中 → 401；形状不对 / 抛错 = sidecar 侧异常 → 503。
    // 契约 = {started:[...]}；裸数组 = 旧版 sidecar 形状兜底（T-98②：dispatch 曾直接序列化 Vec）
    const r = (await sidecar.invoke('automation_webhook', { root, token: String(req.headers['x-nova-token']), body: parsed })) as { started?: unknown } | unknown[] | null
    const started: unknown[] | null = r === null || r === undefined ? null : Array.isArray(r) ? r : Array.isArray(r.started) ? (r.started as unknown[]) : null
    if (r === null || r === undefined) {
      res.writeHead(401)
      res.end()
      return
    }
    if (!started) {
      res.writeHead(503)
      res.end()
      return
    }
    // 202 Accepted：运行已在 Rust 登记并转后台线程，POST 立即返回
    res.writeHead(202, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ started: started.length }))
  } catch {
    // 越界 / sidecar 不在 / 半途断开：无 UI 文案，HTTP 503（loopback.ts 404 口径的服务化变体）
    if (!res.headersSent) {
      res.writeHead(503)
      res.end()
    } else {
      res.end()
    }
  }
}
