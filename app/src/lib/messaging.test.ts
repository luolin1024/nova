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
