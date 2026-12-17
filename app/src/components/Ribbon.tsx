import { useState } from 'react'
import type { ReactNode } from 'react'
import { isPanelContribution, type ContributedView } from '../lib/pluginRegistry'
import { isMac } from '../lib/platform.ts'
import { cls, openPluginPanel, vaultName } from '../lib/store'
import { midTruncate, readRailWide, writeRailWide } from '../lib/railWide'

interface Props {
  /** 激活标签的工具 kind（统一标签页架构 2026-12-10）：笔记/网页标签 = null；钮高亮由它驱动 */
  activeTool: string | null
  /** 工具钮（AI助手/自动化/任务清单/全局图谱/贡献视图）：开对应 kind 的标签（单实例，已有即聚焦） */
  onTool(kind: string): void
  /** 「知识库」钮：确保一个笔记标签被呈现（有→聚焦，无→主页兜底）；列1 收起态顺带展开 */
  onKnowledge(): void
  /** 贡献视图（贡献点 v0 聚合结果，PRD §7.3）：已启用插件的 manifest 声明 + 核心主页 */
  contributions: (ContributedView & { pluginId: string | null })[]
  onSettings(): void
  /** 切库菜单（PRD §11.6/§11.10）：📚 弹层 = recent_vaults / openVault / pickVault 既有能力；开合在 store（命令面板项同源） */
  vaultMenuOpen: boolean
  onVaultMenu(): void
  root: string | null
  recent: string[]
  onOpenVault(root: string): void
  onPickVault(): void
  className?: string
}

/** 贡献视图图标注册表（33 规范 §3.1：图标由 manifest 声明，键缺省回落品牌点阵） */
const CONTRIBUTION_ICONS: Record<string, ReactNode> = {
  home: (
    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 7.5L8 3l5 4.5" />
      <path d="M4.5 7v6h7V7" />
    </svg>
  ),
  projects: (
    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="5" width="11" height="8" rx="1.5" />
      <path d="M6 5V4a1.5 1.5 0 0 1 1.5-1.5h1A1.5 1.5 0 0 1 10 4v1" />
    </svg>
  ),
  messaging: (
    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.5h10A1.5 1.5 0 0 1 14.5 5v5a1.5 1.5 0 0 1-1.5 1.5H8L4.5 14v-2.5H3A1.5 1.5 0 0 1 1.5 10V5A1.5 1.5 0 0 1 3 3.5Z" />
      <path d="M4.5 6.5h7M4.5 9h4.5" />
    </svg>
  ),
}

function ModeButton({
  label,
  text,
  wide,
  on,
  onClick,
  children,
  right,
}: {
  label: string
  /** 展开宽栏里的可见标题（缺省 = label；带键位提示的 label 只作 title/aria） */
  text?: string
  /** 模式栏展开态：按钮变整行「图标 + 标题」 */
  wide?: boolean
  on?: boolean
  onClick(): void
  children: ReactNode
  /** 展开宽栏推到最右的附加元素（切库钮上下箭头）；窄栏不渲染 */
  right?: ReactNode
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={on}
      onClick={onClick}
      className={cls(
        'nova-btn nova-btn-ghost h-9.5',
        wide ? 'w-full justify-start gap-2.5 px-2.5' : 'w-9.5 justify-center px-0',
        on && 'bg-accent-soft text-accent-ink',
      )}
    >
      {children}
      {wide && <span className="min-w-0 truncate text-small">{text ?? label}</span>}
      {wide && right}
    </button>
  )
}

/**
 * 模式栏（统一标签页架构 2026-12-10 负责人裁定）：46px 纯图标、贴顶、无文字；
 * 顶部 App logo 点开为带标题宽栏（布局七件 5/6：每钮图标+标题，内容区被推挤右移，logo 自身即收起钮）。
 * 六钮全部改开标签：知识库 / AI助手 / 自动化 / 任务清单 / 全局图谱 + 贡献区（已启用插件的 manifest 声明，
 * 停用插件图标消失）——点击 = 标签条新开对应 kind 的标签（单实例：已有即聚焦不重复开）。
 * 底栏「📚 切换知识库」（PRD §11.6，任何模式 ≤1s 切库）与设置语义不变（插件管理在设置内）。
 */
export function Ribbon({ activeTool, onTool, onKnowledge, contributions, onSettings, vaultMenuOpen, onVaultMenu, root, recent, onOpenVault, onPickVault, className }: Props) {
  /** 展开宽栏（≈160px 级）：默认展开；开合选择持久化（RAIL_WIDE_KEY 镜像），重启记住 */
  const [wide, setWide] = useState(readRailWide)
  // W4（负责人 2026-12-15）：核心主页钉在栏首——logo 正下方、知识库上方；其余贡献照旧在四模式后
  const home = contributions.find(c => c.pluginId === null && c.view === 'home')
  const rest = home ? contributions.filter(c => c !== home) : contributions
  return (
    <nav
      aria-label="工作模式"
      className={cls(
        // macOS 壳 titleBarStyle hidden：红绿灯悬在左上（实测灯组 y≈9–22.5）——顶部留出灯区，
        // logo 下移不再被灯组裁切；Windows 保持 py-2 原样（无原生键，无灯区）
        'flex flex-none flex-col gap-1 border-r border-line bg-paper-deep pb-2 transition-[width] duration-(--nova-duration-base) ease-standard',
        isMac ? 'pt-8' : 'py-2',
        wide ? 'w-[168px] px-2' : isMac ? 'w-[76px] items-center' : 'w-[46px] items-center',
        className,
      )}
    >
      {/* App logo（布局七件 5/6）：不是模式钮、无模式切换语义——纯展开开关；展开态自身 = 收起钮 */}
      <button
        type="button"
        title={wide ? '收起模式栏' : '展开模式栏'}
        aria-label={wide ? '收起模式栏' : '展开模式栏'}
        aria-expanded={wide}
        onClick={() => {
          writeRailWide(!wide)
          setWide(v => !v)
        }}
        className={cls(
          'nova-btn nova-btn-ghost mb-1 h-9.5',
          wide ? 'w-full justify-start gap-2.5 px-2.5' : 'w-9.5 justify-center px-0',
        )}
      >
        {/* logo 换稿：logo-pc端.png（负责人供图，338×332 非正方 → w-auto 防变形） */}
        <img src="/logo-pc端.png" alt="" draggable={false} className="h-6 w-auto flex-none" />
        {wide && <span className="min-w-0 truncate text-small font-medium text-muted">Nova</span>}
      </button>
      {home && (
        <ModeButton
          wide={wide}
          on={activeTool === home.view}
          label={home.label ?? home.view}
          onClick={() => (isPanelContribution(home) ? openPluginPanel(home.pluginId!) : onTool(home.view))}
        >
          {CONTRIBUTION_ICONS[home.icon ?? ''] ?? (
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.5l5.5 4.2-2.1 6.8H4.6L2.5 6.7z" />
            </svg>
          )}
        </ModeButton>
      )}
      <ModeButton wide={wide} on={activeTool === null} label="知识库" onClick={onKnowledge}>
        <svg className="nova-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 4.5c-.7-.6-1.7-.9-2.8-.9H2.6v8.2h2.6c1.1 0 2.1.3 2.8.9" />
          <path d="M8 4.5c.7-.6 1.7-.9 2.8-.9h2.6v8.2h-2.6c-1.1 0-2.1.3-2.8.9" />
          <path d="M8 4.5v8.2" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'ai'} label="AI助手" onClick={() => onTool('ai')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 5A1.5 1.5 0 0 1 4 3.5h8A1.5 1.5 0 0 1 13.5 5v4a1.5 1.5 0 0 1-1.5 1.5H7.5l-3.4 2.7A.5.5 0 0 1 3.3 13l.2-2.5H4A1.5 1.5 0 0 1 2.5 9z" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'timers'} label="自动化" onClick={() => onTool('timers')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="9" r="5.2" />
          <path d="M8 6.5V9l2 1.4M6 1.8h4M8 1.8v2" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'todos'} label="任务清单" onClick={() => onTool('todos')}>
        <svg className="nova-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2" />
          <path d="M2.5 11.5l1.3 1.3 2.7-2.7" />
          <path d="M9 4.75h4.5" />
          <path d="M9 8h4.5" />
          <path d="M9 11.25h4.5" />
        </svg>
      </ModeButton>
      {/* 全局图谱（PRD §9.6）：统一标签页架构后 = 全局图谱标签（Ctrl+G 同通道开标签） */}
      <ModeButton wide={wide} on={activeTool === 'graph'} label="全局图谱（Ctrl+G）" text="全局图谱" onClick={() => onTool('graph')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="4" cy="4" r="2" />
          <circle cx="12.2" cy="5" r="2" />
          <circle cx="8" cy="12" r="2" />
          <path d="M5.9 4.6l4.4.3M4.7 5.9l2.5 4.3M11 6.9l-2 3.2" />
        </svg>
      </ModeButton>

      {/* 贡献区（贡献点 v0 + T-122 沙箱直达）：与四模式同级；官方/核心 = 开工具标签，沙箱贡献 = 开插件抽屉（停用/卸载即消失）；
          图标键取 manifest 声明，未注册的键回落品牌点阵 */}
      {rest.length > 0 && <div className="my-1 h-px w-6.5 bg-line" aria-hidden="true" />}
      {rest.map(c => (
        <ModeButton
          key={c.view}
          wide={wide}
          on={activeTool === c.view}
          label={c.label ?? c.view}
          onClick={() => (isPanelContribution(c) ? openPluginPanel(c.pluginId!) : onTool(c.view))}
        >
          {CONTRIBUTION_ICONS[c.icon ?? ''] ?? (
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 1.5l1.6 4.9 4.9 1.6-4.9 1.6L8 14.5 6.4 9.6 1.5 8l4.9-1.6z" />
            </svg>
          )}
        </ModeButton>
      ))}

      <div className={cls('mt-auto flex flex-col gap-1', wide ? 'items-stretch' : 'items-center')}>
        {/* 📚 切换知识库（PRD §11.6）：⚙ 设置上方，任何模式常驻；点击弹库选择 ≤1s 切库 */}
        <VaultRailMenu wide={wide} open={vaultMenuOpen} onToggle={onVaultMenu} root={root} recent={recent} onOpenVault={onOpenVault} onPickVault={onPickVault} />
        <ModeButton wide={wide} label="设置（Ctrl+,）" text="设置" onClick={onSettings}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6.96 3.11L7.1 1.56h1.8l.14 1.55 1.68.7 1.19-1 1.28 1.28-1 1.19.7 1.68 1.55.14v1.8l-1.55.14-.7 1.68 1 1.19-1.28 1.28-1.19-1-1.68.7-.14 1.55H7.1l-.14-1.55-1.68-.7-1.19 1-1.28-1.28 1-1.19-.7-1.68L1.56 8.9V7.1l1.55-.14.7-1.68-1-1.19 1.28-1.28 1.19 1z" />
            <circle cx="8" cy="8" r="2" />
          </svg>
        </ModeButton>
      </div>
    </nav>
  )
}

/** 切库菜单（PRD §11.6/§11.10）：左缘底端 📚 弹层——recent 库清单 + 打开知识库文件夹；开合由 store 驱动（📚 钮与命令面板项同源）。钮面 = 当前库名（中缀截断；空 root/未开库回落「切换知识库」）+ 上下箭头示可切 */
function VaultRailMenu({ wide, open, onToggle, root, recent, onOpenVault, onPickVault }: { wide?: boolean; open: boolean; onToggle(): void } & Pick<Props, 'root' | 'recent' | 'onOpenVault' | 'onPickVault'>) {
  return (
    <div className="relative" onKeyDown={e => e.key === 'Escape' && onToggle()}>
      <ModeButton
        label="切换知识库"
        text={midTruncate(root ? vaultName(root) : '切换知识库', 7)}
        wide={wide}
        on={open}
        onClick={onToggle}
        right={
          <svg className="nova-icon nova-icon-sm ml-auto" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5.5 6.25L8 3.75l2.5 2.5M5.5 9.75L8 12.25l2.5-2.5" />
          </svg>
        }
      >
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4.5 3h2.4v10H4.5zM8.4 3h2.4v10H8.4z" />
          <path d="M11.8 3.7l2.2.6-2.3 8.4-2.2-.6z" />
        </svg>
      </ModeButton>
      {open && (
        <>
          <div className="fixed inset-0" onClick={onToggle} />
          <div role="menu" aria-label="知识库" className="nova-fade-in absolute bottom-0 left-full z-(--nova-z-popover) ml-1.5 max-h-72 w-56 overflow-y-auto rounded-lg bg-panel p-1.5 shadow-card">
            {recent.map(v => (
              <button
                key={v}
                type="button"
                role="menuitemradio"
                aria-checked={v === root}
                onClick={() => {
                  onToggle()
                  if (v !== root) onOpenVault(v)
                }}
                className={cls(
                  'flex w-full min-w-0 items-center rounded-md px-2 py-1.5 text-left text-body',
                  v === root ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink hover:bg-line-soft',
                )}
              >
                <span className="min-w-0 truncate">{vaultName(v)}</span>
              </button>
            ))}
            <div className="my-1 border-t border-line-soft" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onToggle()
                onPickVault()
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body text-muted hover:bg-line-soft hover:text-ink"
            >
              <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3v10M3 8h10" />
              </svg>
              打开知识库文件夹…
            </button>
          </div>
        </>
      )}
    </div>
  )
}
