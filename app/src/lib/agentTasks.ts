// T-76 Agent 派活的纯函数芯：`agent-task` 事件归并（运行卡推进）、产物标题，
// 与 T-54 运行坞 → 运行卡的聚焦交接（跨实例：AI 标签页此刻可能未挂载，挂载后认领）。
// T-114：会话级运行时解析/徽标 + 对话轮次事件按 task_id 路由（模块级单 listener，双表面挂载只回显一次）。
// 事件契约见 agent_task.rs 的 emit（type='spawn' / 'step' / 'done' / 'failed' / 'killed'）。
import { onAgentTask, type AgentFound, type AgentTaskEvent, type AgentTaskView, type AppSettings } from './backend'

/** 单卡步骤上限（与 Rust KEEP_STEPS 同口径：防长任务把视图撑爆，只留最近 200 条） */
const KEEP_STEPS = 200

/** 内置 pi-sdk 运行时 id（恒可用；系统 agent 全无时的回落） */
export const PI_SDK = 'pi-sdk'

/**
 * 会话运行时解析（T-114）：会话覆盖 > 设置默认（须在启用清单里）> 内置 pi-sdk。
 * 纯函数；与后端 sanitize 同口径（enabled ⊆ found、default ∈ enabled）。
 */
export function resolveRuntime(
  override: string | null | undefined,
  s: Pick<AppSettings, 'agent_default_runtime' | 'agents_enabled'> | undefined,
): string {
  if (override) return override
  const d = s?.agent_default_runtime
  if (d && (s?.agents_enabled ?? []).includes(d)) return d
  return PI_SDK
}

/** 徽标文案（T-114）：系统 agent = 「本机 <名> <版本>」；内置 = 「内置 Pi」（与下拉大小写统一）。
 *  UIUX-C2 建议6：内置态徽标与下拉同义重复——返回空串，调用方仅在系统 agent/覆盖态渲染 */
export function runtimeBadge(runtime: string, found: AgentFound[] | undefined): string {
  const a = (found ?? []).find(f => f.id === runtime)
  return a ? `本机 ${a.name} ${a.version}` : ''
}

/** 会话运行时 → 网关注册表 id：系统 pi 的 CLI 适配器注册为 pi-cli（内置 pi 的注册名不变），其余同名 */
export function gatewayIdOf(runtime: string): string {
  return runtime === 'pi' ? 'pi-cli' : runtime
}

/**
 * 一条 `agent-task` 事件归并进卡列表（返回新列表，不改入参）：
 * 只认已知 id（坞/多窗格各自挂载互不串卡）；spawn 对未见过的 id 补建 running 卡
 * （T-54：全局运行坞只靠事件就能建卡，AI 标签页未在场的实例重挂载后也补得上）；
 * 终态以 Rust 收口为准——本地被 kill 乐观置 killed 后，迟到的 done/failed 仍可覆盖
 * （Rust 权威），而 done/failed 后的任何迟到事件不再改写。
 * T-114：origin='chat' 的事件整条跳过（对话级轮次只进 transcript，不建运行卡）。
 */
export function reduceAgentEvent(tasks: AgentTaskView[], e: AgentTaskEvent): AgentTaskView[] {
  if (e.origin === 'chat') return tasks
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
      agent_session_id: null,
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

// ---------- T-114 对话级 agent 轮次：事件按 task_id 路由到会话 ----------
// 路由表是模块级的：坞与 AI 会话模式双表面挂载各自的 onAgentTask listener 会重复收事件，
// 回显走这里唯一的 listener 恰好一次；面板卸载后轮次照常推进（store 会话流状态接管）。

type TurnSink = (e: AgentTaskEvent) => void

const turnSinks = new Map<string, TurnSink>()
let pipeStarted = false

function ensureTurnPipe(): void {
  if (pipeStarted) return
  pipeStarted = true
  void onAgentTask(e => turnSinks.get(e.task_id)?.(e))
}

/** 登记 agent 对话轮的事件汇（发起轮次时注册；终态处理完由调用方 endAgentTurn 摘除） */
export function beginAgentTurn(taskId: string, sink: TurnSink): void {
  ensureTurnPipe()
  turnSinks.set(taskId, sink)
}

/** 摘除一个对话轮的事件汇（终态已收口 / 发起失败） */
export function endAgentTurn(taskId: string): void {
  turnSinks.delete(taskId)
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
