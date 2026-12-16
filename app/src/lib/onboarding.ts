/**
 * T-77 任务式引导「三分钟上手」：清单卡 + 主视图气泡。
 * - 完成检测走真实行为：双链笔记打开 / 问 AI / 看图谱从 store 现有态派生（deriveDone，组件并入）；
 *   全局搜索 / 删除到回收站在行为点显式埋点（CommandPalette、store.trashPath → markTask）。
 * - 持久化只在 localStorage：完成、跳过、气泡已看（不进设置文件，零内容采集）。
 * - 清单只挂在示例库（openVault origin=sample_library 时 armRoot 记库根）：跳过或全部完成不再出现，
 *   命令面板「重看引导」（restartOnboarding）可重唤。
 */
import type { State } from './store'
import { TOOL_PREFIX } from './tabLayout'
import { WEB_PREFIX } from './web'

const STATE_KEY = 'nova_onboarding'
const ARM_KEY = 'nova_onboarding_arm'

export interface OnboardState {
  /** 已完成任务 id */
  done: string[]
  /** 跳过后不再自动出现（重唤出会清掉） */
  skipped: boolean
  /** 气泡已讲过的视图 kind */
  seen: string[]
}

export const FRESH: OnboardState = { done: [], skipped: false, seen: [] }

/** 清单任务（顺序即展示顺序） */
export const TASKS = [
  { id: 'wikilink', label: '打开一篇双链笔记' },
  { id: 'search', label: '跑一次全局搜索' },
  { id: 'ai', label: '问 AI 一个问题' },
  { id: 'graph', label: '看一眼图谱' },
  { id: 'trash', label: '删除到回收站' },
] as const
export type TaskId = (typeof TASKS)[number]['id']

/** 主视图气泡（每视图只讲一次）：键 = tool: 后的 kind，网页用 'web' */
export const BUBBLES: Record<string, { title: string; text: string }> = {
  graph: { title: '全局图谱', text: '每篇笔记是一个节点，连线就是双链。拖动平移，滚轮缩放。' },
  ai: { title: 'AI 助手', text: '像聊天一样提问，回答会引用你的笔记；输入 / 可用内置命令。' },
  todos: { title: '任务清单', text: '自动汇总所有笔记里的待办项，可按状态筛选。' },
  web: { title: '内置浏览器', text: '网页在这里打开，划线可以批注并回写笔记。' },
}

/** store 现有态派生的完成项（搜索与回收站不在此列：它们在行为点 markTask 显式记账） */
export function deriveDone(s: Pick<State, 'content' | 'aiSessions' | 'tabs'>): TaskId[] {
  const done: TaskId[] = []
  if (s.content.includes('[[')) done.push('wikilink')
  if (Object.values(s.aiSessions).some(x => x.messages.some(m => m.role === 'user'))) done.push('ai')
  if (s.tabs.some(t => t.path === TOOL_PREFIX + 'graph')) done.push('graph')
  return done
}

/** 读取持久化态：无存值 / 坏 JSON / 未知 id 一律回落，绝不因引导数据挂掉 */
export function readOnboard(): OnboardState {
  try {
    const raw = localStorage.getItem(STATE_KEY)
    if (!raw) return FRESH
    const v = JSON.parse(raw) as Partial<OnboardState>
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return FRESH
    return {
      done: Array.isArray(v.done) ? v.done.filter((x): x is TaskId => TASKS.some(t => t.id === x)) : [],
      skipped: v.skipped === true,
      seen: Array.isArray(v.seen) ? v.seen.filter((x): x is string => typeof x === 'string' && x in BUBBLES) : [],
    }
  } catch {
    return FRESH
  }
}

/** 无 localStorage（Node 测试/受限 webview）：写入静默跳过 */
export function writeOnboard(v: OnboardState): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(v))
  } catch {
    // 跳过持久化
  }
}

export function markDone(v: OnboardState, id: TaskId): OnboardState {
  return v.done.includes(id) ? v : { ...v, done: [...v.done, id] }
}

export function markSeen(v: OnboardState, kind: string): OnboardState {
  return v.seen.includes(kind) ? v : { ...v, seen: [...v.seen, kind] }
}

/** 全部完成 = 卡片退场 */
export function isComplete(v: OnboardState): boolean {
  return TASKS.every(t => v.done.includes(t.id))
}

/** 清单出现条件：挂在示例库（arm 根 = 当前库根）且未跳过、未全部完成 */
export function shouldShowChecklist(arm: string | null, root: string | null, v: OnboardState): boolean {
  return arm !== null && root === arm && !v.skipped && !isComplete(v)
}

/** 活动标签对应的待讲气泡 kind；无待讲 / 已看过 / 非引导视图 = null（一次只讲一个） */
export function pendingBubble(activePath: string | null, v: OnboardState): string | null {
  const kind =
    activePath === TOOL_PREFIX + 'graph' ? 'graph'
    : activePath === TOOL_PREFIX + 'ai' ? 'ai'
    : activePath === TOOL_PREFIX + 'todos' ? 'todos'
    : activePath !== null && activePath.startsWith(WEB_PREFIX) ? 'web'
    : null
  return kind !== null && !v.seen.includes(kind) ? kind : null
}

/** 重唤出：清掉跳过与完成，清单重新走一遍（气泡已看态保留——讲一次就够） */
export function reveal(v: OnboardState): OnboardState {
  return { ...v, done: [], skipped: false }
}

/** 引导挂载：记下示例库根，清单只在该库出现（载入示例库成功后调用） */
export function armRoot(root: string): void {
  try {
    localStorage.setItem(ARM_KEY, root)
  } catch {
    // 跳过持久化
  }
}

export function armedRoot(): string | null {
  try {
    return localStorage.getItem(ARM_KEY)
  } catch {
    return null
  }
}

// 显式埋点（行为点调用）：写 localStorage 后广播给挂载着的引导组件
const listeners = new Set<() => void>()
export function onExternalMark(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
export function markTask(id: TaskId): void {
  writeOnboard(markDone(readOnboard(), id))
  for (const cb of listeners) cb()
}

/** 命令面板「重看引导」：清跳过与完成，卡片重新浮出 */
export function restartOnboarding(): void {
  writeOnboard(reveal(readOnboard()))
  for (const cb of listeners) cb()
}
