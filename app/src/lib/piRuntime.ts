// PiRuntimeAdapter（ADR-053）：WebView 与 Pi SDK（pi-ai + pi-agent-core，钉 exact 1.8.0）的唯一边界。
// Agent Loop 归 Pi：pi-agent-core 的 Agent 负责多轮工具环，pi-ai 的 api 客户端按 ai.json 的
// api_protocol 选择（openai-completions = OpenAI 兼容端点；anthropic-messages = /v1/messages），
// 请求组装与 SSE 解析都归客户端；HTTP 经官方注入点（Agent streamFn + StreamOptions.fetch）
// 全部交给 Rust 的 `ai_relay` 安全中继——URL 只由 profile 决定、Key 只在 Rust（钥匙串）。
//
// 安全红线对照：
// - 本文件的 RELAY_KEY 是占位符（字面量 "nova-relay"），只用于骗过 pi 的客户端 key 校验，
//   永不上线路：fetch 被替换，真实 Authorization 在 Rust 拼；
// - model.baseUrl 是占位主机，fetch 只取 pathname 交给 Rust，主机永不参与寻址；
// - 工具执行全部经 Rust 命令（search_notes / ai_tool_execute），P5 授权与写类确认闸门在 Rust 内完成；
// - 日志与遥测不落对话正文与密钥。
//
// 会话持久化：Pi 侧用内存 transcript（官方 SessionManager.inMemory 供「host 不想要 session 文件」
// 场景），会话数据落 Nova 自有的 ai_conversations / ai_messages（SQLite）——恢复 = 从库里
// 的 user / assistant 文本重建 transcript。选 SQLite 而非 $NOVA_HOME 下的 JSONL 文件：
// 历史对话与引用过期标记本就在库里，单一存储、无需两处同步；Task/Session ID 归 Nova。
// Pi 内部类型（AgentMessage 等）不出本文件，AIPanel 只见既有 AiEvent。

import { Channel, invoke } from '@tauri-apps/api/core'
import { Agent } from '@earendil-works/pi-agent-core'
import type { AgentTool, StreamFn } from '@earendil-works/pi-agent-core'
import { createProvider, normalizeContext } from '@earendil-works/pi-ai'
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions'
import * as anthropicMessages from '@earendil-works/pi-ai/api/anthropic-messages'
import type { FetchFunction, Model, Usage } from '@earendil-works/pi-ai'
import type { AiEvent, ApiProtocol, ChunkHit, ThinkingKey } from './backend'

// ---------- 与 Rust 的契约（ai/mod.rs / ai/relay.rs） ----------

export interface ChatToolBridge {
  server: string
  name: string
  description: string
  parameters: object
}

export interface ChatPrepare {
  hits: ChunkHit[]
  system_prompt: string
  user_content: string
  tools: ChatToolBridge[]
  max_tool_rounds: number
  notices: string[]
}

export interface ChatSavePayload {
  root: string
  question: string
  answer: string
  hits: ChunkHit[]
  /** 本轮工具环步骤（ChatReview PRD §1：随回答落 ai_messages.steps，历史消息同样可展开） */
  steps?: { server: string; tool: string; args: string; ok: boolean; result: string }[]
  conversation_id: number | null
  /** 新会话的标题覆盖（对齐 Rust ChatSave.title）；普通对话不传 */
  title?: string | null
  /** 会话运行时（T-114）：'pi-sdk' | 系统 agent id | null = 跟随设置默认；建会话时写入 runtime 列 */
  runtime?: string | null
}

type RelayEvent =
  | { type: 'status'; status: number; content_type: string; error: string | null }
  | { type: 'chunk'; data: string }
  | { type: 'end' }

// ---------- 中继 fetch：pi 的 HTTP 全部走 Rust ----------

/// pi 客户端要求非空 key 才肯发请求；这是占位符，不是密钥，出不了 WebView（fetch 已被替换）
const RELAY_KEY = 'nova-relay'

let relayKeySeq = 0
function nextStreamKey(): number {
  relayKeySeq += 1
  // 随机基址 + 自增：同一进程内不撞，Rust 侧取消表按 key 精确摘除
  return (Math.floor(Math.random() * 2 ** 31) * 2 ** 20 + relayKeySeq) % Number.MAX_SAFE_INTEGER
}

/**
 * 请求 URL 的中继 path：剥掉 baseUrl 的 path 前缀（pi 以完整 base 拼 URL，Rust 侧会再拼一次
 * 同一个 base——不剥就出现 /v1/v1 双前缀，真 OpenAI 兼容端点必 404）。剥不掉时原样返回（兜底）。
 */
export function relayPath(url: string, baseUrl: string): string {
  const base = new URL(baseUrl).pathname.replace(/\/+$/, '')
  const path = new URL(url).pathname
  return base && path.startsWith(base) ? path.slice(base.length) : path
}

/**
 * 官方注入点 StreamOptions.fetch：把对模型服务的每次 HTTP 请求交给 `ai_relay`。
 * 只向 Rust 提供（剥掉 base 前缀的）pathname 与目标档案（`chat` = 活跃档案 / `chat:<id>` = 会话级
 * 覆盖的档案）——主机、鉴权头、离线开关全部由 Rust 决定；
 * 非 2xx 照常构造 Response 交给 OpenAI SDK 归类（pi 保留自己的重试语义），
 * Rust 已分类好的用户文案记进 state.error，turn 失败时优先展示。
 */
function relayFetch(state: { error: string | null }, baseUrl: string, profile: string): FetchFunction {
  return async (url, init) => {
    const path = relayPath(url instanceof Request ? url.url : String(url), baseUrl)
    const streamKey = nextStreamKey()
    const payload = decodeBody(init?.body)
    const channel = new Channel<RelayEvent>()
    const encoder = new TextEncoder()
    let head: { status: number; contentType: string } | null = null
    let resolveHead: (h: { status: number; contentType: string }) => void = () => {}
    let rejectHead: (e: unknown) => void = () => {}
    const arrived = new Promise<{ status: number; contentType: string }>((resolve, reject) => {
      resolveHead = resolve
      rejectHead = reject
    })
    // 中继中途失败要能 error 掉流（T-136①）：controller 从 start 闭包里取不到，挂到外层
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        channel.onmessage = event => {
          if (event.type === 'status') {
            if (event.error) state.error = event.error
            resolveHead({ status: event.status, contentType: event.content_type })
          } else if (event.type === 'chunk') {
            try {
              controller.enqueue(encoder.encode(event.data))
            } catch {
              // 中继尾部数据晚于 abort/error 到达：流已终止，弃尾包防 pageerror 刷屏
            }
          } else {
            try {
              controller.close()
            } catch {
              // 流已 errored（上游 reject 后再 close 会抛）：功能已终止，吞掉防 pageerror 刷屏
            }
          }
        }
      },
      cancel() {
        void invoke('ai_relay_cancel', { streamKey }).catch(() => {})
      },
    })
    const done = invoke('ai_relay', { profile, path, body: payload, streamKey, onEvent: channel }).catch(
      (e: unknown) => {
        // 传输失败 / 离线拦截 / 取消：Rust 返回的已是分类好的中文文案，记下来给错误事件用；
        // 头未到则在此暴露；流中途则 error 掉 ReadableStream——不 error 消费端读不到结束，
        // 对话会永久挂起无提示（T-136①）
        state.error = state.error ?? (e instanceof Error ? e.message : String(e))
        rejectHead(e instanceof Error ? e : new Error(String(e)))
        try {
          streamController?.error(e instanceof Error ? e : new Error(String(e)))
        } catch {
          // 流已关闭/已 error：吞掉防二次异常
        }
        throw e
      },
    )
    done.catch(() => {})
    // 停止 = 官方 fetch 的 abort 形状：取消中继之外还要 error 掉响应体流——
    // 否则 pi 的 SSE 读端在等一个永不到来的下一块，回合永久挂起（停止钮按了没反应，T-171 真机实证）
    const onAbort = () => {
      void invoke('ai_relay_cancel', { streamKey }).catch(() => {})
      // 头未到也要放行：pi 对流错误可能带 aborted 信号重试，重试的 fetch 进门即 aborted——
      // 不同时 reject 掉 arrived，await arrived 会等一个永不返回的头，回合挂死（T-171 真机实证）
      rejectHead(new DOMException('已停止', 'AbortError'))
      try {
        streamController?.error(new DOMException('已停止', 'AbortError'))
      } catch {
        // 流已关闭/已 error：吞掉防二次异常
      }
    }
    init?.signal?.addEventListener('abort', onAbort)
    if (init?.signal?.aborted) onAbort()
    head = await arrived
    return new Response(body, { status: head.status, headers: { 'content-type': head.contentType } })
  }
}

function decodeBody(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw)
  throw new Error('中继只接受字符串请求体')
}

// ---------- 模型与 Provider（BYOK，ADR-042 边界不变） ----------

/** 档案的思考深度（off/low/mid/high）→ pi 的 ThinkingLevel（mid = medium） */
export const PI_THINKING: Record<Exclude<ThinkingKey, 'default'>, 'off' | 'low' | 'medium' | 'high'> = { off: 'off', low: 'low', mid: 'medium', high: 'high' }
const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }

/** 接口协议 → pi-ai 的 api 客户端名（客户端各自拼请求与 SSE 解析；中继纯管道不变） */
const API_OF: Record<ApiProtocol, 'openai-completions' | 'anthropic-messages'> = { openai: 'openai-completions', anthropic: 'anthropic-messages' }

type RelayApiName = (typeof API_OF)[ApiProtocol]

/// 模型元数据来自 aiStatus（活跃档案）：baseUrl 是占位——fetch 已被中继替换，主机不参与寻址。
/// 思考深度非 off 时打开 reasoning 面（OpenAI 兼容 = reasoning_effort；Anthropic = thinking 预算）。
/// 供应商不支持 reasoning 字段时按各自网关的报错呈现，用户改回 off 即降级（HANDOFF 登记）
export function relayModel(chatModel: string, baseUrl: string, protocol: ApiProtocol = 'openai', thinking: (typeof PI_THINKING)[keyof typeof PI_THINKING] = 'off'): Model<RelayApiName> {
  const reasoning = thinking !== 'off'
  return {
    id: chatModel,
    name: chatModel,
    api: API_OF[protocol],
    provider: 'nova-relay',
    baseUrl,
    input: ['text'],
    cost: ZERO_USAGE.cost,
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning,
    compat:
      protocol === 'openai'
        ? { supportsDeveloperRole: false, supportsReasoningEffort: reasoning, supportsStore: false }
        : // anthropic：reasoning 打开时由 pi 组 thinking 预算字段
          { supportsTemperature: false, supportsEagerToolInputStreaming: true },
  }
}

export interface RelayRuntime {
  model: Model<RelayApiName>
  streamFn: StreamFn
}

/** createProvider + 自定义 ProviderStreams（官方注入点）：stream/streamSimple 全部换用中继 fetch。
 *  api 流按模型协议选择 openai-completions / anthropic-messages 模块；profileId 缺省 = 活跃档案 */
export function relayRuntime(chatModel: string, baseUrl: string, protocol: ApiProtocol, state: { error: string | null }, thinking: (typeof PI_THINKING)[keyof typeof PI_THINKING] = 'off', profileId?: string | null): RelayRuntime {
  const model = relayModel(chatModel, baseUrl, protocol, thinking)
  const profile = profileId ? `chat:${profileId}` : 'chat'
  const client = protocol === 'anthropic' ? anthropicMessages : openaiCompletions
  const streams = {
    stream: (m: Model<RelayApiName>, context: Parameters<StreamFn>[1], options?: Parameters<StreamFn>[2]) =>
      client.stream(m as never, context, { ...options, apiKey: RELAY_KEY, fetch: relayFetch(state, baseUrl, profile) }),
    streamSimple: (m: Model<RelayApiName>, context: Parameters<StreamFn>[1], options?: Parameters<StreamFn>[2]) =>
      client.streamSimple(m as never, context, { ...options, apiKey: RELAY_KEY, fetch: relayFetch(state, baseUrl, profile) }),
  }
  const provider = createProvider({ id: 'nova-relay', baseUrl, auth: {}, models: [model as never], api: { [API_OF[protocol]]: streams } })
  return { model, streamFn: (m, context, options) => provider.stream(m as never, context, { ...options, apiKey: RELAY_KEY, fetch: relayFetch(state, baseUrl, profile) }) }
}

// ---------- transcript 重建（会话恢复：库里 user / assistant 文本 → Pi 消息） ----------

export interface HistoryMessage {
  role: 'user' | 'assistant'
  content: string
}

export function historyToTranscript(history: HistoryMessage[], model: Model<RelayApiName>): import('@earendil-works/pi-ai').Message[] {
  return history.map(m =>
    m.role === 'user'
      ? { role: 'user', content: m.content, timestamp: 0 }
      : { role: 'assistant', content: [{ type: 'text', text: m.content }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: 'stop', timestamp: 0 },
  )
}

/** 会话历史窗口裁剪（条 14）：ctx_limit = 字符上限，超限裁旧留新；至少保留最新一条。0 = 不裁剪 */
export function trimHistory(history: HistoryMessage[], ctxLimit: number): HistoryMessage[] {
  if (!ctxLimit || ctxLimit <= 0 || history.length === 0) return history
  const kept: HistoryMessage[] = []
  let total = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const size = [...history[i].content].length
    if (total > 0 && total + size > ctxLimit) break
    total += size
    kept.unshift(history[i])
  }
  return kept.length ? kept : history.slice(-1)
}

// ---------- 工具桥：Pi 自定义工具 → Rust 命令（闸门在 Rust） ----------

interface ToolRef {
  server: string
  tool: string
}

/// Pi 的 function 名不能带 `/`，用 `server__tool`；展示口径仍拆回 server / tool
const fnName = (t: { server: string; name: string }) => `${t.server}__${t.name}`

/// 桥上没有的名字（模型编造的白名单外工具）：按同规则拆回 server / tool
function refOf(refs: Map<string, ToolRef>, name: string): ToolRef {
  const known = refs.get(name)
  if (known) return known
  const at = name.indexOf('__')
  return at > 0 ? { server: name.slice(0, at), tool: name.slice(at + 2) } : { server: '', tool: name }
}

export function bridgeTools(tools: ChatToolBridge[], invokeTool: (server: string, tool: string, args: object) => Promise<string>): { agentTools: AgentTool<any>[]; refs: Map<string, ToolRef> } {
  const refs = new Map<string, ToolRef>()
  const agentTools: AgentTool<any>[] = tools.map(t => {
    const name = fnName(t)
    refs.set(name, { server: t.server, tool: t.name })
    return {
      name,
      label: `${t.server} / ${t.name}`,
      description: t.description,
      parameters: t.parameters,
      execute: async (_toolCallId: string, params: object) => {
        const text = await invokeTool(t.server, t.name, params)
        return { content: [{ type: 'text' as const, text }], details: null }
      },
    }
  })
  return { agentTools, refs }
}

// ---------- 步骤摘要截断（参数 200 / 结果 240；ChatReview 裁定补充节 4：240 字/条截断随 steps
// 落 ai_messages.steps，体积观察点登记——若长结果会话占比升高再议按列截断或行级压缩） ----------

export function clip(text: string, max: number): string {
  if ([...text].length <= max) return text
  return [...text].slice(0, max).join('') + '…（已截断）'
}

function resultText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | null)?.content
  return (content ?? [])
    .filter(c => c.type === 'text')
    .map(c => c.text ?? '')
    .join('\n')
}

// ---------- 一轮对话（Agent Loop 归 Pi） ----------

export interface ChatTurnDeps {
  prepare(root: string, question: string, citeContext: string | null, skillId: string | null, skillParams: Record<string, string> | null, citeTitles: string[]): Promise<ChatPrepare>
  invokeTool(server: string, tool: string, args: object): Promise<string>
  save(payload: ChatSavePayload): Promise<number | null>
  model: Model<RelayApiName>
  streamFn: RelayRuntime['streamFn']
  /** 中继归因错误（relayFetch 写入的同一个对象）：turn 失败时优先于 pi 的 SDK 原文（401 原始 JSON 等）。
   *  必须与 relayRuntime 收到的 state 是同一个引用——两个对象会让归因永远落空（W1Fix3 AC7b） */
  state: { error: string | null }
  signal?: AbortSignal
  /** 本轮的用量（assistant 消息的 usage；每轮一条）。Orchestrator 落 agent_runs.tokens_* 用 */
  on_usage?: (input: number, output: number) => void
}

export interface ChatTurnInput {
  root: string
  /** 本轮问题（含 [引用:《标题》] 紧凑标记，与落库/气泡口径一致） */
  question: string
  history: HistoryMessage[]
  conversationId: number | null
  citeContext: string | null
  skillId: string | null
  /** 技能参数（T-61）：表单提交的键值对，进技能提示词模板变量（仅 manifest inputs 声明的生效） */
  skillParams?: Record<string, string> | null
  citeTitles: string[]
  /** 本轮追加的 system 提示（Bot 会话的 SOUL.md 人设；普通对话不传） */
  systemExtra?: string | null
  /** 新会话的标题覆盖（Bot 会话带前缀标识；普通对话不传） */
  conversationTitle?: string | null
  /** 会话历史窗口的字符上限（档案 ctx_limit；0/缺省 = 不裁剪，裁旧留新入口在 transcript 组装处） */
  ctxLimit?: number
  /** 本轮思考深度（档案缺省或会话覆盖；Agent initialState.thinkingLevel 用） */
  thinking?: 'off' | 'low' | 'medium' | 'high'
  /** 会话级运行时（T-114）：随轮落库（Rust ChatSave.runtime） */
  runtime?: string | null
  /** 归因用连接名（「模型调用失败：<连接名>」模板）：流协议层失败（截断/畸形流）由前端并模板 */
  connName?: string
  onEvent: (event: AiEvent) => void
}

/**
 * 跑一轮 Pi 对话：Rust 组装（检索/技能/工具清单）→ Agent Loop（工具全部回调 Rust）→ 落库。
 * 事件形状与旧 Rust 管线完全同构（retrieved / delta / tool / notice / done / error），
 * 取消后已收到的内容照常落库（AI-09）。返回会话 id（失败返回 null，错误已经 onEvent 报出）。
 */
export async function runChatTurn(input: ChatTurnInput, deps: ChatTurnDeps): Promise<number | null> {
  const { onEvent } = input
  // 停止监听先于一切 await 装载（T-171 打回#1 根因）：停止钮随 streaming 立现，此刻回合往往还在
  // prepare（检索/技能 RPC，秒级）——监听若在 prepare 之后才挂，窗口内到达的 abort 无人接，
  // Agent 照跑到底、停止钮不退场（多会话轮转后点停 5/5 复现）。prepare 窗口内的停止由下方检查收口。
  let agent: Agent | null = null
  const onAbort = () => agent?.abort()
  deps.signal?.addEventListener('abort', onAbort)
  let prep: ChatPrepare
  try {
    prep = await deps.prepare(input.root, input.question, input.citeContext, input.skillId, input.skillParams ?? null, input.citeTitles)
  } catch (e) {
    deps.signal?.removeEventListener('abort', onAbort)
    onEvent({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    return null
  }
  // prepare 窗口内已被停止：回合未起、零内容，AI-09「已收到的内容照常落库」不涉及，直接收口不落库
  if (deps.signal?.aborted) {
    deps.signal.removeEventListener('abort', onAbort)
    return null
  }
  for (const notice of prep.notices) onEvent({ type: 'notice', message: notice })
  onEvent({ type: 'retrieved', hits: prep.hits })

  const { agentTools, refs } = bridgeTools(prep.tools, deps.invokeTool)
  const collected: string[] = []
  const steps: NonNullable<ChatSavePayload['steps']> = []
  let toolCalls = 0
  const argsByCall = new Map<string, unknown>()
  let final: { stopReason: string; errorMessage?: string } | null = null

  agent = new Agent({
    initialState: {
      // 追加的 system（Bot 的 SOUL.md 人设）排在 Rust 组装的提示之后；普通对话不传、零变化
      systemPrompt: input.systemExtra ? `${prep.system_prompt}\n\n${input.systemExtra}` : prep.system_prompt,
      model: deps.model,
      thinkingLevel: input.thinking ?? 'off',
      tools: agentTools,
      messages: historyToTranscript(trimHistory(input.history, input.ctxLimit ?? 0), deps.model),
    },
    streamFn: deps.streamFn,
    beforeToolCall: async () => {
      toolCalls += 1
      if (toolCalls > prep.max_tool_rounds) {
        // 与旧 Rust 工具环同口径（MAX_TOOL_ROUNDS=5）：超限拦截，原因作为错误工具结果
        // 回填给模型；界面侧的失败步骤由 pi 的 tool_execution_end 事件带出，不在这里重复发
        return { block: true, reason: `已达工具调用轮数上限（${prep.max_tool_rounds}），请不要再发起工具调用，直接基于以上信息回答。` }
      }
      return undefined
    },
  })

  agent.subscribe(event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      const delta = event.assistantMessageEvent.delta
      collected.push(delta)
      onEvent({ type: 'delta', text: delta })
    } else if (event.type === 'tool_execution_start') {
      argsByCall.set(event.toolCallId, event.args)
    } else if (event.type === 'tool_execution_end') {
      const ref = refOf(refs, event.toolName)
      const step = {
        server: ref.server,
        tool: ref.tool,
        args: clip(safeJson(argsByCall.get(event.toolCallId)), 200),
        ok: !event.isError,
        result: clip(resultText(event.result), 240),
      }
      steps.push(step)
      onEvent({ type: 'tool', ...step })
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const m = event.message
      final = { stopReason: m.stopReason, errorMessage: m.errorMessage }
      deps.on_usage?.(m.usage?.input ?? 0, m.usage?.output ?? 0)
    }
  })

  try {
    await agent.prompt(prep.user_content)
  } catch (e) {
    // pi 的失败编码在流协议里（stopReason error/aborted），走到这里的是宿主侧意外
    onEvent({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    return null
  } finally {
    deps.signal?.removeEventListener('abort', onAbort)
  }

  const done = final as { stopReason: string; errorMessage?: string } | null
  if (done?.stopReason === 'error') {
    // 优先中继归因文案（「模型调用失败：<连接名>：详情」，失败卡由此识别）；中继没写 = 流协议层失败
    //（非 HTTP 层，典型 = 无 finish_reason 截断流，pi 客户端抛英文原句）——并入同一模板（T-171 打回#2）
    onEvent({ type: 'error', message: deps.state.error ?? `模型调用失败：${input.connName ?? '模型服务'}：${done.errorMessage ?? '流中断'}` })
  } else if (done?.stopReason !== 'aborted') {
    // 取消不是错误：已收到的内容照常保留（AI-09），不发 done
    onEvent({ type: 'done' })
  }

  try {
    return await deps.save({
      root: input.root,
      question: input.question,
      answer: collected.join(''),
      hits: prep.hits,
      steps,
      conversation_id: input.conversationId,
      title: input.conversationTitle ?? null,
      runtime: input.runtime ?? null,
    })
  } catch (e) {
    onEvent({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    return null
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

// ---------- 一次性补全（W1 Research 的拆解 / 报告生成走这里） ----------

export interface CompleteOptions {
  system: string
  prompt: string
  chatModel: string
  baseUrl: string
  /** 接口协议（aiStatus.api_protocol）：选 pi-ai 客户端 */
  protocol: ApiProtocol
  signal?: AbortSignal
}

/**
 * 一次性的模型补全（不走 Agent Loop、无工具、不落库）：streamSimple 直出全文，
 * HTTP 仍经 ai_relay 中继（profile = chat）。失败抛出已分类的中文文案；
 * 取消（signal）抛 AbortError，已收到的部分不返回。
 */
export async function complete(opts: CompleteOptions): Promise<string> {
  const state = { error: null as string | null }
  const runtime = relayRuntime(opts.chatModel, opts.baseUrl, opts.protocol, state)
  const client = opts.protocol === 'anthropic' ? anthropicMessages : openaiCompletions
  const events = client.streamSimple(
    runtime.model as never,
    normalizeContext({ systemPrompt: opts.system, messages: [{ role: 'user' as const, content: opts.prompt, timestamp: 0 }] }),
    { apiKey: RELAY_KEY, fetch: relayFetch(state, opts.baseUrl, 'chat'), signal: opts.signal },
  )
  let text = ''
  try {
    for await (const event of events) {
      if (event.type === 'text_delta') {
        text += event.delta
      }
    }
    const final = await events.result()
    if (final.stopReason === 'error') {
      throw new Error(state.error ?? final.errorMessage ?? '模型调用失败')
    }
    if (final.stopReason === 'aborted') {
      throw new DOMException('已停止', 'AbortError')
    }
  } catch (e) {
    if (opts.signal?.aborted) throw new DOMException('已停止', 'AbortError')
    if (e instanceof DOMException) throw e
    throw e instanceof Error ? e : new Error(String(e))
  }
  return text
}

// ---------- 生产装配：Tauri 命令注入 ----------
/// 进行中的 Pi 对话回合，按会话维度登记（键 = 会话 id）：
/// 各会话独立运行、互不阻塞（跨会话并行成立），取消登记表按 key 精确摘除，禁止跨会话串扰。
const activeRuns = new Map<number, AbortController>()


/** 停止一个会话的回合（runKey 缺省 = 全部）：abort Agent，中继流经 signal 级联取消 */
export function cancelChat(runKey?: number): void {
  if (runKey === undefined) {
    for (const c of activeRuns.values()) c.abort()
    activeRuns.clear()
    return
  }
  activeRuns.get(runKey)?.abort()
}

/** 一个会话的 chat 入口：与 backend.aiStream 同签名语义，走 Pi Runtime 通道。
 *  同一会话同时至多一条在跑（发起前的拦截在 AIPanel 的 session.streaming 守卫）；登记按 runKey 隔离。
 *  profileId/thinking/ctxLimit = 会话级覆盖（条 15）或档案值，由 backend 层解析后传入 */
export async function chat(input: ChatTurnInput & { runKey: number; chatModel: string; baseUrl: string; protocol: ApiProtocol; profileId?: string | null; thinking?: 'off' | 'low' | 'medium' | 'high' }): Promise<number | null> {
  const controller = new AbortController()
  activeRuns.set(input.runKey, controller)
  const state = { error: null as string | null }
  const runtime = relayRuntime(input.chatModel, input.baseUrl, input.protocol, state, input.thinking ?? 'off', input.profileId)
  try {
    return await runChatTurn(input, {
      state,
      prepare: (root, question, citeContext, skillId, skillParams, citeTitles) =>
        invoke('ai_chat_prepare_authed', { root, question, citeContext, skillId, skillParams: skillParams ?? null, citeTitles }),
      invokeTool: (server, tool, args) =>
        server === 'nova' && tool === 'search_notes'
          ? invoke('ai_search_notes_authed', { root: input.root, query: String((args as { query?: unknown }).query ?? '') })
          : server === 'nova' && tool === 'create_todo'
            ? invoke('ai_create_todo_authed', {
                root: input.root,
                text: String((args as { text?: unknown }).text ?? ''),
                due: String((args as { due?: unknown }).due ?? ''),
                note_path: String((args as { note_path?: unknown }).note_path ?? ''),
                source: 'ai',
              })
            : invoke('ai_tool_execute', { server, tool, arguments: args }),
      save: payload => invoke('ai_chat_save_authed', { save: payload }),
      model: runtime.model,
      streamFn: runtime.streamFn,
      signal: controller.signal,
    })
  } finally {
    if (activeRuns.get(input.runKey) === controller) activeRuns.delete(input.runKey)
  }
}
