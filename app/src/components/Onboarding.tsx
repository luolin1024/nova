/**
 * T-77 任务式引导（三分钟上手）：顶部清单卡 + 主视图一次性气泡。
 * 完成检测：store 现有态派生（双链/AI/图谱）+ 行为点显式埋点（搜索/回收站，见 lib/onboarding.ts）。
 * 跳过或全部完成即不再出现（localStorage）；命令面板「重看引导」可重唤。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BUBBLES,
  TASKS,
  armedRoot,
  deriveDone,
  isComplete,
  markDone,
  markSeen,
  onExternalMark,
  pendingBubble,
  readOnboard,
  shouldShowChecklist,
  writeOnboard,
  type OnboardState,
} from '../lib/onboarding'
import { cls, toast, useStore } from '../lib/store'
import { TOOL_PREFIX } from '../lib/tabLayout'

export function Onboarding() {
  const s = useStore()
  // 挂载根（示例库）：切库时重读；清单只在该库出现
  const arm = useMemo(() => armedRoot(), [s.root])
  const [ob, setOb] = useState<OnboardState>(readOnboard)
  // 行为点显式埋点（SearchDialog / store.trashPath）→ 重读
  useEffect(() => onExternalMark(() => setOb(readOnboard())), [])
  // store 现有态派生完成项并入（引用不变时 setOb 原对象返回，不触发多余渲染）
  useEffect(() => {
    setOb(v => {
      let n = v
      for (const id of deriveDone(s)) n = markDone(n, id)
      return n
    })
  }, [s.content, s.aiSessions, s.tabs])
  // 完成态落盘（跳过也经这里持久化）
  useEffect(() => {
    writeOnboard(ob)
  }, [ob])
  // 全部完成的即时反馈（toast 克制，不弹卡）
  const complete = isComplete(ob)
  const wasComplete = useRef(false)
  useEffect(() => {
    if (complete && !wasComplete.current && !ob.skipped) toast('三分钟上手完成')
    wasComplete.current = complete
  }, [complete, ob.skipped])

  // 气泡：活动主视图一次一个，出现即记已看
  const activePath = s.activeId !== null ? s.tabs.find(t => t.id === s.activeId)?.path ?? null : null
  const kind = pendingBubble(activePath, ob)
  const [bubble, setBubble] = useState<string | null>(null)
  useEffect(() => {
    if (kind === null) return
    setBubble(kind)
    setOb(v => markSeen(v, kind))
  }, [kind])
  // 切走主视图即收起，不挡操作。T-98①：有当前气泡时不清——原实现挂载/切视图都会清，
  // 与上面 [kind] effect 互抵，气泡从未真正出现过（闭环 effect 顺序：kind 先 set，这里后清）
  useEffect(() => {
    if (kind) return
    setBubble(null)
  }, [activePath])

  // 搜索弹窗/命令面板/设置都是 z-modal 全屏浮层：开着时清单卡与气泡让位，不盖在上面（T-98①）
  const modalOpen = s.searchOpen || s.paletteOpen || s.settingsOpen
  // 清单卡只在知识库首屏（笔记/网页标签）置顶：工具视图（主页/自动化/AI/图谱）不被遮挡（UIUX P2-1）
  const showCard =
    shouldShowChecklist(arm, s.root, ob) && !s.focus && !modalOpen && (activePath === null || !activePath.startsWith(TOOL_PREFIX))
  return createPortal(
    <>
      {showCard && (
        <div className="pointer-events-none fixed inset-x-0 top-12 z-(--nova-z-modal) flex justify-center px-5">
          <section
            aria-labelledby="nova-onboard-title"
            className="nova-fade-in pointer-events-auto w-full max-w-90 rounded-lg border border-line bg-panel p-4 shadow-overlay"
          >
            <div className="flex items-baseline justify-between gap-4">
              <h2 id="nova-onboard-title" className="text-title font-semibold text-ink">
                三分钟上手
              </h2>
              <button
                type="button"
                onClick={() => setOb(v => ({ ...v, skipped: true }))}
                className="text-small text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
              >
                跳过
              </button>
            </div>
            <p className="mt-1 text-small text-muted">做完这几件事，你就摸清 nova 了。</p>
            <ul className="mt-2 space-y-1.5">
              {TASKS.map(t => {
                const done = ob.done.includes(t.id)
                return (
                  <li key={t.id} className={cls('flex items-center gap-2 text-small', done ? 'text-faint' : 'text-ink')}>
                    <span
                      aria-hidden
                      className={cls(
                        'flex h-4 w-4 flex-none items-center justify-center rounded-sm border text-[11px] leading-none',
                        done ? 'border-transparent bg-accent-solid text-inverse' : 'border-line',
                      )}
                    >
                      {done ? '✓' : ''}
                    </span>
                    <span className={done ? 'line-through' : undefined}>{t.label}</span>
                  </li>
                )
              })}
            </ul>
          </section>
        </div>
      )}
      {bubble !== null && !s.focus && !modalOpen && BUBBLES[bubble] && (
        <div className="pointer-events-none fixed inset-x-0 bottom-20 z-(--nova-z-modal) flex justify-center px-5">
          <section
            aria-label={BUBBLES[bubble].title}
            className="nova-fade-in pointer-events-auto flex max-w-90 items-center gap-3 rounded-lg border border-line bg-panel px-4 py-3 shadow-overlay"
          >
            <div className="min-w-0">
              <p className="text-small font-medium text-ink">{BUBBLES[bubble].title}</p>
              <p className="mt-0.5 text-small text-muted">{BUBBLES[bubble].text}</p>
            </div>
            <button
              type="button"
              onClick={() => setBubble(null)}
              className="flex-none rounded-sm border border-line px-3 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
            >
              知道了
            </button>
          </section>
        </div>
      )}
    </>,
    document.body,
  )
}
