// Automation 纯函数契约测试：节点标签/参数字段、线性定义组装（next 顺序连链、重试次数下限）、
// 事件触发的 event_type、节点链摘要。
// 运行：node --test src/lib/automation.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NODE_TYPES, buildDefinition, nodeChain, nodeFields, nodeLabel, type WorkflowDraft } from './automation.ts'

test('9 种节点类型与 Rust NODE_TYPES 对齐，标签与参数字段齐全', () => {
  assert.deepEqual(
    NODE_TYPES.map(t => t.value),
    [
      'manual_trigger',
      'event_trigger',
      'ai_analysis',
      'knowledge_search',
      'agent_execute',
      'human_approval',
      'save_knowledge',
      'create_task',
      'update_task',
    ],
  )
  assert.equal(nodeLabel('ai_analysis'), 'AI 分析')
  assert.equal(nodeLabel('未知类型'), '未知类型')
  assert.deepEqual(nodeFields('ai_analysis'), [['提示词', 'prompt']])
  assert.equal(nodeFields('manual_trigger').length, 0, '触发节点无参数输入')
})

test('buildDefinition 按顺序连 next，尾节点无 next，重试次数下限 1', () => {
  const draft: WorkflowDraft = {
    trigger: 'manual',
    eventType: '',
    nodes: [
      { id: 'n1', type: 'manual_trigger', params: {}, attempts: 1 },
      { id: 'n2', type: 'ai_analysis', params: { prompt: '总结' }, attempts: 0 },
      { id: 'n3', type: 'create_task', params: { title: '任务' }, attempts: 3 },
    ],
  }
  const def = buildDefinition(draft)
  assert.deepEqual(def.trigger, { type: 'manual' })
  assert.equal(def.nodes.length, 3)
  assert.deepEqual(
    def.nodes.map(n => n.next),
    ['n2', 'n3', ''],
    'next 依次指向后一个节点，尾节点为空',
  )
  assert.equal((def.nodes[1]!.retry as { max_attempts: number }).max_attempts, 1, '重试次数下限 1')
  assert.equal((def.nodes[2]!.retry as { max_attempts: number }).max_attempts, 3)
})

test('事件触发带 event_type；节点链摘要可读', () => {
  const def = buildDefinition({ trigger: 'event', eventType: ' research.completed ', nodes: [{ id: 'a', type: 'event_trigger', params: {}, attempts: 1 }] })
  assert.deepEqual(def.trigger, { type: 'event', event_type: 'research.completed' }, 'event_type 去空白')
  assert.equal(nodeChain({ nodes: [{ id: 'a', type: 'manual_trigger' }, { id: 'b', type: 'create_task' }] }), '手动触发 → 新建任务')
  assert.equal(nodeChain(null), '（无节点）')
})
