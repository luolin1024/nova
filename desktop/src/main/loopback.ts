import { assetVaultRoot } from './automationWebhook.ts'
import { app, ipcMain, session } from 'electron'
import http from 'node:http'
import type { Sidecar } from './sidecar'

/**
 * nova-asset / nova-plugin 的 loopback 回源服务器（阶段 3 段二）：
 * Chromium --host-resolver-rules 把 http://nova-asset.localhost / http://nova-plugin.localhost
 * MAP 到 127.0.0.1:<自由端口>（模块加载期绑定，listening 里设 switch——先于 app ready）。
 * 字节一律经 sidecar __asset_serve / __plugin_serve 回源：路径段校验 / 扩展名白名单 /
 * canonicalize 全在 Rust 安全面。**不能重定向**——assets.ts 的 ASSET_ORIGIN 字节一致是
 * 图片落盘还原（序列化 stripAssetUrls）合同，URL 形态必须与 Tauri 协议期逐字节一致。
 * 响应头沿 Tauri register_uri_scheme_protocol：asset 60s 缓存，plugin 封锁型 CSP + no-store。
 *
 * T-115 多窗口：nova-asset 回源根按请求窗解析——webRequest 在网络层给该窗请求追打
 * `__nova_w=<webContentsId>` 窗标，serve() 据标取该窗 nova:vault-root 上报的库根；找不到窗
 * （无标 / 窗未登记）回落 last_vault，单窗行为不变。打标只发生在在途请求的线上 URL，
 * DOM/序列化里的 URL 形状不受影响（stripAssetUrls 合同不破），Rust 面仍收 {root, path}。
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

/** asset 请求的窗标参数名与 webRequest 过滤器（renderer 生成的 URL 不含窗标，打标在发请求时追加） */
const WINDOW_MARKER = '__nova_w'
const ASSET_URL_FILTER = { urls: ['http://nova-asset.localhost/*'] }

export function startLoopback(sidecar: Sidecar, novaHome: string): Loopback {
  let port = 0
  let switchApplied = false
  // T-115：webContentsId → 该窗当前库根（nova:vault-root 同频道第二监听；index.ts 的窗口态不外泄）
  const roots = new Map<number, string>()
  const onVaultRoot = (event: Electron.IpcMainEvent, root: unknown): void => {
    if (typeof root === 'string' && root) roots.set(event.sender.id, root)
    else roots.delete(event.sender.id)
  }
  ipcMain.on('nova:vault-root', onVaultRoot)
  // 窗标只追打在已登记库根的窗的请求上；重定向会再次进入本钩子，带标 URL 直行（无循环）
  const stampWindow = (details: Electron.OnBeforeRequestListenerDetails, callback: (response: { redirectURL?: string }) => void): void => {
    const wcId = details.webContentsId
    if (wcId && roots.has(wcId) && !details.url.includes(`${WINDOW_MARKER}=`)) {
      callback({ redirectURL: `${details.url}${details.url.includes('?') ? '&' : '?'}${WINDOW_MARKER}=${wcId}` })
      return
    }
    callback({})
  }
  // session 就绪于 app ready（startLoopback 在模块期执行）；窗口本就 ready 后才有请求，时序无缺口
  void app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest(ASSET_URL_FILTER, (details, callback) => stampWindow(details, callback))
  })
  const applySwitch = (): void => {
    if (switchApplied || !port) return
    switchApplied = true
    // 命令行已带的 host-resolver-rules（测试 harness 注入的 MAP 等）合并保留，appendSwitch 同名会整体替换
    const prev = app.commandLine.getSwitchValue('host-resolver-rules')
    const maps = `MAP nova-asset.localhost 127.0.0.1:${port},MAP nova-plugin.localhost 127.0.0.1:${port}`
    app.commandLine.appendSwitch('host-resolver-rules', prev ? `${prev},${maps}` : maps)
  }
  const server = http.createServer((req, res) => {
    void serve(sidecar, novaHome, roots, req, res)
  })
  const { promise: ready, resolve: readyResolve } = Promise.withResolvers<number>()
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address()
    // listen('127.0.0.1') 的 address() 只会是 TCP 地址对象（null = 未监听，不发生于此回调）
    if (addr && typeof addr === 'object') port = addr.port
    applySwitch()
    readyResolve(port)
  })
  return {
    get port() { return port },
    ready,
    close: () => {
      server.close()
      ipcMain.off('nova:vault-root', onVaultRoot)
      void app.whenReady().then(() => {
        session.defaultSession.webRequest.onBeforeRequest(ASSET_URL_FILTER, null)
      })
    },
  }
}

async function serve(sidecar: Sidecar, novaHome: string, roots: Map<number, string>, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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
      const u = new URL(req.url ?? '/', 'http://nova-asset.localhost')
      // root 与 Tauri 协议处理器同源：多窗按窗解析（窗标 → 该窗 nova:vault-root 上报的库根），单窗回落 last_vault
      const root = assetVaultRoot(roots, u.searchParams.get(WINDOW_MARKER), novaHome)
      const r = assetServeOf(await sidecar.invoke('__asset_serve', { root, path: decodePath(u.pathname) }))
      if (!r) throw new Error('asset serve 响应形状不对')
      // Tauri 协议期同款响应头：Rust 算好的 mime 直用 + asset 60s 私有缓存（不嗅探、不每次重绘回源）
      res.writeHead(200, { 'Content-Type': r.mime, 'Cache-Control': 'private, max-age=60' })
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

function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
