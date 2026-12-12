// 运行：node --test src/lib/annotations.test.ts
//
// T-53 文内批注（路线 1）批注架纯逻辑：per-note 内存态批注（MVP 口径不落盘，
// Markdown 仍是唯一事实来源）；订阅给 React useSyncExternalStore，
// 「发给 AI」的消息组装是纯函数。

/** 一条文内批注：原文摘录 + 批注文本 */
export interface NoteAnnotation {
  id: number
  /** 原文摘录（选中文字的纯文本，已 trim） */
  quote: string
  /** 批注文本 */
  note: string
  createdAt: number
}

const shelves = new Map<string, NoteAnnotation[]>()
/** 无批注时返回这个共享空数组：getSnapshot 引用稳定，订阅不会空转 */
const EMPTY: readonly NoteAnnotation[] = []
let seq = 0
const listeners = new Set<() => void>()


/** 本篇全部批注（按插入序）；无批注 = 空数组 */
export function annotationsOf(path: string): readonly NoteAnnotation[] {
  return shelves.get(path) ?? EMPTY
}

export function subscribeAnnotations(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 新增一条批注（数组写时复制换引用，订阅者据此感知变化） */
export function addAnnotation(path: string, quote: string, note: string): NoteAnnotation {
  const a: NoteAnnotation = { id: ++seq, quote, note, createdAt: Date.now() }
  shelves.set(path, [...annotationsOf(path), a])
  listeners.forEach(l => l())
  return a
}

/** 删除一条；删空后移除键，不留空壳 */
export function removeAnnotation(path: string, id: number): void {
  const next = annotationsOf(path).filter(a => a.id !== id)
  if (next.length === 0) shelves.delete(path)
  else shelves.set(path, next)
  listeners.forEach(l => l())
}

/** 摘录 / 批注压成单行：选区跨段、批注多行时保持「逐条一行」的消息形状 */
const inline = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim()

/** 组装发给 AI 的消息（MVP 口径）：「关于《标题》的批注：」头 + 每条一行 `<摘录>→<批注>` */
export function annotationMessage(title: string, list: readonly NoteAnnotation[]): string {
  return `关于《${title}》的批注：\n` + list.map(a => `${inline(a.quote)}→${inline(a.note)}`).join('\n')
}

// ---------- 「发给 AI」外发信箱 ----------

/** 待外发的批注消息（NoteAnnotations 存入，显示中的 AI 表面经 useAiSend 取走消费）。
 *  走信箱而不是窗口事件：坞刚打开的同一拍内，事件监听是否已注册不确定；信箱 + 「激活即取」是确定性的 */
let aiSendOutbox: string | null = null

export function stashAiSend(message: string): void {
  aiSendOutbox = message
}

/** 取走待外发消息（取走即清空，双表面同取只消费一次） */
export function takeAiSend(): string | null {
  const m = aiSendOutbox
  aiSendOutbox = null
  return m
}
