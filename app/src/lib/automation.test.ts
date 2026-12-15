// Automation 纯函数契约测试：节点标签/参数字段、线性定义组装（next 顺序连链、重试次数下限）、
// 事件/定时/文件/Webhook 触发的触发器字段、触发方式与事件类型标签、节点链摘要、Webhook 调用命令。
// 运行：node --test src/lib/automation.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EVENT_TYPE_LABELS,
  NODE_TYPES,
  TRIGGER_LABELS,
  buildCardDefinition,
  buildDefinition,
  cardToDraft,
  defToDraft,
  isCardTask,
  isLinear,
  newTaskDraft,
  nodeChain,
  nodeFields,
  nodeLabel,
  parseDomains,
  repeatSummary,
  scheduleExprOf,
  triggerText,
  webhookCurl,
  webhookUrl,
  type WorkflowDefinition,
  type WorkflowDraft,
  type WorkflowTriggerKind,
} from './automation.ts'

test('17 种节点类型与 Rust NODE_TYPES 对齐，标签与参数字段齐全', () => {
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
      'skill_step',
      'mcp_tool',
      'script',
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

test('T-111 三类新节点：表单字段、脚本域名解析、线性编辑判定与草稿还原', () => {
  assert.deepEqual(nodeFields('skill_step'), [['参数模板 JSON（可写 {{prev.output}} / {{输出名}}）', 'params']])
  assert.deepEqual(nodeFields('mcp_tool'), [['Server 名', 'server'], ['工具名', 'tool'], ['参数 JSON（可选）', 'arguments']])
  assert.deepEqual(nodeFields('script'), [], 'script 的代码 textarea 与域名 chips 在表单单独渲染')
  assert.deepEqual(parseDomains(' a.com, b.cn  ，c.io\n d.dev '), ['a.com', 'b.cn', 'c.io', 'd.dev'], '逗号/空白/中文逗号都拆')
  assert.deepEqual(parseDomains(''), [])

  // script 节点：draft 的 allowed_domains 字符串 → definition 数组；skill_step 的输出名 → output_key
  const scriptDef = buildDefinition({
    trigger: 'manual',
    eventType: '',
    schedule: '',
    pattern: '',
    nodes: [
      { id: 'n1', type: 'manual_trigger', params: {}, attempts: 1 },
      { id: 'n2', type: 'script', params: { code: 'return 1', allowed_domains: 'a.com, b.cn' }, attempts: 1 },
    ],
  })
  assert.deepEqual(scriptDef.nodes[1]!.params, { code: 'return 1', allowed_domains: ['a.com', 'b.cn'] })

  const skillDef = buildDefinition({
    trigger: 'manual',
    eventType: '',
    schedule: '',
    pattern: '',
    nodes: [
      { id: 'n1', type: 'manual_trigger', params: {}, attempts: 1 },
      { id: 'n2', type: 'skill_step', params: { skill: 'digest' }, outputKey: 'out', attempts: 2 },
    ],
  })
  assert.equal(skillDef.nodes[1]!.output_key, 'out')
  assert.equal(skillDef.nodes[1]!.retry?.max_attempts, 2)

  // 线性判定：链式 next + 无 next_false 才可编辑；分支定义不进表单
  assert.equal(isLinear(skillDef), true)
  const base = { trigger: 'manual' as WorkflowTriggerKind, eventType: '', schedule: '', pattern: '' }
  assert.equal(isLinear(buildDefinition({ ...base, nodes: [{ id: 'n1', type: 'manual_trigger', params: {}, attempts: 1 }] })), true, '单触发节点也是线性')
  // 分支/驳回定义只可能来自 API 手工维护（表单 buildDefinition 出不了 next_false），表单不放行
  const branchDef: WorkflowDefinition = {
    trigger: { type: 'manual' },
    nodes: [
      { id: 'n1', type: 'manual_trigger', next: 'n2' },
      { id: 'n2', type: 'create_task', next: 'n3', next_false: 'n3' },
      { id: 'n3', type: 'create_task', next: '' },
    ],
  }
  assert.equal(isLinear(branchDef), false, '带驳回分支不进编辑表单')

  // defToDraft ↔ buildDefinition 对称（webhook token 保留防轮换）
  const withToken: WorkflowDefinition = { ...scriptDef, trigger: { type: 'webhook', token: 'wht-9' } }
  const draft = defToDraft(withToken)
  assert.equal(draft.webhookToken, 'wht-9')
  assert.deepEqual(draft.nodes[1]!.params.allowed_domains, 'a.com, b.cn', '数组还原成 chips 字符串')
  const rebuilt = buildDefinition(draft)
  assert.deepEqual(rebuilt.trigger, { type: 'webhook', token: 'wht-9' }, 'token 原样带回')
  assert.deepEqual(rebuilt.nodes[1]!.params, { code: 'return 1', allowed_domains: ['a.com', 'b.cn'] })
})

test('T-58 Webhook 调用面：URL 固定路径、token 走请求头不进 URL', () => {
  assert.equal(webhookUrl(53112), 'http://127.0.0.1:53112/automation/webhook')
  const cmd = webhookCurl(webhookUrl(53112), 'wht-1')
  assert.ok(cmd.includes("-X POST http://127.0.0.1:53112/automation/webhook"), cmd)
  assert.ok(cmd.includes("-H 'x-nova-token: wht-1'"), cmd)
  assert.ok(!cmd.includes('token='), 'token 不走查询串')
})
// ---------- T-130① 卡片式定时任务 ----------

test('scheduleExprOf：三预设落既有 interval / cron，不做 cron 语法输入', () => {
  assert.equal(scheduleExprOf({ repeat: 'daily', weekdays: [], intervalValue: 30, intervalUnit: 'm', time: '09:00' }), '0 9 * * *')
  assert.equal(scheduleExprOf({ repeat: 'daily', weekdays: [], intervalValue: 30, intervalUnit: 'm', time: '7:05' }), '5 7 * * *')
  assert.equal(scheduleExprOf({ repeat: 'weekly', weekdays: [1, 5], intervalValue: 30, intervalUnit: 'm', time: '09:00' }), '0 9 * * 1,5')
  assert.equal(scheduleExprOf({ repeat: 'weekly', weekdays: [7, 0], intervalValue: 30, intervalUnit: 'm', time: '09:00' }), '0 9 * * 0', '周日 7 归 0')
  assert.equal(scheduleExprOf({ repeat: 'weekly', weekdays: [], intervalValue: 30, intervalUnit: 'm', time: '09:00' }), '0 9 * * 1', '空选回落周一')
  assert.equal(scheduleExprOf({ repeat: 'interval', weekdays: [], intervalValue: 30, intervalUnit: 'm', time: '' }), '30m')
  assert.equal(scheduleExprOf({ repeat: 'interval', weekdays: [], intervalValue: 0, intervalUnit: 'h', time: '' }), '1h', '非法数值回落 1')
})

test('buildCardDefinition / cardToDraft 对称；产物目录授权与思考强度仅 nova-pi', () => {
  // null = 设置无默认运行时 → 卡片默认 nova-pi
  const draft = newTaskDraft(null, 'mid')
  draft.name = 'AI 市场资讯'
  draft.goal = '拉取今天的 AI 市场资讯，整理成一篇笔记'
  draft.repeat = 'daily'
  draft.time = '09:00'
  const def = buildCardDefinition(draft)
  assert.equal(def.trigger.type, 'schedule')
  assert.equal(def.trigger.schedule, '0 9 * * *')
  assert.deepEqual(
    def.nodes.map(n => [n.type, n.next]),
    [
      ['schedule_trigger', 'a1'],
      ['agent_execute', ''],
    ],
  )
  assert.equal(def.nodes[1]!.params.goal, draft.goal)
  assert.equal(def.nodes[1]!.params.runtime, 'pi-sdk', '设置无默认 → nova-pi')
  assert.equal(def.nodes[1]!.params.thinking, 'mid', '默认思考强度取活跃模型条目')
  assert.equal(def.nodes[1]!.params.output_dir, '自动化/AI 市场资讯')
  assert.equal(def.nodes[1]!.params.notify, true)

  // 外部 agent：不写 thinking（CLI 自管）
  const cli = buildCardDefinition({ ...draft, runtime: 'codex', thinking: 'high' })
  assert.equal('thinking' in cli.nodes[1]!.params, false)
  assert.equal(cli.nodes[1]!.params.runtime, 'codex')

  // 任务名敌对字符 → 产物目录单层
  const hostile = buildCardDefinition({ ...draft, name: 'a/b:*c' })
  assert.equal(hostile.nodes[1]!.params.output_dir, '自动化/a b c')

  // 编辑卡还原 ↔ 重建对称（notify=false 与周选保留）
  const back = cardToDraft('AI 市场资讯', def, null, 'off')
  assert.equal(back.runtime, 'pi-sdk')
  assert.equal(back.thinking, 'mid')
  assert.equal(back.repeat, 'daily')
  assert.equal(back.time, '09:00')
  assert.equal(back.notify, true)
  const weekly = buildCardDefinition({ ...draft, repeat: 'weekly', weekdays: [3, 6, 7], notify: false })
  const backWeekly = cardToDraft('AI 市场资讯', weekly, null, 'off')
  assert.deepEqual(backWeekly.weekdays, [0, 3, 6], '周日 7 归 0（canonical 升序）')
  assert.equal(backWeekly.notify, false)
})

test('isCardTask：卡片形状放行，编排/分支/异形调度走高级入口', () => {
  const card = buildCardDefinition(newTaskDraft(null, 'off'))
  assert.equal(isCardTask(card), true)
  assert.equal(isCardTask(null), false)
  // 分支/回环定义不进卡片
  const branch: WorkflowDefinition = {
    trigger: { type: 'schedule', schedule: '0 9 * * *' },
    nodes: [
      { id: 's1', type: 'schedule_trigger', params: {}, retry: { max_attempts: 1 }, next: 'a1', next_false: 'a2' },
      { id: 'a1', type: 'agent_execute', params: { goal: 'g' }, retry: { max_attempts: 1 }, next: '' },
      { id: 'a2', type: 'save_knowledge', params: {}, retry: { max_attempts: 1 }, next: '' },
    ],
  }
  assert.equal(isCardTask(branch), false)
  // 卡片形状但调度表达式超出三预设（*/5 步长 cron）→ 高级入口
  const exotic: WorkflowDefinition = {
    trigger: { type: 'schedule', schedule: '*/5 * * * *' },
    nodes: [
      { id: 's1', type: 'schedule_trigger', params: {}, retry: { max_attempts: 1 }, next: 'a1' },
      { id: 'a1', type: 'agent_execute', params: { goal: 'g' }, retry: { max_attempts: 1 }, next: '' },
    ],
  }
  assert.equal(isCardTask(exotic), false)
})

test('repeatSummary：卡片可读的重复规则摘要', () => {
  assert.equal(repeatSummary('0 9 * * *'), '每天 09:00')
  assert.equal(repeatSummary('30 7 * * 1,3,5'), '每周一、周三、周五 07:30')
  assert.equal(repeatSummary('0 9 * * 0'), '每周日 09:00')
  assert.equal(repeatSummary('30m'), '每 30 分钟')
  assert.equal(repeatSummary('2h'), '每 2 小时')
  assert.equal(repeatSummary('1d'), '每 1 天')
  assert.equal(repeatSummary('*/5 * * * *'), '定时：*/5 * * * *', '超出口径原样显示')
})
