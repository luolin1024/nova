// 前端唯一 IPC 面：命令与事件全部经 preload 暴露的 window.nova（主世界壳桥）进
// ipcRenderer → main（原生命令表 / nova-core sidecar 分流）。机制：
// - invoke 信封 {ok,value}/{ok,error} 由 preload 转 reject（错误值原样上抛，不包 Error）；
// - 回调经 transformCallback 登记（cbid），main 按 cbid 经 __nova:callback 投递；
// - 流式命令的 Channel 序列化为 "__CHANNEL__:<id>" 标记，壳按 stream_key 同键路由流事件。
// 浏览器预览无此面：调用方以 backend.isDesktop 分流到演示回退。

export type UnlistenFn = () => void

/** 主世界壳桥面（desktop/src/preload 的 exposeInMainWorld('nova')） */
interface NovaBridge {
  invoke(cmd: string, args?: unknown): Promise<unknown>
  // payload 用 never：壳只按 cbid 回投本侧登记的回调，回调形参由登记处自行收窄
  transformCallback(callback: (payload: never) => void, once?: boolean): number
}

declare global {
  interface Window {
    nova?: NovaBridge
  }
}

// 调用时取（模块加载早于任何 window 桩：node --test 里 window 由测试进程后置注入）
function bridge(): NovaBridge {
  const b = window.nova
  if (!b) throw new Error('桌面壳 IPC 不可用（window.nova 缺失）')
  return b
}

const NO_BRIDGE = '桌面壳 IPC 不可用（window.nova 缺失）'

export function invoke<T = unknown>(cmd: string, args?: unknown): Promise<T> {
  const b = window.nova
  // 无壳 = 异步拒绝（与旧 invoke 同口径：浏览器预览/Node 桩里未守卫的调用不炸调用栈）
  if (!b) return Promise.reject(new Error(NO_BRIDGE))
  return b.invoke(cmd, args) as Promise<T>
}

/** 事件订阅：handler 收 { event, id, payload }（id = 订阅 id）；返回退订函数。
 * 订阅表在壳 main（plugin:event|listen），随窗销毁统一回收，单窗会话期内不做摘除 */
export function listen<T = unknown>(
  event: string,
  handler: (e: { event: string; id: number; payload: T }) => void,
): Promise<UnlistenFn> {
  const b = window.nova
  if (!b) return Promise.reject(new Error(NO_BRIDGE))
  const cbid = b.transformCallback(handler)
  return b.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler: cbid }).then(() => () => {})
}

/** 流式命令的进度通道：JSON 序列化为 "__CHANNEL__:<id>" 标记；onmessage 可在构造后赋值 */
export class Channel<T = unknown> {
  id: number
  #callback: (response: T) => void

  constructor(callback?: (response: T) => void, once = false) {
    this.#callback = callback ?? (() => {})
    // 登记转发跳板：onmessage 后置赋值对已登记的 cbid 同样生效；once 语义在壳（首投递即摘除）。
    // 壳按 api Channel 的 index 合同投递流式帧：sidecar 泵发 {index, message}（sidecar.ts:192），
    // 收尾帧 {index, end:true}（sidecar.ts:206）；原生命令（native.ts updater 等）直投裸 payload。
    // Tauri 原版 Channel 在此层解包 + 按 index 重排——壳单流按序泵发，解包即可，无需缓冲。
    // （漏解包 = piRuntime 收到 {index,message} 包裹，event.type 恒 undefined，首事件即关流——
    //  多块流全部断在第一块，2026-12-18 T-176 FuncTest 定位，T-174 引入）
    this.id = bridge().transformCallback(x => {
      if (x !== null && typeof x === 'object' && 'index' in x && 'message' in x) {
        // message 由壳包入的原始 payload，形状即 T（发送点 sidecar.ts 唯一，合同受 protocol.test 钉死）
        const frame = x as { index: number; message: T }
        this.#callback(frame.message)
      } else {
        this.#callback(x as T)
      }
    }, once)
  }

  get onmessage(): (response: T) => void {
    return this.#callback
  }

  set onmessage(handler: (response: T) => void) {
    this.#callback = handler
  }

  toJSON(): string {
    return `__CHANNEL__:${this.id}`
  }
}

// ---------- 窗口面（单窗壳固定 main；命令路由在壳 native.ts 的 plugin:window|*） ----------

export interface NovaWindow {
  /** 窗口尺寸变化（壳广播 nova://resize，payload = 内容区物理像素） */
  onResized(handler: () => void): Promise<UnlistenFn>
  isMaximized(): Promise<boolean>
  minimize(): Promise<void>
  toggleMaximize(): Promise<void>
  close(): Promise<void>
}

export function getCurrentWindow(): NovaWindow {
  return {
    onResized: handler => listen('nova://resize', () => handler()),
    isMaximized: () => invoke<boolean>('plugin:window|is_maximized'),
    minimize: () => invoke('plugin:window|minimize'),
    toggleMaximize: () => invoke('plugin:window|toggle_maximize'),
    close: () => invoke('plugin:window|close'),
  }
}
