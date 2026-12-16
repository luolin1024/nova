import { useState } from 'react'
import type { NoteMeta } from '../lib/backend'
import { cls, titleOf } from '../lib/store'
import { FileTree } from './FileTree'
import { JournalStream } from './JournalStream'

type Pane = 'files' | 'log' | 'star'

interface Props {
  root: string
  /** 列1 当前面板（PRD §1 字段表 pane）：事实来源 = settings.left_pane（持久化） */
  pane: Pane
  activePath: string | null
  metas: NoteMeta[]
  tick: number
  /** 当前库的收藏（星标面板数据源） */
  favorites: string[]
  style?: React.CSSProperties
  className?: string
  onPane(pane: Pane): void
  /** 全局搜索（T-148 单一入口）：列1 搜索图标与 Ctrl+K / Ctrl+Shift+F 同开命令面板 */
  onSearch(): void
  /** 列1 收起（布局七件 4，ChatGPT 式）：三图标行「向左收起」钮，Ctrl+B 同通道 */
  onCollapse(): void
  /** 组织轴切入日志态的主区落点（PRD §7.4）：打开/新建今日笔记 */
  onTodayNote(): void
  onOpen(path: string, newTab: boolean, focusEditor?: boolean): void
  onCreateIn(dir: string): Promise<string | null>
  /** 新建文件夹（列1 五小图标工具条：建在库根） */
  onCreateDir(): void
  onRename(path: string, next: string): Promise<void>
  onTrash(path: string): Promise<void>
  /** 永久删除（删除方式=permanent 的弹窗确认走这里） */
  onPermanent(path: string): Promise<void>
  onMove(path: string, targetDir: string): Promise<void>
  onToggleFavorite(path: string): void
  onReveal(path: string): void
  onVersions(path: string): void
  /** 定位当前文件（五小图标工具条 + Ctrl+Shift+R 同一动作） */
  onRevealActive(): void
  /** T-88：块拖到文件树文件行释放（确认浮层落盘） */
  onBlockDrop?(path: string, md: string): void
}

/** 星标收藏面板（A1 语义沿用：点击打开，行尾星取消） */
function StarPane({ items, activePath, onOpen, onUnfavorite }: { items: string[]; activePath: string | null; onOpen(path: string, newTab: boolean, focusEditor?: boolean): void; onUnfavorite(path: string): void }) {
  if (items.length === 0) return <p className="px-3.5 py-2 text-caption text-faint">还没有星标。右键笔记可加入收藏。</p>
  return (
    <div aria-label="星标收藏" className="pb-2">
      {items.map(p => (
        <div key={p} className={cls('group flex items-center rounded-md', p === activePath ? 'bg-accent-soft' : 'hover:bg-hover')}>
          <button
            type="button"
            title={p}
            onClick={() => onOpen(p, false, true)}
            className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-body text-ink"
          >
            <svg className="nova-icon nova-icon-sm flex-none text-accent" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 1.8l1.9 4 4.4.5-3.3 3 .9 4.3L8 11.4l-3.9 2.2.9-4.3-3.3-3 4.4-.5z" />
            </svg>
            <span className="min-w-0 flex-1 truncate">{titleOf(p)}</span>
          </button>
          <button
            type="button"
            aria-label={`取消收藏 ${titleOf(p)}`}
            title="取消收藏"
            onClick={() => onUnfavorite(p)}
            className="mr-1 flex h-6 w-6 flex-none items-center justify-center rounded-xs text-accent opacity-0 transition-opacity duration-(--nova-duration-fast) ease-standard hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  )
}

/** 五小图标工具条按钮 */
function Tool({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="flex h-5.5 w-6 flex-none items-center justify-center rounded-xs text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
    >
      {children}
    </button>
  )
}

const NEW_FILE = (
  <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M9 2H4.5a.8.8 0 0 0-.8.8v10.4a.8.8 0 0 0 .8.8h7a.8.8 0 0 0 .8-.8V5z" />
    <path d="M9 2v3h3M8 8v4M6 10h4" />
  </svg>
)
const NEW_DIR = (
  <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M1.5 12.5v-8a1 1 0 0 1 1-1h3.2l1.5 1.8h6.3a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1z" />
    <path d="M8 7.5v4M6 9.5h4" />
  </svg>
)
const SORT = (
  <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5 3v10M2.5 10.5L5 13l2.5-2.5M11 13V3M8.5 5.5L11 3l2.5 2.5" />
  </svg>
)
const REVEAL = (
  <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="2" />
    <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3" />
  </svg>
)
const COLLAPSE = (
  <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4 6.5h4v-4M12 9.5H8v4M6.5 6.5L2.5 2.5M9.5 9.5l4 4" />
  </svg>
)

/**
 * 列1 面板列（工作模式重构 PRD §0.2 / v6 终版）：图标行（全局搜索 / 向左收起列1 / 组织轴 / 星标）
 * + 文件树态的五小图标工具条（新建文件 / 新建文件夹 / 排序 / 定位当前文件 / 全部折叠）+ 文件树。
 * 搜索即命令面板（T-148 单一入口）：图标与 Ctrl+K / Ctrl+Shift+F 同开面板。
 * 「切换知识库」不在列1——移至左缘模式栏底端 📚（PRD §11.6，Ribbon 常驻任何模式）。
 */
export function LeftSidebar({
  root,
  pane,
  activePath,
  metas,
  tick,
  favorites,
  style,
  className,
  onPane,
  onSearch,
  onCollapse,
  onTodayNote,
  onOpen,
  onCreateIn,
  onCreateDir,
  onRename,
  onTrash,
  onPermanent,
  onMove,
  onToggleFavorite,
  onReveal,
  onVersions,
  onRevealActive,
  onBlockDrop,
}: Props) {
  /** 排序（五小图标之一）：默认 = 目录优先（目录树既有序）；切换 = 纯名称混排。会话态 */
  const [sortByName, setSortByName] = useState(false)

  return (
    <aside aria-label="文件组织栏" style={style} className={cls('flex flex-none flex-col overflow-hidden border-r border-line bg-paper-deep', className)}>
      <div role="group" aria-label="列1 面板" className="flex flex-none gap-0.5 px-2 pt-2">
        <PaneButton label="全局搜索（Ctrl+K）" onClick={onSearch}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.4" />
            <path d="M10.4 10.4L14 14" />
          </svg>
        </PaneButton>
        <PaneButton label="收起列1（Ctrl+B）" onClick={onCollapse}>
          {/* 向左收起图标 = 向左收起.svg（向右收起.svg 水平镜像，app/public 负责人供图）原样内联；fill 走 currentColor */}
          <svg className="nova-icon" viewBox="0 0 1024 1024" style={{ fill: 'currentColor', stroke: 'none' }} aria-hidden="true">
            <g transform="matrix(-1 0 0 1 1024 0)">
              <path d="M309.333333 917.333333h405.333334c110.933333 0 202.666667-91.733333 202.666666-202.666666v-405.333334C917.333333 198.4 825.6 106.666667 714.666667 106.666667h-405.333334C198.4 106.666667 106.666667 198.4 106.666667 309.333333v405.333334c0 110.933333 91.733333 202.666667 202.666666 202.666666z m405.333334-746.666666c76.8 0 138.666667 61.866667 138.666666 138.666666v405.333334c0 76.8-61.866667 138.666667-138.666666 138.666666H405.312V170.666667H714.666667zM341.312 170.666667v682.666666H309.333333C232.533333 853.333333 170.666667 791.466667 170.666667 714.666667v-405.333334C170.666667 232.533333 232.533333 170.666667 309.333333 170.666667h31.978667z m200.042667 178.026666a29.184 29.184 0 0 1 38.784 0l158.506666 145.493334 1.450667 1.450666a23.68 23.68 0 0 1-1.472 34.176l-158.464 145.493334-1.578667 1.322666a29.226667 29.226667 0 0 1-37.226666-1.344l-1.450667-1.429333a23.701333 23.701333 0 0 1 1.450667-34.176L680.448 512l-139.093333-127.68-1.450667-1.450667a23.701333 23.701333 0 0 1 1.450667-34.176z" />
            </g>
          </svg>
        </PaneButton>
        <PaneButton on={pane === 'files' || pane === 'log'} label="组织轴：知识库态 / 日志态" onClick={() => {
          const next = pane === 'log' ? 'files' : 'log'
          onPane(next)
          if (next === 'log') onTodayNote()
        }}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
            <path d="M5.5 5.5h5M5.5 8h5" />
          </svg>
        </PaneButton>
        <PaneButton on={pane === 'star'} label="星标收藏" onClick={() => onPane('star')}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 1.8l1.9 4 4.4.5-3.3 3 .9 4.3L8 11.4l-3.9 2.2.9-4.3-3.3-3 4.4-.5z" />
          </svg>
        </PaneButton>
      </div>
      {pane === 'files' && (
        <div role="toolbar" aria-label="文件树工具" className="flex flex-none gap-0.5 px-2 pb-0.5 pt-1.5">
          <Tool label="新建文件" onClick={() => void onCreateIn('')}>
            {NEW_FILE}
          </Tool>
          <Tool label="新建文件夹" onClick={onCreateDir}>
            {NEW_DIR}
          </Tool>
          <Tool label={sortByName ? '排序：按名称（目录优先）' : '排序：目录优先（点切纯名称）'} onClick={() => setSortByName(v => !v)}>
            {SORT}
          </Tool>
          <Tool label="定位当前文件（Ctrl+Shift+R）" onClick={onRevealActive}>
            {REVEAL}
          </Tool>
          <Tool
            label="全部折叠"
            onClick={() => window.dispatchEvent(new CustomEvent('nova:tree-collapse-all'))}
          >
            {COLLAPSE}
          </Tool>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {pane === 'files' && (
          <FileTree
            root={root}
            activePath={activePath}
            tick={tick}
            sortByName={sortByName}
            favorites={favorites}
            onOpen={onOpen}
            onCreateIn={onCreateIn}
            onRename={onRename}
            onTrash={onTrash}
            onPermanent={onPermanent}
            onMove={onMove}
            onToggleFavorite={onToggleFavorite}
            onReveal={onReveal}
            onVersions={onVersions}
            onBlockDrop={onBlockDrop}
          />
        )}
        {pane === 'log' && (
          <JournalStream root={root} metas={metas} activePath={activePath} onOpen={onOpen} />
        )}
        {pane === 'star' && <StarPane items={favorites} activePath={activePath} onOpen={onOpen} onUnfavorite={onToggleFavorite} />}
      </div>
    </aside>
  )
}

function PaneButton({ on, label, onClick, children }: { on?: boolean; label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={on}
      onClick={onClick}
      className={cls(
        'flex h-6.5 w-7 flex-none items-center justify-center rounded-md transition-colors duration-(--nova-duration-fast) ease-standard',
        on ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:bg-hover hover:text-ink',
      )}
    >
      {children}
    </button>
  )
}
