// Automation MVP（PRD docs/prd/2026-12-07-Automation-MVP-PRD.md）的前端纯函数：
// 节点类型与状态的中文标签、表单式新建的线性定义组装（节点序列按顺序连 next，非画布）。
// 运行：node --test src/lib/automation.test.ts
import type { WorkflowDefinition, WorkflowNodeDef, WorkflowTriggerDef, WorkflowTriggerKind } from './backend'

/** 14 种节点（与 automation.rs NODE_TYPES 一一对应） */
export interface NodeTypeSpec {
  value: string
  label: string
  /** 表单里要展开的参数输入（label → 字段名）；trigger 与 human_approval 有默认参数 */
  fields: [string, string][]
}

export const NODE_TYPES: NodeTypeSpec[] = [
  { value: 'manual_trigger', label: '手动触发', fields: [] },
  { value: 'event_trigger', label: '事件触发', fields: [] },
  { value: 'schedule_trigger', label: '定时触发', fields: [] },
  { value: 'file_trigger', label: '文件触发', fields: [] },
  { value: 'webhook_trigger', label: 'Webhook 触发', fields: [] },
  { value: 'ai_analysis', label: 'AI 分析', fields: [['提示词', 'prompt']] },
  { value: 'knowledge_search', label: '知识检索', fields: [['查询词', 'query']] },
  { value: 'agent_execute', label: 'Agent 执行', fields: [['目标', 'goal'], ['项目 id（可选）', 'project_id'], ['任务 id（可选）', 'task_id']] },
  { value: 'human_approval', label: '人工审批', fields: [['审批提示', 'prompt']] },
  { value: 'save_knowledge', label: '保存知识', fields: [['标题', 'title'], ['内容', 'content'], ['目录（可选）', 'folder']] },
  { value: 'create_task', label: '新建任务', fields: [['任务名', 'title'], ['项目 id（可选）', 'project_id']] },
  { value: 'update_task', label: '更新任务', fields: [['任务 id', 'task_id'], ['目标状态', 'status']] },
  { value: 'loop_each', label: '循环执行', fields: [['列表 items（JSON 数组）', 'items'], ['子步骤 steps（JSON，input_map 写 $item 引当前项）', 'steps']] },
  { value: 'parallel', label: '并行分支', fields: [['分支 branches（JSON 数组的数组）', 'branches']] },
]

export const nodeLabel = (type: string): string => NODE_TYPES.find(t => t.value === type)?.label ?? type

export const nodeFields = (type: string): [string, string][] => NODE_TYPES.find(t => t.value === type)?.fields ?? []

export const RUN_STATE_LABELS: Record<string, string> = {
  created: '已创建',
  running: '运行中',
  waiting_approval: '待审批',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

export const NODE_STATE_LABELS: Record<string, string> = {
  pending: '等待',
  running: '执行中',
  succeeded: '成功',
  failed: '失败',
  skipped: '跳过',
  waiting: '待审批',
}

export interface NodeDraft {
  id: string
  type: string
  params: Record<string, string>
  /** 重试次数（1 = 不重试） */
  attempts: number
}

export interface WorkflowDraft {
  trigger: WorkflowTriggerKind
  eventType: string
  /** 定时触发：调度表达式（5m / 1h / cron），仅 schedule 用 */
  schedule: string
  /** 文件触发：路径模式（notes/*.md），仅 file 用 */
  pattern: string
  nodes: NodeDraft[]
}

/** 表单草稿 → definition_json（PRD §1）：节点序列按顺序连 next（线性链，非画布）。
 * 首节点由调用方固定为触发节点（类型与 trigger 一致） */
export function buildDefinition(draft: WorkflowDraft): WorkflowDefinition {
  const nodes: WorkflowNodeDef[] = draft.nodes.map((n, i) => ({
    id: n.id,
    type: n.type,
    params: n.params,
    retry: { max_attempts: Math.max(1, n.attempts) },
    next: i + 1 < draft.nodes.length ? draft.nodes[i + 1]!.id : '',
  }))
  const trigger: WorkflowTriggerDef = { type: draft.trigger }
  if (draft.trigger === 'event') trigger.event_type = draft.eventType.trim()
  if (draft.trigger === 'schedule') trigger.schedule = draft.schedule.trim()
  if (draft.trigger === 'file') trigger.pattern = draft.pattern.trim()
  return { trigger, nodes }
}

/** 触发方式中文标签（手动 / 事件 / 定时 / 文件 / Webhook） */
export const TRIGGER_LABELS: Record<string, string> = { manual: '手动', event: '事件', schedule: '定时', file: '文件', webhook: 'Webhook' }
/** 触发历史里已知事件类型的中文标签，未知原样显示 */
export const EVENT_TYPE_LABELS: Record<string, string> = {
  'schedule.due': '定时到期',
  'file.changed': '文件变更',
  'doc.saved': '文档保存',
  'research.completed': '研究完成',
  'run.state_changed': '运行状态变更',
  'task.created': '任务新建',
  'task.updated': '任务更新',
  'webhook.triggered': 'Webhook 事件',
}

/** 工作流列表一行的触发摘要 */
export function triggerText(trigger?: WorkflowTriggerDef | null): string {
  switch (trigger?.type) {
    case 'event':
      return `事件：${trigger.event_type ?? ''}`
    case 'webhook':
      return 'Webhook'
    case 'schedule':
      return `定时：${trigger.schedule ?? ''}`
    case 'file':
      return `文件：${trigger.pattern ?? ''}`
    default:
      return '手动'
  }
}

/** 节点序列的展示摘要（列表页一行的节点链） */
export function nodeChain(definition: { nodes?: { id: string; type: string }[] } | null): string {
  const nodes = definition?.nodes ?? []
  return nodes.map(n => nodeLabel(n.type)).join(' → ') || '（无节点）'
}

/** T-58 Webhook 调用 URL（桌面壳 loopback：仅绑 127.0.0.1 随机端口） */
export const webhookUrl = (port: number): string => `http://127.0.0.1:${port}/automation/webhook`

/** 可复制的最小调用命令（token 走请求头，不进 URL） */
export const webhookCurl = (url: string, token: string): string =>
  `curl -X POST ${url} -H 'x-nova-token: ${token}' -H 'Content-Type: application/json' -d '{"hello":"nova"}'`
