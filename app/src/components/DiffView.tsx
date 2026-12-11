import { useEffect, useMemo, useState } from 'react'
import { applyPieces, diffPieces, type Piece } from '../lib/diff'
import { cls } from '../lib/store'
import type { ReviewNote } from '../lib/chatCommands'

interface Props {
  title: string
  /** 改动前的文字 */
  before: string
  /** 改动后的文字 */
  after: string
  /**
   * review：AI 起草的内容，逐块接受或拒绝，点「应用」才生效（ADR-021）；
   * compare：版本对比，只读，可以整篇恢复成 `after`；
   * conflict：同步冲突对比（B1），三选一——保留本地 / 保留远端 / 保留双份，经 onPick 交回选择。
   */
  mode: 'review' | 'compare' | 'conflict'
  /** review：最终文字（null = 取消，什么都不改）；compare：点了「恢复此版本」就交出 `after`，关闭交出 null */
  onDone: (text: string | null) => void
  /** 仅 conflict 模式：三选一的取舍结果 */
  onPick?: (choice: 'local' | 'remote' | 'both') => void
  /** conflict 模式取舍进行中：按钮禁用、Esc/点遮罩不再关闭（落盘是异步的） */
  busy?: boolean
  /**
   * 行批注（ChatReview PRD M2，裁定补充节 2：仅 review 模式启用）：提供 target 时变更行可加批注 pin，
   * 顶部收集条显示「N 条批注」与「反馈给 Agent」——收集到的批注经 onFeedback 交回调用方
   * （划线场景=组装追加指令重新生成；Run 场景=发起 follow-up Run）。批注不落盘。
   */
  feedbackTarget?: string
  onFeedback?(notes: ReviewNote[]): void
  /** review 模式隐藏「应用」按钮（成果批注等只反馈不落盘的场景） */
  applyHidden?: boolean
}

/** 一处修改：删掉的原文与换上的新文 */
type Change = Extract<Piece, { kind: 'change' }>

/** 批注输入框（行下）：Enter 存，Esc 取消；编辑既有批注时可删除 */
function NoteEditor({
  index,
  initial,
  isNew,
  onSave,
  onDelete,
  onCancel,
}: {
  index: number
  initial: string
  isNew: boolean
  onSave(text: string): void
  onDelete(): void
  onCancel(): void
}) {
  const [text, setText] = useState(initial)
  const save = () => {
    const t = text.trim()
    if (t) onSave(t)
    else onCancel()
  }
  return (
    <div className="mt-2 rounded-md border border-accent/40 bg-accent-soft p-2" aria-label={`第 ${index + 1} 处修改的批注输入`}>
      <input
        value={text}
        autoFocus
        aria-label="批注内容"
        placeholder={`对第 ${index + 1} 处修改的批注…（Enter 保存，Esc 取消）`}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            save()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
          }
        }}
        className="w-full rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
      />
      <div className="mt-1.5 flex items-center gap-2">
        <p className="min-w-0 flex-1 text-caption text-faint">Enter 保存 · Esc 取消；批注只在本会话内反馈，不落盘</p>
        {!isNew && (
          <button type="button" onClick={onDelete} className="flex-none rounded-sm px-2 py-0.5 text-caption text-muted hover:text-danger">
            删除批注
          </button>
        )}
        <button type="button" onClick={save} className="flex-none rounded-sm bg-accent-solid px-2.5 py-0.5 text-caption font-medium text-inverse hover:bg-accent-hover">
          保存
        </button>
      </div>
    </div>
  )
}

function ChangeBlock({
  change,
  accepted,
  onToggle,
  note,
  onAnnotate,
}: {
  change: Change
  accepted: boolean
  onToggle(next: boolean): void
  note: string | null
  onAnnotate?(): void
}) {
  return (
    <span className="group/ch inline">
      <span
        role="group"
        aria-label={`第 ${change.index + 1} 处修改${note ? '（已批注）' : ''}`}
        className="mr-0.5 inline-flex align-middle rounded-sm border border-line bg-panel"
      >
        <button
          type="button"
          aria-label="接受这一处"
          aria-pressed={accepted}
          onClick={() => onToggle(true)}
          className="h-5 w-5 text-caption leading-none disabled:opacity-30"
        >
          ✓
        </button>
        <button
          type="button"
          aria-label="拒绝这一处"
          aria-pressed={!accepted}
          onClick={() => onToggle(false)}
          className="h-5 w-5 text-caption leading-none"
        >
          ✕
        </button>
        <button
          type="button"
          aria-label={note ? '编辑批注' : '加批注'}
          title={note ? `批注：${note}` : '加批注'}
          aria-pressed={!!note}
          onClick={() => onAnnotate?.()}
          className={cls(
            'h-5 w-5 text-caption leading-none',
            note ? 'bg-accent-soft text-accent-ink' : 'text-faint opacity-0 transition-opacity duration-(--nova-duration-fast) group-hover/ch:opacity-100',
          )}
        >
          ✎
        </button>
      </span>
      {change.before && (
        <span className={cls(accepted ? 'bg-diff-del text-faint line-through' : 'text-ink')}>{change.before}</span>
      )}
      {change.after && <span className={cls(!accepted ? 'bg-diff-add text-faint line-through' : 'bg-diff-add text-ink')}>{change.after}</span>}
    </span>
  )
}

/**
 * 差异视图：AI 写入前的确认，以及历史版本对比（VER-DIFF-01）共用。
 * 默认每一处修改都是「接受」；用户逐处拒绝后再点应用，落盘的只有接受的部分。
 * review 模式且给了 feedbackTarget 时变更行可加批注（ChatReview M2）：行下输入框、行号（✎ 徽标）实心高亮、
 * 顶部「N 条批注」收集条 +「反馈给 Agent」；compare / conflict 不出现批注按钮（裁定补充节 2）。
 */
export function DiffView({ title, before, after, mode, onDone, onPick, busy = false, feedbackTarget, onFeedback, applyHidden = false }: Props) {
  const pieces = useMemo(() => diffPieces(before, after), [before, after])
  const changes = useMemo(() => pieces.filter((p): p is Change => p.kind === 'change'), [pieces])
  const [accepted, setAccepted] = useState<Set<number>>(() => new Set(changes.map(c => c.index)))
  /** 行批注（仅 review + feedbackTarget）：change.index → 批注文本；会话内即时反馈语义，不落盘 */
  const [notes, setNotes] = useState<Record<number, string>>({})
  /** 正在编辑的批注（change.index；initial 为空 = 新增） */
  const [draft, setDraft] = useState<{ index: number; initial: string } | null>(null)
  const annotatable = mode === 'review' && !!feedbackTarget && !!onFeedback

  const toggle = (index: number, next: boolean) =>
    setAccepted(prev => {
      const set = new Set(prev)
      if (next) set.add(index)
      else set.delete(index)
      return set
    })

  const result = () => applyPieces(pieces, i => accepted.has(i))

  /** 收集条交给调用方（划线场景组装追加指令；Run 场景发起 follow-up Run） */
  const feedback = () => {
    if (!onFeedback) return
    const list = changes
      .filter(c => notes[c.index]?.trim())
      .map(c => ({ index: c.index, text: notes[c.index].trim(), quote: `${c.before}→${c.after}`.slice(0, 120) }))
    if (list.length > 0) onFeedback(list)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        // 批注输入开着：Esc 只取消批注，不顺手关掉整个 Diff
        if (draft) {
          setDraft(null)
          return
        }
        if (!busy) onDone(null)
      } else if (mode === 'review' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        onDone(result())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accepted, pieces, mode, onDone, busy, draft])

  const noteCount = Object.values(notes).filter(t => t.trim()).length

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onDone(null)
      }}
      className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5"
    >
      <div className="nova-fade-in flex h-[min(80vh,720px)] w-full max-w-220 flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-overlay">
        <header className="flex h-12 flex-none items-center gap-3 border-b border-line-soft px-5">
          <h2 className="text-body-lg font-semibold text-ink">{title}</h2>
          <span className="text-caption text-faint tabular-nums">
            {changes.length ? `${changes.length} 处修改` : '没有改动'}
          </span>
          {mode === 'review' && changes.length > 0 && (
            <span className="ml-auto flex items-center gap-1">
              {/* 批注收集条（PRD §3）：N>0 时显示「反馈给 Agent」 */}
              {annotatable && noteCount > 0 && (
                <>
                  <span aria-label="批注收集" className="rounded-full border border-accent/40 bg-accent-soft px-2 py-0.5 text-caption text-accent-ink">
                    {noteCount} 条批注
                  </span>
                  <button
                    type="button"
                    onClick={feedback}
                    className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
                  >
                    反馈给 Agent
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setAccepted(new Set(changes.map(c => c.index)))}
                className="rounded-sm px-2 py-1 text-small text-muted hover:bg-hover hover:text-ink"
              >
                全部接受
              </button>
              <button
                type="button"
                onClick={() => setAccepted(new Set())}
                className="rounded-sm px-2 py-1 text-small text-muted hover:bg-hover hover:text-ink"
              >
                全部拒绝
              </button>
            </span>
          )}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="whitespace-pre-wrap text-body leading-loose text-ink">
            {pieces.map(p =>
              p.kind === 'same' ? (
                p.text
              ) : mode === 'review' ? (
                <ChangeBlock
                  key={p.index}
                  change={p}
                  accepted={accepted.has(p.index)}
                  onToggle={next => toggle(p.index, next)}
                  note={annotatable ? (notes[p.index]?.trim() ?? null) : null}
                  onAnnotate={annotatable ? () => setDraft({ index: p.index, initial: notes[p.index] ?? '' }) : undefined}
                />
              ) : (
                <span key={p.index}>
                  {p.before && <span className="bg-diff-del text-faint line-through">{p.before}</span>}
                  {p.after && <span className="bg-diff-add text-ink">{p.after}</span>}
                </span>
              ),
            )}
          </p>
          {/* 批注输入（行下）：新增与编辑共用；Enter 存 / Esc 取消 / 编辑时可删 */}
          {draft && annotatable && (
            <NoteEditor
              index={draft.index}
              initial={draft.initial}
              isNew={!!notes[draft.index]}
              onSave={text =>
                setNotes(prev => {
                  const next = { ...prev, [draft.index]: text }
                  setDraft(null)
                  return next
                })
              }
              onDelete={() =>
                setNotes(prev => {
                  const next = { ...prev }
                  delete next[draft.index]
                  setDraft(null)
                  return next
                })
              }
              onCancel={() => setDraft(null)}
            />
          )}
        </div>

        <footer className="flex flex-none items-center justify-end gap-2 border-t border-line-soft px-5 py-3">
          {mode === 'conflict' ? (
            <>
              <p className="min-w-0 flex-1 truncate text-caption text-faint">
                本地＝当前正文 · 远端＝冲突副本；两份都在，内容未丢
              </p>
              {(
                [
                  ['local', '保留本地'],
                  ['remote', '保留远端'],
                  ['both', '保留双份'],
                ] as const
              ).map(([choice, label]) => (
                <button
                  key={choice}
                  type="button"
                  disabled={busy || !onPick}
                  aria-busy={busy}
                  onClick={() => onPick?.(choice)}
                  className={cls(
                    'rounded-sm px-3 py-1.5 text-body font-medium transition-colors duration-(--nova-duration-fast) ease-standard disabled:opacity-45',
                    choice === 'remote'
                      ? 'bg-accent-solid text-inverse hover:bg-accent-hover'
                      : 'border border-line bg-paper text-ink hover:border-accent hover:text-accent-ink',
                  )}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                disabled={busy}
                onClick={() => onDone(null)}
                className="rounded-sm border border-line bg-panel px-3.5 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
              >
                关闭
                <span className="ml-1 text-caption text-faint">Esc</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onDone(null)}
                className="rounded-sm border border-line bg-panel px-3.5 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                {mode === 'review' ? '取消' : '关闭'}
                <span className="ml-1 text-caption text-faint">Esc</span>
              </button>
              {mode === 'review' ? (
                applyHidden ? null : (
                  <button
                    type="button"
                    onClick={() => onDone(result())}
                    className="rounded-sm bg-accent-solid px-3.5 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
                  >
                    应用
                    <span className="ml-1 text-caption text-inverse opacity-70">Ctrl+Enter</span>
                  </button>
                )
              ) : (
                <button
                  type="button"
                  onClick={() => onDone(after)}
                  className="rounded-sm bg-accent-solid px-3.5 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
                >
                  恢复此版本
                </button>
              )}
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
