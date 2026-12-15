import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  backend,
  onAutomationCatchup,
  onAutomationEvent,
  type AgentFound,
  type AiStatus,
  type AppSettings,
  type AutomationEventView,
  type NodeLogView,
  type WorkflowRunView,
  type WorkflowTriggerKind,
  type WorkflowView,
} from '../../lib/backend'
import {
  EVENT_TYPE_LABELS,
  NOVA_PI_RUNTIME,
  NODE_STATE_LABELS,
  NODE_TYPES,
  RUN_STATE_LABELS,
  THINKING_LEVELS,
  TRIGGER_LABELS,
  WEEKDAY_LABELS,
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
  triggerText,
  webhookCurl,
  type NodeDraft,
  type TaskCardDraft,
  type WorkflowDraft,
} from '../../lib/automation'
import { enabledSkills } from '../../lib/skills'
import { cls, toast } from '../../lib/store'

/** 自动化视图（T-130①，原「工作流」视图）：默认 = 卡片式定时任务（列表 + 新建/编辑卡 + 运行历史 +
 * 补跑提示卡）；步骤编排编辑器与全量工作流/执行/触发历史收进「高级」。定义校验 / 状态机 / 事件去重
 * 全在 Rust（automation.rs），这里只读表与提交。 */

interface Props {
  root: string
}

const timeText = (secs: number) => (secs > 0 ? new Date(secs * 1000).toLocaleString() : '')

const STATE_DOT: Record<string, string> = {
  created: 'bg-faint',
  running: 'bg-ok',
  waiting_approval: 'bg-warning',
  completed: 'bg-accent',
  succeeded: 'bg-accent',
  failed: 'bg-danger',
  cancelled: 'bg-line',
  interrupted: 'bg-warning',
}

/** 首节点专属的触发节点类型（新建表单按触发方式联动） */
const TRIGGER_NODE_TYPES: Record<string, true> = {
  manual_trigger: true,
  event_trigger: true,
  schedule_trigger: true,
  file_trigger: true,
  webhook_trigger: true,
}

function StateChip({ state, kind = 'run' }: { state: string; kind?: 'run' | 'node' }) {
  const labels = kind === 'node' ? NODE_STATE_LABELS : RUN_STATE_LABELS
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
      <span className={cls('h-1.5 w-1.5 rounded-full', STATE_DOT[state] ?? 'bg-faint')} />
      {labels[state] ?? state}
    </span>
  )
}

const newDraft = (): WorkflowDraft => ({
  trigger: 'manual',
  eventType: '',
  schedule: '',
  pattern: '',
  nodes: [
    { id: 'n1', type: 'manual_trigger', params: {}, attempts: 1 },
    { id: 'n2', type: 'ai_analysis', params: { prompt: '' }, attempts: 1 },
    { id: 'n3', type: 'create_task', params: { title: '' }, attempts: 1 },
  ],
})

const inputCls = 'rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent'

/** script 节点的域名白名单 chips：逐域添加/移除；空 = 默认全禁 */
function DomainChips({ value, onChange }: { value: string; onChange(v: string): void }) {
  const [draft, setDraft] = useState('')
  const domains = parseDomains(value)
  const add = () => {
    const host = draft.trim()
    if (!host || domains.includes(host)) return
    onChange([...domains, host].join(', '))
    setDraft('')
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="域名白名单">
      <span className="text-caption text-faint">域名白名单（默认全禁）：{domains.length === 0 && '空 = 脚本无法访问网络'}</span>
      {domains.map(d => (
        <span key={d} className="inline-flex items-center gap-1 rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-muted">
          {d}
          <button
            type="button"
            title={`移除 ${d}`}
            aria-label={`移除白名单域名-${d}`}
            onClick={() => onChange(domains.filter(x => x !== d).join(', '))}
            className="text-faint hover:text-danger"
          >
            ✕
          </button>
        </span>
      ))}
      <input
        value={draft}
        aria-label="添加白名单域名"
        placeholder="example.com 或 *.example.com"
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            add()
          }
        }}
        className="w-48 rounded-sm border border-line bg-paper px-1.5 py-0.5 text-caption text-ink outline-none focus:border-accent"
      />
      <button type="button" onClick={add} disabled={!draft.trim()} className="rounded-sm border border-line px-1.5 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink disabled:opacity-45">
        添加
      </button>
    </div>
  )
}

/** 执行智能体选项：nova-pi（恒可用）+ 已扫描且启用的系统 agent（omp 待接入禁选） */
function agentOptions(agents: AgentFound[], enabled: string[]): { id: string; name: string; disabled?: boolean }[] {
  const on = new Set(enabled)
  return [{ id: NOVA_PI_RUNTIME, name: 'nova-pi' }, ...agents.filter(a => on.has(a.id)).map(a => ({ id: a.id, name: a.name, disabled: a.id === 'omp' }))]
}

/** 执行智能体的展示名（卡片徽标与下拉共用；未知 id 原样显示） */
function agentName(id: string, agents: AgentFound[]): string {
  return id === NOVA_PI_RUNTIME ? 'nova-pi' : (agents.find(a => a.id === id)?.name ?? id)
}

/** 任务卡表单（T-130①）：描述 / 重复规则（每天 / 每周 / 自定义间隔）/ 执行时间 / 通知开关 /
 * 执行智能体 / 思考强度（仅 nova-pi）。initial 传入 = 编辑既有卡片任务（保存走 workflowPatch），
 * 缺省 = 新建（workflowCreate）。落库形状 = schedule_trigger → agent_execute 双节点线性链 */
function TaskCardForm({
  root,
  agents,
  enabled,
  defaultRuntime,
  defaultThinking,
  initial,
  onDone,
}: {
  root: string
  agents: AgentFound[]
  enabled: string[]
  defaultRuntime: string | null | undefined
  defaultThinking: string
  initial?: WorkflowView
  onDone(): void
}) {
  const [draft, setDraft] = useState<TaskCardDraft>(() =>
    initial?.definition && isCardTask(initial.definition)
      ? cardToDraft(initial.name, initial.definition, defaultRuntime, defaultThinking)
      : newTaskDraft(defaultRuntime, defaultThinking),
  )
  const patch = (p: Partial<TaskCardDraft>) => setDraft(d => ({ ...d, ...p }))
  const save = () => {
    if (!draft.name.trim()) {
      toast('任务名不能为空')
      return
    }
    if (!draft.goal.trim()) {
      toast('任务描述不能为空：写下要智能体做什么')
      return
    }
    if (draft.repeat === 'weekly' && draft.weekdays.length === 0) {
      toast('每周重复至少选一个星期')
      return
    }
    const definition = buildCardDefinition(draft)
    const fail = (e: unknown) => toast(e instanceof Error ? e.message : String(e))
    const p = initial
      ? backend.workflowPatch(root, initial.id, { name: draft.name.trim(), definition })
      : backend.workflowCreate(root, draft.name.trim(), definition)
    void p.then(onDone).catch(fail)
  }
  const isPi = draft.runtime === NOVA_PI_RUNTIME
  return (
    <div className="mb-4 rounded-md border border-line bg-panel p-3" aria-label={initial ? '编辑任务' : '新建任务'}>
      <div className="mb-2 flex gap-2">
        <h3 className="self-center text-label font-semibold text-faint">{initial ? '编辑任务' : '新建任务'}</h3>
        <button type="button" onClick={onDone} className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
          取消
        </button>
      </div>
      <div className="mb-2 flex gap-2">
        <input
          value={draft.name}
          aria-label="任务名"
          placeholder="任务名…"
          onChange={e => patch({ name: e.target.value })}
          className={cls('min-w-0 flex-1', inputCls)}
        />
        <select value={draft.runtime} aria-label="执行智能体" onChange={e => patch({ runtime: e.target.value })} className={inputCls}>
          {agentOptions(agents, enabled).map(a => (
            <option key={a.id} value={a.id} disabled={a.disabled}>
              {a.name}
              {a.id === NOVA_PI_RUNTIME ? '（本地模型 / BYOK）' : ''}
            </option>
          ))}
        </select>
      </div>
      <textarea
        rows={2}
        value={draft.goal}
        aria-label="任务描述"
        placeholder="任务描述：给智能体的指令，如「拉取今天的 AI 市场资讯，整理成一篇笔记」"
        onChange={e => patch({ goal: e.target.value })}
        className={cls('mb-2 w-full', inputCls)}
      />
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <label className="flex items-center gap-1 text-small text-muted">
          重复
          <select value={draft.repeat} aria-label="重复规则" onChange={e => patch({ repeat: e.target.value as TaskCardDraft['repeat'] })} className={inputCls}>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="interval">自定义间隔</option>
          </select>
        </label>
        {draft.repeat === 'weekly' && (
          <span className="flex items-center gap-1" aria-label="选择星期">
            {WEEKDAY_LABELS.map((label, d) => (
              <button
                key={d}
                type="button"
                aria-pressed={draft.weekdays.includes(d)}
                onClick={() => patch({ weekdays: draft.weekdays.includes(d) ? draft.weekdays.filter(x => x !== d) : [...draft.weekdays, d] })}
                className={cls(
                  'rounded-sm border px-1.5 py-0.5 text-caption',
                  draft.weekdays.includes(d) ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line text-muted hover:border-accent hover:text-accent-ink',
                )}
              >
                {label}
              </button>
            ))}
          </span>
        )}
        {draft.repeat === 'interval' && (
          <label className="flex items-center gap-1 text-small text-muted">
            每
            <input
              type="number"
              min={1}
              value={draft.intervalValue}
              aria-label="间隔数值"
              onChange={e => patch({ intervalValue: Math.max(1, Number(e.target.value) || 1) })}
              className="w-14 rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent"
            />
            <select value={draft.intervalUnit} aria-label="间隔单位" onChange={e => patch({ intervalUnit: e.target.value as TaskCardDraft['intervalUnit'] })} className={inputCls}>
              <option value="m">分钟</option>
              <option value="h">小时</option>
              <option value="d">天</option>
            </select>
          </label>
        )}
        {draft.repeat !== 'interval' && (
          <label className="flex items-center gap-1 text-small text-muted">
            执行时间
            <input type="time" value={draft.time} aria-label="执行时间" onChange={e => patch({ time: e.target.value })} className={inputCls} />
          </label>
        )}
        {isPi && (
          <label className="flex items-center gap-1 text-small text-muted">
            思考强度
            <select value={draft.thinking} aria-label="思考强度" onChange={e => patch({ thinking: e.target.value as TaskCardDraft['thinking'] })} className={inputCls}>
              {THINKING_LEVELS.map(t => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="flex items-center gap-1.5 text-small text-muted">
          <input type="checkbox" checked={draft.notify} aria-label="完成时系统通知" onChange={e => patch({ notify: e.target.checked })} />
          完成时系统通知
        </label>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={save} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft">
          {initial ? '保存任务' : '创建任务'}
        </button>
        <span className="text-caption text-faint">
          到期由智能体执行，产物写成 自动化/{draft.name.trim() || '<任务名>'}/&lt;日期&gt;.md
        </span>
      </div>
    </div>
  )
}

/** 表单式新建/编辑（折叠面板）：触发方式 + 节点序列（首节点固定为触发节点）。
 * initial 传入 = 编辑既有线性工作流（保存走 workflowPatch），缺省 = 新建 */
function CreateForm({ root, initial, onDone }: { root: string; initial?: WorkflowView; onDone(): void }) {
  const [draft, setDraft] = useState<WorkflowDraft>(() => (initial?.definition ? defToDraft(initial.definition) : newDraft()))
  const [name, setName] = useState(initial?.name ?? '')
  const [skills, setSkills] = useState<{ id: string; name: string }[]>([])
  const patchNode = (i: number, patch: Partial<NodeDraft>) =>
    setDraft(d => ({ ...d, nodes: d.nodes.map((n, j) => (j === i ? { ...n, ...patch, params: patch.params ?? n.params } : n)) }))
  const move = (i: number, dir: -1 | 1) =>
    setDraft(d => {
      const nodes = [...d.nodes]
      const j = i + dir
      if (j < 1 || j >= nodes.length) return d
      ;[nodes[i], nodes[j]] = [nodes[j]!, nodes[i]!]
      return { ...d, nodes }
    })
  // 技能步骤需要技能清单做下拉（只列已启用的提示词型技能）
  useEffect(() => {
    if (!draft.nodes.some(n => n.type === 'skill_step')) return
    void backend
      .skillsList(root)
      .then(l => setSkills(enabledSkills(l).filter(s => s.entry_type === 'prompt' && !s.shadowed).map(s => ({ id: s.id, name: s.name }))))
      .catch(() => {})
  }, [root, draft.nodes.some(n => n.type === 'skill_step')])
  const save = () => {
    if (!name.trim()) {
      toast('工作流名称不能为空')
      return
    }
    const definition = buildDefinition(draft)
    const done = (e: unknown) => {
      toast(e instanceof Error ? e.message : String(e))
    }
    if (initial) {
      backend
        .workflowPatch(root, initial.id, { name: name.trim(), definition })
        .then(onDone)
        .catch(done)
    } else {
      backend
        .workflowCreate(root, name.trim(), definition)
        .then(() => {
          setName('')
          setDraft(newDraft())
          onDone()
        })
        .catch(done)
    }
  }
  return (
    <div className="mb-4 rounded-md border border-line bg-panel p-3" aria-label={initial ? '编辑工作流' : '新建工作流'}>
      <div className="mb-2 flex gap-2">
        <h3 className="self-center text-label font-semibold text-faint">{initial ? '编辑工作流' : '新建工作流'}</h3>
        <button type="button" onClick={onDone} className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
          取消
        </button>
      </div>
      <div className="mb-2 flex gap-2">
        <input
          value={name}
          aria-label="工作流名称"
          placeholder="工作流名称…"
          onChange={e => setName(e.target.value)}
          className={cls('min-w-0 flex-1', inputCls)}
        />
        <select
          value={draft.trigger}
          aria-label="触发方式"
          onChange={e => {
            const trigger = e.target.value as WorkflowTriggerKind
            setDraft(d => ({
              ...d,
              trigger,
              eventType: trigger === 'event' && !d.eventType ? 'research.completed' : d.eventType,
              nodes: d.nodes.map((n, i) => (i === 0 ? { ...n, type: `${trigger}_trigger` } : n)),
            }))
          }}
          className={inputCls}
        >
          <option value="manual">手动触发</option>
          <option value="event">事件触发</option>
          <option value="schedule">定时触发</option>
          <option value="file">文件触发</option>
          <option value="webhook">Webhook 触发</option>
        </select>
        {draft.trigger === 'event' && (
          <input
            value={draft.eventType}
            aria-label="事件类型"
            placeholder="事件类型，如 research.completed"
            onChange={e => setDraft(d => ({ ...d, eventType: e.target.value }))}
            className={cls('min-w-0 flex-1', inputCls)}
          />
        )}
        {draft.trigger === 'schedule' && (
          <input
            value={draft.schedule}
            aria-label="调度表达式"
            placeholder="调度表达式：5m、1h 或 */5 * * * *"
            onChange={e => setDraft(d => ({ ...d, schedule: e.target.value }))}
            className={cls('min-w-0 flex-1', inputCls)}
          />
        )}
        {draft.trigger === 'file' && (
          <input
            value={draft.pattern}
            aria-label="路径模式"
            placeholder="路径模式：notes/*.md 或 **/*.md"
            onChange={e => setDraft(d => ({ ...d, pattern: e.target.value }))}
            className={cls('min-w-0 flex-1', inputCls)}
          />
        )}
      </div>
      <ul className="flex flex-col gap-1.5" aria-label="节点序列">
        {draft.nodes.map((n, i) => {
          const isSkill = n.type === 'skill_step'
          return (
            <li key={n.id} className="flex flex-wrap items-center gap-1.5 rounded-sm border border-line-soft bg-paper px-2 py-1.5">
              <span className="text-caption text-faint">{i + 1}</span>
              <select
                value={n.type}
                aria-label={`节点类型-${i}`}
                disabled={i === 0}
                onChange={e => patchNode(i, { type: e.target.value, params: {}, outputKey: undefined })}
                className={cls('rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent disabled:opacity-60')}
              >
                {NODE_TYPES.filter(t => i === 0 === (t.value in TRIGGER_NODE_TYPES)).map(t => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
              {isSkill && (
                <select
                  value={n.params.skill ?? ''}
                  aria-label={`节点技能-${i}`}
                  onChange={e => patchNode(i, { params: { ...n.params, skill: e.target.value } })}
                  className={cls('min-w-32 flex-1', inputCls)}
                >
                  <option value="">{skills.length === 0 ? '加载技能中…' : '选择技能…'}</option>
                  {skills.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                  {n.params.skill && !skills.some(s => s.id === n.params.skill) && <option value={n.params.skill}>{n.params.skill}（未启用？）</option>}
                </select>
              )}
              {n.type !== 'script' &&
                nodeFields(n.type).map(([label, field]) => (
                  <label key={field} className="min-w-24 flex-1">
                    {isSkill && field === 'params' ? (
                      <textarea
                        rows={2}
                        value={String(n.params[field] ?? '')}
                        aria-label={`节点参数-${i}-${field}`}
                        placeholder={label}
                        onChange={e => patchNode(i, { params: { ...n.params, [field]: e.target.value } })}
                        className={cls('w-full', inputCls)}
                      />
                    ) : (
                      <input
                        value={String(n.params[field] ?? '')}
                        aria-label={`节点参数-${i}-${field}`}
                        placeholder={label}
                        onChange={e => patchNode(i, { params: { ...n.params, [field]: e.target.value } })}
                        className={cls('w-full', inputCls)}
                      />
                    )}
                  </label>
                ))}
              {n.type === 'script' && (
                <div className="w-full">
                  <textarea
                    rows={6}
                    value={String(n.params.code ?? '')}
                    aria-label={`脚本代码-${i}`}
                    placeholder={'async 脚本体：可用 fetch(url)（仅白名单域名）与 readArticle(url)（抓网页正文转 Markdown），return 输出对象'}
                    onChange={e => patchNode(i, { params: { ...n.params, code: e.target.value } })}
                    className={cls('w-full font-mono', inputCls)}
                  />
                  <DomainChips value={n.params.allowed_domains ?? ''} onChange={v => patchNode(i, { params: { ...n.params, allowed_domains: v } })} />
                </div>
              )}
              {isSkill && (
                <label className="w-full text-caption text-faint">
                  输出名（可选；后续步骤参数里写 {'{{名字}}'} 就能引用本步产出）
                  <input className={cls('w-full', inputCls)} placeholder="如：digest" value={n.outputKey ?? ''} onChange={e => patchNode(i, { outputKey: e.target.value })} />
                </label>
              )}
              <label className="text-caption text-faint">
                重试
                <input
                  type="number"
                  min={1}
                  value={n.attempts}
                  aria-label={`节点重试-${i}`}
                  onChange={e => patchNode(i, { attempts: Math.max(1, Number(e.target.value) || 1) })}
                  className="ml-1 w-12 rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent"
                />
              </label>
              {i > 0 && (
                <span className="flex gap-1">
                  <button type="button" title="上移" aria-label={`节点上移-${i}`} onClick={() => move(i, -1)} className="text-caption text-muted hover:text-accent-ink">
                    ↑
                  </button>
                  <button type="button" title="下移" aria-label={`节点下移-${i}`} onClick={() => move(i, 1)} className="text-caption text-muted hover:text-accent-ink">
                    ↓
                  </button>
                  <button
                    type="button"
                    title="删除节点"
                    aria-label={`节点删除-${i}`}
                    onClick={() => setDraft(d => (d.nodes.length > 2 ? { ...d, nodes: d.nodes.filter((_, j) => j !== i) } : d))}
                    className="text-caption text-muted hover:text-danger"
                  >
                    ✕
                  </button>
                </span>
              )}
            </li>
          )
        })}
      </ul>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={() =>
            setDraft(d => ({
              ...d,
              nodes: [...d.nodes, { id: `n${d.nodes.length + 1}-${Date.now() % 10000}`, type: 'create_task', params: { title: '' }, attempts: 1 }],
            }))
          }
          className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink"
        >
          添加节点
        </button>
        <button type="button" onClick={save} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft">
          保存工作流
        </button>
        <span className="self-center text-caption text-faint">{nodeChain(buildDefinition(draft))}</span>
      </div>
    </div>
  )
}

export function AutomationView({ root }: Props) {
  const [workflows, setWorkflows] = useState<WorkflowView[] | null>(null)
  const [runs, setRuns] = useState<WorkflowRunView[] | null>(null)
  const [events, setEvents] = useState<AutomationEventView[] | null>(null)
  // T-130① 卡片任务：新建/编辑卡 + 卡片运行历史展开 + 补跑提示卡
  const [taskCreating, setTaskCreating] = useState(false)
  const [cardEditing, setCardEditing] = useState<WorkflowView | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [openCardRuns, setOpenCardRuns] = useState<string | null>(null)
  const [catchups, setCatchups] = useState<{ root: string; workflow_id: string; name: string }[]>([])
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [ai, setAi] = useState<AiStatus | null>(null)
  const [creating, setCreating] = useState(false)
  // T-111：编辑既有工作流（线性定义才开放表单；分支/回环定义走 API 维护）
  const [editing, setEditing] = useState<WorkflowView | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [openRun, setOpenRun] = useState<string | null>(null)
  const [logs, setLogs] = useState<NodeLogView[]>([])
  const [tick, setTick] = useState(0)
  // 病类 C（docs/error-handling.md）：列表拉取失败不再静默空白——逐项容错 + 失败标错可重试（FileTree 口径）
  const [listError, setListError] = useState<string[]>([])
  // T-58 Webhook 调用面：桌面壳 loopback 端口（Tauri 壳 / 未就绪时 reject → 隐藏复制入口）
  const [hookUrl, setHookUrl] = useState('')
  useEffect(() => {
    let alive = true
    void backend
      .automationWebhookInfo()
      .then(i => {
        if (alive) setHookUrl(i.url)
      })
      .catch(() => {})
    // 任务卡的默认值（执行智能体 = 设置默认运行时；思考强度 = 活跃模型条目 thinking）
    void backend.getSettings().then(s => alive && setSettings(s)).catch(() => {})
    void backend.aiStatus().then(a => alive && setAi(a)).catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const cardTasks = useMemo(() => (workflows ?? []).filter(w => isCardTask(w.definition)), [workflows])
  // 高级列表只列编排工作流：卡片任务只在上面卡片列表表示，不再同名双现（UIUX P2-2）
  const advancedWorkflows = useMemo(() => (workflows ?? []).filter(w => !isCardTask(w.definition)), [workflows])
  const agentRows = settings?.agents_found ?? []
  const defaultThinking = ai?.profiles.find(p => p.id === ai?.active_profile_id)?.thinking ?? 'off'

  const refresh = useCallback(() => setTick(t => t + 1), [])
  useEffect(() => {
    let alive = true
    // 补跑待决恢复（视图重挂载不丢提示卡；与事件推送合并去重）
    void backend
      .automationCatchupPending(root)
      .then(list =>
        setCatchups(cur => {
          const ids = new Set(cur.map(x => x.workflow_id))
          return [...cur, ...list.filter(x => !ids.has(x.workflow_id)).map(x => ({ root, workflow_id: x.workflow_id, name: x.name }))]
        }),
      )
      .catch(() => {})
    void Promise.allSettled([backend.workflowList(root), backend.workflowRuns(root), backend.automationEvents(root)]).then(([w, r, e]) => {
      if (!alive) return
      const errs: string[] = []
      const settle = <T,>(res: PromiseSettledResult<T[]>, set: (v: T[]) => void, label: string) => {
        if (res.status === 'fulfilled') set(res.value)
        else {
          set([]) // 失败项收缩：空态 + 上方错误横幅，绝不静默空白
          errs.push(`${label}读取失败：${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
        }
      }
      settle(w, setWorkflows, '工作流列表')
      settle(r, setRuns, '执行历史')
      settle(e, setEvents, '事件日志')
      setListError(errs)
    })
    return () => {
      alive = false
    }
  }, [root, tick])

  // 启动清扫（沿 research 先例）+ 事件推送刷新（事件触发的工作流在后台跑，靠 automation-event 感知）
  useEffect(() => {
    void backend
      .workflowSweep(root)
      .then(refresh)
      .catch(() => {})
    let alive = true
    let unlisten: (() => void) | null = null
    let unlistenCatchup: (() => void) | null = null
    void onAutomationEvent(p => {
      if (alive && (p.root === root || !p.root)) refresh()
    }).then(fn => {
      if (!alive) fn()
      else unlisten = fn
    })
    // 补跑提示卡（T-130①）：启动扫描发现应用关闭期间错过的到期；同一任务只保留一张卡
    void onAutomationCatchup(p => {
      if (alive && (p.root === root || !p.root)) setCatchups(cur => (cur.some(x => x.workflow_id === p.workflow_id) ? cur : [...cur, p]))
    }).then(fn => {
      if (!alive) fn()
      else unlistenCatchup = fn
    })
    return () => {
      alive = false
      unlisten?.()
      unlistenCatchup?.()
    }
  }, [root, refresh])

  const openLogs = (runId: string) => {
    setOpenRun(cur => (cur === runId ? null : runId))
    backend
      .workflowNodeLogs(root, runId)
      .then(setLogs)
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }

  const act = (p: Promise<unknown>) => p.catch(e => toast(e instanceof Error ? e.message : String(e))).finally(refresh)

  const pending = (runs ?? []).filter(r => r.state === 'waiting_approval')

  const removeWorkflow = (w: WorkflowView) => {
    if (confirmRemove !== w.id) {
      setConfirmRemove(w.id)
      return
    }
    setConfirmRemove(null)
    act(backend.workflowDelete(root, w.id))
  }

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="自动化视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">自动化</h2>
        {workflows && <span className="text-small text-faint">{cardTasks.length} 个任务</span>}
        <button
          type="button"
          onClick={() => {
            setCardEditing(null)
            setTaskCreating(v => !v)
          }}
          className="ml-auto rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          新建任务
        </button>
        <button
          type="button"
          aria-expanded={advanced}
          onClick={() => setAdvanced(v => !v)}
          className="rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          {advanced ? '收起高级' : '高级'}
        </button>
      </div>

      {listError.length > 0 && (
        <div className="mb-4 rounded-sm border border-warning/40 bg-panel px-3 py-2" aria-label="列表读取失败">
          {listError.map(msg => (
            <p key={msg} className="text-small text-warning">{msg}</p>
          ))}
          <button type="button" onClick={refresh} className="mt-1 rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink">
            重试
          </button>
        </div>
      )}

      {catchups.length > 0 && (
        <section className="mb-5" aria-label="补跑提示">
          <h3 className="mb-2 text-small font-medium text-muted">错过的到期</h3>
          <ul className="flex flex-col gap-1.5">
            {catchups.map(c => (
              <li key={c.workflow_id} className="flex flex-wrap items-center gap-2 rounded-sm border border-warning/40 bg-panel px-3 py-2">
                <span className="min-w-0 flex-1 text-small text-ink">「{c.name}」在应用关闭期间到期——补跑一次，或跳过等下次。</span>
                <button
                  type="button"
                  onClick={() =>
                    act(
                      backend
                        .automationCatchupRun(root, c.workflow_id)
                        .then(() => setCatchups(cur => cur.filter(x => x.workflow_id !== c.workflow_id))),
                    )
                  }
                  className="rounded-sm border border-accent px-2.5 py-0.5 text-small font-medium text-accent-ink hover:bg-accent-soft"
                >
                  补跑一次
                </button>
                <button
                  type="button"
                  onClick={() =>
                    act(
                      backend
                        .automationCatchupSkip(root, c.workflow_id)
                        .then(() => setCatchups(cur => cur.filter(x => x.workflow_id !== c.workflow_id))),
                    )
                  }
                  className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-danger hover:text-danger"
                >
                  跳过
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {taskCreating && (
        <TaskCardForm
          root={root}
          agents={agentRows}
          enabled={settings?.agents_enabled ?? []}
          defaultRuntime={settings?.agent_default_runtime}
          defaultThinking={defaultThinking}
          onDone={() => {
            setTaskCreating(false)
            refresh()
          }}
        />
      )}
      {cardEditing && (
        <TaskCardForm
          root={root}
          agents={agentRows}
          enabled={settings?.agents_enabled ?? []}
          defaultRuntime={settings?.agent_default_runtime}
          defaultThinking={defaultThinking}
          initial={cardEditing}
          onDone={() => {
            setCardEditing(null)
            refresh()
          }}
        />
      )}

      <section className="mb-5" aria-label="自动化任务">
        <h3 className="mb-2 text-small font-medium text-muted">任务</h3>
        {!root ? null : workflows === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : cardTasks.length === 0 ? (
          <p className="text-small text-faint">
            还没有自动化任务。点「新建任务」，写下要做什么、多久跑一次，智能体会把成果写成 自动化/&lt;任务名&gt;/&lt;日期&gt;.md。
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {cardTasks.map(w => {
              const params = w.definition?.nodes?.[1]?.params ?? {}
              const goal = typeof params.goal === 'string' ? params.goal : ''
              const runtime = typeof params.runtime === 'string' && params.runtime ? params.runtime : 'claude'
              const cardRunList = (runs ?? []).filter(r => r.workflow_id === w.id)
              return (
                <li key={w.id} className="rounded-sm border border-line bg-panel px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cls('h-1.5 w-1.5 rounded-full', w.enabled ? 'bg-ok' : 'bg-line')} title={w.enabled ? '启用中' : '已停用'} />
                    <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{w.name}</span>
                    <span className="text-caption text-faint">{repeatSummary(w.definition?.trigger?.schedule)}</span>
                    <span className="rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-muted">{agentName(runtime, agentRows)}</span>
                    <button
                      type="button"
                      onClick={() => act(backend.workflowPatch(root, w.id, { enabled: !w.enabled }))}
                      className={cls('rounded-sm border px-2.5 py-0.5 text-small', w.enabled ? 'border-line text-muted hover:border-danger hover:text-danger' : 'border-accent text-accent-ink hover:bg-accent-soft')}
                    >
                      {w.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTaskCreating(false)
                        setCardEditing(w)
                      }}
                      className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => removeWorkflow(w)}
                      className={cls('rounded-sm border px-2.5 py-0.5 text-small', confirmRemove === w.id ? 'border-danger font-medium text-danger' : 'border-line text-muted hover:border-danger hover:text-danger')}
                    >
                      {confirmRemove === w.id ? '再点一次确认删除' : '删除'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOpenCardRuns(cur => (cur === w.id ? null : w.id))}
                      className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
                    >
                      运行历史
                    </button>
                  </div>
                  {goal && (
                    <p className="mt-1 text-caption text-faint" title={goal}>
                      {goal}
                    </p>
                  )}
                  {openCardRuns === w.id && (
                    <ul className="mt-2 flex flex-col gap-1 border-t border-line-soft pt-2" aria-label="任务运行历史">
                      {cardRunList.length === 0 ? (
                        <li className="text-caption text-faint">还没有运行记录。到期自动跑，或等下一次调度。</li>
                      ) : (
                        cardRunList.slice(0, 20).map(r => (
                          <li key={r.id} className="flex flex-wrap items-center gap-2 text-caption">
                            <StateChip state={r.state} />
                            <span className="text-faint">{timeText(r.updated_at)}</span>
                            {r.error && (
                              <span className="min-w-0 flex-1 truncate text-danger" title={r.error}>
                                {r.error}
                              </span>
                            )}
                          </li>
                        ))
                      )}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {advanced && (
        <>
          {creating && (
            <CreateForm
              root={root}
              onDone={() => {
                setCreating(false)
                refresh()
              }}
            />
          )}
          {editing && (
            <CreateForm
              root={root}
              initial={editing}
              onDone={() => {
                setEditing(null)
                refresh()
              }}
            />
          )}

      {pending.length > 0 && (
        <section className="mb-5" aria-label="待审批">
          <h3 className="mb-2 text-small font-medium text-muted">待审批（{pending.length}）</h3>
          <ul className="flex flex-col gap-1.5">
            {pending.map(r => (
              <li key={r.id} className="flex items-center gap-2 rounded-sm border border-warning/40 bg-panel px-3 py-2">
                <StateChip state={r.state} />
                <span className="min-w-0 flex-1 truncate text-small text-ink">{r.workflow_name}</span>
                <span className="text-caption text-faint">{timeText(r.updated_at)}</span>
                <button
                  type="button"
                  onClick={() => act(backend.workflowRunApprove(root, r.id, true))}
                  className="rounded-sm border border-accent px-2.5 py-0.5 text-small font-medium text-accent-ink hover:bg-accent-soft"
                >
                  批准
                </button>
                <button
                  type="button"
                  onClick={() => act(backend.workflowRunApprove(root, r.id, false))}
                  className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-danger hover:text-danger"
                >
                  驳回
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

          <section className="mb-5" aria-label="高级工作流">
        <div className="mb-2 flex items-baseline gap-3">
          <h3 className="text-small font-medium text-muted">高级 · 工作流编排</h3>
          <button
            type="button"
            onClick={() => {
              setCardEditing(null)
              setCreating(v => !v)
            }}
            className="rounded-sm border border-line bg-panel px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
          >
            新建工作流
          </button>
        </div>
        {!root ? null : workflows === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : advancedWorkflows.length === 0 ? (
          <p className="text-small text-faint">还没有编排工作流。点「新建工作流」，把研究完成、文档保存这类事件接上后续动作。</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {advancedWorkflows.map(w => (
              <li key={w.id} className="flex flex-wrap items-center gap-2 rounded-sm border border-line bg-panel px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{w.name}</span>
                <span className="text-caption text-faint">{triggerText(w.definition?.trigger)}</span>
                {w.definition?.trigger?.type === 'webhook' && hookUrl && (
                  <button
                    type="button"
                    title={hookUrl}
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(webhookCurl(hookUrl, w.definition?.trigger?.token ?? ''))
                        .then(() => toast('已复制 Webhook 调用命令'))
                        .catch(() => toast('复制失败，请重试'))
                    }}
                    className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
                  >
                    复制 Webhook 调用
                  </button>
                )}
                <span className="min-w-0 flex-1 truncate text-caption text-faint" title={nodeChain(w.definition)}>
                  {nodeChain(w.definition)}
                </span>
                <button
                  type="button"
                  onClick={() => act(backend.workflowRun(root, w.id))}
                  className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
                >
                  运行
                </button>
                {isLinear(w.definition) && (
                  <button
                    type="button"
                    onClick={() => {
                      setCreating(false)
                      setEditing(w)
                    }}
                    className="rounded-sm border border-line px-2.5 py-0.5 text-small text-muted hover:border-accent hover:text-accent-ink"
                  >
                    编辑
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => removeWorkflow(w)}
                  className={cls('rounded-sm border px-2.5 py-0.5 text-small', confirmRemove === w.id ? 'border-danger font-medium text-danger' : 'border-line text-muted hover:border-danger hover:text-danger')}
                >
                  {confirmRemove === w.id ? '再点一次确认删除' : '删除'}
                </button>
                <button
                  type="button"
                  onClick={() => act(backend.workflowPatch(root, w.id, { enabled: !w.enabled }))}
                  className={cls('rounded-sm border px-2.5 py-0.5 text-small', w.enabled ? 'border-line text-muted hover:border-danger hover:text-danger' : 'border-accent text-accent-ink hover:bg-accent-soft')}
                >
                  {w.enabled ? '停用' : '启用'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="执行历史">
        <h3 className="mb-2 text-small font-medium text-muted">执行历史</h3>
        {runs === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : runs.length === 0 ? (
          <p className="text-small text-faint">还没有执行记录。手动运行或等事件触发后，这里会留下每次运行的节点日志。</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {runs.map(r => (
              <li key={r.id} className="rounded-sm border border-line bg-panel px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StateChip state={r.state} />
                  <button type="button" onClick={() => openLogs(r.id)} className="min-w-0 flex-1 truncate text-left text-small text-ink hover:text-accent-ink">
                    {r.workflow_name}
                    <span className="ml-1.5 text-caption text-faint">{TRIGGER_LABELS[r.trigger_kind] ?? r.trigger_kind}触发</span>
                  </button>
                  <span className="text-caption text-faint">{timeText(r.updated_at)}</span>
                  {(r.state === 'failed' || r.state === 'interrupted') && (
                    <button
                      type="button"
                      onClick={() => act(backend.workflowRunResume(root, r.id))}
                      className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink"
                    >
                      续跑
                    </button>
                  )}
                  {(r.state === 'running' || r.state === 'created' || r.state === 'waiting_approval') && (
                    <button
                      type="button"
                      onClick={() => act(backend.workflowRunCancel(root, r.id))}
                      className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-danger hover:text-danger"
                    >
                      取消
                    </button>
                  )}
                </div>
                {r.error && <p className="mt-1 text-caption text-danger">{r.error}</p>}
                {openRun === r.id && (
                  <ul className="mt-2 flex flex-col gap-1 border-t border-line-soft pt-2" aria-label="节点日志">
                    {logs.map(l => (
                      <li key={l.id} className="flex flex-wrap items-center gap-2 text-caption">
                        <StateChip state={l.state} kind="node" />
                        <span className="font-medium text-muted">{nodeLabel(l.node_type)}</span>
                        <span className="text-faint">{l.node_id}</span>
                        {l.attempt > 1 && <span className="text-faint">第 {l.attempt} 次尝试</span>}
                        {l.duration_ms > 0 && <span className="text-faint">{l.duration_ms} ms</span>}
                        {l.error && <span className="text-danger">{l.error}</span>}
                        {l.output && Object.keys(l.output).length > 0 && (
                          <span className="min-w-0 flex-1 truncate text-faint" title={JSON.stringify(l.output)}>
                            {JSON.stringify(l.output)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="触发历史">
        <h3 className="mb-2 text-small font-medium text-muted">触发历史</h3>
        {events === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : events.length === 0 ? (
          <p className="text-small text-faint">还没有触发记录。定时到期、文件变更、事件发射都会在这里留痕。</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {events.map(e => (
              <li key={e.id} className="flex items-center gap-2 rounded-sm border border-line-soft bg-panel px-3 py-1.5 text-caption">
                <span className="font-medium text-muted">{EVENT_TYPE_LABELS[e.type] ?? e.type}</span>
                <span className="text-faint">{e.source}</span>
                <span className="min-w-0 flex-1 truncate text-faint" title={e.correlation_id}>
                  {e.correlation_id}
                </span>
                <button
                  type="button"
                  title="以相同载荷再触发一次（事件触发的工作流）"
                  onClick={() =>
                    act(
                      backend.automationEventReplay(root, e.id).then(r =>
                        toast(r.length > 0 ? `已重放，登记 ${r.length} 条运行` : '没有匹配的事件工作流'),
                      ),
                    )
                  }
                  className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-accent hover:text-accent-ink"
                >
                  重放
                </button>
                <span className="text-faint">{timeText(e.timestamp)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
        </>
      )}
    </div>
  )
}
