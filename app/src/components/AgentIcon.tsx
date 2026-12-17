// 智能体前置图标（T-114 会话级运行时）：原生 <option> 里放不了图形，图标挂在下拉左侧并排显示。
// 纯手写 path，不引入图标库；描边与尺寸沿用 .nova-icon（颜色走 currentColor）。
import { cls } from '../lib/store'

/** 智能体 id → 线性图标路径（16×16 viewBox，stroke-width 1.5）；未登记的 id 走回落图标 */
const AGENT_PATHS: Record<string, string[]> = {
  // nova-pi（内置）：四芒星 + 右上圆点（项目自身标识）
  'pi-sdk': ['M8 2.25L9.35 6.65 13.75 8 9.35 9.35 8 13.75 6.65 9.35 2.25 8 6.65 6.65z', 'M13.6 3.4a1 1 0 1 1-2 0a1 1 0 1 1 2 0z'],
  // Pi：希腊字母 π
  pi: ['M2.75 4.75h10.5', 'M6 4.75v5.5c0 1.7-.9 2.75-2.75 3.25', 'M10.25 4.75v6c0 1.1.6 1.85 1.6 1.85.5 0 1-.15 1.4-.45'],
  // Codex：终端提示符 >_ 装在圆角方框里
  codex: ['M3.75 2.75h8.5a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-8.5a2 2 0 0 1-2-2V4.75a2 2 0 0 1 2-2z', 'M5.25 6.25l2.25 1.75-2.25 1.75', 'M9.5 10.25h2.25'],
  // Claude Code：八角放射星芒（中心点 + 八向射线）
  claude: [
    'M8 1.6v2.8',
    'M8 11.6v2.8',
    'M1.6 8h2.8',
    'M11.6 8h2.8',
    'M4 4l2 2',
    'M12 12l-2-2',
    'M12 4l-2 2',
    'M4 12l2-2',
    'M9.1 8a1.1 1.1 0 1 1-2.2 0a1.1 1.1 0 1 1 2.2 0z',
  ],
  // omp：菱形网格（外菱形 + 内菱形 + 四向棱线）
  omp: ['M8 1.75L14.25 8 8 14.25 1.75 8z', 'M8 5L11 8 8 11 5 8z', 'M8 1.75V5M8 11v3.25M1.75 8H5M11 8h3.25'],
  // OpenCode：一对花括号 { }
  opencode: [
    'M6.5 2.75C5 2.75 4.5 3.4 4.5 4.75V6.4C4.5 7.3 3.9 7.8 2.75 8C3.9 8.2 4.5 8.7 4.5 9.6V11.25C4.5 12.6 5 13.25 6.5 13.25',
    'M9.5 2.75C11 2.75 11.5 3.4 11.5 4.75V6.4C11.5 7.3 12.1 7.8 13.25 8C12.1 8.2 11.5 8.7 11.5 9.6V11.25C11.5 12.6 11 13.25 9.5 13.25',
  ],
}

/** 未知智能体 id 的回落：中性小圆点 */
const FALLBACK_PATHS = ['M10.5 8a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z']

/**
 * 智能体前置图标：按运行时 id 画一枚 16×16 线性图标（描边与尺寸走 .nova-icon，颜色随 currentColor）
 * @param id 智能体 id（pi-sdk / pi / codex / claude / omp / opencode；其余回落为中性小圆点）
 * @param className 追加类名
 * @returns SVG 图标（装饰性，aria-hidden）
 */
export function AgentIcon({ id, className }: { id: string; className?: string }) {
  const paths = AGENT_PATHS[id] ?? FALLBACK_PATHS
  return (
    <svg
      viewBox="0 0 16 16"
      className={cls('nova-icon', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths.map(d => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}
