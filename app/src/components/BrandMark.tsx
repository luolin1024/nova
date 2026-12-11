import { cls } from '../lib/store'

/**
 * 品牌星芒（打磨轮 2 ⑥c / ④）：与 app logo 同族的四芒星 + 右上小星。
 * AI 入口与 AI 面板头用它替换原来的齿轮图形；配色走 currentColor（AI 处传 text-brand）。
 * 尺寸用内联样式：.nova-icon 是未分层类，会压过 Tailwind 的 h-* / w-* 工具类。
 */
export function BrandMark({ className, size = 16 }: { className?: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={cls('nova-icon', className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <path d="M7.4 3.2L8.9 6.6 12.3 8.1 8.9 9.6 7.4 13 5.9 9.6 2.5 8.1 5.9 6.6z" />
      <path d="M12 2.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z" />
    </svg>
  )
}

/** 应用品牌位（④）：双四芒星编织纹的简化图形，用于空态等 logo 位 */
export function BrandLogo({ className, size = 40 }: { className?: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={cls('fill-none stroke-current', className)}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <g strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
        {/* 竖向长四芒星 */}
        <path d="M16 3l2.4 8.4L26 14l-7.6 2.6L16 25l-2.4-8.4L6 14l7.6-2.6z" />
        {/* 斜向四芒星（编织） */}
        <path d="M16 7.5l3.2 5.3 5.3 3.2-5.3 3.2L16 24.5l-3.2-5.3-5.3-3.2 5.3-3.2z" transform="rotate(45 16 16)" opacity="0.55" />
      </g>
    </svg>
  )
}
