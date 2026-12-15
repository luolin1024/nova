import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * 浮动确认卡（负责人 2026-12-11 裁定）：删除类轻量确认统一走此原语。
 * - Portal 到 body：脱离面板层叠上下文。此前 DeleteDialog 渲染在文件树面板内，
 *   按钮被 Milkdown 编辑器 DOM 拦截点击（CDP elementFromPoint 实证），本原语根治。
 * - 无全屏遮罩：外层容器 pointer-events-none，背景界面保持原样可交互；
 *   点卡片外 / Esc 关闭（capture 阶段监听，先于页面处理）。
 * - 卡片自动聚焦，Enter 等按键由内容区自理。
 */
export function FloatCard({
  labelledBy,
  onClose,
  children,
}: {
  /** aria-labelledby：卡片标题元素 id */
  labelledBy: string
  onClose(): void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  // 聚焦只做一次（UIUX 打回面④）：onClose 是调用方内联箭头，FileTree 每次重渲染都换引用，
  // 若随 effect 重跑会把焦点抢回容器，卡内输入框全灭（冷树回填 100% 复现）
  useEffect(() => {
    ref.current?.focus()
  }, [])
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('mousedown', onDoc, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDoc, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [onClose])
  return createPortal(
    <div className="pointer-events-none fixed inset-0 z-(--nova-z-modal) flex items-center justify-center p-5">
      <div
        ref={ref}
        role="dialog"
        aria-modal="false"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        className="nova-fade-in pointer-events-auto w-full max-w-90 rounded-lg border border-line bg-panel shadow-overlay outline-none"
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}
