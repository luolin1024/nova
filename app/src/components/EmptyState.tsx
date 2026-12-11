import type { ReactNode } from 'react'
import { cls } from '../lib/store'
import { BrandLogo } from './BrandMark'

interface Props {
  title: string
  desc?: ReactNode
  action?: { label: string; onClick(): void }
  /** 次操作（首启第三选项「示例库」等）：文字按钮排在主操作下方 */
  secondary?: { label: string; onClick(): void }
  /** 再一档文字操作（「新建文件夹建库」），与次操作同行排开 */
  tertiary?: { label: string; onClick(): void }
  className?: string
}

/** 空状态：标题 + 说明 + 一个主操作，纯排版不配插画 */
export function EmptyState({ title, desc, action, secondary, tertiary, className }: Props) {
  return (
    <div className={cls('flex flex-1 flex-col items-center justify-center px-6 text-center', className)}>
      {/* 品牌 logo 位（④）：双四芒星编织纹简化图形 */}
      <BrandLogo size={44} className="mb-4 text-muted" />
      <h2 className="text-headline font-semibold text-ink">{title}</h2>
      {desc && <p className="mt-2 max-w-sm text-body-lg text-muted">{desc}</p>}
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="mt-5 rounded-sm bg-accent-solid px-4 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
        >
          {action.label}
        </button>
      )}
      {(secondary || tertiary) && (
        <div className="mt-3 flex items-center gap-4">
          {secondary && (
            <button
              type="button"
              onClick={secondary.onClick}
              className="text-body text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
            >
              {secondary.label}
            </button>
          )}
          {tertiary && (
            <button
              type="button"
              onClick={tertiary.onClick}
              className="text-body text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-accent-ink"
            >
              {tertiary.label}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
