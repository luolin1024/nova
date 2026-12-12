import { useCallback, useEffect, useState } from 'react'
import {
  backend,
  onWorkflowProgress,
  type SkillView,
  type WfRunRec,
} from '../../lib/backend'
import { enabledSkills } from '../../lib/skills'
import { cls } from '../../lib/store'
import { inputClass } from './shared'
import { emptyDef, validateDef, type WfStepDef, type WfStepRec, type WorkflowDef } from '../../lib/workflows'

const smallButton =
  'rounded-sm border border-line bg-paper px-2 py-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'

const STEP_TONE: Record<string, string> = {
  pending: 'bg-paper-deep border-line text-faint',
  running: 'bg-warning-soft border-warning text-warning',
  done: 'bg-success-soft border-success text-success-ink',
  failed: 'bg-danger-soft border-danger text-danger',
}

/** 逐步进度条：每步一段，状态着色（pending / running / done / failed） */
function StepBar({ steps }: { steps: WfStepRec[] }) {
  return (
    <div className="flex gap-1" aria-label="逐步进度">
      {steps.map((s, i) => (
        <div key={i} title={`第 ${i + 1} 步：${s.state}`} className={cls('h-1.5 flex-1 rounded-full border', STEP_TONE[s.state] ?? STEP_TONE.pending)} />
      ))}
    </div>
  )
}


function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

/** 单步行：状态徽标 + 耗时 + 产出折叠查看；失败标红 + 从此步重跑 */
function StepRow({ step, index, onRerun }: { step: WfStepRec; index: number; onRerun?: (i: number) => void }) {
  const failed = step.state === 'failed'
  return (
    <div className={cls('rounded-sm border px-2 py-1.5', failed ? 'border-danger/60 bg-danger-soft/40' : 'border-line-soft')}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={cls('rounded-full border px-1.5 py-0.5 text-caption', STEP_TONE[step.state] ?? STEP_TONE.pending)}>{step.state}</span>
        <span className="text-caption text-muted">
          第 {index + 1} 步 · {step.skill}
          {step.ms > 0 && ` · ${fmtMs(step.ms)}`}
        </span>
        {failed && onRerun && (
          <button type="button" onClick={() => onRerun(index)} className={cls(smallButton, 'ml-auto text-danger hover:text-danger')}>
            从此步重跑
          </button>
        )}
      </div>
      {step.note && step.state === 'running' && <p className="mt-1 truncate text-caption text-faint">{step.note}</p>}
      {failed && step.error && <p className="mt-1 text-caption leading-relaxed text-danger">{step.error}</p>}
      {step.output && (
        <details className="mt-1">
          <summary className="cursor-pointer text-caption text-faint hover:text-muted">查看产出</summary>
          <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-sm bg-paper-deep px-2 py-1.5 text-caption leading-relaxed text-ink">{step.output}</pre>
        </details>
      )}
    </div>
  )
}

/** 一次运行的记录行：状态 + 时间 + 总耗时 + 逐步展开 */
function RunRow({ rec, onRerun }: { rec: WfRunRec; onRerun: (run: WfRunRec, i: number) => void }) {
  const totalMs = rec.finished_at ? (rec.finished_at - rec.started_at) * 1000 : 0
  const tone = rec.state === 'failed' ? 'text-danger' : rec.state === 'done' ? 'text-success-ink' : rec.state === 'running' ? 'text-warning' : 'text-faint'
  return (
    <details className="rounded-sm border border-line-soft px-2 py-1.5">
      <summary className="cursor-pointer">
        <span className={cls('text-caption font-medium', tone)}>{rec.state}</span>
        <span className="ml-2 text-caption text-faint">
          {rec.started_at ? new Date(rec.started_at * 1000).toLocaleString() : ''}
          {totalMs > 0 && ` · ${fmtMs(totalMs)}`}
          {rec.error && ` · ${rec.error}`}
        </span>
      </summary>
      {rec.state === 'running' && <div className="mt-2"><StepBar steps={rec.steps} /></div>}
      <div className="mt-2 space-y-1.5">
        {rec.steps.map((s, i) => (
          <StepRow key={i} step={s} index={i} onRerun={s.state === 'failed' ? i => onRerun(rec, i) : undefined} />
        ))}
      </div>
    </details>
  )
}

/** 新建/编辑向导：名字 + 描述 + 执行通道 + 技能序列（每步选已启用的提示词技能并填参数模板） */
function Editor({
  root,
  draft,
  skills,
  onDone,
  onCancel,
}: {
  root: string
  draft: { def: WorkflowDef; isNew: boolean }
  skills: SkillView[]
  onDone: () => void
  onCancel: () => void
}) {
  const [def, setDef] = useState<WorkflowDef>(draft.def)
  const [error, setError] = useState<string | null>(null)
  const errs = validateDef(def)
  const patch = (p: Partial<WorkflowDef>) => setDef(d => ({ ...d, ...p }))
  const patchStep = (i: number, p: Partial<WfStepDef>) =>
    setDef(d => ({ ...d, steps: d.steps.map((s, j) => (j === i ? { ...s, ...p } : s)) }))
  const move = (i: number, delta: number) =>
    setDef(d => {
      const steps = [...d.steps]
      const j = i + delta
      if (j < 0 || j >= steps.length) return d
      ;[steps[i], steps[j]] = [steps[j], steps[i]]
      return { ...d, steps }
    })

  const save = async () => {
    if (errs.length > 0) {
      setError(errs.join('；'))
      return
    }
    try {
      await backend.skillsWorkflowSave(root, def)
      onDone()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div>
      <div className="flex items-baseline gap-3 pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">{draft.isNew ? '新建工作流' : '编辑工作流'}</h3>
        <button type="button" onClick={onCancel} className={cls(smallButton, 'ml-auto')}>
          取消
        </button>
      </div>
      {error && <p role="alert" className="pb-2 text-caption text-danger">{error}</p>}
      <div className="grid gap-2">
        <input className={inputClass} placeholder="工作流名字（如：晨报生成）" value={def.name} onChange={e => patch({ name: e.target.value })} />
        <input className={inputClass} placeholder="描述（可选）" value={def.description} onChange={e => patch({ description: e.target.value })} />
        <label className="text-caption text-muted">
          执行通道：
          <select className={cls(inputClass, 'ml-1 max-w-40')} value={def.runtime} onChange={e => patch({ runtime: e.target.value })}>
            <option value="claude">claude CLI</option>
            <option value="codex">codex CLI</option>
          </select>
        </label>
      </div>

      <div className="mt-3 space-y-3">
        {def.steps.map((step, i) => {
          const skill = skills.find(s => s.id === step.skill)
          return (
            <div key={i} className="rounded-sm border border-line px-2.5 py-2">
              <div className="flex items-center gap-2">
                <span className="text-caption font-medium text-faint">第 {i + 1} 步</span>
                <select
                  aria-label={`第 ${i + 1} 步技能`}
                  className={cls(inputClass, 'max-w-60 flex-1')}
                  value={step.skill}
                  onChange={e => patchStep(i, { skill: e.target.value, params: {} })}
                >
                  <option value="">选择技能…</option>
                  {skills.map(s => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <span className="flex-none">
                  <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className={smallButton} title="上移">↑</button>
                  <button type="button" onClick={() => move(i, 1)} disabled={i === def.steps.length - 1} className={cls(smallButton, 'ml-1')} title="下移">↓</button>
                  <button
                    type="button"
                    onClick={() => setDef(d => ({ ...d, steps: d.steps.filter((_, j) => j !== i) }))}
                    className={cls(smallButton, 'ml-1')}
                  >
                    删除
                  </button>
                </span>
              </div>
              {skill && skill.inputs.length > 0 && (
                <div className="mt-2 grid gap-1.5">
                  {skill.inputs.map(input => (
                    <label key={input.name} className="grid text-caption text-muted">
                      {input.label || input.name}
                      <input
                        className={inputClass}
                        placeholder="可引用 {{prev.output}} 或前面步骤的 {{输出名}}"
                        value={step.params[input.name] ?? ''}
                        onChange={e => patchStep(i, { params: { ...step.params, [input.name]: e.target.value } })}
                      />
                    </label>
                  ))}
                </div>
              )}
              <label className="mt-1.5 grid text-caption text-muted">
                输出名（可选；后面的步骤参数里写 {'{{名字}}'} 就能引用本步产出）
                <input className={inputClass} placeholder="如：digest" value={step.as ?? ''} onChange={e => patchStep(i, { as: e.target.value })} />
              </label>
            </div>
          )
        })}
      </div>
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={() => setDef(d => ({ ...d, steps: [...d.steps, { skill: '', params: {} }] }))} className={smallButton}>
          添加一步
        </button>
        <button type="button" onClick={() => void save()} className={cls(smallButton, 'font-medium text-accent-ink')} disabled={errs.length > 0}>
          保存
        </button>
      </div>
      {errs.length > 0 && <p className="mt-2 text-caption leading-relaxed text-warning">{errs.join('；')}</p>}
      {skills.length === 0 && <p className="mt-2 text-caption text-faint">还没有可用的已启用提示词技能，先在「技能」页签导入。</p>}
    </div>
  )
}

/** 设置 → AI → 技能 → 「工作流」页签（T-61）：列表 / 新建向导 / 运行+逐步进度 / 运行历史 / 失败步重跑。
 *  定义与历史都落库内 .nova/workflows/；引擎在 Rust（orchestrator），进度经 workflow-progress 事件推送 */
export function WorkflowSection({ root }: { root: string | null }) {
  const [list, setList] = useState<{ items: WorkflowDef[]; errors: string[] } | null>(null)
  const [skills, setSkills] = useState<SkillView[]>([])
  const [editing, setEditing] = useState<{ def: WorkflowDef; isNew: boolean } | null>(null)
  const [runs, setRuns] = useState<Record<string, WfRunRec[]>>({})
  const [openRuns, setOpenRuns] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  const refresh = useCallback(() => {
    if (!root) return
    void backend
      .skillsWorkflowList(root)
      .then(setList)
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
    void backend
      .skillsList(root)
      .then(l => setSkills(enabledSkills(l).filter(s => s.entry_type === 'prompt' && !s.shadowed)))
      .catch(() => {})
  }, [root])

  useEffect(refresh, [refresh])

  const loadRuns = useCallback(
    (name: string) => {
      if (!root) return
      void backend
        .skillsWorkflowRuns(root, name)
        .then(rs => setRuns(prev => ({ ...prev, [name]: [...rs].reverse() })))
        .catch(() => {})
    },
    [root],
  )

  // 逐步进度：实时更新打开中的运行记录；index == total（终态）后拉取持久化历史
  useEffect(() => {
    if (!root) return
    let alive = true
    let unlisten: (() => void) | null = null
    void onWorkflowProgress(p => {
      if (!alive || p.root !== root) return
      setRuns(prev => {
        const rs = prev[p.name]
        if (!rs) return prev
        const next = rs.map(r => {
          if (r.id !== p.run_id) return r
          if (p.index >= p.total) return { ...r, state: p.state as WfRunRec['state'], error: p.error, finished_at: p.state === 'running' ? r.finished_at : Math.floor(Date.now() / 1000) }
          const steps = [...r.steps]
          const cur = steps[p.index] ?? { skill: '', state: 'pending', output: '', error: '', ms: 0 }
          steps[p.index] = { ...cur, state: p.state as WfStepRec['state'], output: p.output || cur.output, error: p.error, note: p.note || undefined }
          return { ...r, steps }
        })
        return { ...prev, [p.name]: next }
      })
      if (p.index >= p.total) loadRuns(p.name)
    }).then(fn => {
      if (!alive) fn()
      else unlisten = fn
    })
    return () => {
      alive = false
      unlisten?.()
    }
  }, [root, loadRuns])

  if (!root) {
    return <p className="py-2 text-small text-faint">打开知识库后可用：工作流的定义与运行历史都存在库内 .nova/workflows/。</p>
  }

  const act = (p: Promise<unknown>, name?: string) =>
    p.catch(e => setError(e instanceof Error ? e.message : String(e))).finally(() => {
      refresh()
      if (name) loadRuns(name)
    })

  const run = (name: string) => {
    setError(null)
    setOpenRuns(name)
    void backend
      .skillsWorkflowRun(root, name)
      .then(rec => setRuns(prev => ({ ...prev, [name]: [rec, ...(prev[name] ?? []).filter(r => r.id !== rec.id)] })))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  const rerun = (name: string, runId: string, stepIndex: number) => {
    setError(null)
    void backend
      .skillsWorkflowRerun(root, name, runId, stepIndex)
      .then(() => loadRuns(name))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  const remove = (name: string) => {
    if (confirmRemove !== name) {
      setConfirmRemove(name)
      return
    }
    setConfirmRemove(null)
    void act(backend.skillsWorkflowDelete(root, name))
  }

  if (editing) {
    return <Editor root={root} draft={editing} skills={skills} onDone={() => { setEditing(null); refresh() }} onCancel={() => setEditing(null)} />
  }

  return (
    <div>
      <div className="flex items-center justify-between pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">工作流（技能编排：按顺序跑一串技能，上一步产出喂给下一步）</h3>
        <button type="button" onClick={() => setEditing({ def: emptyDef(), isNew: true })} className={smallButton}>
          新建工作流
        </button>
      </div>
      {error && <p role="alert" className="pb-2 text-caption text-danger">{error}</p>}
      {list?.errors.length ? (
        <p role="alert" className="mb-2 rounded-sm border border-line bg-warning-soft px-2.5 py-1.5 text-caption leading-relaxed text-warning">
          {list.errors.length} 个工作流定义加载失败，已跳过：
          {list.errors.join('；')}
        </p>
      ) : null}

      {list !== null && list.items.length === 0 && list.errors.length === 0 && (
        <p className="py-2 text-small leading-relaxed text-faint">还没有工作流。点「新建工作流」：选一串已启用的技能、填参数模板（可引用上一步产出）、保存后一键运行。</p>
      )}

      <div>
        {list?.items.map(wf => (
          <div key={wf.name} className="border-b border-line-soft py-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 truncate text-body-lg text-ink">{wf.name}</span>
              <span className="flex-none rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">
                {wf.steps.length} 步 · {wf.runtime}
              </span>
              <span className="ml-auto flex flex-none items-center gap-1.5">
                <button type="button" onClick={() => run(wf.name)} className={cls(smallButton, 'font-medium text-accent-ink')}>
                  运行
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenRuns(cur => (cur === wf.name ? null : wf.name))
                    if (openRuns !== wf.name) loadRuns(wf.name)
                  }}
                  className={smallButton}
                >
                  历史
                </button>
                <button type="button" onClick={() => setEditing({ def: structuredClone(wf), isNew: false })} className={smallButton}>
                  编辑
                </button>
                <button
                  type="button"
                  onClick={() => remove(wf.name)}
                  className={cls(smallButton, confirmRemove === wf.name && 'border-danger font-medium text-danger')}
                >
                  {confirmRemove === wf.name ? '再点一次确认删除' : '删除'}
                </button>
              </span>
            </div>
            {wf.description && <p className="mt-1 text-small leading-relaxed text-faint">{wf.description}</p>}
            <p className="mt-1 text-caption text-faint">
              {wf.steps.map((s, i) => `${i + 1}. ${s.skill}`).join(' → ')}
            </p>
            {openRuns === wf.name && (
              <div className="mt-2 space-y-2">
                {(runs[wf.name] ?? []).map(rec => (
                  <RunRow key={rec.id} rec={rec} onRerun={(r, i) => rerun(wf.name, r.id, i)} />
                ))}
                {(runs[wf.name] ?? []).length === 0 && <p className="text-caption text-faint">还没跑过。</p>}
              </div>
            )}
          </div>
        ))}
      </div>
      <p className="pt-2 text-caption text-faint">
        每步是一次 claude/codex CLI 只读会话（不写文件）；写盘仍要走 AI 面板的 Diff 确认。运行历史保留最近 50 次，失败步可单独重跑（从该步续跑）。
      </p>
    </div>
  )
}
