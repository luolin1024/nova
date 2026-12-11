import type { WebContents } from 'electron'
/** @tauri-apps/api/event listen 的 target 形参（v2 事件目标） */
interface EventTargetSpec {
  kind?: string
  label?: string
}

interface Subscription {
  id: number
  event: string
  target: EventTargetSpec | undefined
  cbid: number
  wc: WebContents
}

/**
 * 事件总线：renderer 的 plugin:event|listen/unlisten 注册面 + sidecar/窗口事件广播。
 * 投递形态与 Tauri 一致：handler 收 { event, id, payload }，id = 订阅 id
 * （api 的 once() 正是用 eventData.id 反查 unlisten）。
 */
export class EventHub {
  private subs = new Map<number, Subscription>()
  private seq = 0

  listen(event: string, target: EventTargetSpec | undefined, cbid: number, wc: WebContents): number {
    const id = ++this.seq
    this.subs.set(id, { id, event, target, cbid, wc })
    return id
  }

  unlisten(event: string, eventId: number): void {
    const sub = this.subs.get(eventId)
    if (sub && sub.event === event) this.subs.delete(eventId)
  }

  dropWebContents(wc: WebContents): void {
    for (const [id, s] of this.subs) {
      if (s.wc === wc) this.subs.delete(id)
    }
  }

  /** 广播到所有匹配订阅（target 缺省/Any 全收；Window/Webview/WebviewWindow/AnyLabel 按本窗 label 'main' 匹配；App 全收） */
  broadcast(event: string, payload: unknown): void {
    for (const s of this.subs.values()) {
      if (s.event !== event || s.wc.isDestroyed()) continue
      if (!matches(s.target)) continue
      s.wc.send('__nova:callback', s.cbid, { event, id: s.id, payload })
    }
  }
}

function matches(target: EventTargetSpec | undefined): boolean {
  if (!target || target.kind === 'Any' || target.kind === 'App') return true
  return target.label === 'main' // AnyLabel / Window / Webview / WebviewWindow 单窗壳只认 main
}
