// Work OS 第一闭环（docs/architecture/work-os.md §G 七段）的前端编排纯函数。
// 状态机的校验与持久化在 Rust（orchestrator.rs）；本文件只驱动：Plan 提示词、执行段
// （复用 piRuntime.runChatTurn 的 Pi 工具环——检索/工具/引用全沿用 chat 管线，但不落对话库，
// 执行记录只进 agent_runs.steps_json）、Learn 提示词与经验卡解析。
// 防污染红线：经验卡必须用户确认后经 run_confirm_memory 落库，本文件不写 memories。
// 依赖全部注入（沿 lib/research.ts 的 ResearchRunDeps 形状），node --test 可测。

import type { RunStep, RunView } from './backend'
import type { AiEvent } from './backend'
import type { ChatPrepare, ChatTurnDeps, ChatTurnInput } from './piRuntime'

// ---------- 展示名（运行面板与 Home 的状态徽标） ----------

export const RUN_STATE_LABELS: Record<string, string> = {
  created: '新建',
  planning: '规划中',
  waiting_approval: '待确认计划',
  running: '执行中',
  verifying: '验证中',
  waiting_review: '待反馈',
  completed: '待提炼经验',
  learned: '已沉淀',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

/** 状态徽标的点色（与看板 StatusChip 同一套语义） */
export const RUN_STATE_DOT: Record<string, string> = {
  created: 'bg-faint',
  planning: 'bg-warning',
  waiting_approval: 'bg-warning',
  running: 'bg-ok',
  verifying: 'bg-ok',
  waiting_review: 'bg-accent',
  completed: 'bg-accent',
  learned: 'bg-accent',
  failed: 'bg-danger',
  cancelled: 'bg-line',
  interrupted: 'bg-warning',
}

// ---------- Plan 段（提示词与解析都在 Rust：orchestrator.rs 的 plan_context / parse_plan） ----------

/** 计划的纯文本摘要（确认卡里的展示形态） */
export function planSummary(plan: { steps: { title: string; detail?: string }[] }): string {
  return plan.steps.map((s, i) => `${i + 1}. ${s.title}${s.detail ? `：${s.detail}` : ''}`).join('\n')
}

// ---------- Execute 段（Pi 工具环驱动；steps_json 增量记录工具调用） ----------

export interface ExecuteDeps {
  root: string
  run: RunView
  /** piRuntime.runChatTurn（注入以便单测）；save 由本模块固定为不落对话库 */
  turn(input: ChatTurnInput, deps: ChatTurnDeps): Promise<number | null>
  /** Pi 的模型与中继 streamFn（RunPanel 用 relayRuntime 组装后传入） */
  model: ChatTurnDeps['model']
  streamFn: ChatTurnDeps['streamFn']
  /** 中继归因错误（与 relayRuntime 同一 state 引用，见 ChatTurnDeps.state） */
  state: ChatTurnDeps['state']
  /** 归因用连接名（流协议层失败模板「模型调用失败：<连接名>」用） */
  connName?: string
  prepare(root: string, question: string): Promise<ChatPrepare>
  invokeTool(server: string, tool: string, args: object): Promise<string>
  /** 步骤增量落库（run_patch_steps）；失败静默——记录不阻断执行 */
  patch(id: string, patch: Record<string, unknown>): Promise<unknown>
  hooks: { onStep(step: RunStep): void; signal: AbortSignal }
}

const now = () => Math.floor(Date.now() / 1000)

/**
 * 执行段：以计划（goal + 步骤）为问题跑一轮 Pi Agent Loop。
 * 工具事件即时 append 进 steps_json；输出与 token 数返回给调用方收尾
 * （调用方负责回写 output_text 并推进 running→verifying）。
 * 执行记录绝不进对话库（save 固定为空），防污染红线的一半就在这里。
 */
export async function executeRun(deps: ExecuteDeps): Promise<{ output: string; tokensIn: number; tokensOut: number }> {
  const { hooks, run } = deps
  const plan = run.plan
  const goal = plan?.goal?.trim() || run.goal
  const lines = (plan?.steps ?? []).map(s => `- ${s.title}${s.detail ? `：${s.detail}` : ''}`).join('\n')
  const question = lines ? `${goal}\n\n执行步骤：\n${lines}` : goal
  const begin: RunStep = { ts: now(), kind: 'note', label: '开始执行', detail: plan?.steps.length ? `${plan.steps.length} 个步骤，Pi 工具环执行` : '单轮执行', ok: true }
  hooks.onStep(begin)
  void deps.patch(run.id, { append_steps: [begin] }).catch(() => {})

  let output = ''
  let tokensIn = 0
  let tokensOut = 0
  let failed: string | null = null
  const onEvent = (e: AiEvent) => {
    if (e.type === 'delta') {
      output += e.text
    } else if (e.type === 'tool') {
      const step: RunStep = { ts: now(), kind: 'tool', label: `${e.server}/${e.tool}`, detail: `${e.args}\n→ ${e.result}`.trim(), ok: e.ok }
      hooks.onStep(step)
      void deps.patch(run.id, { append_steps: [step] }).catch(() => {})
    } else if (e.type === 'error') {
      failed = e.message
    }
  }
  await deps.turn(
    { root: deps.root, question, history: [], conversationId: null, citeContext: null, skillId: null, citeTitles: [], connName: deps.connName, onEvent },
    {
      prepare: (root, q) => deps.prepare(root, q),
      invokeTool: deps.invokeTool,
      // 执行记录不进对话库（防污染：只进 agent_runs）
      save: async () => null,
      model: deps.model,
      streamFn: deps.streamFn,
      state: deps.state,
      signal: hooks.signal,
      on_usage: (i, o) => {
        tokensIn += i
        tokensOut += o
      },
    },
  )
  if (hooks.signal.aborted) throw new DOMException('已停止', 'AbortError')
  if (failed) throw new Error(failed)
  return { output, tokensIn, tokensOut }
}

// ---------- Learn 段（AI 提炼经验卡 → 用户确认 → run_confirm_memory 落库） ----------

const PLAN_STYLE = '你是 Nova 的任务规划器。直接给结论，不写开场白与客套话；你只输出 JSON，不要输出任何别的文字。'

/** Learn 提示词：从输出与步骤里提炼一张经验卡（§H 模板：问题/根因/方案/适用条件/关联）。
 * 「提炼成经验卡」是假端点的识别锚（与既有拆解/报告分支同一约定） */
export function learnPrompt(run: RunView): { system: string; prompt: string } {
  const steps = run.steps.map(s => `- [${s.ok ? '成功' : '失败'}] ${s.label}${s.detail ? `：${s.detail}` : ''}`).join('\n')
  return {
    system: `${PLAN_STYLE}\n只输出 JSON。`,
    prompt: [
      `请把下面这次 Agent 运行的过程提炼成经验卡。只输出一个 JSON 对象（不要 markdown 围栏、不要解释文字），形状：`,
      `{"title":"一句话标题","body":"经验正文（Markdown）","tags":["标签"]}`,
      ``,
      `body 必须包含这些小节：## 问题现象、## 根因、## 方案、## 适用条件、## 关联。只写这次运行里真实发生的内容，不要编造。`,
      ``,
      `运行目标：${run.goal}`,
      run.output_text.trim() ? `运行输出摘要：${[...run.output_text.trim()].slice(0, 800).join('')}` : '运行输出：（空）',
      `执行步骤：\n${steps || '（无）'}`,
    ].join('\n'),
  }
}

export interface LearnDraft {
  title: string
  body: string
  tags: string[]
}

/** 模型输出 → 经验卡草稿：容忍 ```json 围栏与前后说明文字；title/body 均非空才算可用 */
export function parseLearn(raw: string): LearnDraft | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let v: unknown
  try {
    v = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const o = v as { title?: unknown; body?: unknown; tags?: unknown }
  const title = typeof o.title === 'string' ? o.title.trim() : ''
  const body = typeof o.body === 'string' ? o.body.trim() : ''
  if (!title || !body) return null
  const tags = Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map(t => t.trim()) : []
  return { title, body, tags }
}
