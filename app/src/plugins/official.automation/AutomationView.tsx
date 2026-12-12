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
  nodeChain,
  nodeFields,
  nodeLabel,
  triggerText,
  webhookCurl,
  type NodeDraft,
  type WorkflowDraft,
} from '../../lib/automation'
import { cls, toast } from '../../lib/store'

/** 自动化视图（PRD docs/prd/2026-12-07-Automation-MVP-PRD.md）：工作流列表（启停）+ 表单式新建
 * （节点序列增删排序，非画布）+ 执行历史 + 单次执行节点日志 + 待审批入口。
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

function StateChip({ state }: { state: string }) {
  const labels = { ...RUN_STATE_LABELS, ...NODE_STATE_LABELS }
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

/** 表单式新建（折叠面板）：触发方式 + 节点序列（首节点固定为触发节点） */
function CreateForm({ root, onDone }: { root: string; onDone(): void }) {
  const [draft, setDraft] = useState<WorkflowDraft>(newDraft)
  const [name, setName] = useState('')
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
  const save = () => {
    if (!name.trim()) {
      toast('工作流名称不能为空')
      return
    }
    backend
      .workflowCreate(root, name.trim(), buildDefinition(draft))
      .then(() => {
        setName('')
        setDraft(newDraft())
        onDone()
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }
  return (
    <div className="mb-4 rounded-md border border-line bg-panel p-3" aria-label="新建工作流">
      <div className="mb-2 flex gap-2">
        <input
          autoFocus
          value={name}
          aria-label="工作流名称"
          placeholder="工作流名称…"
          onChange={e => setName(e.target.value)}
          className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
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
          className="rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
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
            className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
        )}
        {draft.trigger === 'schedule' && (
          <input
            value={draft.schedule}
            aria-label="调度表达式"
            placeholder="调度表达式：5m、1h 或 */5 * * * *"
            onChange={e => setDraft(d => ({ ...d, schedule: e.target.value }))}
            className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
        )}
        {draft.trigger === 'file' && (
          <input
            value={draft.pattern}
            aria-label="路径模式"
            placeholder="路径模式：notes/*.md 或 **/*.md"
            onChange={e => setDraft(d => ({ ...d, pattern: e.target.value }))}
            className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
          />
        )}
      </div>
      <ul className="flex flex-col gap-1.5" aria-label="节点序列">
        {draft.nodes.map((n, i) => (
          <li key={n.id} className="flex flex-wrap items-center gap-1.5 rounded-sm border border-line-soft bg-paper px-2 py-1.5">
            <span className="text-caption text-faint">{i + 1}</span>
            <select
              value={n.type}
              aria-label={`节点类型-${i}`}
              disabled={i === 0}
              onChange={e => patchNode(i, { type: e.target.value, params: {} })}
              className="rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent disabled:opacity-60"
            >
              {NODE_TYPES.filter(t => i === 0 === (t.value in TRIGGER_NODE_TYPES)).map(t => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            {nodeFields(n.type).map(([label, field]) => (
              <input
                key={field}
                value={String(n.params[field] ?? '')}
                aria-label={`节点参数-${i}-${field}`}
                placeholder={label}
                onChange={e => patchNode(i, { params: { ...n.params, [field]: e.target.value } })}
                className="min-w-24 flex-1 rounded-sm border border-line bg-paper px-2 py-0.5 text-small text-ink outline-none focus:border-accent"
              />
            ))}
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
        ))}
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

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="自动化视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">自动化</h2>
        {workflows && <span className="text-small text-faint">{workflows.length} 个工作流</span>}
        <button
          type="button"
          onClick={() => setCreating(v => !v)}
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
                        .catch(() => toast('复制失败'))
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
                        <StateChip state={l.state} />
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
