/**
 * 插件宿主桥（ADR-052）：宿主（本窗口）↔ 沙箱 iframe 的 postMessage RPC。
 * 请求带 id、宿主侧 10 秒超时；每个方法映射到一个权限，白名单外一律拒绝并提示
 * （PRD 文案：插件"{名称}"请求未授权权限：{权限}，已阻止。）。
 * 发送方按 `event.source` 与已登记的 iframe 配对，不信任 origin（沙箱里是 opaque null）。
 */

import type { PluginManifest } from './manifest'

/** 一次桥调用超时（毫秒） */
export const BRIDGE_TIMEOUT_MS = 10_000

/** 方法 → 能力权限。未列出的方法一律拒绝（权限名用方法本身提示） */
export function capabilityFor(method: string): string {
  if (method === 'command.register') return 'commands'
  if (method === 'note.read') return 'note.read'
  if (method === 'note.write') return 'note.write'
  if (method.startsWith('storage.')) return 'settings.storage'
  if (method.startsWith('webdav.')) return 'sync.webdav'
  if (method === 'hub.pull') return 'net.hub'
  if (method.startsWith('picgo.')) return 'net.picgo'
  return method
}

/** PRD 报错文案（逐字对齐：插件"{名称}"请求未授权权限：{权限}，已阻止。） */
export function deniedText(name: string, perm: string): string {
  return `插件"${name}"请求未授权权限：${perm}，已阻止。`
}

export interface RegisteredCommand {
  id: string
  title: string
}

export interface WebdavConfig {
  base_url: string
  username: string
  password_set: boolean
}

export interface WebdavSummary {
  uploaded: number
  downloaded: number
  deletedRemote: number
  deletedLocal: number
  conflicts: { path: string; conflictPath: string; title: string }[]
  errors: string[]
}

export interface Progress {
  done: number
  total: number
  message?: string
}

/** 桥能力的宿主实现，由 PluginPanel 注入（注入即测试可替身） */
export interface PluginDeps {
  readNote(): Promise<{ path: string; title: string; content: string }>
  writeNote(content: string): Promise<boolean>
  storageGet(key: string): Promise<unknown>
  storageSet(key: string, value: unknown): Promise<void>
  storageRemove(key: string): Promise<void>
  webdavGetConfig(): Promise<WebdavConfig>
  webdavSetConfig(config: { base_url: string; username: string }): Promise<void>
  webdavSetPassword(password: string): Promise<void>
  webdavSync(onProgress: (p: Progress) => void): Promise<WebdavSummary>
  /** 信息中心拉一源入库（宿主代执行抓取+解析+写盘；net.hub 权限域，ADR-062） */
  hubPull(source: unknown): Promise<number>
  /** PicGo 受控桥（宿主代执行本机 127.0.0.1 探活/上传；net.picgo 权限域，ADR-062） */
  picgoExec(params: { op?: string; data_url?: string }): Promise<unknown>
  /** 权限拒绝时的界面提示（toast） */
  onDenied(text: string): void
  /** 命令面板登记 */
  registerCommand(command: RegisteredCommand): void
}

/** 宿主侧的一个插件会话 */
export interface PluginSession {
  manifest: PluginManifest
  /** 安装目录 id（桥路由与数据隔离的 key） */
  id: string
  commands: RegisteredCommand[]
  /** 向插件 iframe 推事件 */
  post(message: unknown): void
}

function has(session: PluginSession, perm: string): boolean {
  return session.manifest.permissions.includes(perm)
}

/**
 * 处理插件的一次 RPC。白名单外抛 PRD 文案错误（并触发 onDenied 提示）。
 * deps 由调用方注入：单测传替身，运行时接 store/backend。
 */
export async function handleRequest(session: PluginSession, method: string, params: any, deps: PluginDeps): Promise<unknown> {
  const perm = capabilityFor(method)
  if (!has(session, perm)) {
    const text = deniedText(session.manifest.name, perm)
    deps.onDenied(text)
    throw new Error(text)
  }
  switch (method) {
    case 'command.register': {
      const { id, title } = params ?? {}
      if (typeof id !== 'string' || typeof title !== 'string' || !id || !title) throw new Error('命令需要 id 与 title')
      if (!session.commands.some(c => c.id === id)) session.commands.push({ id, title })
      deps.registerCommand({ id, title })
      return true
    }
    case 'note.read':
      return deps.readNote()
    case 'note.write': {
      if (typeof params?.content !== 'string') throw new Error('note.write 需要 content 字符串')
      return deps.writeNote(params.content)
    }
    case 'storage.get':
      return deps.storageGet(String(params?.key ?? ''))
    case 'storage.set': {
      if (typeof params?.key !== 'string') throw new Error('storage.set 需要 key')
      await deps.storageSet(params.key, params.value ?? null)
      return true
    }
    case 'storage.remove': {
      if (typeof params?.key !== 'string') throw new Error('storage.remove 需要 key')
      await deps.storageRemove(params.key)
      return true
    }
    case 'webdav.getConfig':
      return deps.webdavGetConfig()
    case 'webdav.setConfig': {
      const { base_url, username } = params ?? {}
      if (typeof base_url !== 'string' || typeof username !== 'string') throw new Error('webdav.setConfig 需要 base_url 与 username')
      await deps.webdavSetConfig({ base_url, username })
      return true
    }
    case 'webdav.setPassword': {
      if (typeof params?.password !== 'string') throw new Error('webdav.setPassword 需要 password')
      await deps.webdavSetPassword(params.password)
      return true
    }
    case 'webdav.sync':
      return deps.webdavSync(p => session.post({ nova: 'event', event: 'webdav-progress', ...p }))
    case 'hub.pull': {
      if (!params?.source || typeof params.source !== 'object') throw new Error('hub.pull 需要 source 对象')
      return deps.hubPull(params.source)
    }
    case 'picgo.exec': {
      const op = params?.op === 'upload' ? 'upload' : 'heartbeat'
      if (op === 'upload' && (typeof params?.data_url !== 'string' || !params.data_url)) throw new Error('上传需要图片数据（data_url）')
      return deps.picgoExec({ op, data_url: params?.data_url })
    }
    default:
      throw new Error(`未知的桥方法：${method}`)
  }
}

// ---------- DOM 侧：iframe 会话登记与消息分信 ----------

type Pending = { timer: number }

const sessions = new Map<string, { session: PluginSession; deps: PluginDeps; iframe: HTMLIFrameElement; pending: Map<number, Pending> }>()

export function getSession(id: string): PluginSession | null {
  return sessions.get(id)?.session ?? null
}

function respond(target: Window, id: number, ok: boolean, payload: unknown): void {
  target.postMessage({ nova: 'rpc-result', id, ok, ...(ok ? { result: payload } : { error: payload instanceof Error ? payload.message : String(payload) }) }, '*')
}

let listening = false

function ensureListener(): void {
  if (listening) return
  listening = true
  window.addEventListener('message', event => {
    const entry = [...sessions.values()].find(e => e.iframe.contentWindow === event.source)
    if (!entry) return
    const msg = event.data
    if (!msg || typeof msg !== 'object' || msg.nova !== 'rpc') return
    const { id, method, params } = msg as { id: number; method: string; params?: unknown }
    const win = entry.iframe.contentWindow
    if (!win) return
    // 超时兜底：handleRequest 卡住时 10 秒后给插件一个明确失败；先应答的一方赢，另一方作废
    const timer = window.setTimeout(() => {
      if (entry.pending.delete(id)) respond(win, id, false, new Error('插件桥调用超时'))
    }, BRIDGE_TIMEOUT_MS)
    entry.pending.set(id, { timer })
    handleRequest(entry.session, method, params, entry.deps)
      .then(result => {
        if (entry.pending.delete(id)) {
          window.clearTimeout(timer)
          respond(win, id, true, result)
        }
      })
      .catch(err => {
        if (entry.pending.delete(id)) {
          window.clearTimeout(timer)
          respond(win, id, false, err)
        }
      })
  })
}

/**
 * 登记一个已挂载的插件 iframe。返回注销函数。
 * iframe 的 src 应为 `http://nova-plugin.localhost/<id>/`（协议端由 Rust 供文档与文件）。
 */
export function attachSession(iframe: HTMLIFrameElement, id: string, manifest: PluginManifest, deps: PluginDeps): () => void {
  ensureListener()
  const session: PluginSession = {
    id,
    manifest,
    commands: [],
    post(message) {
      iframe.contentWindow?.postMessage(message, '*')
    },
  }
  sessions.set(id, { session, deps, iframe, pending: new Map() })
  return () => {
    if (sessions.get(id)?.iframe === iframe) sessions.delete(id)
  }
}
