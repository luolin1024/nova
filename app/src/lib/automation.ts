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
  { value: 'agent_execute', label: 'Agent 执行', fields: [['目标', 'goal'], ['运行时（claude/codex/opencode/pi，空=claude）', 'runtime'], ['思考强度（nova-pi：off/low/mid/high）', 'thinking'], ['输出目录（可选，产物=<目录>/<日期>.md）', 'output_dir'], ['超时秒（可选，默认 600）', 'timeout_secs']] },
  { value: 'human_approval', label: '人工审批', fields: [['审批提示', 'prompt']] },
  { value: 'save_knowledge', label: '保存知识', fields: [['标题', 'title'], ['内容', 'content'], ['目录（可选）', 'folder']] },
  { value: 'create_task', label: '新建任务', fields: [['任务名', 'title'], ['项目 id（可选）', 'project_id']] },
  { value: 'update_task', label: '更新任务', fields: [['任务 id', 'task_id'], ['目标状态', 'status']] },
  { value: 'loop_each', label: '循环执行', fields: [['列表 items（JSON 数组）', 'items'], ['子步骤 steps（JSON，input_map 写 $item 引当前项）', 'steps']] },
  { value: 'parallel', label: '并行分支', fields: [['分支 branches（JSON 数组的数组）', 'branches']] },
  // T-111 统一引擎三类新节点（script 的代码 textarea 与域名白名单 chips 在 CreateForm 单独渲染）
  { value: 'skill_step', label: '技能步骤', fields: [['参数模板 JSON（可写 {{prev.output}} / {{输出名}}）', 'params']] },
  { value: 'mcp_tool', label: 'MCP 工具', fields: [['Server 名', 'server'], ['工具名', 'tool'], ['参数 JSON（可选）', 'arguments']] },
  { value: 'script', label: '脚本', fields: [] },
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
  /** 技能步骤的输出名（输出映射；后续步骤参数可写 {{名字}} 引用），空 = 无 */
  outputKey?: string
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
  /** 编辑已有 Webhook 工作流时原样带回的调用令牌（防换定义后令牌轮换） */
  webhookToken?: string
  nodes: NodeDraft[]
}

/** 域名白名单草稿（逗号/空白分隔字符串）→ 数组（script 节点 definition 形态） */
export function parseDomains(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,，]+/)
    .map(d => d.trim())
    .filter(Boolean)
}

/** 表单草稿 → definition_json（PRD §1）：节点序列按顺序连 next（线性链，非画布）。
 * 首节点由调用方固定为触发节点（类型与 trigger 一致） */
export function buildDefinition(draft: WorkflowDraft): WorkflowDefinition {
  const nodes: WorkflowNodeDef[] = draft.nodes.map((n, i) => ({
    id: n.id,
    type: n.type,
    params: n.type === 'script' ? { code: n.params.code ?? '', allowed_domains: parseDomains(n.params.allowed_domains) } : n.params,
    ...(n.outputKey ? { output_key: n.outputKey } : {}),
    retry: { max_attempts: Math.max(1, n.attempts) },
    next: i + 1 < draft.nodes.length ? draft.nodes[i + 1]!.id : '',
  }))
  const trigger: WorkflowTriggerDef = { type: draft.trigger }
  if (draft.trigger === 'event') trigger.event_type = draft.eventType.trim()
  if (draft.trigger === 'schedule') trigger.schedule = draft.schedule.trim()
  if (draft.trigger === 'file') trigger.pattern = draft.pattern.trim()
  if (draft.trigger === 'webhook' && draft.webhookToken) trigger.token = draft.webhookToken
  return { trigger, nodes }
}

/** 线性链判定（编辑入口只放线性工作流：分支/回环定义走 API 手工维护，表单不展示）。
 * 语义：首节点是触发节点；每个节点的 next 恰为下一个节点 id（末节点 next 为空）；无 next_false 分支 */
export function isLinear(definition: WorkflowDefinition | null): boolean {
  const nodes = definition?.nodes ?? []
  if (nodes.length === 0 || !nodes[0]!.type.endsWith('_trigger')) return false
  return nodes.every((n, i) => !n.next_false && n.next === (i + 1 < nodes.length ? nodes[i + 1]!.id : ''))
}

/** definition_json → 表单草稿（编辑向导起点；与 buildDefinition 对称） */
export function defToDraft(definition: WorkflowDefinition): WorkflowDraft {
  const t = definition.trigger
  return {
    trigger: t.type,
    eventType: t.event_type ?? '',
    schedule: t.schedule ?? '',
    pattern: t.pattern ?? '',
    webhookToken: t.token ?? '',
    nodes: definition.nodes.map(n => {
      const params: Record<string, string> = {}
      for (const [k, v] of Object.entries(n.params ?? {})) {
        params[k] = typeof v === 'string' ? v : JSON.stringify(v)
      }
      const draft: NodeDraft = { id: n.id, type: n.type, params, attempts: Math.max(1, n.retry?.max_attempts ?? 1) }
      if (n.output_key) draft.outputKey = n.output_key
      if (n.type === 'script' && Array.isArray(n.params?.allowed_domains)) {
        params.allowed_domains = (n.params.allowed_domains as string[]).join(', ')
      }
      return draft
    }),
  }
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
// ---------- T-130① 卡片式定时任务（卡片 = schedule 触发 + 单个 agent_execute 的双节点线性链） ----------

/** nova-pi 的运行时 id（内置 pi-sdk；卡片默认取 settings.agent_default_runtime，null → nova-pi） */
export const NOVA_PI_RUNTIME = 'pi-sdk'

/** 思考强度档位（值域与设置模型条目 thinking 同口径；仅 nova-pi 任务消费） */
export const THINKING_LEVELS: { value: 'off' | 'low' | 'mid' | 'high'; label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'low', label: '低' },
  { value: 'mid', label: '中' },
  { value: 'high', label: '高' },
]

export const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 任务卡草稿（卡片式新建/编辑的表单态） */
export interface TaskCardDraft {
  name: string
  /** 任务描述 = 给执行智能体的指令 */
  goal: string
  repeat: 'daily' | 'weekly' | 'interval'
  /** weekly 选中的星期（0=周日 … 6=周六） */
  weekdays: number[]
  /** interval 数值与单位 */
  intervalValue: number
  intervalUnit: 'm' | 'h' | 'd'
  /** 执行时间（daily/weekly 用）：'09:00' */
  time: string
  /** 完成时系统通知 */
  notify: boolean
  /** 执行智能体：nova-pi（pi-sdk）或已扫描启用的系统 agent id */
  runtime: string
  /** 思考强度（仅 nova-pi 任务显示/生效） */
  thinking: 'off' | 'low' | 'mid' | 'high'
}

/** 新建卡的默认草稿：默认智能体取设置（null → nova-pi），思考强度取活跃模型条目 */
export function newTaskDraft(defaultRuntime: string | null | undefined, defaultThinking: string): TaskCardDraft {
  return {
    name: '',
    goal: '',
    repeat: 'daily',
    weekdays: [1],
    intervalValue: 30,
    intervalUnit: 'm',
    time: '09:00',
    notify: true,
    runtime: defaultRuntime || NOVA_PI_RUNTIME,
    thinking: (THINKING_LEVELS.some(t => t.value === defaultThinking) ? defaultThinking : 'off') as TaskCardDraft['thinking'],
  }
}

/** 重复规则 + 执行时间 → 调度表达式（落引擎既有 interval / 五段 cron，不做 cron 语法输入） */
export function scheduleExprOf(draft: Pick<TaskCardDraft, 'repeat' | 'weekdays' | 'intervalValue' | 'intervalUnit' | 'time'>): string {
  const [h, m] = (draft.time || '09:00').split(':').map(s => Number(s) || 0)
  if (draft.repeat === 'daily') return `${m} ${h} * * *`
  if (draft.repeat === 'weekly') {
    // 7 归 0（周日），与 cron 解析的兼容口径对齐后再去重
    const dows = [...new Set(draft.weekdays.map(d => d % 7))].sort((a, b) => a - b).join(',') || '1'
    return `${m} ${h} * * ${dows}`
  }
  return `${Math.max(1, Math.floor(draft.intervalValue) || 1)}${draft.intervalUnit}`
}

/** 卡片可表达的调度表达式：每天/每周 cron（M H * * dow-list 或 *）或 m/h/d 间隔 */
const CARD_EXPR_RE = /^(?:\d{1,2} \d{1,2} \* \* (?:\*|[\d,]+)|\d+[mhd])$/

/** 任务卡草稿 → definition_json：schedule_trigger → agent_execute（goal/runtime/thinking/
 * output_dir/notify）。产物目录 = 自动化/<任务名>（任务名先替换目录敌对字符，防一层目录被写成
 * 多层；创建任务即授权 Nova 写这一个产物文件，合规则 9(3)） */
export function buildCardDefinition(draft: TaskCardDraft): WorkflowDefinition {
  const folder = draft.name.trim().replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || '任务'
  const params: Record<string, unknown> = {
    goal: draft.goal.trim(),
    runtime: draft.runtime,
    output_dir: `自动化/${folder}`,
    notify: draft.notify,
  }
  if (draft.runtime === NOVA_PI_RUNTIME) params.thinking = draft.thinking
  return {
    trigger: { type: 'schedule', schedule: scheduleExprOf(draft) },
    nodes: [
      { id: 's1', type: 'schedule_trigger', params: {}, retry: { max_attempts: 1 }, next: 'a1' },
      { id: 'a1', type: 'agent_execute', params, retry: { max_attempts: 1 }, next: '' },
    ],
  }
}

/** 卡片任务判定（默认视图只列这种形状，其余定义走「高级」入口）：schedule 触发 + 恰为
 * schedule_trigger → agent_execute 的双节点线性链 + 卡片可表达的调度表达式 */
export function isCardTask(definition: WorkflowDefinition | null | undefined): boolean {
  const nodes = definition?.nodes ?? []
  return (
    definition?.trigger?.type === 'schedule' &&
    CARD_EXPR_RE.test(definition.trigger.schedule ?? '') &&
    nodes.length === 2 &&
    nodes[0]!.type === 'schedule_trigger' &&
    nodes[1]!.type === 'agent_execute' &&
    nodes[0]!.next === nodes[1]!.id &&
    !nodes[0]!.next_false &&
    nodes[1]!.next === '' &&
    !nodes[1]!.next_false
  )
}

/** definition_json → 任务卡草稿（编辑卡起点；与 buildCardDefinition 对称，缺省值兜底） */
export function cardToDraft(
  name: string,
  definition: WorkflowDefinition,
  defaultRuntime: string | null | undefined,
  defaultThinking: string,
): TaskCardDraft {
  const draft = newTaskDraft(defaultRuntime, defaultThinking)
  draft.name = name
  const p = (definition.nodes[1]?.params ?? {}) as Record<string, unknown>
  if (typeof p.goal === 'string') draft.goal = p.goal
  if (typeof p.runtime === 'string' && p.runtime) draft.runtime = p.runtime
  draft.notify = p.notify !== false
  if (THINKING_LEVELS.some(t => t.value === p.thinking)) draft.thinking = p.thinking as TaskCardDraft['thinking']
  const schedule = definition.trigger.schedule ?? ''
  const interval = /^(\d+)([mhd])$/.exec(schedule)
  if (interval) {
    draft.repeat = 'interval'
    draft.intervalValue = Number(interval[1])
    draft.intervalUnit = interval[2] as TaskCardDraft['intervalUnit']
    return draft
  }
  const cron = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[\d,]+)$/.exec(schedule)
  if (cron) {
    draft.time = `${cron[2]!.padStart(2, '0')}:${cron[1]!.padStart(2, '0')}`
    if (cron[3] === '*') {
      draft.repeat = 'daily'
    } else {
      draft.repeat = 'weekly'
      draft.weekdays = [...new Set(cron[3]!.split(',').map(Number).filter(d => d >= 0 && d <= 7).map(d => d % 7))]
      if (draft.weekdays.length === 0) draft.weekdays = [1]
    }
  }
  return draft
}

/** 卡片一行的重复规则摘要（每天 09:00 / 每周一、三 09:00 / 每 30 分钟） */
export function repeatSummary(schedule: string | undefined): string {
  const s = schedule ?? ''
  const interval = /^(\d+)([mhd])$/.exec(s)
  if (interval) {
    const n = interval[1]
    return interval[2] === 'm' ? `每 ${n} 分钟` : interval[2] === 'h' ? `每 ${n} 小时` : `每 ${n} 天`
  }
  const cron = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[\d,]+)$/.exec(s)
  if (cron) {
    const time = `${cron[2]!.padStart(2, '0')}:${cron[1]!.padStart(2, '0')}`
    if (cron[3] === '*') return `每天 ${time}`
    const days = cron[3]!.split(',').map(d => WEEKDAY_LABELS[Number(d) % 7] ?? d).join('、')
    return `每${days} ${time}`
  }
  return `定时：${s}`
}
