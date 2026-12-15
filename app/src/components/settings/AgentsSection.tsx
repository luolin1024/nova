import { useState } from 'react'
import { backend, type AppSettings } from '../../lib/backend'
import { GroupTitle, Later, inputClass } from './shared'
import { cls } from '../../lib/store'

interface Props {
  base: string
  /** 全量设置（agents_found / agents_enabled / agent_default_runtime 的读数） */
  settings: AppSettings
  /** 只传改动的字段，其余设置不被覆盖（与 SettingsDialog.onSave 同一管线） */
  onSave(patch: Partial<AppSettings>): Promise<void>
}

/**
 * T-114/T-118 智能体小节（「智能体」区块内的一节；T-129② 排在 nova-pi 配置下方、向量模型之前）：
 * 本机扫描列表（名称/版本/可用态）、重新扫描、各 agent 启停、默认运行时、内置 pi-sdk 回落说明。
 * 扫描时机：首启一次（store.boot，settings 无扫描结果时）+ 这里手动重扫；结果与启停/默认落 settings。
 */
export function AgentsSection({ base, settings, onSave }: Props) {
  const found = settings.agents_found ?? []
  const enabled = settings.agents_enabled ?? []
  const [scanning, setScanning] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)

  const rescan = () => {
    setScanning(true)
    setMsg(null)
    void backend
      .agentScan()
      .then(r =>
        onSave({ agents_found: r.found, agents_enabled: r.enabled, agent_default_runtime: r.default }).then(() =>
          setMsg(r.found.length > 0 ? `扫描完成：检测到 ${r.found.length} 个 agent` : '扫描完成：未检测到系统 agent，对话回落 nova-pi'),
        ),
      )
      .catch(e => setMsg(e instanceof Error ? e.message : String(e)))
      .finally(() => setScanning(false))
  }

  /** 启停：停用当前默认运行时则默认回落 nova-pi（后端 sanitize 同口径） */
  const toggle = (id: string, on: boolean) => {
    const next = on ? [...enabled, id] : enabled.filter(e => e !== id)
    const keepDefault = settings.agent_default_runtime ? next.includes(settings.agent_default_runtime) : true
    void onSave({ agents_enabled: next, agent_default_runtime: keepDefault ? settings.agent_default_runtime ?? null : null })
  }

  return (
    <div className="mt-2 border-t border-line-soft pt-2">
      <GroupTitle>智能体</GroupTitle>
      <p id={`${base}-agents-list`} className="sr-only">
        本机检测到的系统 agent 清单
      </p>
      {found.length === 0 ? (
        <Later>
          {scanning ? '正在扫描本机 agent（pi / Codex / Claude Code / omp / OpenCode）…' : '尚未扫描。点「重新扫描」检测本机已装的 agent（omp 探测在位、对话接入待定）；'}
        </Later>
      ) : (
        <ul aria-labelledby={`${base}-agents-list`} className="divide-y divide-line-soft rounded-sm border border-line-soft">
          {found.map(a => (
            <li key={a.id} className="flex items-center gap-2 px-2.5 py-2">
              <input
                id={`${base}-agent-${a.id}`}
                type="checkbox"
                checked={enabled.includes(a.id)}
                onChange={e => toggle(a.id, e.currentTarget.checked)}
                className="size-3.5 flex-none accent-(--accent)"
              />
              <label htmlFor={`${base}-agent-${a.id}`} className="w-28 flex-none truncate text-body text-ink" title={`${a.name}（${a.id}）`}>
                {a.name}
              </label>
              <span className="min-w-0 flex-1 truncate text-caption text-faint" title={a.path}>
                {/* UIUX-C2 建议5：tooltip 给全路径（行内只显裸文件名+版本） */}
                {a.path.split(/[\\/]/).pop()} · {a.version}
              </span>
              <span className="flex-none rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-accent-ink">
                {/* omp 适配器仅探测在位（执行待接入），对话头部同口径标「待接入」；其余扫描命中即可用 */}
                {a.id === 'omp' ? '待接入' : '可用'}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex items-center gap-2">
        <button type="button" onClick={rescan} disabled={scanning} className={cls('rounded-sm border border-line px-2 py-1 text-small text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint disabled:opacity-45')}>
          {scanning ? '扫描中…' : '重新扫描'}
        </button>
        <label htmlFor={`${base}-agent-default`} className="ml-2 text-small text-muted">
          默认运行时
        </label>
        <select
          id={`${base}-agent-default`}
          value={settings.agent_default_runtime ?? ''}
          onChange={e => void onSave({ agent_default_runtime: e.target.value || null })}
          className={cls(inputClass, 'h-7 max-w-44 text-caption')}
          title="新会话缺省的运行时（会话级可再切换）"
        >
          <option value="">nova-pi（本地模型 / BYOK）</option>
          {enabled.map(id => (
            <option key={id} value={id}>
              {(settings.agents_found ?? []).find(a => a.id === id)?.name ?? id}
            </option>
          ))}
        </select>
      </div>
      {msg && (
        <p role="status" className="mt-1.5 text-caption text-muted">
          {msg}
        </p>
      )}
      <p className="mt-2 text-caption leading-relaxed text-faint">
        会话头部可逐会话切换运行时（不重置历史）。系统没有任何 agent 时自动回落 nova-pi（本地模型 / BYOK），AI 能力始终可用；
        agent 只读工作（产文本），写盘一律经 Diff 确认。
      </p>
    </div>
  )
}
