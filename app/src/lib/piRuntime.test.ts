// 运行：node --test src/lib/piRuntime.test.ts
// PiRuntimeAdapter（ADR-053）的契约测试：Agent Loop 接线、事件映射、工具桥、轮数上限、取消落库。
// streamFn 用脚本化假流（官方 fauxProvider 同模式），不经中继——pi 升级破坏契约时这里先红。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext, Usage } from '@earendil-works/pi-ai'
import { Agent } from '@earendil-works/pi-agent-core'
import {
  bridgeTools,
  chat,
  clip,
  historyToTranscript,
  trimHistory,
  relayModel,
  relayPath,
  relayRuntime,
  runChatTurn,
  type ChatPrepare,
  type ChatSavePayload,
  type ChatToolBridge,
  type HistoryMessage,
} from './piRuntime.ts'
import type { AiEvent } from './backend.ts'

const MODEL = relayModel('qwen', 'http://nova-relay.invalid/v1')

const ZERO: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }

type Part = { text: string } | { tool: string; args: object } | { fail: string }

/** 脚本化假流：每个脚本对应一次 provider 请求；末位决定 stopReason（tool → toolUse） */
function scriptOf(parts: Part[], errorMessage?: string): AssistantMessage {
  const content: AssistantMessage['content'] = []
  let stopReason: AssistantMessage['stopReason'] = errorMessage ? 'error' : 'stop'
  for (const part of parts) {
    if ('text' in part) content.push({ type: 'text', text: part.text })
    if ('tool' in part) {
      content.push({ type: 'toolCall', id: `t${content.length}`, name: part.tool, arguments: part.args as never })
      stopReason = 'toolUse'
    }
  }
  return { role: 'assistant', content, api: 'openai-completions', provider: 'nova-relay', model: MODEL.id, usage: ZERO, stopReason, timestamp: Date.now(), errorMessage }
}

function fakeStreamFn(scripts: Part[][]) {
  const queue = [...scripts]
  return (_model: Model<'openai-completions'>, _ctx: TranscriptContext) => {
    const script = queue.length > 1 ? (queue.shift() as Part[]) : queue[0]
    const stream = new AssistantMessageEventStream()
    void queueAsync(stream, script)
    return stream
  }
}

/** 逐段推进一个脚本；`error` 结尾按流协议发 error 事件终止 */
async function queueAsync(stream: AssistantMessageEventStream, script: Part[]) {
  const partial = () => scriptOf(script.filter(p => 'text' in p || 'tool' in p))
  stream.push({ type: 'start', partial: partial() } as AssistantMessageEvent)
  let index = 0
  for (const part of script) {
    if ('text' in part) {
      stream.push({ type: 'text_delta', contentIndex: index, delta: part.text, partial: partial() } as AssistantMessageEvent)
      index += 1
    }
    if ('tool' in part) {
      const toolCall = { type: 'toolCall', id: `t${index}`, name: part.tool, arguments: part.args } as never
      stream.push({ type: 'toolcall_end', contentIndex: index, toolCall, partial: partial() } as AssistantMessageEvent)
      index += 1
    }
  }
  await new Promise(resolve => setTimeout(resolve, 0))
  const last = script.at(-1)
  if (last && 'fail' in last) {
    const error = scriptOf([], last.fail)
    stream.push({ type: 'error', reason: 'error', error } as AssistantMessageEvent)
    stream.end(error)
    return
  }
  const message = scriptOf(script)
  stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message } as AssistantMessageEvent)
  stream.end(message)
}

interface Harness {
  events: AiEvent[]
  saves: ChatSavePayload[]
  calls: { server: string; tool: string; args: object }[]
  run(scripts: Part[][], overrides?: Partial<{ tools: ChatToolBridge[]; maxToolRounds: number; notices: string[]; signal: AbortSignal }>): Promise<void>
}

function harness(history: HistoryMessage[] = []): Harness {
  const events: AiEvent[] = []
  const saves: ChatSavePayload[] = []
  const calls: { server: string; tool: string; args: object }[] = []
  const baseTools: ChatToolBridge[] = [
    { server: 'nova', name: 'search_notes', description: '在当前知识库再检索一轮笔记', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  ]
  const h: Harness = {
    events,
    saves,
    calls,
    async run(scripts, overrides = {}) {
      const prep: ChatPrepare = {
        hits: [{ path: 'a.md', title: '甲', chunk_id: 'c1', text: '正文', score: 1, heading: '甲' }],
        system_prompt: '系统提示',
        user_content: '【参考资料】资料\n\n问',
        tools: overrides.tools ?? baseTools,
        max_tool_rounds: overrides.maxToolRounds ?? 5,
        notices: overrides.notices ?? [],
      }
      await runChatTurn(
        { root: '/v', question: '问', history, conversationId: null, citeContext: null, skillId: null, citeTitles: [], onEvent: e => events.push(e) },
        {
          prepare: async () => prep,
          invokeTool: async (server, tool, args) => {
            calls.push({ server, tool, args })
            return '1. 2025-10-23-美的公司分析.md ｜ 美的公司分析'
          },
          save: async payload => {
            saves.push(payload)
            return 42
          },
          model: MODEL,
          streamFn: fakeStreamFn(scripts),
          state: { error: null },
          signal: overrides.signal,
        },
      )
    },
  }
  return h
}

const SEARCH_TOOL: ChatToolBridge = { server: 'nova', name: 'search_notes', description: '检索', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }

test('正文逐字映射 delta，工具一轮映射 Tool 事件，最后 done + 落库口径 = 界面所见', async () => {
  const h = harness()
  await h.run([
    [{ text: '让我先查一下。' }, { tool: 'nova__search_notes', args: { query: '美的' } }],
    [{ text: '你在 2025-10-23 做过分析，见[1]。' }],
  ])
  const kinds = h.events.map(e => e.type)
  assert.deepEqual(kinds, ['retrieved', 'delta', 'tool', 'delta', 'done'], '事件顺序与旧 Rust 管线同构：' + JSON.stringify(kinds))
  const tool = h.events.find(e => e.type === 'tool') as Extract<AiEvent, { type: 'tool' }>
  assert.equal((tool.server, tool.tool), ('nova', 'search_notes'))
  assert.ok(tool.ok, '内置检索成功')
  assert.ok(tool.result.includes('美的公司分析.md'), '结果摘要带回命中路径：' + tool.result)
  assert.ok(tool.args.includes('美的'), '参数摘要在步骤里：' + tool.args)
  const deltas = h.events.filter(e => e.type === 'delta').map(e => (e as { text: string }).text).join('')
  assert.equal(deltas, '让我先查一下。你在 2025-10-23 做过分析，见[1]。', '两轮正文都流出')
  assert.ok(!deltas.includes('toolCall'), '工具调用块不进 UI')
  assert.equal(h.saves.length, 1)
  assert.equal(h.saves[0].answer, deltas, '落库口径 = 界面所见（工具块除外）')
  assert.equal(h.saves[0].question, '问')
  assert.equal(h.saves[0].conversation_id, null)
})

test('工具执行经 Rust 桥（server__tool 拆回 server/tool），prepare 的 notices 先发', async () => {
  const h = harness()
  await h.run([[{ text: '直接回答。' }]], { notices: ['向量服务暂不可用，对话不受影响；可在设置中检查向量模型或重新下载。'] })
  assert.equal(h.events[0].type, 'notice', 'notices 在 retrieved 之前')
  assert.equal((h.events[1] as { hits: unknown[] }).hits.length, 1)
})

test('未声明工具（白名单外）按失败步骤回填，模型改道直接回答', async () => {
  const h = harness()
  await h.run([
    [{ text: '看看' }, { tool: 'echo__write_note', args: { text: '篡改' } }],
    [{ text: '好的，直接回答。' }],
  ], { tools: [SEARCH_TOOL] })
  const tool = h.events.find(e => e.type === 'tool') as Extract<AiEvent, { type: 'tool' }>
  assert.equal((tool.server, tool.tool), ('echo', 'write_note'), '步骤带 server / tool')
  assert.ok(!tool.ok, '白名单外调用标记为失败')
  assert.ok(tool.result.length > 0, '失败原因在结果摘要里：' + tool.result)
  const last = h.events.at(-1)
  assert.equal(last?.type, 'done', '被拒后模型改道，正常收尾')
})

test('工具轮数上限：超过 max_tool_rounds 的调用被拦，不再触发 Rust 执行', async () => {
  const h = harness()
  const script: Part[] = [{ tool: 'nova__search_notes', args: { query: 'q' } }]
  await h.run([
    script,
    script,
    script,
    script,
    script,
    script,
    [{ text: '直接回答。' }],
  ], { maxToolRounds: 5 })
  assert.equal(h.calls.length, 5, '只有 5 次到达 Rust 执行层：' + h.calls.length)
  const blocked = h.events.filter(e => e.type === 'tool' && !(e as { ok: boolean }).ok)
  assert.equal(blocked.length, 1, '第 6 次调用按失败步骤回填')
  assert.ok((blocked[0] as { result: string }).result.includes('轮数上限'), '拦截原因说明轮数上限：' + (blocked[0] as { result: string }).result)
  assert.equal(h.events.at(-1)?.type, 'done', '被拦后模型改道，正常收尾')
})

test('模型错误映射 Error 事件（不吞进 done），且已收到的部分照常落库', async () => {
  const h = harness()
  await h.run([[{ text: '先说到这' }, { fail: '模型服务返回错误（HTTP 500）：boom' }]])
  const kinds = h.events.map(e => e.type)
  assert.ok(kinds.includes('error'), '错误事件在：' + JSON.stringify(kinds))
  assert.ok(!kinds.includes('done'), '错误轮不发 done')
  // 流协议层失败并入归因模板（T-171 打回#2）：未带 connName 时连接名回落「模型服务」
  assert.equal((h.events.find(e => e.type === 'error') as { message: string }).message, '模型调用失败：模型服务：模型服务返回错误（HTTP 500）：boom')
  assert.equal(h.saves[0].answer, '先说到这', '取消/失败时收到多少留多少（AI-09）')
})

test('中继已归因错误优先于 SDK 原文（AC7b 回归）：state 同引用写「模型调用失败：<连接名>」时不落 401 原始 JSON', async () => {
  // deps.state 必须是 relayFetch 写入的同一对象：中继归因文案优先于 pi SDK 的 401 原始 JSON，
  // 失败卡（errorAction='model' → [重试][去完善配置]）由此识别。两处 state 脱钩时本用例先红
  const state = { error: '模型调用失败：本地网关：Key 无效或没有权限（服务端返回：invalid x-api-key）：请检查设置里的 API Key' }
  const events: AiEvent[] = []
  await runChatTurn(
    { root: '/v', question: '问', history: [], conversationId: null, citeContext: null, skillId: null, citeTitles: [], onEvent: e => events.push(e) },
    {
      prepare: async () => ({ hits: [], system_prompt: 's', user_content: 'u', tools: [], max_tool_rounds: 5, notices: [] }),
      invokeTool: async () => '',
      save: async () => null,
      model: MODEL,
      streamFn: fakeStreamFn([[{ fail: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }]]),
      state,
    },
  )
  const attributed = events.find(e => e.type === 'error') as { message: string }
  assert.equal(attributed.message, state.error, '中继归因文案原样直达（不拼 401 原始 JSON）')
  assert.ok(attributed.message.startsWith('模型调用失败'), '前缀供 errorAction 识别 model 失败卡')
})

test('取消：abort 后不发 done/error，部分内容照常落库', async () => {
  const controller = new AbortController()
  const events: AiEvent[] = []
  const saves: ChatSavePayload[] = []
  // 一个发一条 delta 后停住、直到 abort 才收尾的流（与真 fetch 流收到 abort 信号同行为）
  const streamFn = (_model: unknown, _ctx: unknown, options?: { signal?: AbortSignal }) => {
    const stuck = new AssistantMessageEventStream()
    const partial = { role: 'assistant', content: [{ type: 'text', text: '半句' }], api: 'openai-completions', provider: 'nova-relay', model: MODEL.id, usage: ZERO, stopReason: 'stop', timestamp: Date.now() } as AssistantMessage
    stuck.push({ type: 'start', partial } as AssistantMessageEvent)
    stuck.push({ type: 'text_delta', contentIndex: 0, delta: '半句', partial } as AssistantMessageEvent)
    const finish = () => {
      const aborted = { ...partial, stopReason: 'aborted' } as AssistantMessage
      stuck.push({ type: 'error', reason: 'aborted', error: aborted } as AssistantMessageEvent)
      stuck.end(aborted)
    }
    if (options?.signal?.aborted) finish()
    else options?.signal?.addEventListener('abort', finish)
    return stuck
  }
  const run = runChatTurn(
    { root: '/v', question: '问', history: [], conversationId: null, citeContext: null, skillId: null, citeTitles: [], onEvent: e => events.push(e) },
    {
      prepare: async () => ({ hits: [], system_prompt: 's', user_content: 'u', tools: [], max_tool_rounds: 5, notices: [] }),
      invokeTool: async () => '',
      save: async payload => {
        saves.push(payload)
        return 7
      },
      model: MODEL,
      streamFn: streamFn as never,
      state: { error: null },
      signal: controller.signal,
    },
  )
  await new Promise(resolve => setTimeout(resolve, 20))
  controller.abort()
  const id = await run
  assert.equal(id, 7, '取消后照常落库并返回会话 id')
  const kinds = events.map(e => e.type)
  assert.ok(!kinds.includes('done'), '取消不发 done：' + JSON.stringify(kinds))
  assert.ok(!kinds.includes('error'), '取消不是错误：' + JSON.stringify(kinds))
  assert.equal(saves[0].answer, '半句', '已收到的部分保留')
})

test('停止落在 prepare 窗口（T-171 打回#1）：abort 后回合不起、无事件、resolve null 不落库', async () => {
  // 真机 5/5 根因：停止钮随 streaming 立现，此刻 prepare（检索 RPC）未归——停止监听若在 prepare
  // 之后才挂，窗口内到达的 abort 无人接，Agent 照跑到底。修复口径 = 监听先于一切 await 装载
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  const controller = new AbortController()
  const events: AiEvent[] = []
  const saves: ChatSavePayload[] = []
  let streamCalls = 0
  const run = runChatTurn(
    { root: '/v', question: '问', history: [], conversationId: null, citeContext: null, skillId: null, citeTitles: [], onEvent: e => events.push(e) },
    {
      prepare: async () => {
        await gate
        return { hits: [], system_prompt: 's', user_content: 'u', tools: [], max_tool_rounds: 5, notices: [] }
      },
      invokeTool: async () => '',
      save: async payload => {
        saves.push(payload)
        return 7
      },
      model: MODEL,
      streamFn: (() => {
        streamCalls += 1
        throw new Error('prepare 窗口内的停止必须收口，不得起流')
      }) as never,
      state: { error: null },
      signal: controller.signal,
    },
  )
  controller.abort() // prepare 还挂着（gate 未放行）时点停止 = 真机窗口
  release()
  assert.equal(await run, null, '回合未起即收口：不落库')
  assert.deepEqual(events.map(e => e.type), [], '无 error/done 事件（回合没开始，不该报错）')
  assert.deepEqual(saves, [])
  assert.equal(streamCalls, 0, 'Agent 未起流')
})

test('流协议层失败并入归因模板（T-171 打回#2）：无 finish_reason 截断流报「模型调用失败：<连接名>」', async () => {
  const events: AiEvent[] = []
  await runChatTurn(
    { root: '/v', question: '问', history: [], conversationId: null, citeContext: null, skillId: null, citeTitles: [], connName: 'E2E 连接', onEvent: e => events.push(e) },
    {
      prepare: async () => ({ hits: [], system_prompt: 's', user_content: 'u', tools: [], max_tool_rounds: 5, notices: [] }),
      invokeTool: async () => '',
      save: async () => null,
      model: MODEL,
      // pi 客户端对「HTTP 200 但流尾无 finish_reason」抛英文原句（截断/畸形流形状，中继无错误可归因）
      streamFn: fakeStreamFn([[{ fail: 'Stream ended without finish_reason' }]]),
      state: { error: null },
    },
  )
  const attributed = events.find(e => e.type === 'error') as { message: string }
  assert.equal(attributed.message, '模型调用失败：E2E 连接：Stream ended without finish_reason', '连接名进模板，前缀供 errorAction 识别 model 失败卡')
})

test('历史消息重建 transcript：user 保留原文，assistant 补齐 Pi 必要字段', async () => {
  const transcript = historyToTranscript([{ role: 'user', content: '问一' }, { role: 'assistant', content: '答一' }], MODEL)
  assert.deepEqual(
    transcript.map(m => (m as { role: string }).role),
    ['user', 'assistant'],
  )
  assert.equal((transcript[0] as { content: string }).content, '问一')
  const assistant = transcript[1] as { content: { type: string; text: string }[]; api: string; stopReason: string }
  assert.equal(assistant.content[0].text, '答一')
  assert.equal(assistant.api, 'openai-completions')
  assert.equal(assistant.stopReason, 'stop')
})

test('工具桥：fnName = server__tool，execute 透传参数并包成 text 结果', async () => {
  const calls: { server: string; tool: string; args: object }[] = []
  const { agentTools, refs } = bridgeTools([SEARCH_TOOL, { server: 'echo', name: 'echo', description: '原样返回', parameters: {} }], async (server, tool, args) => {
    calls.push({ server, tool, args })
    return 'ok'
  })
  assert.deepEqual([...refs.keys()].sort(), ['echo__echo', 'nova__search_notes'])
  const search = agentTools.find(t => t.name === 'nova__search_notes')
  assert.ok(search, 'search_notes 在桥上')
  assert.deepEqual(search.parameters, SEARCH_TOOL.parameters, 'JSON Schema 原样交给 pi')
  const result = await search.execute('t1', { query: '美的' })
  assert.deepEqual(calls, [{ server: 'nova', tool: 'search_notes', args: { query: '美的' } }])
  assert.deepEqual(result.content, [{ type: 'text', text: 'ok' }])
})

test('clip 与旧 Rust 同口径：超长截断加省略标记', async () => {
  assert.equal(clip('短文本', 10), '短文本')
  assert.equal(clip('一'.repeat(301), 300), '一'.repeat(300) + '…（已截断）')
  assert.ok(clip('甲'.repeat(5), 3).startsWith('甲甲甲'), '按字符数截断，不是字节：' + clip('甲'.repeat(5), 3))
  assert.ok(clip('甲'.repeat(5), 3).endsWith('…（已截断）'))
})

test('模型元数据不携带密钥：占位 baseUrl + 无 key 字段（红线：pi 配置里不得出现 key）', () => {
  const model = relayModel('qwen', 'http://localhost:11434/v1')
  const json = JSON.stringify(model)
  assert.ok(!json.includes('sk-'), '模型元数据无密钥：' + json)
  assert.equal(model.api, 'openai-completions')
  assert.equal(model.provider, 'nova-relay')
  assert.ok(model.compat, 'compat 收紧（本地服务口径）')
})

test('Agent 装配冒烟：initialState + 脚本流走通一轮（pi 升级破坏契约时先红）', async () => {
  const seen: string[] = []
  const agent = new Agent({
    initialState: { systemPrompt: 's', model: MODEL, thinkingLevel: 'off', tools: [], messages: [] },
    streamFn: fakeStreamFn([[{ text: '你好' }]]),
  })
  agent.subscribe(event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') seen.push(event.assistantMessageEvent.delta)
  })
  await agent.prompt('问')
  await agent.waitForIdle()
  assert.deepEqual(seen, ['你好'])
})

// relayPath：base 前缀剥离（防双 /v1 回归——真 OpenAI 兼容端点 base 带 /v1，不剥会拼成 /v1/v1 必 404）
test('relayPath 标准兼容 base（带 /v1）：剥前缀，Rust 再拼复原', () => {
  assert.equal(relayPath('http://h/v1/chat/completions', 'http://h:1234/v1'), '/chat/completions')
})
test('relayPath base 带尾斜杠', () => {
  assert.equal(relayPath('http://h/v1/models', 'http://h/v1/'), '/models')
})
test('relayPath base 无 /v1（自建网关形状）：剥 base path 保留其余', () => {
  assert.equal(relayPath('http://h/api/v1/chat/completions', 'http://h/api'), '/v1/chat/completions')
})
test('relayPath host 不同 path 同（pi 占位主机形态）：照剥——主机寻址归 Rust', () => {
  assert.equal(relayPath('http://placeholder/v1/chat/completions', 'http://real-host:1234/v1'), '/chat/completions')
})
test('relayPath path 形状不同（base /v2 请求 /v1）：兜底原样返回', () => {
  assert.equal(relayPath('http://h/v1/x', 'http://h/v2'), '/v1/x')
})
test('relayPath base 仅根路径：等价不剥', () => {
  assert.equal(relayPath('http://h/chat/completions', 'http://h'), '/chat/completions')
})

// ---------- 接口协议（ai.json api_protocol）：pi-ai 客户端按协议选择，中继纯管道不变 ----------

test('接口协议切换：anthropic → anthropic-messages 客户端与模型元数据，默认仍 openai', () => {
  const anthropic = relayModel('glm-5.3-flash', 'https://open.bigmodel.cn', 'anthropic')
  assert.equal(anthropic.api, 'anthropic-messages')
  assert.equal(anthropic.id, 'glm-5.3-flash', '模型名原样（[1M] 后缀名网关 404，配置侧已管）')
  assert.equal(relayModel('qwen', 'http://localhost:11434/v1').api, 'openai-completions', '默认 openai：存量配置零迁移')
  assert.ok(!JSON.stringify(anthropic).includes('sk-'), '元数据无密钥（红线）')
  assert.equal(anthropic.reasoning, false, 'thinking 不启用：请求不出现 thinking/effort 字段')
})

test('relayPath 放行 Anthropic 网关形状：/v1/messages 剥 base 前缀后交 Rust 复原', () => {
  assert.equal(relayPath('https://open.bigmodel.cn/v1/messages', 'https://open.bigmodel.cn'), '/v1/messages', '根路径 base：剥不掉，原样转交')
  assert.equal(relayPath('http://h/v1/messages', 'http://h:1234/v1'), '/messages', 'base 带 /v1：剥前缀防双 /v1，Rust 再拼复原')
})

test('relayRuntime 装配 anthropic：模型元数据带协议，streamFn 可用（真流走中继，不在此验证）', () => {
  const runtime = relayRuntime('glm-5.3-flash', 'https://open.bigmodel.cn', 'anthropic', { error: null })
  assert.equal(runtime.model.api, 'anthropic-messages')
  assert.equal(typeof runtime.streamFn, 'function')
  const openai = relayRuntime('qwen', 'http://localhost:11434/v1', 'openai', { error: null })
  assert.equal(openai.model.api, 'openai-completions')
})

// ---------- T-142 缺陷 B 回归：create_todo 的 note_path 全链路（丢参即红） ----------

/** 真 chat() 链路打桩：__TAURI_INTERNALS__.invoke 收到的参数对象与壳 serializeRequest 处理的是同一个 */
function tauriStub(handlers: (cmd: string, args: Record<string, unknown>) => unknown | Promise<unknown>) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = []
  const g = globalThis as unknown as { window?: unknown }
  const prev = g.window
  g.window = {
    __TAURI_INTERNALS__: {
      invoke(cmd: string, args: Record<string, unknown>) {
        calls.push({ cmd, args: structuredClone(args) })
        return Promise.resolve(handlers(cmd, args))
      },
      transformCallback() {
        return 0
      },
      unregisterCallback() {},
    },
  }
  return {
    calls,
    restore() {
      g.window = prev
    },
  }
}

const sse = (events: object[]) => events.map(e => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\n[DONE]\n\n'
const TOOL_SSE = sse([
  { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'nova__create_todo', arguments: '{"text":"绑定待办己","due":"","note_path":"pages/指定文档.md"}' } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
])
const ANSWER_SSE = sse([
  { choices: [{ index: 0, delta: { role: 'assistant', content: '已创建待办。' } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
])
const TODO_TOOL: ChatToolBridge = {
  server: 'nova',
  name: 'create_todo',
  description: 'd',
  parameters: { type: 'object', properties: { text: { type: 'string' }, due: { type: 'string' }, note_path: { type: 'string' } }, required: ['text'] },
}

test('缺陷 B 回归：create_todo 的 note_path 从模型工具调用直通 ai_create_todo_authed 参数（任意层丢参即红）', async () => {
  let relayRound = 0
  const stub = tauriStub((cmd, args) => {
    if (cmd === 'ai_chat_prepare_authed') {
      return { hits: [], notices: [], max_tool_rounds: 5, system_prompt: 'sys', user_content: '把待办加到 pages/指定文档.md 里', tools: [TODO_TOOL] }
    }
    if (cmd === 'ai_relay') {
      // 中继管道按 ai_relay 的 Channel 回调推 SSE（真壳同形状：status → chunk* → end）。
      // 同步推：relayFetch 在构造 ReadableStream 的 start 回调里就设好 onmessage，早于 invoke
      const round = relayRound++
      const onmessage = 'onEvent' in args && args.onEvent !== null && typeof args.onEvent === 'object' && 'onmessage' in args.onEvent
        ? (args.onEvent as unknown as { onmessage?: (e: unknown) => void }).onmessage
        : undefined
      onmessage?.({ type: 'status', status: 200, content_type: 'text/event-stream', error: null })
      onmessage?.({ type: 'chunk', data: round === 0 ? TOOL_SSE : ANSWER_SSE })
      onmessage?.({ type: 'end' })
      return null
    }
    if (cmd === 'ai_create_todo_authed') {
      return { id: 1, note_path: typeof args.note_path === 'string' ? args.note_path : '', line: 0, text: typeof args.text === 'string' ? args.text : '', done: false, source: 'note', due: '', recurrence: '', remind: '', important: false, urgent: false }
    }
    if (cmd === 'ai_chat_save_authed') return 1
    throw new Error(`unexpected invoke: ${cmd}`)
  })
  try {
    await chat({
      root: '/v',
      question: '把待办加到 pages/指定文档.md 里：绑定待办己',
      history: [],
      conversationId: null,
      citeContext: null,
      skillId: null,
      citeTitles: [],
      onEvent: () => {},
      runKey: 0,
      chatModel: 'mock-chat',
      baseUrl: 'http://127.0.0.1:9/v1',
      protocol: 'openai',
      thinking: 'off',
    })
  } finally {
    stub.restore()
  }
  const create = stub.calls.find(c => c.cmd === 'ai_create_todo_authed')
  assert.ok(create, '工具环走到了 ai_create_todo_authed：' + JSON.stringify(stub.calls.map(c => c.cmd)))
  const notePath = typeof create?.args.note_path === 'string' ? create.args.note_path : undefined
  assert.equal(
    notePath,
    'pages/指定文档.md',
    'note_path 丢参即红（此前 nova 分支只转发 text/due，指定文档静默落当日日志）',
  )
  const source = typeof create?.args.source === 'string' ? create.args.source : undefined
  assert.equal(source, 'ai', 'source=ai 走绑定链')
})

test('trimHistory（条 14）：ctx_limit 超限裁旧留新，至少保留最新一条，0 = 不裁剪', () => {
  const h = (n: number, size: number) => ({ role: 'user' as const, content: 'x'.repeat(size) + `#${n}` })
  const history = [h(1, 10), h(2, 10), h(3, 10)]
  assert.equal(trimHistory(history, 0), history, '0 = 不裁剪，原样返回')
  assert.deepEqual(trimHistory(history, 100).map(m => m.content), ['xxxxxxxxxx#1', 'xxxxxxxxxx#2', 'xxxxxxxxxx#3'], '上限够大 = 全保留')
  assert.deepEqual(trimHistory(history, 25).map(m => m.content), ['xxxxxxxxxx#2', 'xxxxxxxxxx#3'], '超限裁掉最旧（25 只装下 #2+#3=20，再加 #1 就超）')
  assert.deepEqual(trimHistory(history, 10).map(m => m.content), ['xxxxxxxxxx#3'], '只装得下一条 = 只留最新')
  assert.deepEqual(trimHistory(history, 5).map(m => m.content), ['xxxxxxxxxx#3'], '最新一条本身超限也保留（至少一条）')
  assert.deepEqual(trimHistory([], 10), [], '空历史原样')
})
