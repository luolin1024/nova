import { useState } from 'react'
import type { NoteMeta, ResearchTask } from '../lib/backend'
import { citedNumbersOf } from '../lib/research'
import { cls, getState, toast } from '../lib/store'
import { openLink } from '../lib/openLink'
import { AiMarkdown } from './AiMarkdown'
import { sanitizeMd } from '../lib/aiMarkdown'
import { type ResearchStep } from '../lib/research'

interface Props {
  task: ResearchTask
  /** 本次会话的编排步骤（进行中内联渲染；重开坞后为空） */
  steps: ResearchStep[]
  /** 有编排流在跑（同库同时至多 1 条研究）：按钮禁用 */
  busy: boolean
  metas: NoteMeta[]
  onOpen(path: string, heading: string | null): void
  /** 回答澄清 → 回 running 带答案重拆续跑（一轮为限；回答随任务落库 T-156） */
  onClarify(answer: string): void
  /** 报告预览确认落盘（DiffView 在上层承载） */
  onPreviewReport(): void
  onCancel(): void
  /** failed 重试 / interrupted 重新执行（自最近持久化阶段续跑） */
  onRetry(): void
  /** 终态后再次研究：预填原问题新建任务 */
  onAgain(): void
  /** 缺 Key 失败卡深链 设置 → 智能体 → 研究搜索（与 AIPanel 去配置同一入口） */
  onOpenSettings?(tab?: string): void
}

const STATE_TEXT: Record<ResearchTask['state'], string> = {
  pending: '准备开始',
  running: '进行中',
  waiting_confirmation: '待确认',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

const STAGE_TEXT: Record<ResearchTask['stage'], string> = {
  breakdown: '拆解问题',
  retrieval: '检索来源',
  report: '生成报告',
}

/**
 * 研究任务卡（W1，PRD：任务卡在对话流内；步骤展示沿折叠细节 UI）。
 * T-146 对标 Codex：拆解不再确认——完成即自主检索（缺信息时澄清一轮）；唯一确认闸门 = 报告
 * 预览 → Diff 落盘（waiting_confirmation，硬规则 9.3）。进行中给「停止」：生成中随时终止。
 * 来源卡 = 标题 + 域名 + 印证标记；报告引用编号点击跳来源卡，外链走系统浏览器。
 */
export function ResearchCard({ task, steps, busy, metas, onOpen, onClarify, onPreviewReport, onCancel, onRetry, onAgain, onOpenSettings }: Props) {
  /** 澄清回答草稿（提交即清空；卡片按 task.id 键控重挂载，跨任务不串） */
  const [answer, setAnswer] = useState('')
  const submitClarify = () => {
    const v = answer.trim()
    if (busy || !v) return
    setAnswer('')
    onClarify(v)
  }

  const active = task.state === 'pending' || task.state === 'running'
  const needsKey = task.error.includes('密钥') || task.error.includes('Key')
  const reportCited = citedNumbersOf(task.report_draft, task.sources.length)
  const resolveWiki = (target: string): string | null => {
    const stem = (p: string) => (p.split('/').pop() ?? p).replace(/\.md$/i, '')
    const meta = metas.find(m => m.title === target.trim()) ?? metas.find(m => stem(m.path) === target.trim())
    return meta?.path ?? null
  }

  return (
    <div className="mb-3 rounded-lg border border-line bg-panel px-3 py-2.5" aria-label={`研究任务：${task.question}`}>
      <div className="flex flex-none items-center gap-2">
        <span
          className={cls(
            'rounded-full border px-2 py-0.5 text-caption',
            active && 'border-accent text-accent-ink',
            task.state === 'failed' && 'border-danger text-danger',
            task.state === 'completed' && 'border-line text-faint',
            task.state === 'cancelled' && 'border-line text-faint',
          )}
        >
          研究 · {task.state === 'waiting_confirmation' && task.stage === 'breakdown' ? '等澄清' : STATE_TEXT[task.state]}
          {active && ` · ${STAGE_TEXT[task.stage]}`}
        </span>
        <span className="ml-auto flex-none text-caption text-faint tabular-nums">
          {task.sources.length > 0 && `${task.sources.length} 来源`}
          {task.sources.length > 0 && task.sources.some(s => s.corroborated) && ' · 含多源印证'}
        </span>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap text-small leading-relaxed text-ink">{task.question}</p>

      {/* 澄清 Q&A 回放（T-156）：问题与已答状态随任务落库——重启清扫转 failed 后卡面仍可回放 */}
      {task.state === 'failed' && task.clarify_question && (
        <div className="mt-2 rounded-md border border-line bg-paper-deep px-2.5 py-2">
          <p className="text-caption text-faint">澄清问题</p>
          <p className="mt-0.5 whitespace-pre-wrap text-small leading-relaxed text-ink">{task.clarify_question}</p>
          {task.clarify_answer ? (
            <>
              <p className="mt-1.5 text-caption text-faint">你的回答</p>
              <p className="mt-0.5 whitespace-pre-wrap text-small leading-relaxed text-ink">{task.clarify_answer}</p>
            </>
          ) : (
            <p className="mt-1.5 text-caption text-faint">尚未回答；重新执行后如仍缺信息会再次询问。</p>
          )}
        </div>
      )}
      {/* 失败 / 中断（AC7）：原因 + 重新执行入口；中断有副文案 */}
      {task.state === 'failed' && (
        <div className="mt-2 rounded-md border border-line bg-paper-deep px-2.5 py-2">
          <p role="alert" className="text-small leading-relaxed text-danger">{task.error}</p>
          {/* UiuxW8 P3-a：中断时 error 主行常为同句，判重跳过副文案避免双现 */}
          {task.interrupted && !task.error.includes('中断') && <p className="mt-0.5 text-caption text-faint">上次研究任务因应用退出中断。</p>}

          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy} onClick={onRetry} className={primaryBtn}>
              重新执行
            </button>
            {needsKey && (
              <button type="button" onClick={() => onOpenSettings?.('research')} className={cls(ghostBtn, 'flex-none')}>
                去 设置 → 智能体 → 研究搜索 配 Key
              </button>
            )}

          </div>
        </div>
      )}
      {task.state === 'cancelled' && (
        <div className="mt-2 flex items-center gap-2">
          <span className="text-caption text-faint">任务已取消。</span>
          <button type="button" disabled={busy} onClick={onAgain} className={ghostBtn}>
            再次研究
          </button>
        </div>
      )}
      {task.state === 'completed' && (
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={() => onOpen(task.saved_path, null)} className={cls(primaryBtn, 'flex-none whitespace-nowrap')}>
            打开报告笔记
          </button>
          <span className="min-w-0 truncate text-caption text-faint" title={task.saved_path}>{task.saved_path}</span>
          <button type="button" disabled={busy} onClick={onAgain} className={cls(ghostBtn, 'flex-none')}>
            再次研究
          </button>
        </div>
      )}

      {/* 进行中：一行进度 + 编排步骤 + 停止（Codex 口径①：生成中随时终止，任一挂载面可停） */}
      {active && (
        <div className="mt-2 flex items-center gap-2">
          <p className="min-w-0 flex-1 text-small text-accent-ink" role="status">
            {STAGE_TEXT[task.stage]}中…
            {task.stage === 'retrieval' && task.sources.length > 0 && `（已收集 ${task.sources.length} 个来源）`}
          </p>
          <button type="button" onClick={onCancel} className={cls(ghostBtn, 'flex-none')}>
            停止
          </button>
        </div>
      )}
      {steps.length > 0 && task.state !== 'completed' && (
        <ol aria-label="研究步骤" className="mt-2 space-y-1">
          {steps.map((s, i) => (
            <li key={i} className="rounded-md border border-line bg-paper-deep px-2 py-1.5 text-caption">
              <span className={cls('font-medium', s.ok ? 'text-accent-ink' : 'text-warning')}>{s.ok ? '步骤' : '步骤失败'} · {s.label}</span>
              <div className="mt-0.5 whitespace-pre-wrap break-all leading-relaxed text-faint">{s.detail}</div>
            </li>
          ))}
        </ol>
      )}

      {/* 缺信息澄清（T-146 新建，唯一停在 breakdown 的场景）：一轮问答，答后自主续跑 */}
      {task.state === 'waiting_confirmation' && task.stage === 'breakdown' && (
        <div className="mt-2">
          <p className="whitespace-pre-wrap text-small leading-relaxed text-ink">
            {task.clarify_question || '研究在等你的补充信息后继续。'}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <input
              value={answer}
              onChange={e => setAnswer(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitClarify()
              }}
              placeholder="补充信息后继续…"
              aria-label="澄清回答"
              className="h-8 min-w-0 flex-1 rounded-sm border border-line bg-paper px-2 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard placeholder:text-faint focus:border-accent"
            />
            <button type="button" disabled={busy || !answer.trim()} onClick={submitClarify} className={cls(primaryBtn, 'flex-none')}>
              继续研究
            </button>
            <button type="button" disabled={busy} onClick={onCancel} className={cls(ghostBtn, 'flex-none')}>
              取消任务
            </button>
          </div>
        </div>
      )}

      {/* 闸门二：报告确认（报告卡 + 来源卡；DiffView 在上层） */}
      {task.state === 'waiting_confirmation' && task.stage === 'report' && (
        <div className="mt-2">
          {task.report_draft ? (
            <>
              <div className="rounded-md border border-line bg-paper-deep px-2.5 py-2 text-small leading-relaxed text-ink">
                <AiMarkdown
                  blocks={sanitizeMd(task.report_draft)}
                  resolveWiki={resolveWiki}
                  onOpenWiki={onOpen}
                  onMissingWiki={t => toast(`「${t}」还没有这篇笔记，可先新建同名文档，之后点击即可跳转`)}
                  onExternal={(url, shift) => void openLink(url, getState().settings, shift)}
                />
              </div>
              {/* 报告引用编号 → 跳来源卡（AC11）；编号来自剔除后的草稿 */}
              {reportCited.length > 0 && (
                <ul aria-label="报告引用" className="mt-1.5 flex flex-wrap gap-1.5">
                  {reportCited.map(n => (
                    <li key={n}>
                      <button
                        type="button"
                        onClick={() => document.getElementById(`research-src-${task.id}-${n}`)?.scrollIntoView({ block: 'nearest' })}
                        className="rounded-md border border-line bg-panel px-2 py-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                      >
                        [{n}] {task.sources[n - 1]?.domain ?? ''}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="text-small text-faint">报告草稿为空。</p>
          )}
          <div className="mt-2 flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={onCancel} className={ghostBtn}>
              取消任务
            </button>
            <button type="button" disabled={busy || !task.report_draft} onClick={onPreviewReport} className={primaryBtn}>
              报告预览，确认落盘
            </button>
          </div>
        </div>
      )}

      {/* 来源卡（AC11：域名 + 印证标记 + 抓取态） */}
      {task.sources.length > 0 && (task.state !== 'failed' || task.stage !== 'breakdown') && (
        <ul aria-label="来源" className="mt-2 space-y-1">
          {task.sources.map((s, i) => (
            <li key={s.url} id={`research-src-${task.id}-${i + 1}`} className="rounded-md border border-line bg-paper-deep px-2 py-1.5 text-caption">
              <div className="flex items-center gap-1.5">
                <span className="flex-none text-faint tabular-nums">[{i + 1}]</span>
                <button
                  type="button"
                  title={`在浏览器打开 ${s.url}`}
                  onClick={ev => void openLink(s.url, getState().settings, ev.shiftKey)}
                  className="min-w-0 flex-1 truncate text-left text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
                >
                  {s.title || s.url}
                </button>
                <span className="flex-none text-faint">{s.domain}</span>
                <span className={cls('flex-none rounded-full border px-1.5 py-px', s.corroborated ? 'border-accent text-accent-ink' : 'border-line text-faint')}>
                  {s.corroborated ? '多源印证' : '单源'}
                </span>
                <span className="flex-none text-faint" title={s.fetched ? '已抓取正文' : '仅搜索摘要（抓取失败或未抓取）'}>
                  {s.fetched ? '正文' : '摘要'}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const primaryBtn =
  'rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45'
const ghostBtn =
  'rounded-sm border border-line bg-panel px-3 py-1.5 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'
