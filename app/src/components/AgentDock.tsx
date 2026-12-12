// T-54 全局运行坞：运行中的 agent 任务以状态块悬浮右下角（任务文本 / 已运行时长 /
// 步骤流截取 / 停止钮），任意界面可见、不遮挡正文编辑；点击状态块聚焦 AI 标签页里
// 对应的运行卡。无运行任务时整坞隐没（零占用）。
import { useEffect, useState } from 'react'
import { backend, onAgentTask, type AgentTaskEvent, type AgentTaskView } from '../lib/backend'
import { reduceAgentEvent } from '../lib/agentTasks'

/** 秒 → m:ss（已运行时长走字） */
const fmtElapsed = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

export function AgentDock({ onFocus, lift = false }: { onFocus(id: string): void; /** AI 页/AI 坞 composer 在右下时让位（T-98⑧）：坞整体上移到输入区上方 */ lift?: boolean }) {
  const [tasks, setTasks] = useState<AgentTaskView[]>([])
  const [roots, setRoots] = useState<Record<string, string>>({})
  const [, setTick] = useState(0)

  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onAgentTask((p: AgentTaskEvent) => {
      if (p.type === 'spawn' && p.root) setRoots(prev => ({ ...prev, [p.task_id]: p.root! }))
      setTasks(prev => reduceAgentEvent(prev, p))
    }).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [])

  // 有运行任务才每秒走字（时长 = now - Rust created_at）
  const running = tasks.filter(t => t.state === 'running')
  useEffect(() => {
    if (running.length === 0) return
    const timer = window.setInterval(() => setTick(n => n + 1), 1000)
    return () => window.clearInterval(timer)
  }, [running.length])

  /** 停止：与 AIPanel 同口径——杀子进程 + 本地乐观置 killed（终态事件可覆盖） */
  const stop = (id: string) => {
    void backend.agentKill(roots[id] ?? '', id).then(ok => {
      if (ok) setTasks(prev => prev.map(t => (t.id === id && t.state === 'running' ? { ...t, state: 'killed', ended_at: Math.floor(Date.now() / 1000) } : t)))
    })
  }

  if (running.length === 0) return null
  return (
    <div
      aria-label="Agent 运行坞"
      className={`nova-fade-in fixed right-4 ${lift ? 'bottom-44' : 'bottom-10'} z-(--nova-z-overlay) flex w-72 flex-col gap-2`}
    >
      {running.map(t => {
        const last = t.steps.at(-1)
        const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - t.created_at)
        return (
          <div
            key={t.id}
            role="button"
            tabIndex={0}
            aria-label={`运行中：${t.task}（点击聚焦运行卡）`}
            onClick={() => onFocus(t.id)}
            onKeyDown={e => {
              if (e.key === 'Enter') onFocus(t.id)
            }}
            className="cursor-pointer rounded-lg border border-line bg-panel px-3 py-2 shadow-card outline-none hover:border-accent focus-visible:border-accent"
          >
            <div className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 flex-none animate-pulse rounded-full bg-accent" aria-hidden />
              <span className="truncate text-caption font-medium text-ink">{t.task}</span>
              <span className="ml-auto flex-none text-caption text-faint tabular-nums">{fmtElapsed(elapsed)}</span>
            </div>
            <p role="status" className="mt-1 truncate text-caption text-faint">
              {last ? `${last.label} · ${last.detail}` : '启动中…'}（{t.steps.length} 步）
            </p>
            <button
              type="button"
              aria-label={`停止：${t.task}`}
              onClick={e => {
                e.stopPropagation()
                stop(t.id)
              }}
              className="mt-1.5 rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:bg-hover hover:text-danger"
            >
              停止
            </button>
          </div>
        )
      })}
    </div>
  )
}
