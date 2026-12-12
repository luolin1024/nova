// T-76 Agent 派活的纯函数芯：`agent-task` 事件归并（运行卡推进）、产物标题，
// 与 T-54 运行坞 → 运行卡的聚焦交接（跨实例：AI 标签页此刻可能未挂载，挂载后认领）。
// 事件契约见 agent_task.rs 的 emit（type='spawn' / 'step' / 'done' / 'failed' / 'killed'）。
import type { AgentTaskEvent, AgentTaskView } from './backend'

/** 单卡步骤上限（与 Rust KEEP_STEPS 同口径：防长任务把视图撑爆，只留最近 200 条） */
const KEEP_STEPS = 200

/**
 * 一条 `agent-task` 事件归并进卡列表（返回新列表，不改入参）：
 * 只认已知 id（坞/多窗格各自挂载互不串卡）；spawn 对未见过的 id 补建 running 卡
 * （T-54：全局运行坞只靠事件就能建卡，AI 标签页未在场的实例重挂载后也补得上）；
 * 终态以 Rust 收口为准——本地被 kill 乐观置 killed 后，迟到的 done/failed 仍可覆盖
 * （Rust 权威），而 done/failed 后的任何迟到事件不再改写。
 */
export function reduceAgentEvent(tasks: AgentTaskView[], e: AgentTaskEvent): AgentTaskView[] {
  if (e.type === 'spawn') {
    if (tasks.some(t => t.id === e.task_id)) return tasks
    const card: AgentTaskView = {
      id: e.task_id,
      task: e.task ?? '',
      state: 'running',
      output: '',
      steps: [],
      files: [],
      error: '',
      tokens_in: 0,
      tokens_out: 0,
      created_at: e.created_at ?? Math.floor(Date.now() / 1000),
      ended_at: null,
    }
    return [...tasks, card]
  }
  return tasks.map(t => {
    if (t.id !== e.task_id) return t
    if (e.type === 'step') {
      if (!e.step || t.state !== 'running') return t
      const steps = [...t.steps, e.step]
      return { ...t, steps: steps.length > KEEP_STEPS ? steps.slice(steps.length - KEEP_STEPS) : steps }
    }
    if (t.state === 'done' || t.state === 'failed') return t
    return {
      ...t,
      state: e.type,
      output: e.output ?? t.output,
      error: e.error ?? t.error,
      ended_at: t.ended_at ?? Math.floor(Date.now() / 1000),
    }
  })
}

/** 产物标题：任务首行、去路径敌对字符、截 30 字（与 Rust title_from_question 同口径；落盘前 Rust 会再归一化） */
export function agentTitleOf(task: string): string {
  const title = task
    .split('\n')[0]
    .replace(/[/\\:*?"<>|]/g, ' ')
    .trim()
    .slice(0, 30)
    .trim()
  return title || 'Agent 任务'
}

/** 运行坞点状态块 → 聚焦运行卡的交接点：广播全局事件 + 记下待认领 id（标签页此刻未挂载时挂载后取） */
let pendingFocus: string | null = null

export function requestAgentFocus(id: string): void {
  pendingFocus = id
  window.dispatchEvent(new CustomEvent<string>('nova:focus-agent-task', { detail: id }))
}

/** AI 标签页挂载时认领一次待聚焦的运行卡（取走即清） */
export function takeAgentFocus(): string | null {
  const id = pendingFocus
  pendingFocus = null
  return id
}
