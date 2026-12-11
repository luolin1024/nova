// Automation MVP（PRD docs/prd/2026-12-07-Automation-MVP-PRD.md）的前端纯函数：
// 节点类型与状态的中文标签、表单式新建的线性定义组装（节点序列按顺序连 next，非画布）。
// 运行：node --test src/lib/automation.test.ts
import type { WorkflowDefinition, WorkflowNodeDef, WorkflowTriggerDef } from './backend'

/** 9 种节点（与 automation.rs NODE_TYPES 一一对应） */
export interface NodeTypeSpec {
  value: string
  label: string
  /** 表单里要展开的参数输入（label → 字段名）；trigger 与 human_approval 有默认参数 */
  fields: [string, string][]
}

export const NODE_TYPES: NodeTypeSpec[] = [
  { value: 'manual_trigger', label: '手动触发', fields: [] },
  { value: 'event_trigger', label: '事件触发', fields: [] },
  { value: 'ai_analysis', label: 'AI 分析', fields: [['提示词', 'prompt']] },
  { value: 'knowledge_search', label: '知识检索', fields: [['查询词', 'query']] },
  { value: 'agent_execute', label: 'Agent 执行', fields: [['目标', 'goal'], ['项目 id（可选）', 'project_id'], ['任务 id（可选）', 'task_id']] },
  { value: 'human_approval', label: '人工审批', fields: [['审批提示', 'prompt']] },
  { value: 'save_knowledge', label: '保存知识', fields: [['标题', 'title'], ['内容', 'content'], ['目录（可选）', 'folder']] },
  { value: 'create_task', label: '新建任务', fields: [['任务名', 'title'], ['项目 id（可选）', 'project_id']] },
  { value: 'update_task', label: '更新任务', fields: [['任务 id', 'task_id'], ['目标状态', 'status']] },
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
  trigger: 'manual' | 'event'
  eventType: string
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
  return { trigger, nodes }
}

/** 节点序列的展示摘要（列表页一行的节点链） */
export function nodeChain(definition: { nodes?: { id: string; type: string }[] } | null): string {
  const nodes = definition?.nodes ?? []
  return nodes.map(n => nodeLabel(n.type)).join(' → ') || '（无节点）'
}
