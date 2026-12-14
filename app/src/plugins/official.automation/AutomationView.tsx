import { useCallback, useEffect, useState } from 'react'
import {
  backend,
  onAutomationEvent,
  type AutomationEventView,
  type NodeLogView,
  type WorkflowRunView,
  type WorkflowTriggerKind,
  type WorkflowView,
} from '../../lib/backend'
import {
  EVENT_TYPE_LABELS,
  NODE_STATE_LABELS,
  NODE_TYPES,
  RUN_STATE_LABELS,
  TRIGGER_LABELS,
  buildDefinition,
  defToDraft,
  isLinear,
  nodeChain,
  nodeFields,
  nodeLabel,
  parseDomains,
  triggerText,
  webhookCurl,
  type NodeDraft,
  type WorkflowDraft,
} from '../../lib/automation'
import { enabledSkills } from '../../lib/skills'
import { cls, toast } from '../../lib/store'

/** 工作流视图（原自动化视图，T-111 统一引擎）：工作流列表（新建/编辑/启停/删除）+ 节点编辑器
 * （原有动作 + skill_step / mcp_tool / script 三类新节点表单）+ 执行历史 + 待审批入口。
 * 定义校验 / 状态机 / 事件去重全在 Rust（automation.rs），这里只读表与提交。 */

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
    return () => {
      alive = false
    }
  }, [])

  const refresh = useCallback(() => setTick(t => t + 1), [])
  useEffect(() => {
    let alive = true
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
    void onAutomationEvent(p => {
      if (alive && (p.root === root || !p.root)) refresh()
    }).then(fn => {
      if (!alive) fn()
      else unlisten = fn
    })
    return () => {
      alive = false
      unlisten?.()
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
        <h2 className="text-headline font-semibold text-ink">工作流</h2>
        {workflows && <span className="text-small text-faint">{workflows.length} 个工作流</span>}
        <button
          type="button"
          onClick={() => {
            setEditing(null)
            setCreating(v => !v)
          }}
          className="ml-auto rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          新建工作流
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

      <section className="mb-5" aria-label="工作流列表">
        <h3 className="mb-2 text-small font-medium text-muted">工作流</h3>
        {!root ? null : workflows === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : workflows.length === 0 ? (
          <p className="text-small text-faint">还没有工作流。点「新建工作流」，把研究完成、文档保存这类事件接上后续动作。</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {workflows.map(w => (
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
    </div>
  )
}
