// Automation 纯函数契约测试：节点标签/参数字段、线性定义组装（next 顺序连链、重试次数下限）、
// 事件/定时/文件/Webhook 触发的触发器字段、触发方式与事件类型标签、节点链摘要、Webhook 调用命令。
// 运行：node --test src/lib/automation.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EVENT_TYPE_LABELS,
  NODE_TYPES,
  TRIGGER_LABELS,
  buildDefinition,
  nodeChain,
  nodeFields,
  nodeLabel,
  triggerText,
  webhookCurl,
  webhookUrl,
  type WorkflowDraft,
} from './automation.ts'

test('14 种节点类型与 Rust NODE_TYPES 对齐，标签与参数字段齐全', () => {
  assert.deepEqual(
    NODE_TYPES.map(t => t.value),
    [
      'manual_trigger',
      'event_trigger',
      'schedule_trigger',
      'file_trigger',
      'webhook_trigger',
      'ai_analysis',
      'knowledge_search',
      'agent_execute',
      'human_approval',
      'save_knowledge',
      'create_task',
      'update_task',
      'loop_each',
      'parallel',
    ],
  )
  assert.equal(nodeLabel('ai_analysis'), 'AI 分析')
  assert.equal(nodeLabel('定时触发'), '定时触发')
  assert.equal(nodeLabel('未知类型'), '未知类型')
  assert.deepEqual(nodeFields('ai_analysis'), [['提示词', 'prompt']])
  assert.equal(nodeFields('schedule_trigger').length, 0, '触发节点无参数输入')
})

test('buildDefinition 按顺序连 next，尾节点无 next，重试次数下限 1', () => {
  const draft: WorkflowDraft = {
    trigger: 'manual',
    eventType: '',
    schedule: '',
    pattern: '',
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
  assert.equal(def.nodes[1]!.retry?.max_attempts, 1, '重试次数下限 1')
  assert.equal(def.nodes[2]!.retry?.max_attempts, 3)
})

test('事件触发带 event_type；节点链摘要可读', () => {
  const def = buildDefinition({ trigger: 'event', eventType: ' research.completed ', schedule: '', pattern: '', nodes: [{ id: 'a', type: 'event_trigger', params: {}, attempts: 1 }] })
  assert.deepEqual(def.trigger, { type: 'event', event_type: 'research.completed' }, 'event_type 去空白')
  assert.equal(nodeChain({ nodes: [{ id: 'a', type: 'manual_trigger' }, { id: 'b', type: 'create_task' }] }), '手动触发 → 新建任务')
  assert.equal(nodeChain(null), '（无节点）')
})

test('定时 / 文件触发各带自己的触发器参数；触发摘要与标签可读', () => {
  const scheduleDef = buildDefinition({ trigger: 'schedule', eventType: '', schedule: ' 5m ', pattern: '', nodes: [{ id: 'a', type: 'schedule_trigger', params: {}, attempts: 1 }] })
  assert.deepEqual(scheduleDef.trigger, { type: 'schedule', schedule: '5m' }, 'schedule 去空白')
  const fileDef = buildDefinition({ trigger: 'file', eventType: '', schedule: '', pattern: ' notes/*.md ', nodes: [{ id: 'a', type: 'file_trigger', params: {}, attempts: 1 }] })
  assert.deepEqual(fileDef.trigger, { type: 'file', pattern: 'notes/*.md' }, 'pattern 去空白')
  assert.equal(triggerText({ type: 'manual' }), '手动')
  assert.equal(triggerText({ type: 'event', event_type: 'doc.saved' }), '事件：doc.saved')
  assert.equal(triggerText({ type: 'schedule', schedule: '*/5 * * * *' }), '定时：*/5 * * * *')
  assert.equal(triggerText({ type: 'file', pattern: 'notes/*.md' }), '文件：notes/*.md')
  assert.equal(triggerText(null), '手动')
  assert.deepEqual(TRIGGER_LABELS, { manual: '手动', event: '事件', schedule: '定时', file: '文件', webhook: 'Webhook' })
  assert.equal(EVENT_TYPE_LABELS['schedule.due'], '定时到期')
  assert.equal(EVENT_TYPE_LABELS['file.changed'], '文件变更')
  assert.equal(EVENT_TYPE_LABELS['task.created'], '任务新建')
  assert.equal(EVENT_TYPE_LABELS['webhook.triggered'], 'Webhook 事件')
  assert.equal(triggerText({ type: 'webhook', token: 'wht-1' }), 'Webhook')
})

test('T-58 Webhook 调用面：URL 固定路径、token 走请求头不进 URL', () => {
  assert.equal(webhookUrl(53112), 'http://127.0.0.1:53112/automation/webhook')
  const cmd = webhookCurl(webhookUrl(53112), 'wht-1')
  assert.ok(cmd.includes("-X POST http://127.0.0.1:53112/automation/webhook"), cmd)
  assert.ok(cmd.includes("-H 'x-nova-token: wht-1'"), cmd)
  assert.ok(!cmd.includes('token='), 'token 不走查询串')
})
