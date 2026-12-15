// 消息通道入站驱动（T-107 A1）：sidecar 收到渠道消息后发 `msg-inbound` 事件，这里跑现有对话环
// （pi-sdk = piRuntime 流式环；系统 agent = agentSpawn 整轮），回答回发渠道（msg_reply）。
// 红线：入站文本只进对话环，写盘唯一通道仍是 Diff 门；本模块不写任何文件。

import { backend, onMsgInbound, type ChatRecord, type MsgInboundEvent } from './backend'
import { beginAgentTurn, endAgentTurn, gatewayIdOf, PI_SDK, resolveRuntime } from './agentTasks'
import { getState, toast } from './store'

/** 同一会话的入站串行队列：同 peer 连发按顺序逐轮处理，不丢消息不并发跑两轮 */
const queues = new Map<number, Promise<void>>()

/** 入站总入口（App.tsx 挂载 onMsgInbound 后逐事件调用；事件自带库根，与库窗口匹配过滤在壳层已做）。
 *  返回排在本事件之后完成的链尾 Promise（测试与调用方都可等真信号；不 await 也不影响顺序） */
export function handleInbound(p: MsgInboundEvent): Promise<void> {
  const prev = queues.get(p.conversation_id) ?? Promise.resolve()
  const next = prev.then(() => processInbound(p)).catch(() => {})
  queues.set(p.conversation_id, next)
  void next.then(() => {
    if (queues.get(p.conversation_id) === next) queues.delete(p.conversation_id)
  })
  return next
}

async function processInbound(p: MsgInboundEvent): Promise<void> {
  // 多窗口同库都收到事件：先认领者跑环，其余窗口直接跳过
  if (!(await backend.msgInboundClaim(p.root, p.event_id))) return
  const runtime = resolveRuntime(p.runtime, getState().settings)
  try {
    const answer = runtime === PI_SDK ? await piTurn(p, runtime) : await agentTurn(p, runtime)
    if (!answer.trim()) return
    await backend.msgReply(p.root, p.channel_id, p.conversation_id, answer)
  } catch (e) {
    toast(`消息通道回复失败（${p.channel_name}）：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** pi-sdk 轮：最近 20 条会话记录做历史上下文，流式收集回答（落库由 aiStream 内的 ai_chat_save 完成） */
async function piTurn(p: MsgInboundEvent, runtime: string): Promise<string> {
  let records: ChatRecord[] = []
  try {
    records = await backend.aiMessages(p.root, p.conversation_id)
  } catch {
    // 历史读不到就单轮应答（首条消息记录也还没落，读不到是常态路径之一）
  }
  const history = recordsToHistory(records)
  let answer = ''
  await backend.aiStream(
    p.root,
    'chat',
    [...history, { role: 'user' as const, content: p.text }],
    ev => {
      if (ev.type === 'delta') answer += ev.text
      if (ev.type === 'error') throw new Error(ev.message)
    },
    p.conversation_id,
    undefined,
    undefined,
    null,
    [],
    null,
    null,
    p.conversation_id,
    { profileId: null, thinking: 'default', runtime },
  )
  return answer
}

/** 会话记录 → 对话历史（最近 MAX_HISTORY 条；role 只认 user/assistant，cli 等遗产角色按 user 归并） */
export function recordsToHistory(records: ChatRecord[], max = 20): { role: 'user' | 'assistant'; content: string }[] {
  return records
    .slice(-max)
    .map(m => ({ role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: m.content }))
}

/** 系统 agent 轮：整轮交 CLI（T-114 语义），事件进 transcript 的步骤行不落卡（origin=chat）；轮末同管线落库 */
async function agentTurn(p: MsgInboundEvent, runtime: string): Promise<string> {
  // conversationId（T-119）：Rust 据此读/写会话恢复锚，外部智能体连续会话
  const tv = await backend.agentSpawn(p.root, p.text, undefined, gatewayIdOf(runtime), 'chat', p.conversation_id)
  // app 的 lib 是 ES2022（无 Promise.withResolvers）：终态回调收口只能走 executor 形态
  let resolve!: (answer: string) => void
  let reject!: (e: Error) => void
  const promise = new Promise<string>((res, rej) => {
    resolve = res
    reject = rej
  })
  let answer = ''
  let steps: { server: string; tool: string; args: string; ok: boolean; result: string }[] = []
  beginAgentTurn(tv.id, e => {
    if (e.task_id !== tv.id) return
    if (e.type === 'step' && e.step) {
      steps = [...steps, { server: 'agent', tool: e.step.label, args: e.step.detail, ok: e.step.ok, result: e.step.detail }]
      return
    }
    if (e.type !== 'done' && e.type !== 'failed' && e.type !== 'killed') return
    endAgentTurn(tv.id)
    if (e.type === 'failed') {
      reject(new Error(e.error ?? 'Agent 运行失败'))
      return
    }
    answer = e.type === 'done' ? (e.output ?? '') : ''
    // 轮末落库与 AIPanel 同一命令（失败/取消轮空回答只落问题，语义同 AI-09）
    void backend
      .aiChatSave(p.root, { question: p.text, answer, conversationId: p.conversation_id, runtime, steps })
      .then(() => resolve(answer))
      .catch(err => reject(err instanceof Error ? err : new Error(String(err))))
  })
  return promise
}

/** App.tsx 挂载/卸载用：订阅入站事件并把每个事件交给串行队列 */
export async function subscribeInbound(): Promise<() => void> {
  return onMsgInbound(handleInbound)
}
