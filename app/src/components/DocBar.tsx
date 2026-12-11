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
  /** 「专注」钮（图标 = 全局放大.svg；冻结草样原型-右栏方案：路径行右端，与面包屑同行）；Ctrl+Shift+Enter 同通道 */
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
        className="flex-none rounded-sm p-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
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
        className="flex-none rounded-sm p-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted"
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
        className="ml-auto flex-none rounded-sm p-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
      >
        {/* 专注图标 = 全局放大.svg（app/public，负责人供图）原样内联；fill 走 currentColor（原稿 #64686E 不入库） */}
        <svg className="nova-icon" viewBox="0 0 1024 1024" style={{ fill: 'currentColor', stroke: 'none' }} aria-hidden="true">
          <path d="M128 661.333333a42.666667 42.666667 0 0 1 42.666667 42.666667V853.333333h149.333333a42.666667 42.666667 0 1 1 0 85.333334H128a42.666667 42.666667 0 0 1-42.666667-42.666667v-192a42.666667 42.666667 0 0 1 42.666667-42.666667z m768 0a42.666667 42.666667 0 0 1 42.666667 42.666667V896a42.666667 42.666667 0 0 1-42.666667 42.666667h-192a42.666667 42.666667 0 1 1 0-85.333334H853.333333v-149.333333a42.666667 42.666667 0 0 1 42.666667-42.666667zM320 85.333333a42.666667 42.666667 0 0 1 0 85.333334H170.666667v149.333333a42.666667 42.666667 0 0 1-85.333334 0V128a42.666667 42.666667 0 0 1 42.666667-42.666667h192zM896 85.333333a42.666667 42.666667 0 0 1 42.666667 42.666667v192a42.666667 42.666667 0 1 1-85.333334 0V170.666667h-149.333333a42.666667 42.666667 0 1 1 0-85.333334H896z" />
        </svg>
      </button>
    </div>
  )
}
