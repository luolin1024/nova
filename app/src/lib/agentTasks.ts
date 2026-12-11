// T-76 Agent 派活的纯函数芯：`agent-task` 事件归并（运行卡推进）与产物标题。
// 事件契约见 agent_task.rs 的 emit（type='step' / 'done' / 'failed' / 'killed'）。
import type { AgentTaskEvent, AgentTaskView } from './backend'

/** 单卡步骤上限（与 Rust KEEP_STEPS 同口径：防长任务把视图撑爆，只留最近 200 条） */
const KEEP_STEPS = 200

/**
 * 一条 `agent-task` 事件归并进卡列表（返回新列表，不改入参）：
 * 只认已知 id（坞/多窗格各自挂载互不串卡）；终态以 Rust 收口为准——
 * 本地被 kill 乐观置 killed 后，迟到的 done/failed 仍可覆盖（Rust 权威），
 * 而 done/failed 后的任何迟到事件不再改写。
 */
export function reduceAgentEvent(tasks: AgentTaskView[], e: AgentTaskEvent): AgentTaskView[] {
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
