import { cls } from '../lib/store'

interface Props {
  vaultName: string
  path: string | null
  className?: string
  /** 标签历史栈（B2）：与 Ctrl+Alt+←/→ 同一 go 通道；栈空/到端点禁用灰显 */
  canBack: boolean
  canForward: boolean
  onBack(): void
  onForward(): void
  /** 「专注」钮（冻结草样原型-右栏方案：路径行右端，与面包屑同行）；Ctrl+Shift+Enter 同通道 */
  onFocus(): void
}

/**
 * 正文工具栏：面包屑（知识库名 / 目录 / 文件）。分享入口已撤（A15：账号上线回归）。
 * 密度治理（B9）：知识库名固定不挤占，目录路径收进一个可截断的分组，文件名（当前文档）最亮、
 * 悬停回全路径；层级分隔点弱化为 faint。
 */
export function DocBar({ vaultName, path, className, canBack, canForward, onBack, onForward, onFocus }: Props) {
  const parts = (path ?? '').split('/')
  const file = (parts.pop() ?? '').replace(/\.md$/i, '')
  const dirs = parts.join(' / ')
  return (
    <div
      className={cls(
        'flex h-docbar flex-none items-center gap-2 overflow-hidden border-b border-line-soft bg-paper px-3 text-caption text-faint',
        className,
      )}
    >
      <button
        type="button"
        aria-label="后退（Ctrl+Alt+←）"
        title="后退（Ctrl+Alt+←）"
        disabled={!canBack}
        onClick={onBack}
        className="nova-btn nova-btn-ghost nova-btn-icon nova-btn-sm text-muted"
      >
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M10 3.5L5.5 8l4.5 4.5" />
        </svg>
      </button>
      <button
        type="button"
        aria-label="前进（Ctrl+Alt+→）"
        title="前进（Ctrl+Alt+→）"
        disabled={!canForward}
        onClick={onForward}
        className="nova-btn nova-btn-ghost nova-btn-icon nova-btn-sm text-muted"
      >
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M6 3.5L10.5 8L6 12.5" />
        </svg>
      </button>
      <span className="flex-none font-semibold text-ink">{vaultName}</span>
      {path && (
        <span aria-hidden="true">
          /
        </span>
      )}
      {path && (
        <nav aria-label="文档路径" title={path} className="flex min-w-0 flex-1 items-center gap-1.5">
          {dirs && (
            <>
              <span className="min-w-0 truncate transition-colors duration-(--nova-duration-fast) ease-standard hover:text-muted">{dirs}</span>
              <span aria-hidden="true" className="flex-none">
                /
              </span>
            </>
          )}
          <span className="min-w-0 truncate rounded-xs px-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink">{file}</span>
        </nav>
      )}
      <button
        type="button"
        title="专注（Ctrl+Shift+Enter）"
        aria-label="专注（Ctrl+Shift+Enter）"
        onClick={onFocus}
        className="nova-btn nova-btn-ghost nova-btn-icon nova-btn-sm ml-auto text-muted"
      >
        {/* 专注 = 全屏放大四角括号（线性版，与 .nova-icon 体系一致） */}
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.75 6V3.5a.75.75 0 0 1 .75-.75H6" />
          <path d="M10 2.75h2.5a.75.75 0 0 1 .75.75V6" />
          <path d="M13.25 10v2.5a.75.75 0 0 1-.75.75H10" />
          <path d="M6 13.25H3.5a.75.75 0 0 1-.75-.75V10" />
        </svg>
      </button>
    </div>
  )
}
