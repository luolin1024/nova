import { app } from 'electron'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { Sidecar } from './sidecar'

/**
 * nova-asset / nova-plugin 的 loopback 回源服务器（阶段 3 段二）：
 * Chromium --host-resolver-rules 把 http://nova-asset.localhost / http://nova-plugin.localhost
 * MAP 到 127.0.0.1:<自由端口>（模块加载期绑定，listening 里设 switch——先于 app ready）。
 * 字节一律经 sidecar __asset_serve / __plugin_serve 回源：路径段校验 / 扩展名白名单 /
 * canonicalize 全在 Rust 安全面。**不能重定向**——assets.ts 的 ASSET_ORIGIN 字节一致是
 * 图片落盘还原（序列化 stripAssetUrls）合同，URL 形态必须与 Tauri 协议期逐字节一致。
 * 响应头沿 Tauri register_uri_scheme_protocol：asset 60s 缓存，plugin 封锁型 CSP + no-store。
 */

interface PluginServe {
  status: number
  content_type: string
  csp: string
  body: string
}

interface AssetServe {
  mime: string
  content: string
}

export interface Loopback {
  /** 127.0.0.1 绑定端口（listening 前为 0） */
  port: number
  /** switch 就绪（listening 已触发）后 resolve */
  ready: Promise<number>
  close(): void
}

export function startLoopback(sidecar: Sidecar, novaHome: string): Loopback {
  let port = 0
  let switchApplied = false
  const applySwitch = (): void => {
    if (switchApplied || !port) return
    switchApplied = true
    app.commandLine.appendSwitch('host-resolver-rules', `MAP nova-asset.localhost 127.0.0.1:${port},MAP nova-plugin.localhost 127.0.0.1:${port}`)
  }
  const server = http.createServer((req, res) => {
    void serve(sidecar, novaHome, req, res)
  })
  const ready = new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      // listen('127.0.0.1') 的 address() 只会是 TCP 地址对象（null = 未监听，不发生于此回调）
      if (addr && typeof addr === 'object') port = addr.port
      applySwitch()
      resolve(port)
    })
  })
  return { get port() { return port }, ready, close: () => server.close() }
}

async function serve(sidecar: Sidecar, novaHome: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const host = String(req.headers.host ?? '').split(':')[0] ?? ''
  const raw = (req.url ?? '/').split('?')[0] ?? '/'
  try {
    if (host === 'nova-plugin.localhost') {
      const r = pluginServeOf(await sidecar.invoke('__plugin_serve', { path: raw }))
      if (!r) throw new Error('plugin serve 响应形状不对')
      res.writeHead(r.status, {
        'Content-Type': r.content_type,
        'Content-Security-Policy': r.csp,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      })
      res.end(Buffer.from(r.body, 'base64'))
      return
    }
    if (host === 'nova-asset.localhost') {
      // root 与 Tauri 协议处理器同源：设置里的 last_vault（只由 remember_vault 写入、必在授权历史名单）
      const root = readLastVault(novaHome)
      const r = assetServeOf(await sidecar.invoke('__asset_serve', { root, path: decodePath(raw) }))
      if (!r) throw new Error('asset serve 响应形状不对')
      res.end(Buffer.from(r.content, 'base64'))
      return
    }
    res.writeHead(404)
    res.end()
  } catch {
    // 越界 / 白名单外 / 不存在 / sidecar 不在：无 UI 文案，HTTP 404（协议期同口径）
    res.writeHead(404)
    res.end()
  }
}

function pluginServeOf(v: unknown): PluginServe | null {
  if (v && typeof v === 'object' && 'status' in v && 'content_type' in v && 'csp' in v && 'body' in v) return v as PluginServe
  return null
}

function assetServeOf(v: unknown): AssetServe | null {
  if (v && typeof v === 'object' && 'mime' in v && 'content' in v) return v as AssetServe
  return null
}

function readLastVault(novaHome: string): string {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(novaHome, 'settings.json'), 'utf8')) as { last_vault?: string }
    return settings.last_vault ?? ''
  } catch {
    return ''
  }
}

function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
