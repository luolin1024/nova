import { useEffect, useState } from 'react'
import { backend, type HomeOverview } from '../lib/backend'
import { RUN_STATE_DOT, RUN_STATE_LABELS } from '../lib/orchestrator'
import { cls } from '../lib/store'

/** Home 视图最小版（work-os.md §B AI Workspace / §J-3）：进行中 Run / 待确认经验 / 最近成果，三块。
 * 数据全部来自 home_overview（Rust 侧装配）；挂载时先 run_sweep 清扫上次进程留下的执行中运行。
 * 待确认经验 = 完成但未过 Learn 确认门的运行（防污染红线：未确认零落库，无从单列）。 */

interface Props {
  root: string
  /** 打开成果 / 经验 md（切回知识库视图并打开该篇） */
  onOpenDoc(path: string): void
  /** 跳到项目视图（处理运行 / 提炼经验）；official.projects 停用时为 undefined（入口随注册表摘除） */
  onOpenProjects?(): void
}

const stateChip = (state: string) => (
  <span className="inline-flex flex-none items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
    <span className={cls('h-1.5 w-1.5 rounded-full', RUN_STATE_DOT[state] ?? 'bg-faint')} />
    {RUN_STATE_LABELS[state] ?? state}
  </span>
)

export function HomeView({ root, onOpenDoc, onOpenProjects }: Props) {
  const [data, setData] = useState<HomeOverview | null>(null)
  useEffect(() => {
    if (!root) return
    let alive = true
    void backend
      .runSweep(root)
      .catch(() => 0)
      .then(() => backend.homeOverview(root))
      .then(v => {
        if (alive) setData(v)
      })
      .catch(() => {
        if (alive) setData({ active_runs: [], pending_learning: [], recent_artifacts: [] })
      })
    return () => {
      alive = false
    }
  }, [root])

  const empty = data !== null && data.active_runs.length === 0 && data.pending_learning.length === 0 && data.recent_artifacts.length === 0

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="主页视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">主页</h2>
        <span className="text-small text-faint">进行中的工作、待确认的经验、最近的成果，都在这里</span>
      </div>

      {empty && (
        <div className="rounded-md border border-line bg-panel p-4">
          <p className="text-small text-muted">现在没有进行中的运行，也没有待确认的经验。</p>
          <p className="mt-1 text-small text-faint">到项目里选一个任务点「运行」，Agent 会生成计划等你确认；完成后成果落进知识库，经验确认后下次任务自动召回。</p>
          {onOpenProjects && (
            <button type="button" onClick={onOpenProjects} className="mt-3 rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
              去项目
            </button>
          )}
        </div>
      )}

      {data === null && <p className="text-small text-faint">加载中…</p>}

      {data !== null && data.active_runs.length > 0 && (
        <section className="mb-7">
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-title font-semibold text-ink">进行中的运行</h3>
            <span className="text-small text-faint">{data.active_runs.length} 个</span>
          </div>
          <ul className="space-y-2">
            {data.active_runs.map(r => (
              <li key={r.id}>
                <button type="button" onClick={onOpenProjects} disabled={!onOpenProjects} className="block w-full rounded-md border border-line bg-panel px-3.5 py-2.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{r.goal}</span>
                    {stateChip(r.state)}
                  </div>
                  <div className="mt-1 text-caption text-faint tabular-nums">{new Date(r.updated_at * 1000).toLocaleString()} · 点击进入项目处理</div>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data !== null && data.pending_learning.length > 0 && (
        <section className="mb-7">
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-title font-semibold text-ink">待确认的经验</h3>
            <span className="text-small text-faint">{data.pending_learning.length} 个运行完成待提炼</span>
          </div>
          <ul className="space-y-2">
            {data.pending_learning.map(r => (
              <li key={r.id}>
                <button type="button" onClick={onOpenProjects} disabled={!onOpenProjects} className="block w-full rounded-md border border-line bg-panel px-3.5 py-2.5 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{r.goal}</span>
                    {stateChip(r.state)}
                  </div>
                  <div className="mt-1 text-caption text-faint">成果已落盘 · 点进项目提炼经验卡并确认入库</div>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data !== null && data.recent_artifacts.length > 0 && (
        <section className="mb-7">
          <div className="mb-2 flex items-baseline gap-3">
            <h3 className="text-title font-semibold text-ink">最近成果</h3>
            <span className="text-small text-faint">{data.recent_artifacts.length} 条</span>
          </div>
          <ul className="space-y-1">
            {data.recent_artifacts.map(a => (
              <li key={a.id} className="flex items-center gap-2 rounded-sm border border-line bg-panel px-2.5 py-1.5">
                <button type="button" onClick={() => onOpenDoc(a.path)} className="min-w-0 flex-1 truncate text-left text-small text-ink hover:text-accent-ink" title={`${a.path}（点击打开）`}>
                  {a.title || a.path}
                </button>
                <span className="flex-none text-caption text-faint">{a.path}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
