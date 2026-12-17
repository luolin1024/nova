import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { backend, type MemoryDraft, type MemoryView, type ProjectView, type RunStep, type RunState, type RunView } from '../../lib/backend'
import { cls, toast } from '../../lib/store'
import { executeRun, learnPrompt, parseLearn, planSummary, RUN_STATE_DOT, RUN_STATE_LABELS } from '../../lib/orchestrator'
import { relayRuntime, runChatTurn, type ChatPrepare, type RelayRuntime } from '../../lib/piRuntime'
import { feedbackPrompt, type ReviewNote } from '../../lib/chatCommands'
import { DiffView } from '../../components/DiffView'

/** 运行面板（work-os.md §J-3）：任务的 Plan 编辑确认 / 状态徽标 / 实时步骤（steps_json 增量）/ 成果卡片 / 反馈表单 / 经验确认卡。
 * 状态机校验与持久化全在 Rust（orchestrator.rs）；本组件只驱动模型调用与展示。
 * Agent Gateway（PRD 2026-12-06）：runtime=pi 走前端 Pi 工具环（行为零变化），runtime=claude 由 Rust spawn
 * claude CLI（本组件只发起 run_execute 并轮询步骤），批准页展示将在哪个仓库目录执行。 */

interface Props {
  root: string
  /** 所属项目卡（claude 运行时的仓库关联展示与运行归属） */
  project: ProjectView
  /** 卡内任务文本清单（任务选择器数据源；T-162 后任务身份 = 文本） */
  taskTexts: string[]
  /** 受控的当前任务（看板「运行」按钮直达时由详情页设置） */
  taskText: string | null
  onTaskTextChange(text: string): void
  onChanged(): void
  /** 打开成果 / 经验 md（切回知识库视图并打开该篇） */
  onOpenDoc(path: string): void
}

const stateChip = (state: RunState | string) => (
  <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
    <span className={cls('h-1.5 w-1.5 rounded-full', RUN_STATE_DOT[state] ?? 'bg-faint')} />
    {RUN_STATE_LABELS[state] ?? state}
  </span>
)

const err = (e: unknown) => toast(e instanceof Error ? e.message : String(e))

export function RunPanel({ root, project, taskTexts, taskText, onTaskTextChange, onChanged, onOpenDoc }: Props) {
  const effectiveTask = taskText && taskTexts.includes(taskText) ? taskText : (taskTexts[0] ?? null)
  const [runs, setRuns] = useState<RunView[] | null>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const task = effectiveTask

  const refresh = useCallback(() => {
    if (!effectiveTask) return
    backend
      .runList(root, null, effectiveTask)
      .then(list => {
        setRuns(list)
        setRunId(cur => (cur && list.some(r => r.id === cur) ? cur : (list[0]?.id ?? null)))
      })
      .catch(err)
  }, [root, effectiveTask])

  // 挂载清扫（research 先例）：上次进程留下的 planning / running / verifying 标 interrupted
  useEffect(() => {
    if (!root) return
    void backend.runSweep(root).catch(() => {})
  }, [root])
  useEffect(refresh, [refresh])

  const run = runs?.find(r => r.id === runId) ?? null

  const act = (fn: () => Promise<unknown>) => {
    setBusy(true)
    void fn()
      .then(() => {
        refresh()
        onChanged()
      })
      .catch(err)
      .finally(() => setBusy(false))
  }

  /** 确认计划并执行（一个链路，避免 approve 未落库就开始记步骤）。
   * runtime=pi：approve → 前端 Pi 工具环 → verifying → 交付落盘（既有管线，行为零变化）。
   * runtime=claude：approve → Rust spawn claude CLI（这里轮询 run_get 展示增量步骤）→ 仓库交付 */
  const approveAndExecute = async (target: RunView, editedPlan: string | null) => {
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    try {
      const approved = await backend.runApprovePlan(root, target.id, editedPlan)
      refresh()
      onChanged()
      if (approved.runtime === 'claude') {
        // Claude 适配器在 Rust 执行；阻塞命令 + 轮询展示增量步骤。错误文案已由 Rust 落库（failed）
        const polling = setInterval(() => {
          void backend.runGet(root, approved.id).then(v => v && setRuns(cur => (cur ? cur.map(r => (r.id === v.id ? v : r)) : cur))).catch(() => {})
        }, 1200)
        let executed: RunView
        try {
          executed = await backend.runExecute(root, approved.id)
        } finally {
          clearInterval(polling)
        }
        if (executed.state !== 'verifying') return // cancelled / failed：状态与文案已落库，面板刷新展示
        await backend.runDeliver(root, approved.id, `${effectiveTask ?? approved.goal} 成果`, executed.output_text)
        toast('成果已登记，待反馈')
        refresh()
        onChanged()
        return
      }
      const st = await backend.aiStatus()
      const relayState = { error: null as string | null }
      const relay: RelayRuntime = relayRuntime(st.chat_model, st.base_url, st.api_protocol, relayState)
      const output = await executeRun({
        root,
        run: approved,
        turn: runChatTurn,
        model: relay.model,
        streamFn: relay.streamFn,
        state: relayState,
        connName: st.profiles.find(p => p.id === st.active_profile_id)?.conn_name ?? '模型服务',
        prepare: (r, question): Promise<ChatPrepare> =>
          invoke('ai_chat_prepare_authed', { root: r, question, citeContext: null, skillId: null, citeTitles: [] }),
        invokeTool: (server, tool, args) =>
          server === 'nova'
            ? invoke('ai_search_notes_authed', { root, query: String((args as { query?: unknown }).query ?? '') })
            : invoke('ai_tool_execute', { server, tool, arguments: args }),
        patch: (id, patch) => backend.runPatchSteps(root, id, patch as never),
        hooks: {
          onStep: (step: RunStep) => setRuns(cur => (cur ? listWithStep(cur, target.id, step) : cur)),
          signal: controller.signal,
        },
      })
      await backend.runPatchSteps(root, target.id, { output_text: output.output, tokens_in: output.tokensIn, tokens_out: output.tokensOut, state: 'verifying' })
      await backend.runDeliver(root, target.id, `${effectiveTask ?? target.goal} 成果`, output.output)
      toast('成果已落盘，待反馈')
      refresh()
      onChanged()
    } catch (e) {
      if (!controller.signal.aborted) {
        err(e)
        await backend.runPatchSteps(root, target.id, { error: e instanceof Error ? e.message : String(e), state: 'failed' }).catch(() => {})
        refresh()
      }
    } finally {
      abortRef.current = null
      setBusy(false)
    }
  }

  /** 经验提炼（Learn 段的模型调用走 write 通道；解析与确认卡在下面，确认才落库） */
  const [draft, setDraft] = useState<MemoryDraft | null>(null)
  const learn = () => {
    if (!run) return
    const { system, prompt } = learnPrompt(run)
    let out = ''
    setBusy(true)
    void backend
      .aiStream(root, 'write', [{ role: 'system', content: system }, { role: 'user', content: prompt }], e => {
        if (e.type === 'delta') out += e.text
        else if (e.type === 'error') err(new Error(e.message))
      })
      .then(() => {
        const parsed = parseLearn(out)
        if (!parsed) {
          toast('经验提炼失败：模型输出无法解析为经验卡')
          return
        }
        setDraft({ kind: 'experience', ...parsed })
      })
      .catch(e2 => err(e2 instanceof Error ? e2 : new Error(String(e2))))
      .finally(() => setBusy(false))
  }

  const [memories, setMemories] = useState<MemoryView[]>([])
  useEffect(() => {
    if (run && (run.state === 'learned' || run.state === 'completed')) {
      void backend.memoryList(root, run.id).then(setMemories).catch(() => {})
    } else {
      setMemories([])
    }
  }, [root, run?.id, run?.state])

  /** 成果行批注（ChatReview M2，PRD AC13）：对照查看产出并逐行批注；「反馈给 Agent」发起 follow-up Run
   *  （goal 与会话场景同构的批注指令，批注 JSON 以 kind='annotation' 进 context_refs，规划期保留合并） */
  const [annotate, setAnnotate] = useState(false)
  const feedbackRun = (notes: ReviewNote[]) => {
    if (!run || busy) return
    setAnnotate(false)
    const target = run.artifact_paths.find(p => !/^[a-zA-Z]:[\\/]/.test(p) && !p.startsWith('/')) ?? run.goal
    act(async () => {
      const goal = feedbackPrompt(target, notes)
      const refs = notes.map(n => ({ kind: 'annotation', key: `${target}#${n.index + 1}`, title: n.text }))
      const created = await backend.runCreate(root, run.project_id || null, run.task_id || null, goal, run.runtime === 'claude' ? 'claude' : 'pi', refs)
      await backend.runPlan(root, created.id)
      setRunId(created.id)
      toast('已发起 follow-up Run（带行批注）')
    })
  }

  if (!task) {
    return (
      <div className="mt-4" aria-label="运行">
        <p className="text-small text-faint">这个项目还没有任务。先在看板里加一个任务，再对它发起运行。</p>
      </div>
    )
  }

  return (
    <div className="mt-4 space-y-4" aria-label="运行">
      {/* 成果行批注（ChatReview M2）：仅 review 模式的 DiffView，反馈即发起 follow-up Run */}
      {annotate && run && (
        <DiffView
          title={`成果批注 · ${effectiveTask ?? '运行'}`}
          before=""
          after={run.output_text}
          mode="review"
          applyHidden
          feedbackTarget={run.artifact_paths.find(p => !/^[a-zA-Z]:[\\/]/.test(p) && !p.startsWith('/')) ?? run.goal}
          onFeedback={feedbackRun}
          onDone={() => setAnnotate(false)}
        />
      )}
      <div className="flex items-center gap-2">
        <select
          value={effectiveTask ?? ''}
          aria-label="选择任务"
          onChange={e => onTaskTextChange(e.target.value)}
          className="min-w-0 max-w-72 rounded-sm border border-line bg-panel px-2 py-1 text-small text-ink outline-none focus:border-accent"
        >
          {taskTexts.map(t => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        {runs && runs.length > 1 && (
          <select
            value={runId ?? ''}
            aria-label="选择运行"
            onChange={e => setRunId(e.target.value)}
            className="min-w-0 max-w-56 rounded-sm border border-line bg-panel px-2 py-1 text-small text-muted outline-none focus:border-accent"
          >
            {runs.map(r => (
              <option key={r.id} value={r.id}>
                {RUN_STATE_LABELS[r.state] ?? r.state} · {new Date(r.created_at * 1000).toLocaleString()}
              </option>
            ))}
          </select>
        )}
        {run && stateChip(run.state)}
      </div>

      {run === null ? (
        <NewRun root={root} taskText={task} project={project} repoPath={project.repo} onCreated={() => refresh()} busy={busy} setBusy={setBusy} />
      ) : (
        <RunBody
          run={run}
          taskTitle={task}
          repoPath={project.repo}
          busy={busy}
          onApproveExecute={edited => void approveAndExecute(run, edited)}
          onCancel={() => act(() => backend.runCancel(root, run.id))}
          onReplan={() => act(() => backend.runPlan(root, run.id))}
          onSubmitReview={review => act(() => backend.runSubmitReview(root, run.id, review))}
          onLearn={learn}
          draft={draft}
          setDraft={setDraft}
          onConfirmMemory={() =>
            act(async () => {
              if (!draft) return
              await backend.runConfirmMemory(root, run.id, [draft])
              setDraft(null)
              toast('经验已入库')
            })
          }
          onDiscardDraft={() => setDraft(null)}
          memories={memories}
          onOpenDoc={onOpenDoc}
          onAnnotate={() => setAnnotate(true)}
        />
      )}
    </div>
  )
}

/** 本地面板步骤缓冲：执行中的 onStep 先落面板（Rust 落库并行进行） */
function listWithStep(list: RunView[], id: string, step: RunStep): RunView[] {
  return list.map(r => (r.id === id ? { ...r, steps: [...r.steps, step] } : r))
}

/** 发起运行：goal 行内输入（默认任务标题）+ 运行时选择（默认 pi）→ run_create → run_plan */
function NewRun({
  root,
  taskText,
  project,
  repoPath,
  onCreated,
  busy,
  setBusy,
}: {
  root: string
  taskText: string | null
  project: ProjectView
  repoPath: string
  onCreated(): void
  busy: boolean
  setBusy(v: boolean): void
}) {
  const [goal, setGoal] = useState('')
  const [runtime, setRuntime] = useState<'pi' | 'claude'>('pi')
  const start = () => {
    const g = goal.trim() || taskText || ''
    setBusy(true)
    void backend
      .runCreate(root, project.path, taskText ?? '', g, runtime)
      .then(created => backend.runPlan(root, created.id))
      .then(() => {
        setGoal('')
        onCreated()
      })
      .catch(err)
      .finally(() => setBusy(false))
  }
  return (
    <div className="rounded-md border border-line bg-panel p-3">
      <p className="mb-2 text-caption text-faint">对这个任务发起一次 Agent 运行：构建上下文 → 生成计划（你确认后执行）→ 成果落盘 → 反馈 → 沉淀经验。</p>
      <div className="flex gap-2">
        <input
          value={goal}
          aria-label="运行目标"
          placeholder={`运行目标，回车发起（默认「${taskText ?? ''}」）…`}
          onChange={e => setGoal(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !busy) start()
          }}
          className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
        />
        <select
          value={runtime}
          aria-label="运行时"
          onChange={e => setRuntime(e.target.value as 'pi' | 'claude')}
          title={runtime === 'claude' && !repoPath ? 'claude 运行时需要项目先关联代码仓库' : undefined}
          className="flex-none rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
        >
          <option value="pi">Pi 运行时</option>
          <option value="claude">Claude Code</option>
        </select>
        <button
          type="button"
          onClick={start}
          disabled={busy}
          className="flex-none rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
        >
          发起运行
        </button>
      </div>
      {runtime === 'claude' && (
        <p className={cls('mt-2 text-caption', repoPath ? 'text-faint' : 'text-warning')}>
          {repoPath ? `claude 将在项目关联的仓库目录执行：${repoPath}` : 'claude 运行时需要先在项目详情关联代码仓库（右上「关联仓库」）。'}
        </p>
      )}
    </div>
  )
}

function RunBody({
  run,
  taskTitle,
  repoPath,
  busy,
  onApproveExecute,
  onCancel,
  onReplan,
  onSubmitReview,
  onLearn,
  draft,
  setDraft,
  onConfirmMemory,
  onDiscardDraft,
  memories,
  onOpenDoc,
  onAnnotate,
}: {
  run: RunView
  taskTitle: string
  repoPath: string
  busy: boolean
  onApproveExecute(editedPlan: string | null): void
  onCancel(): void
  onReplan(): void
  onSubmitReview(review: Record<string, unknown>): void
  onLearn(): void
  draft: MemoryDraft | null
  setDraft(d: MemoryDraft | null): void
  onConfirmMemory(): void
  onDiscardDraft(): void
  memories: MemoryView[]
  onOpenDoc(path: string): void
  /** 成果「对照批注」（ChatReview M2）：打开成果 DiffView，行批注反馈发起 follow-up Run */
  onAnnotate(): void
}) {
  const [planEdit, setPlanEdit] = useState<string | null>(null)
  const [feedback, setFeedback] = useState('')
  const [rating, setRating] = useState('good')

  if (run.state === 'failed' || run.state === 'interrupted') {
    return (
      <div className="rounded-md border border-line bg-panel p-3">
        <p className="text-small text-danger">{run.error || `运行${RUN_STATE_LABELS[run.state]}。`}</p>
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={onReplan} disabled={busy} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-40">
            重新生成计划
          </button>
          <button type="button" onClick={onCancel} disabled={busy} className="rounded-sm px-2.5 py-1 text-small text-faint hover:text-danger">
            放弃这次运行
          </button>
        </div>
      </div>
    )
  }
  if (run.state === 'cancelled') {
    return (
      <div className="rounded-md border border-line bg-panel p-3">
        <p className="text-small text-faint">这次运行已取消。</p>
      </div>
    )
  }
  if (run.state === 'created' || run.state === 'planning') {
    return (
      <div className="rounded-md border border-line bg-panel p-3">
        <p className="text-small text-muted">{run.state === 'planning' ? '正在构建上下文并生成计划…' : '运行已创建，正在生成计划…'}</p>
        <button type="button" onClick={onReplan} disabled={busy} className="mt-2 rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-40">
          生成计划
        </button>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* 计划确认闸门（WaitingApproval）：可编辑的 plan JSON；claude 运行展示将执行的仓库目录（PRD §2） */}
      {run.state === 'waiting_approval' && (
        <div className="rounded-md border border-line bg-panel p-3">
          <h3 className="text-title font-semibold text-ink">执行计划</h3>
          <p className="mt-1 text-caption text-faint">
            {run.plan ? `${run.plan.steps.length} 个步骤` : ''} {run.plan?.expected ? `· 预期：${run.plan.expected}` : ''} {run.plan?.verify ? `· 验证：${run.plan.verify}` : ''}
          </p>
          {run.runtime === 'claude' && (
            <p className={cls('mt-1 text-caption', repoPath ? 'text-muted' : 'text-warning')}>
              {repoPath ? `将在仓库目录执行：${repoPath}（claude 只改仓库里的文件）` : '该项目未关联代码仓库，无法使用 Claude 运行时'}
            </p>
          )}
          {run.plan && <pre className="mt-2 whitespace-pre-wrap text-small leading-relaxed text-muted">{planTextOf(run)}</pre>}
          <textarea
            value={planEdit ?? run.plan_raw}
            aria-label="计划编辑"
            onChange={e => setPlanEdit(e.target.value)}
            rows={6}
            className="mt-2 w-full rounded-sm border border-line bg-paper px-2.5 py-1.5 font-mono text-caption text-ink outline-none focus:border-accent"
          />
          <p className="mt-1 text-caption text-faint">可以直接改上面的 JSON；确认时会校验，改坏了会被拒收。</p>
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" onClick={onCancel} disabled={busy} className="rounded-sm px-2.5 py-1 text-small text-muted hover:text-ink disabled:opacity-40">
              放弃
            </button>
            <button
              type="button"
              onClick={() => {
                const edited = planEdit?.trim()
                onApproveExecute(edited && edited !== run.plan_raw.trim() ? edited : null)
              }}
              disabled={busy}
              className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
            >
              确认并执行
            </button>
          </div>
        </div>
      )}

      {/* 实时步骤（Execute）；claude running 态可停（杀子进程转 cancelled，PRD §2） */}
      {(run.state === 'running' || run.state === 'verifying' || run.steps.length > 0) && (
        <div className="rounded-md border border-line bg-panel p-3" aria-label="运行步骤">
          <div className="flex items-baseline gap-2">
            <h3 className="text-title font-semibold text-ink">执行步骤</h3>
            {run.state === 'running' && <span className="text-caption text-faint">{run.runtime === 'claude' ? 'claude CLI' : run.model || 'Pi 工具环'} 执行中…</span>}
            {run.state === 'running' && run.runtime === 'claude' && (
              <button
                type="button"
                onClick={onCancel}
                disabled={busy}
                className="ml-auto rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-danger hover:text-danger disabled:opacity-40"
              >
                停止运行
              </button>
            )}
          </div>
          {run.steps.length === 0 ? (
            <p className="mt-1 text-caption text-faint">还没有步骤记录。</p>
          ) : (
            <ol className="mt-1 space-y-1">
              {run.steps.map((s, i) => (
                <li key={`${s.ts}-${i}`} className="flex items-baseline gap-2 text-small">
                  <span className={cls('h-1.5 w-1.5 flex-none rounded-full', s.ok ? 'bg-ok' : 'bg-danger')} />
                  <span className="flex-none text-caption font-medium text-muted">{s.label}</span>
                  <span className="min-w-0 flex-1 truncate text-caption text-faint" title={s.detail}>
                    {s.detail}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {/* 成果卡片（Deliver 之后）+ 反馈表单（WaitingReview）；claude 运行含仓库内文件变更（绝对路径，不在库里） */}
      {run.artifact_paths.length > 0 && (
        <div className="rounded-md border border-line bg-panel p-3" aria-label="成果卡片">
          <div className="flex items-center gap-2">
            <h3 className="text-title font-semibold text-ink">成果</h3>
            {run.output_text && (
              <button
                type="button"
                onClick={onAnnotate}
                className="ml-auto rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                对照批注
              </button>
            )}
          </div>
          <ul className="mt-1 space-y-1">
            {run.artifact_paths.map(path => {
              const inVault = !/^[a-zA-Z]:[\\/]/.test(path) && !path.startsWith('/')
              return (
                <li key={path} className="flex items-center gap-2">
                  {inVault ? (
                    <button type="button" onClick={() => onOpenDoc(path)} className="min-w-0 flex-1 truncate text-left text-small text-ink hover:text-accent-ink" title={`${path}（点击打开）`}>
                      {path}
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-small text-muted" title={path}>
                      {path}
                    </span>
                  )}
                  <span className="flex-none text-caption text-faint">{inVault ? '已入库' : '仓库文件'}</span>
                </li>
              )
            })}
          </ul>
          {run.output_text && run.state !== 'waiting_review' && (
            <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap text-small leading-relaxed text-muted">{run.output_text}</pre>
          )}
          {run.state === 'waiting_review' && (
            <div className="mt-2 border-t border-line-soft pt-2">
              <div className="flex gap-2">
                <select value={rating} aria-label="运行评价" onChange={e => setRating(e.target.value)} className="flex-none rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent">
                  <option value="good">有帮助</option>
                  <option value="mid">一般</option>
                  <option value="bad">没帮助</option>
                </select>
                <input
                  value={feedback}
                  aria-label="运行反馈"
                  placeholder="一句话反馈（可选）…"
                  onChange={e => setFeedback(e.target.value)}
                  className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => onSubmitReview({ rating, comment: feedback.trim() })}
                  disabled={busy}
                  className="flex-none rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
                >
                  提交反馈
                </button>
              </div>
              <p className="mt-1 text-caption text-faint">反馈后进入经验提炼；执行记录不会自动进知识库，经验必须你确认。</p>
            </div>
          )}
        </div>
      )}

      {/* 经验确认卡（Learn 段的确认闸门） */}
      {run.state === 'completed' && (
        <div className="rounded-md border border-line bg-panel p-3" aria-label="经验确认">
          <div className="flex items-baseline gap-2">
            <h3 className="text-title font-semibold text-ink">经验沉淀</h3>
            <button type="button" onClick={onLearn} disabled={busy} className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-40">
              提炼经验
            </button>
          </div>
          {draft ? (
            <div className="mt-2 rounded-sm border border-line bg-paper p-2.5">
              <input
                value={draft.title}
                aria-label="经验标题"
                onChange={e => setDraft({ ...draft, title: e.target.value })}
                className="w-full rounded-sm border border-line px-2 py-1 text-small text-ink outline-none focus:border-accent"
              />
              <textarea
                value={draft.body}
                aria-label="经验正文"
                rows={8}
                onChange={e => setDraft({ ...draft, body: e.target.value })}
                className="mt-1.5 w-full rounded-sm border border-line px-2 py-1 font-mono text-caption text-ink outline-none focus:border-accent"
              />
              <div className="mt-2 flex justify-end gap-2">
                <button type="button" onClick={onDiscardDraft} className="rounded-sm px-2.5 py-1 text-small text-muted hover:text-ink">
                  放弃
                </button>
                <button
                  type="button"
                  onClick={onConfirmMemory}
                  disabled={busy || !draft.title.trim() || !draft.body.trim()}
                  className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-40"
                >
                  确认入库
                </button>
              </div>
              <p className="mt-1 text-caption text-faint">确认后才写入知识库（经验：{draft.title.slice(0, 12)}…）并登记进记忆；未确认零落库。相似经验会自动合并并提升置信度。</p>
            </div>
          ) : (
            <p className="mt-1 text-caption text-faint">{memories.length > 0 ? '已确认。' : `这次「${taskTitle}」的运行还没有沉淀经验。提炼一张经验卡，确认后下次任务会自动召回。`}</p>
          )}
        </div>
      )}

      {/* 已沉淀的经验 */}
      {memories.length > 0 && (
        <div className="rounded-md border border-line bg-panel p-3" aria-label="已确认经验">
          <h3 className="text-title font-semibold text-ink">已入库经验</h3>
          <ul className="mt-1 space-y-1">
            {memories.map(m => (
              <li key={m.id} className="flex items-center gap-2">
                <button type="button" onClick={() => onOpenDoc(m.body_path)} className="min-w-0 flex-1 truncate text-left text-small text-ink hover:text-accent-ink">
                  {m.title}
                </button>
                <span className="flex-none text-caption text-faint">置信度 {Math.round(m.confidence * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/** 计划的人类可读形态（确认卡展示；编辑框里是原始 JSON） */
function planTextOf(run: RunView): string {
  if (!run.plan) return ''
  const p = run.plan
  return [
    p.expected ? `预期：${p.expected}` : '',
    p.verify ? `验证：${p.verify}` : '',
    p.risks ? `风险：${p.risks}` : '',
    p.steps.length ? `步骤：\n${planSummary(p)}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}
