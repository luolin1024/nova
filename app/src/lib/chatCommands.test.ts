// 运行：node --test src/lib/chatCommands.test.ts
// 斜杠内置命令注册表（ChatReview PRD 2026-12-07）：解析优先级、compact 上下文装配、批注反馈指令。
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

import assert from 'node:assert/strict'
import test from 'node:test'

// T-119：chatCommands 现在引 agentTasks（PI_SDK）→ 拖进 backend.ts（读 window）——
// Node 里先补最小存根再动态 import（与 agentTasks.test.ts 同款）
const g = globalThis as Record<string, unknown>
g.window = g
g.dispatchEvent = () => true
g.document = { documentElement: { dataset: {} } }

const { SLASH_COMMANDS, btwPrompt, chatContextMessages, compactPrompt, feedbackPrompt, historyContentOf, historyRoleOf, resolveSlashCommand, slashCommandsFor } =
  await import('./chatCommands.ts')
const { PI_SDK } = await import('./agentTasks.ts')
type SkillView = import('./skills.ts').SkillView
type ChatFlowMsg = import('./chatCommands.ts').ChatFlowMsg
type ReviewNote = import('./chatCommands.ts').ReviewNote

function skill(id: string, name = id): SkillView {
  return {
    id,
    name,
    description: `${name} 技能`,
    triggers: [],
    version: '1.0.0',
    entry_type: 'prompt',
    entry_file: 'SKILL.md',
    tool_allowlist: [],
    inputs: [],
    pinyin: [],
    enabled: true,
    origin: 'vault_pi',
    shadowed: false,
  }
}

test('注册表三命令齐备（fork/compact/btw），描述与参数提示非空', () => {
  assert.deepEqual(
    SLASH_COMMANDS.map(c => c.name),
    ['fork', 'compact', 'btw'],
  )
  for (const c of SLASH_COMMANDS) {
    assert.equal(c.kind, 'builtin')
    assert.ok(c.description.length > 4, `${c.name} 有描述`)
    assert.ok(c.hint.startsWith(`/${c.name}`), `${c.name} 有参数提示`)
  }
})

test('解析优先级：内置命令先于同名技能（AC s15.8）；未知 /名 落技能解析', () => {
  // 同名技能 fork 存在时 /fork 仍走内置命令
  const skills = [skill('fork', '分叉技能'), skill('knowledge-research', '知识研究')]
  const hit = resolveSlashCommand(skills, '/fork')
  assert.deepEqual(hit, { builtin: 'fork', rest: '' })
  // 带参数：/btw 问题文本 → rest 带出
  const btw = resolveSlashCommand(skills, '/btw 顺便问一句')
  assert.deepEqual(btw, { builtin: 'btw', rest: '顺便问一句' })
  // 未命中内置：原样落技能解析（命中技能）
  const skillHit = resolveSlashCommand(skills, '/knowledge-research 做个研究')
  assert.deepEqual(skillHit, { id: 'knowledge-research', rest: '做个研究' })
  // 未知 /名：透传 resolveSlash 的未知口径（id: null）
  const unknown = resolveSlashCommand(skills, '/不存在 问题')

  // T-119：外部智能体会话不注册 /compact（CLI 自管上下文）；/fork 与 /btw 保留，nova-pi 全量
  const claude = slashCommandsFor('claude')
  assert.ok(!claude.some(c => c.name === 'compact'), '外部运行时无 /compact')
  assert.ok(claude.some(c => c.name === 'fork') && claude.some(c => c.name === 'btw'), '外部运行时保留 fork/btw')
  assert.ok(slashCommandsFor(PI_SDK).some(c => c.name === 'compact'), 'nova-pi 全量注册')
  assert.equal(SLASH_COMMANDS.length, 3, '注册表本体不变（过滤只作用于会话视图）')
  assert.deepEqual(resolveSlashCommand(skills, '/compact', 'claude'), { id: null, token: 'compact', rest: '/compact' }, '外部会话键入 /compact 不命中内置（落技能解析按未知 /名称）')
  assert.equal(resolveSlashCommand(skills, '/fork', 'claude') && 'builtin' in resolveSlashCommand(skills, '/fork', 'claude')!, true, '外部会话 /fork 仍命中内置')
  assert.deepEqual(unknown, { id: null, token: '不存在', rest: '/不存在 问题' })
  // 非 / 开头与裸 / 都不解析
  assert.equal(resolveSlashCommand(skills, '普通问题'), null)
  assert.equal(resolveSlashCommand(skills, '/'), null)
})

const flow: ChatFlowMsg[] = [
  { role: 'user', content: '问一' },
  { role: 'assistant', content: '答一' },
  { role: 'user', content: '问二' },
  { role: 'assistant', content: '答二' },
]

test('compact 上下文装配：无 summary 全量；有 summary 取「最后一条 summary + 其后」（AC s15.6）', () => {
  assert.deepEqual(chatContextMessages(flow), flow, '无 compact 行为不变')
  const withSummary: ChatFlowMsg[] = [...flow.slice(0, 2), { role: 'summary', content: '摘要一' }, ...flow.slice(2)]
  const ctx = chatContextMessages(withSummary)
  assert.deepEqual(
    ctx.map(m => m.content),
    ['摘要一', '问二', '答二'],
    '被压缩的原文不再进上下文',
  )
  // 两次 compact：只认最后一条
  const twice: ChatFlowMsg[] = [...withSummary, { role: 'summary', content: '摘要二' }, { role: 'user', content: '问三' }]
  assert.deepEqual(
    chatContextMessages(twice).map(m => m.content),
    ['摘要二', '问三'],
  )
  // 空数组不炸
  assert.deepEqual(chatContextMessages([]), [])
})

test('历史装配：summary 归位 user 角色并以摘要标记注入；普通消息原样', () => {
  const summary: ChatFlowMsg = { role: 'summary', content: '此前结论' }
  assert.equal(historyRoleOf(summary), 'user')
  assert.equal(historyRoleOf(flow[1]), 'assistant')
  assert.ok(historyContentOf(summary).includes('[前文摘要]') && historyContentOf(summary).includes('此前结论'))
  assert.equal(historyContentOf(flow[0]), '问一')
})

test('compact / btw 提示词：全文与要求都在', () => {
  const prompt = compactPrompt(flow)
  for (const part of ['问一', '答二', '摘要', '压缩成一份摘要']) assert.ok(prompt.includes(part), `compact 提示词含 ${part}`)
  const btw = btwPrompt(flow, '刚才说的索引是什么意思')
  assert.ok(btw.includes('问一') && btw.includes('刚才说的索引是什么意思'), 'btw 提示词带主对话背景与旁注问题')
  assert.ok(btw.includes('旁注问题'))
})

test('批注反馈指令：含目标、处序号、批注原文与引用原文（PRD §3 反馈动作）', () => {
  const notes: ReviewNote[] = [
    { index: 0, text: '这句太长，拆成两句', quote: '原来的第一处' },
    { index: 2, text: '术语不统一', quote: '' },
  ]
  const prompt = feedbackPrompt('pages/增量索引原理.md', notes)
  assert.ok(prompt.includes('pages/增量索引原理.md'), '目标（文件）在指令里')
  assert.ok(prompt.includes('1. 「原来的第一处」处：这句太长，拆成两句'), '序号 + 引用 + 批注')
  assert.ok(prompt.includes('3. 术语不统一'), '无引用时只有序号与批注')
})
