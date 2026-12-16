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
const { MSG_CHANNEL_SPECS, credMissing, specOf, EMPTY_CRED_DRAFT, healthRows } = await import('./msgChannels.ts')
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

test('msg channel specs: three kinds after T-163, push-only card, required fields (A2 contract with Rust Creds)', () => {
  // T-163 渠道收敛：CHANNEL_KINDS=3（mp/wxpersonal 删除，wecom 降纯推送）
  const kinds = ['feishu', 'qq', 'wecom']
  assert.deepEqual(MSG_CHANNEL_SPECS.map(s => s.kind), kinds, '与 Rust CHANNEL_KINDS 一一对应')
  assert.ok(!specOf('mp') && !specOf('wxpersonal'), '收敛删除的渠道无规格')
  for (const spec of MSG_CHANNEL_SPECS) {
    assert.ok(spec.label, `${spec.kind} 有展示名`)
    assert.ok(spec.fields.length > 0, `${spec.kind} 有凭据字段`)
    assert.ok(spec.guide.length > 0, `${spec.kind} 有说明卡`)
    for (const f of spec.fields) assert.ok(f.label && f.placeholder, `${spec.kind}.${f.key} 字段完整`)
  }
  // 回调依赖型渠道（T-163 降级为纯推送）：仅推送徽标 + 说明卡说清楚边界
  assert.deepEqual(MSG_CHANNEL_SPECS.filter(s => s.sendOnly).map(s => s.kind), ['wecom'])
  const wecom = specOf('wecom')!
  assert.ok(wecom.guide.some(g => g.includes('仅推送')), 'wecom 说明卡交代仅推送边界')
  // 字段键面 = Rust Creds 字段（wecom 走 corpid/agentid）
  assert.deepEqual(wecom.fields.map(f => f.key), ['corpid', 'app_secret', 'agentid'])
})

test('healthRows: one row per supported kind plus stopped legacy rows (PRD §8 / §7)', () => {
  const channels = [
    { id: 'f1', kind: 'feishu', name: '飞书小助', enabled: true, configured: true, status: '已连接' },
    { id: 'old-mp', kind: 'mp', name: '我的公众号', enabled: false, configured: false, status: '已停用' },
  ]
  const rows = healthRows(channels)
  // 三渠道一行一条（AC7 健康条 3 行）+ 存量残留灰显行
  assert.deepEqual(rows.filter(r => !r.stopped).map(r => r.kind), ['feishu', 'qq', 'wecom'])
  assert.equal(rows.filter(r => !r.stopped).length, 3, '健康条恒 3 行')
  const feishu = rows.find(r => r.kind === 'feishu')!
  assert.equal(feishu.channel?.id, 'f1')
  assert.equal(feishu.status, '已连接')
  assert.equal(rows.find(r => r.kind === 'qq')!.status, '未配置', '未配置渠道一句话引导')
  const legacy = rows.find(r => r.stopped)!
  assert.equal(legacy.label, '公众号', '存量残留用中文展示名')
  assert.equal(legacy.status, '已停止支持')
  assert.equal(healthRows([]).length, 3, '零通道也 3 行')
})

test('credMissing reports missing required labels per kind', () => {
  assert.equal(credMissing('feishu', {}), 'App ID、App Secret')
  assert.equal(credMissing('feishu', { ...EMPTY_CRED_DRAFT, app_id: 'a', app_secret: 's' }), '')
  assert.equal(credMissing('wecom', { ...EMPTY_CRED_DRAFT, corpid: 'c', app_secret: 's' }), 'AgentId', 'wecom 三件缺一说清缺哪件')
  assert.equal(credMissing('wecom', { ...EMPTY_CRED_DRAFT, corpid: 'c', app_secret: 's', agentid: '1' }), '')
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
