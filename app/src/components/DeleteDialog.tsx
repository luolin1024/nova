import { useEffect, useRef } from 'react'
import { FloatCard } from './FloatCard'

/**
 * 删除确认卡（FloatCard 原语，2026-12-11 重建）：
 * - 配置矩阵：删除二次确认=关 → 根本不进本组件（FileTree 直接执行）；=开 → 本卡确认。
 * - 无全屏遮罩（负责人裁定：删除是常规操作，不做整屏灰罩）；点卡片外 / Esc 取消。
 * - 语义（负责人裁定）：permanent = 移入系统回收站（Windows，可系统还原），不进应用 .trash；
 *   trash = 移入应用回收站（.trash），可在应用内还原。
 * - 批量（Shift+点选选区）：一次确认列 N 项；单篇反链数只在单删时显示。
 */
export function DeleteDialog({
  names,
  backlinks,
  permanent,
  onCancel,
  onConfirm,
}: {
  /** 删除目标（基名）：单项 = 常规单删卡；多项 = 批量一次确认 */
  names: string[]
  /** 指向它的笔记数（与悬空链接重建同源的统计；null = 还没查到；批量不显示） */
  backlinks: number | null
  permanent: boolean
  onCancel(): void
  onConfirm(): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  const multi = names.length > 1
  const count = !multi && backlinks !== null && backlinks > 0 ? ` ${backlinks} 篇笔记链接到它。` : ''
  const consequence = permanent
    ? '将移入系统回收站（Windows），可在系统中还原；不进入应用回收站。'
    : '将移入应用回收站（.trash），可在应用内还原。'
  return (
    <FloatCard labelledBy="nova-delete-title" onClose={onCancel}>
      <div ref={ref} onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          onConfirm()
        }
      }}>
        <div className="px-5 pb-1 pt-4">
          <h2 id="nova-delete-title" className="text-title font-semibold text-ink">
            {multi ? `删除这 ${names.length} 项？` : `删除「${names[0]}」？`}
          </h2>
          <p className="mt-2 text-small leading-relaxed text-muted">
            {consequence}
            {count}
          </p>
        </div>
        {multi && (
          <ul className="mx-5 mb-1 max-h-40 overflow-y-auto rounded-sm border border-line-soft px-2 py-1 text-small text-muted">
            {names.map((n, i) => (
              <li key={`${n}-${i}`} className="truncate py-0.5">{n}</li>
            ))}
          </ul>
        )}
        <div className="flex flex-none justify-end gap-2 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-sm border border-line px-3 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
          >
            取消
          </button>
          <button
            type="button"
            autoFocus
            onClick={onConfirm}
            className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
          >
            {permanent ? (multi ? `永久删除 ${names.length} 项` : '永久删除') : multi ? `移入回收站 ${names.length} 项` : '移入回收站'}
          </button>
        </div>
      </div>
    </FloatCard>
  )
}
