/**
 * Esc 自上而下收起链（真机狗粮 P2）的纯逻辑层。
 * 口径：一次 Esc 只收最上层。命令面板 / 设置聚焦时在自己输入框里就地关闭（stopPropagation 到不了
 * window），焦点不在浮层里时（拖拽开分屏、程序化焦点转移）由 App 的 window 监听按这里的顺序兜底——
 * 旧实现「任何浮层开着就整段跳过」会让焦点丢失后的 Esc 变成死键，分屏永远收不起来。
 */

export type EscapeLayer = 'palette' | 'settings' | 'search' | 'vault' | 'focus-ai' | 'ai' | 'diff' | 'split' | 'tag' | 'focus'

export interface EscapeFlags {
  paletteOpen: boolean
  settingsOpen: boolean
  /** 全局搜索弹窗（列1 图标 / Ctrl+K 同通道）：顶层居中弹窗，排在 vault 之前 */
  searchOpen: boolean
  /** 切库弹层（PRD §11.6）：📚 钮与命令面板项共用 */
  vaultMenuOpen: boolean
  aiOpen: boolean
  /** 专注模式的 AI 浮层（六项打磨）：排在 ai 之前——专注下坞本体隐藏，Esc 先收浮层再退专注 */
  focusAiOpen: boolean
  /** 分屏路径；null = 分屏未开 */
  splitPath: string | null
  /** 标签筛选浮层（App 本地态） */
  tagFilterOpen: boolean
  focus: boolean
}

/** 返回本次 Esc 应收起的层；null = 没有可收的层。diff 层返回但不由 App 处理（DiffView 自收） */
export function escapeLayer(flags: EscapeFlags, diffOpen: boolean): EscapeLayer | null {
  if (flags.paletteOpen) return 'palette'
  if (flags.settingsOpen) return 'settings'
  if (flags.searchOpen) return 'search'
  if (flags.focusAiOpen) return 'focus-ai'
  if (flags.aiOpen) return 'ai'
  if (diffOpen) return 'diff'
  if (flags.splitPath !== null) return 'split'
  if (flags.tagFilterOpen) return 'tag'
  if (flags.focus) return 'focus'
  return null
}
