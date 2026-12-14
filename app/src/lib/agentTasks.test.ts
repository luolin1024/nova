// 运行：node --test src/lib/agentTasks.test.ts
// T-76 Agent 派活纯函数契约：agent-task 事件归并（步骤追加/封顶、终态收口与幂等、未知 id 不串卡）
// 与产物标题（首行 / 去路径敌对字符 / 截 30 / 空回落）。
// agentTasks.ts 现在有运行时 import（onAgentTask，T-114 事件路由管道）→ 拖进 backend.ts（读 window）。
// Node 里先补最小存根 + register 补 .ts 后缀的 resolve 钩子（源码相对 import 不带扩展名，打包器口径），
// 再动态 import——与 store.test.ts 同款（静态 import 会先于 register 求值，必须动态）。
import { register } from 'node:module'
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^[.\\/]/.test(specifier)) {
      try {
        return await nextResolve(specifier + '.ts', context)
      } catch {
        // 不是缺扩展名：按原始错误抛
      }
    }
    throw e
  }
}`),
  import.meta.url,
)

const g = globalThis as Record<string, unknown>
g.window = g
g.dispatchEvent = () => true
g.document = { documentElement: { dataset: {} } }

import assert from 'node:assert/strict'
import test from 'node:test'

const { agentTitleOf, gatewayIdOf, PI_SDK, reduceAgentEvent, resolveRuntime, runtimeBadge } = await import('./agentTasks.ts')
import type { AgentTaskEvent, AgentTaskView } from './backend.ts'

const task = (over: Partial<AgentTaskView> = {}): AgentTaskView => ({
  id: 'agt-1-0',
  task: '整理索引',
  state: 'running',
  output: '',
  steps: [],
  files: [],
  error: '',
  tokens_in: 0,
  tokens_out: 0,
  created_at: 1,
  ended_at: null,
  ...over,
})

const step = (label: string) => ({ ts: 1, kind: 'tool', label, detail: '', ok: true })

const evt = (over: Partial<AgentTaskEvent> & { type: AgentTaskEvent['type'] }): AgentTaskEvent => ({
  task_id: 'agt-1-0',
  ...over,
})

test('step 事件追加步骤行，超 200 封顶留最近', () => {
  const out = reduceAgentEvent([task({ steps: [step('Bash')] })], evt({ type: 'step', step_id: 1, step: step('Grep') }))
  assert.equal(out[0].steps.length, 2)
  assert.equal(out[0].steps[1].label, 'Grep')

  const long = task({ steps: Array.from({ length: 200 }, (_, i) => step(`s${i}`)) })
  const capped = reduceAgentEvent([long], evt({ type: 'step', step: step('new') }))
  assert.equal(capped[0].steps.length, 200)
  assert.equal(capped[0].steps.at(-1)?.label, 'new')
})

test('done 收口带 output，failed 带 error，均记 ended_at', () => {
  const done = reduceAgentEvent([task()], evt({ type: 'done', state: 'done', output: '# 产出' }))
  assert.equal(done[0].state, 'done')
  assert.equal(done[0].output, '# 产出')
  assert.notEqual(done[0].ended_at, null)

  const failed = reduceAgentEvent([task()], evt({ type: 'failed', state: 'failed', error: '超时' }))
  assert.equal(failed[0].state, 'failed')
  assert.equal(failed[0].error, '超时')
})

test('终态幂等：done/failed 后的迟到事件不再改写', () => {
  const done = reduceAgentEvent([task()], evt({ type: 'done', state: 'done', output: '# 产出' }))
  const late = reduceAgentEvent(done, evt({ type: 'failed', state: 'failed', error: '晚了' }))
  assert.equal(late[0].state, 'done')
  const noStep = reduceAgentEvent(done, evt({ type: 'step', step: step('Bash') }))
  assert.equal(noStep[0].steps.length, 0)
})

test('本地 kill 乐观置 killed 后，Rust 迟到的 done 仍可覆盖（Rust 权威）', () => {
  const killed = task({ state: 'killed', ended_at: 9 })
  const out = reduceAgentEvent([killed], evt({ type: 'done', state: 'done', output: '# 产出' }))
  assert.equal(out[0].state, 'done')
  assert.equal(out[0].output, '# 产出')
  assert.equal(out[0].ended_at, 9, '已有 ended_at 不被覆盖')
})

test('未知 id 不串卡（坞/多窗格各自挂载互不影响）', () => {
  const out = reduceAgentEvent([task()], evt({ task_id: 'agt-9-9', type: 'step', step: step('Bash') }))
  assert.equal(out[0].steps.length, 0)
  assert.equal(out[0].state, 'running')
})

test('spawn 事件补建卡：未见过该 id 插入 running 卡（T-54 坞/未在场实例据事件建卡）', () => {
  const out = reduceAgentEvent([], evt({ type: 'spawn', task_id: 'agt-2-1', task: '新任务', root: 'D:/v', created_at: 7 }))
  assert.equal(out.length, 1)
  assert.equal(out[0].state, 'running')
  assert.equal(out[0].task, '新任务')
  assert.equal(out[0].created_at, 7)
  // 已有卡（本实例 spawn 快照先行）不被改写：步骤保留、不重复插卡
  const again = reduceAgentEvent([task({ id: 'agt-2-1', steps: [step('Read')] })], evt({ type: 'spawn', task_id: 'agt-2-1', task: '新任务' }))
  assert.equal(again.length, 1)
  assert.equal(again[0].steps.length, 1)
})

test('产物标题：首行、去路径敌对字符、截 30 字、空回落', () => {
  assert.equal(agentTitleOf('把 a/b:c 整理成清单\n第二行不算'), '把 a b c 整理成清单')
  assert.equal(agentTitleOf('一'.repeat(40)), '一'.repeat(30))
  assert.equal(agentTitleOf('  \n  '), 'Agent 任务')
})
// ---------- T-114：会话级运行时解析 / 徽标 / 网关 id 映射 / 对话轮次不建卡 ----------

test('resolveRuntime：会话覆盖 > 设置默认（须在启用清单里）> 内置 pi-sdk', () => {
  const s = { agent_default_runtime: 'pi', agents_enabled: ['pi', 'claude'] }
  assert.equal(resolveRuntime(null, s), 'pi', '无覆盖跟随设置默认')
  assert.equal(resolveRuntime('claude', s), 'claude', '会话覆盖优先')
  assert.equal(resolveRuntime(null, { agent_default_runtime: 'pi', agents_enabled: ['claude'] }), PI_SDK, '默认不在启用清单 → 回落内置')
  assert.equal(resolveRuntime(null, { agent_default_runtime: null, agents_enabled: [] }), PI_SDK, '全无 agent → 内置 pi-sdk')
  assert.equal(resolveRuntime(null, undefined), PI_SDK, '设置未带回（旧后端）→ 内置 pi-sdk')
})

test('runtimeBadge：系统 agent = 本机 <名> <版本>；内置 = 空串（UIUX-C2 建议6：内置态徽标不渲染，与下拉同义重复）', () => {
  const found = [{ id: 'pi', name: 'Pi', version: '2.1', path: 'pi' }]
  assert.equal(runtimeBadge('pi', found), '本机 Pi 2.1')
  assert.equal(runtimeBadge(PI_SDK, found), '', '内置态 = 空串，调用方条件渲染')
  assert.equal(runtimeBadge('claude', undefined), '', '未扫描/未知值兜底空串（徽标不渲染）')
})

test('gatewayIdOf：系统 pi 映射 pi-cli（内置 pi 的注册名不变），其余同名', () => {
  assert.equal(gatewayIdOf('pi'), 'pi-cli')
  assert.equal(gatewayIdOf('claude'), 'claude')
  assert.equal(gatewayIdOf('opencode'), 'opencode')
})

test('origin=chat 的事件整条跳过：对话级轮次只进 transcript，不建运行卡', () => {
  const chatEvt = { ...evt({ type: 'spawn', task_id: 'agt-3-1', task: '对话轮', root: 'D:/v', created_at: 7 }), origin: 'chat' as const }
  assert.equal(reduceAgentEvent([], chatEvt).length, 0, 'spawn 不建卡')
  const late = { ...evt({ task_id: 'agt-3-1', type: 'step', step: step('Read') }), origin: 'chat' as const }
  assert.equal(reduceAgentEvent([task()], late)[0].steps.length, 0, 'step 也不串进任何卡')
})

