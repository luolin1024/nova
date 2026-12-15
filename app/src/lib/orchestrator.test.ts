// orchestrator.ts 纯函数锁定（Work OS 第一闭环）：状态徽标全态、Plan/Learn 提示词锚点、
// 经验卡解析的容错、执行段的步骤增量与输出收集（Pi 工具环依赖注入的假实现）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executeRun, learnPrompt, parseLearn, planSummary, RUN_STATE_DOT, RUN_STATE_LABELS } from './orchestrator.ts'
import type { AiEvent, RunStep, RunView } from './backend.ts'
import type { ChatPrepare, ChatTurnDeps, ChatTurnInput } from './piRuntime.ts'

const ALL_STATES = [
  'created',
  'planning',
  'waiting_approval',
  'running',
  'verifying',
  'waiting_review',
  'completed',
  'learned',
  'failed',
  'cancelled',
  'interrupted',
] as const

test('run state labels and dots cover every state of the machine', () => {
  for (const s of ALL_STATES) {
    assert.ok(RUN_STATE_LABELS[s], `缺 ${s} 的展示名`)
    assert.ok(RUN_STATE_DOT[s], `缺 ${s} 的徽标色`)
  }
  assert.equal(RUN_STATE_LABELS['不存在的状态'], undefined)
})

test('plan summary renders numbered steps', () => {
  const text = planSummary({ steps: [{ title: '甲', detail: '做甲' }, { title: '乙' }] })
  assert.equal(text, '1. 甲：做甲\n2. 乙')
})

test('learn prompt asks for the template sections and parseLearn tolerates fences', () => {
  const run = { goal: '目标', output_text: '输出', steps: [{ ts: 1, kind: 'tool', label: 'nova/search_notes', detail: 'd', ok: true }] } as RunView
  const { prompt } = learnPrompt(run)
  assert.ok(prompt.includes('提炼成经验卡'), '假端点的识别锚')
  assert.ok(prompt.includes('## 问题现象') && prompt.includes('## 根因') && prompt.includes('## 方案'))
  assert.ok(prompt.includes('运行目标：目标'))
  assert.ok(prompt.includes('nova/search_notes'))

  assert.deepEqual(parseLearn('{"title":" 甲 ","body":" 正文 ","tags":["a","  ","b"]}'), { title: '甲', body: '正文', tags: ['a', 'b'] })
  const fenced = parseLearn('```json\n{"title":"T","body":"B"}\n```\n以上。')
  assert.equal(fenced?.title, 'T')
  assert.equal(parseLearn('{"title":"T","body":"B","tags":[1,true,"x"]}')?.tags.length, 1, '非字符串标签剔除')
  assert.equal(parseLearn('{"title":"T"}'), null, '缺正文不可用')
  assert.equal(parseLearn('{"body":"B"}'), null, '缺标题不可用')
  assert.equal(parseLearn('不是 JSON'), null)
  assert.equal(parseLearn('{"title":" ","body":" "}'), null)
})

/** 假 Pi 工具环：按脚本发事件 */
function fakeTurn(script: (emit: (e: AiEvent) => void) => void, saveCalls: { n: number }) {
  return async (input: ChatTurnInput, deps: ChatTurnDeps): Promise<number | null> => {
    assert.equal(deps.save === null || typeof deps.save === 'function', true)
    script(e => input.onEvent(e))
    await deps.save({ root: 'r', question: '', answer: '', hits: [], conversation_id: null })
    saveCalls.n += 1
    return null
  }
}

const noopPrepare = (): Promise<ChatPrepare> =>
  Promise.resolve({ hits: [], system_prompt: '', user_content: '', tools: [], max_tool_rounds: 5, notices: [] })

function runFixture(): RunView {
  return {
    id: 'run-1',
    project_id: 'pj',
    task_id: 'tk',
    goal: '迁移读取路径',
    runtime: 'pi',
    model: '',
    state: 'running',
    plan: { goal: '迁移读取路径', steps: [{ title: '梳理', detail: '读现状' }], expected: '完成', verify: '压测', risks: '无' },
    plan_raw: '',
    context_refs: [],
    steps: [],
    output_text: '',
    artifact_paths: [],
    tokens_in: 0,
    tokens_out: 0,
    error: '',
    review: {},
    created_at: 0,
    updated_at: 0,
  }
}

test('executeRun records tool steps incrementally and returns the output', async () => {
  const run = runFixture()
  const steps: RunStep[] = []
  const patches: Record<string, unknown>[] = []
  const saveCalls = { n: 0 }
  const onStep = (s: RunStep) => steps.push(s)
  const result = await executeRun({
    root: '/v',
    run,
    turn: fakeTurn(emit => {
      emit({ type: 'delta', text: '第一段' })
      emit({ type: 'tool', server: 'nova', tool: 'search_notes', args: '{"query":"x"}', ok: true, result: '命中' })
      emit({ type: 'delta', text: '第二段' })
      emit({ type: 'tool', server: 'mcp', tool: 'write', args: '{}', ok: false, result: '拒绝' })
    }, saveCalls),
    model: { id: 'm' } as unknown as ChatTurnDeps['model'],
    streamFn: (() => undefined) as unknown as ChatTurnDeps['streamFn'],
    state: { error: null },
    prepare: noopPrepare,
    invokeTool: async () => '',
    patch: (id, patch) => {
      assert.equal(id, 'run-1')
      patches.push(patch)
      return Promise.resolve()
    },
    hooks: { onStep, signal: new AbortController().signal },
  })
  assert.equal(result.output, '第一段第二段')
  assert.equal(saveCalls.n, 1, '假 turn 被调用过一次')
  // 步骤：开始执行 + 两次工具调用，且各推送了一次增量落库
  assert.deepEqual(steps.map(s => s.kind), ['note', 'tool', 'tool'])
  assert.equal(steps[1].label, 'nova/search_notes')
  assert.equal(steps[1].ok, true)
  assert.equal(steps[2].ok, false, '失败的工具调用 ok=false')
  assert.ok(patches[0]['append_steps'])
  assert.equal(patches.length, 3)
})

test('executeRun surfaces model errors and aborts', async () => {
  const hooks = { onStep: () => {}, signal: new AbortController().signal }
  await assert.rejects(
    executeRun({
      root: '/v',
      run: runFixture(),
      turn: fakeTurn(emit => emit({ type: 'error', message: '模型炸了' }), { n: 0 }),
      model: { id: 'm' } as unknown as ChatTurnDeps['model'],
      streamFn: (() => undefined) as unknown as ChatTurnDeps['streamFn'],
      state: { error: null },
      prepare: noopPrepare,
      invokeTool: async () => '',
      patch: () => Promise.resolve(),
      hooks,
    }),
    /模型炸了/,
  )

  const abort = new AbortController()
  abort.abort()
  await assert.rejects(
    executeRun({
      root: '/v',
      run: runFixture(),
      turn: fakeTurn(() => {}, { n: 0 }),
      model: { id: 'm' } as unknown as ChatTurnDeps['model'],
      streamFn: (() => undefined) as unknown as ChatTurnDeps['streamFn'],
      state: { error: null },
      prepare: noopPrepare,
      invokeTool: async () => '',
      patch: () => Promise.resolve(),
      hooks: { onStep: () => {}, signal: abort.signal },
    }),
    /AbortError|已停止/,
  )
})

test('executeRun sends the goal with plan steps; without a plan just the goal', async () => {
  let sent = ''
  const turnOf = () => async (input: ChatTurnInput) => {
    sent = input.question
    return null
  }
  const deps = {
    model: { id: 'm' } as unknown as ChatTurnDeps['model'],
    streamFn: (() => undefined) as unknown as ChatTurnDeps['streamFn'],
    state: { error: null },
    prepare: noopPrepare,
    invokeTool: async () => '',
    patch: () => Promise.resolve(),
    hooks: { onStep: () => {}, signal: new AbortController().signal },
  }
  // 有计划：goal + 步骤随问题下发
  await executeRun({ root: '/v', run: runFixture(), turn: turnOf(), ...deps })
  assert.ok(sent.includes('迁移读取路径'))
  assert.ok(sent.includes('执行步骤'))
  assert.ok(sent.includes('- 梳理：读现状'))
  // 无计划：只有目标
  const bare = runFixture()
  bare.plan = null
  await executeRun({ root: '/v', run: bare, turn: turnOf(), ...deps })
  assert.ok(sent.includes('迁移读取路径'))
  assert.ok(!sent.includes('执行步骤'), '无计划时不带步骤段')
})
