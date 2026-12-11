import type { ReactNode } from 'react'
import { cls } from '../../lib/store'
import type { AppSettings } from '../../lib/backend'

/** 设置行：左侧标题 + 说明，右侧固定宽度的控件 */
export function Row({ label, labelledBy, hint, children }: { label: string; labelledBy: string; hint: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-6 border-b border-line-soft py-3.5 last:border-b-0">
      <div className="min-w-0">
        <p id={labelledBy} className="text-body-lg text-ink">
          {label}
        </p>
        <p className="mt-0.5 text-caption text-faint">{hint}</p>
      </div>
      <div className="w-56 flex-none">{children}</div>
    </div>
  )
}

export function GroupTitle({ children }: { children: ReactNode }) {
  return <h3 className="pb-2.5 pt-2 text-label font-semibold text-faint">{children}</h3>
}

export function Later({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-line bg-paper-deep px-3 py-2.5 text-small leading-relaxed text-faint">{children}</div>
  )
}

export function Segmented({
  labelledBy,
  options,
  value,
  onChange,
}: {
  labelledBy: string
  options: { key: string; text: string; disabled?: boolean; title?: string }[]
  value: string
  onChange(value: string): void
}) {
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="flex rounded-sm border border-line bg-paper p-0.5">
      {options.map(o => (
        <button
          key={o.key}
          type="button"
          role="radio"
          aria-checked={o.key === value}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.key)}
          className={cls(
            'flex-1 rounded-xs px-2 py-1 text-label transition-colors duration-(--nova-duration-fast) ease-standard',
            o.key === value ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted hover:text-ink',
            o.disabled && 'cursor-not-allowed opacity-45 hover:text-muted',
          )}
        >
          {o.text}
        </button>
      ))}
    </div>
  )
}

/** 库内相对路径：非空、不含反斜杠或盘符、没有 `..` 段 */
export function folderError(value: string): string | null {
  const v = value.trim()
  if (!v) return '不能为空'
  if (/[\\:]/.test(v)) return '不能包含反斜杠或盘符'
  if (v.split('/').some(seg => seg === '..')) return '不能包含 ..'
  return null
}

/** ISO 时间 → 本地短格式（冷静期到期、设备活跃时间）；非法输入返回空串 */
export function fmtTime(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString()
}

/** 账本秒级时间戳 → 本地短格式 */
export function fmtSyncTime(at: number | null): string {
  if (!at) return ''
  return fmtTime(new Date(at * 1000).toISOString())
}

export const inputClass =
  'h-8 w-full rounded-sm border border-line bg-panel px-2 text-body text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint'

export type { AppSettings }
