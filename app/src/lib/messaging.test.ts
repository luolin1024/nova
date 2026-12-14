// 运行：node --test src/lib/messaging.test.ts
// T-107 A1 入站驱动的纯函数契约：会话记录 → 对话历史（截 20 条、role 归并），
// 与同会话入站串行队列（claim 未中/异常不炸队列）。store 为重依赖已改为事件路径动态 import，
// 这里只需补 window 存根（backend.ts 模块级读取）。
import { register } from 'node:module'
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^[.\\\\/]/.test(specifier)) {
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
g.matchMedia = () => ({ matches: false })
g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} }

import assert from 'node:assert/strict'
import test from 'node:test'

const { handleInbound, recordsToHistory } = await import('./messaging.ts')
// 动态 import：静态导入会被提升到 register() 装载器之前，'.ts' 解析需要装载器先就位（模块装载边界）
const { MSG_CHANNEL_SPECS, credMissing, specOf, EMPTY_CRED_DRAFT } = await import('./msgChannels.ts')
import type { ChatRecord } from './backend.ts'

const record = (id: number, role: string, content: string): ChatRecord => ({
  id,
  role,
  content,
  created_at: id,
  cites: [],
  steps: '[]',
})

test('recordsToHistory keeps last 20 and merges legacy roles into user', () => {
  const records = Array.from({ length: 25 }, (_, i) => record(i + 1, i % 2 === 0 ? 'user' : 'assistant', `m${i + 1}`))
  const history = recordsToHistory(records)
  assert.equal(history.length, 20)
  assert.equal(history[0].content, 'm6', '只留最近 20 条')
  assert.equal(history.at(-1)?.content, 'm25')
  assert.ok(history.every(m => m.role === 'user' || m.role === 'assistant'))

  const legacy = [record(1, 'cli', '历史产出'), record(2, 'assistant', '好的'), record(3, 'user', '问')]
  const merged = recordsToHistory(legacy)
  assert.deepEqual(merged.map(m => m.role), ['user', 'assistant', 'user'], 'cli 遗产行按 user 归并，不丢历史')
  assert.equal(recordsToHistory([]).length, 0)
})

test('msg channel specs: five kinds, sendOnly cards, required fields (A2 contract with Rust Creds)', () => {
  const kinds = ['feishu', 'qq', 'wecom', 'mp', 'wxpersonal']
  assert.deepEqual(MSG_CHANNEL_SPECS.map(s => s.kind), kinds, '与 Rust CHANNEL_KINDS 一一对应')
  for (const spec of MSG_CHANNEL_SPECS) {
    assert.ok(spec.label, `${spec.kind} 有展示名`)
    assert.ok(spec.fields.length > 0, `${spec.kind} 有凭据字段`)
    assert.ok(spec.guide.length > 0, `${spec.kind} 有说明卡`)
    for (const f of spec.fields) assert.ok(f.label && f.placeholder, `${spec.kind}.${f.key} 字段完整`)
  }
  // 回调依赖型渠道（负责人裁定降级）：仅发送徽标 + 说明卡说清楚边界
  assert.deepEqual(MSG_CHANNEL_SPECS.filter(s => s.sendOnly).map(s => s.kind), ['wecom', 'mp'])
  for (const k of ['wecom', 'mp']) {
    const s = specOf(k)!
    assert.ok(s.guide.some(g => g.includes('仅发送')), `${k} 说明卡交代仅发送边界`)
  }
  assert.ok(specOf('wxpersonal')!.guide.some(g => g.includes('桥')), '个人微信说明卡交代本机桥')
  assert.ok(specOf('wxpersonal')!.guide.some(g => g.includes('风控')), '个人微信说明卡交代灰色风险')
  // 字段键面 = Rust Creds 字段（wecom 走 corpid/agentid；wxpersonal 走 bridge_url）
  assert.deepEqual(specOf('wecom')!.fields.map(f => f.key), ['corpid', 'app_secret', 'agentid'])
  assert.deepEqual(specOf('mp')!.fields.map(f => f.key), ['app_id', 'app_secret'])
  assert.deepEqual(specOf('wxpersonal')!.fields.map(f => f.key), ['bridge_url', 'app_secret'])
  // 桥 Token 可选，其余必填
  assert.equal(specOf('wxpersonal')!.fields.find(f => f.key === 'app_secret')!.required, false)
  assert.equal(specOf('wxpersonal')!.fields.find(f => f.key === 'bridge_url')!.required, true)
})

test('credMissing reports missing required labels per kind', () => {
  assert.equal(credMissing('feishu', {}), 'App ID、App Secret')
  assert.equal(credMissing('feishu', { ...EMPTY_CRED_DRAFT, app_id: 'a', app_secret: 's' }), '')
  assert.equal(credMissing('wecom', { ...EMPTY_CRED_DRAFT, corpid: 'c', app_secret: 's' }), 'AgentId', 'wecom 三件缺一说清缺哪件')
  assert.equal(credMissing('wecom', { ...EMPTY_CRED_DRAFT, corpid: 'c', app_secret: 's', agentid: '1' }), '')
  assert.equal(credMissing('wxpersonal', { ...EMPTY_CRED_DRAFT }), '桥地址', '桥 Token 可选不拦')
  assert.equal(credMissing('wxpersonal', { ...EMPTY_CRED_DRAFT, bridge_url: 'http://127.0.0.1:1' }), '')
  assert.equal(credMissing('hack', {}), '', '未知渠道不炸')
})

test('inbound queue swallows unclaimed events without throwing', async () => {
  // 非桌面 / claim 未中：processInbound 直接返回；await 队列链尾（真信号，无定时器）
  const event = {
    root: 'C:/v',
    channel_id: 'chf',
    channel_name: '飞书小助',
    kind: 'feishu',
    peer: 'oc_1',
    sender: 'ou_1',
    text: '你好',
    conversation_id: 7,
    runtime: null,
  }
  await handleInbound(event)
  await handleInbound({ ...event, text: '第二条' })
  assert.ok(true, '串行队列两次入队均未抛出')
})
