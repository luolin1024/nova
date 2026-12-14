import { contextBridge, ipcRenderer, webFrame } from 'electron'

/**
 * Tauri v2 兼容桥（负责人路线：前端零改）——renderer 的 @tauri-apps/api
 * （core.invoke / Channel / event.listen / window.getCurrentWindow）原样运行，
 * 全部经 window.__TAURI_INTERNALS__ 这个面进 ipcRenderer → main → nova-core sidecar。
 *
 * 关键约束：__TAURI_INTERNALS__ 必须出现在主世界（backend.ts 的 isTauri 与全部 api
 * 直接探测/调用它），contextBridge.exposeInMainWorld 正是把隔离世界的实现暴露为主世界面。
 * Channel 的 toJSON 在主世界求值（contextBridge 代理转发属性访问），序列化出
 * "__CHANNEL__:<id>" 标记；若桥走深拷贝丢原型，则 onEvent 单键 {id} 兜底补同样标记。
 */
const CHANNEL_PREFIX = '__CHANNEL__:'

const callbacks = new Map<number, (payload: unknown) => void>()
let callbackSeq = 1

// sidecar 流式消息与事件回调统一由 main 按 cbid 投递
ipcRenderer.on('__nova:callback', (_event, id: number, payload: unknown) => {
  callbacks.get(id)?.(payload)
})

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  invoke(cmd: string, args: unknown): Promise<unknown> {
    const json = JSON.stringify(args ?? {}, (key, value) => {
      if (
        key === 'onEvent' &&
        value !== null &&
        typeof value === 'object' &&
        'id' in value &&
        typeof value.id === 'number'
      ) {
        return CHANNEL_PREFIX + String(value.id)
      }
      return value
    })
    const envelope = ipcRenderer.invoke('nova:invoke', cmd, json) as Promise<{
      ok: boolean
      value?: unknown
      error?: unknown
    }>
    // 信封转 reject：错误值原样上抛（不包 Error），前端 String(e) 与 Tauri 行为一致
    return envelope.then((r) => {
      if (r.ok) return r.value
      throw r.error
    })
  },

  transformCallback(callback: (payload: unknown) => void, once = false): number {
    const id = callbackSeq++
    callbacks.set(
      id,
      once
        ? (payload) => {
            callbacks.delete(id)
            callback(payload)
          }
        : callback,
    )
    return id
  },

  unregisterCallback(id: number): void {
    callbacks.delete(id)
  },

  // getCurrentWindow()/getCurrentWebview() 的标签面（单窗壳固定 main）
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
})

// @tauri-apps/api/event 的 _unlisten 会同步调它；本壳订阅表在 main
// （plugin:event|unlisten），这里保持接口在位即可。
contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__', {
  unregisterListener(_event: string, _eventId: number): void {},
})

// data-tauri-drag-region（App.tsx / TabStrip / AIPanel 顶条）→ 无框窗拖拽区。
// Tauri 语义 = 仅按住该元素本身拖动（子元素保持可点）：后代一律 no-drag 等价实现。
void webFrame.insertCSS(
  '[data-tauri-drag-region] { -webkit-app-region: drag; user-select: none; cursor: default; }' +
    '[data-tauri-drag-region] * { -webkit-app-region: no-drag; }',
)
// T-115：OS 开路径桥（main → App.tsx）。preload 从零点监听缓冲、App 接线时一次排空——
// 冷启动 argv 路径与 macOS open-file 都可能先于 React 挂载到达，不能丢
const openPathQueue: { dirs: string[]; files: string[] }[] = []
let openPathCb: ((paths: { dirs: string[]; files: string[] }) => void) | null = null
ipcRenderer.on('nova:open-path', (_event, paths: { dirs: string[]; files: string[] }) => {
  if (openPathCb) openPathCb(paths)
  else openPathQueue.push(paths)
})
contextBridge.exposeInMainWorld('__NOVA_SHELL__', {
  onOpenPath(cb: (paths: { dirs: string[]; files: string[] }) => void): void {
    openPathCb = cb
    for (const p of openPathQueue.splice(0)) cb(p)
  },
  // T-115 多窗口：App 在载入完成/切库时上报当前库根（main 据此路由目录命中/文件库外新窗）
  reportVaultRoot(root: string | null): void {
    ipcRenderer.send('nova:vault-root', root)
  },
})
