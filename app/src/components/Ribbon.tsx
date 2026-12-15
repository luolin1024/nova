import { useState } from 'react'
import type { ReactNode } from 'react'
import { isPanelContribution, type ContributedView } from '../lib/pluginRegistry'
import { isMac } from '../lib/platform.ts'
import { cls, openPluginPanel, vaultName } from '../lib/store'
import { midTruncate, readRailWide, writeRailWide } from '../lib/railWide'

interface Props {
  /** 激活标签的工具 kind（统一标签页架构 2026-12-10）：笔记/网页标签 = null；钮高亮由它驱动 */
  activeTool: string | null
  /** 工具钮（AI助手/工作流/任务清单/全局图谱/贡献视图）：开对应 kind 的标签（单实例，已有即聚焦） */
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
        'flex h-9.5 flex-none items-center rounded-lg transition-colors duration-(--nova-duration-fast) ease-standard active:scale-95',
        wide ? 'w-full justify-start gap-2.5 px-2.5' : 'w-9.5 justify-center',
        on ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:bg-line-soft hover:text-ink',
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
 * 六钮全部改开标签：知识库 / AI助手 / 工作流 / 任务清单 / 全局图谱 + 贡献区（已启用插件的 manifest 声明，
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
          'mb-1 flex h-9.5 flex-none items-center rounded-lg transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-line-soft active:scale-95',
          wide ? 'w-full justify-start gap-2.5 px-2.5' : 'w-9.5 justify-center',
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
        {/* 知识库图标 = 知识库.svg（app/public，负责人供图）原样内联；fill 走 currentColor 适配深色/高亮态 */}
        <svg className="nova-icon" viewBox="0 0 1024 1024" style={{ fill: 'currentColor', stroke: 'none' }} aria-hidden="true">
          <path d="M739 173H607.6c-17 0-30.7 13.8-30.7 30.7v160.2c0 12.6 7.6 23.8 19.3 28.5 3.8 1.5 7.7 2.2 11.5 2.2 8.2 0 16.2-3.3 22.1-9.5l43-44.7c0.1-0.1 0.2-0.2 0.5-0.2s0.5 0.2 0.5 0.2l43 44.7c8.7 9.1 22 11.9 33.7 7.2 11.7-4.7 19.3-15.9 19.3-28.5V203.7c-0.1-16.9-13.9-30.7-30.8-30.7z m0.7 190.9c0 0.3 0 0.5-0.5 0.7-0.5 0.2-0.6 0.1-0.8-0.2l-43-44.7c-5.8-6-13.8-9.4-22.2-9.4-8.3 0-16.4 3.4-22.2 9.4l-43 44.7c-0.2 0.2-0.4 0.4-0.8 0.2-0.5-0.2-0.5-0.4-0.5-0.7V203.7c0-0.4 0.3-0.7 0.7-0.7H739c0.4 0 0.7 0.3 0.7 0.7v160.2z" />
          <path d="M808.7 100H224.5c-24.8 0-45.1 20.2-45.1 45.1v719.7c0 24.8 20.2 45.1 45.1 45.1h157.2c3.9-0.1 10.6 0.1 17.2 0h409.9c24.8 0 45.1-20.2 45.1-45.1V145.1c-0.1-24.9-20.3-45.1-45.2-45.1zM209.4 864.8V145.1c0-8.3 6.8-15.1 15.1-15.1h150.8v749.8H224.5c-8.3 0-15.1-6.7-15.1-15z m614.4 0c0 8.3-6.8 15.1-15.1 15.1H405.2V130h403.5c8.3 0 15.1 6.8 15.1 15.1v719.7z" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'ai'} label="AI助手" onClick={() => onTool('ai')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 5A1.5 1.5 0 0 1 4 3.5h8A1.5 1.5 0 0 1 13.5 5v4a1.5 1.5 0 0 1-1.5 1.5H7.5l-3.4 2.7A.5.5 0 0 1 3.3 13l.2-2.5H4A1.5 1.5 0 0 1 2.5 9z" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'timers'} label="工作流" onClick={() => onTool('timers')}>
        <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="9" r="5.2" />
          <path d="M8 6.5V9l2 1.4M6 1.8h4M8 1.8v2" />
        </svg>
      </ModeButton>
      <ModeButton wide={wide} on={activeTool === 'todos'} label="任务清单" onClick={() => onTool('todos')}>
        {/* 任务清单图标 = TODO.svg（app/public）原样内联；fill 走 currentColor 适配深色/高亮态 */}
        <svg className="nova-icon" viewBox="0 0 1024 1024" style={{ fill: 'currentColor', stroke: 'none' }} aria-hidden="true">
          <path d="M413.866667 853.333333c-14.933333 0-32-6.4-44.8-17.066666L61.866667 533.333333c-12.8-10.666667-19.2-25.6-19.2-42.666666s6.4-32 19.2-42.666667l110.933333-108.8c23.466667-23.466667 64-23.466667 87.466667 0L567.466667 640c12.8 10.666667 19.2 27.733333 19.2 42.666667 0 17.066667-6.4 32-19.2 42.666666l-110.933334 108.8c-10.666667 12.8-27.733333 19.2-42.666666 19.2z m-198.4-490.666666c-4.266667 0-10.666667 2.133333-14.933334 6.4l-110.933333 108.8c-2.133333 4.266667-4.266667 8.533333-4.266667 12.8s2.133333 8.533333 6.4 12.8l309.333334 300.8c8.533333 8.533333 19.2 8.533333 27.733333 0l110.933333-108.8c4.266667-4.266667 6.4-8.533333 6.4-12.8 0-4.266667-2.133333-8.533333-6.4-12.8L230.4 369.066667c-4.266667-4.266667-8.533333-6.4-14.933333-6.4z" />
          <path d="M413.866667 853.333333c-14.933333 0-32-6.4-44.8-17.066666l-110.933334-108.8c-12.8-10.666667-19.2-27.733333-19.2-42.666667 0-17.066667 6.4-32 19.2-42.666667L763.733333 145.066667c23.466667-23.466667 64-23.466667 87.466667 0l110.933333 108.8c12.8 10.666667 19.2 27.733333 19.2 42.666666s-6.4 32-19.2 42.666667L456.533333 836.266667c-10.666667 10.666667-27.733333 17.066667-42.666666 17.066666zM808.533333 170.666667c-4.266667 0-10.666667 2.133333-14.933333 6.4L288 669.866667c-4.266667 4.266667-6.4 8.533333-6.4 12.8 0 4.266667 2.133333 8.533333 6.4 12.8l110.933333 108.8c8.533333 8.533333 19.2 8.533333 27.733334 0l505.6-494.933334c4.266667-4.266667 6.4-8.533333 6.4-12.8s-2.133333-8.533333-6.4-12.8l-110.933334-108.8c-4.266667-2.133333-8.533333-4.266667-12.8-4.266666z" />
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
          <svg className="nova-icon" viewBox="0 0 1024 1024" style={{ fill: 'currentColor', stroke: 'none' }} aria-hidden="true">
            <path d="M416.4 958h191.2V849.7c0-12.7 6.4-25.5 19.1-31.9 31.9-12.7 63.7-31.9 89.2-51 12.7-6.4 25.5-6.4 38.2 0l95.6 57.3 95.6-165.7-95.6-57.3C837 588.5 830.6 575.7 837 563c0-19.1 6.4-31.9 6.4-51s0-31.9-6.4-51c0-12.7 6.4-25.5 12.7-31.9l95.6-57.3-95.6-165.7-95.6 57.3c-12.7 6.4-25.5 6.4-38.2 0-25.5-19.1-57.3-38.2-89.2-51-12.7-12.7-19.1-25.5-19.1-38.2V66H416.4v108.3c0 12.7-6.4 25.5-19.1 31.9-31.9 12.7-63.7 31.9-89.2 51-12.7 6.4-25.5 6.4-38.2 0l-95.6-51-95.6 165.6 95.6 57.3c12.7 6.4 19.1 19.1 12.7 31.9 0 19.1-6.4 31.9-6.4 51s0 31.9 6.4 51c6.4 12.7 0 25.5-12.7 31.9l-95.6 57.3 95.6 165.7 95.6-57.3c12.7-6.4 25.5-6.4 38.2 0 25.5 19.1 57.3 38.2 89.2 51 12.7 6.4 19.1 19.1 19.1 31.9V958z m223 63.7H384.6c-19.1 0-31.9-12.7-31.9-31.9v-121c-25.5-12.7-51-25.5-70.1-38.2l-101.9 63.7c-12.7 6.4-31.9 6.4-44.6-12.7L8.6 658.6c-12.7-19.1-6.4-38.2 12.7-44.6l101.9-63.7v-76.5L21.4 410.1c-19.1-6.4-25.5-25.5-12.7-44.6l127.4-223c6.4-12.7 25.5-19.1 44.6-6.4l101.9 63.7c19.1-12.7 44.6-31.9 70.1-38.2V34.1c0-19.1 12.7-31.9 31.9-31.9h254.9c19.1 0 31.9 12.7 31.9 31.9v121.1c25.5 12.7 51 25.5 70.1 38.2l101.9-63.7c12.7-6.4 31.9-6.4 44.6 12.7l127.4 223c12.7 19.1 6.4 38.2-12.7 44.6l-101.9 63.7v76.5l101.9 63.7c12.7 6.4 19.1 25.5 12.7 44.6L888 881.5c-6.4 12.7-25.5 19.1-44.6 12.7l-101.9-63.7c-19.1 12.7-44.6 31.9-70.1 38.2v121.1c-0.1 19.2-12.8 31.9-32 31.9zM512 703.2c-108.3 0-191.2-82.8-191.2-191.2S403.7 320.8 512 320.8 703.2 403.7 703.2 512 620.3 703.2 512 703.2z m0-318.6c-70.1 0-127.4 57.3-127.4 127.4S441.9 639.4 512 639.4 639.4 582.1 639.4 512 582.1 384.6 512 384.6z" />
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
          <div role="menu" aria-label="知识库" className="nova-fade-in absolute bottom-0 left-full z-(--nova-z-popover) ml-1.5 max-h-72 w-56 overflow-y-auto rounded-lg border border-line bg-panel p-1.5 shadow-card">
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
