import { useEffect, useState } from 'react'
import { cls, importWebAnnotations, saveWebPage, toggleAnnotMode, vaultRoot, webAction, webNavigateTo } from '../lib/store'
import { backend } from '../lib/backend'
import type { WebAnnoList, WebTabState } from '../lib/web'

const btn =
  'flex-none rounded-sm p-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted'

/** 划线模式钮：开=accent 描边底（区别普通图标钮的灰） */
const modeOn = 'flex-none rounded-sm p-0.5 text-accent-ink bg-accent-soft border border-accent transition-colors duration-(--nova-duration-fast) ease-standard'

/** 输入框规范化跳转：无协议时补 https://（地址栏习惯口径） */
function normalizeUrl(text: string): string {
  const t = text.trim()
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`
}

/**
 * 浏览器工具栏（REBUILD-PLAN v2 阶段 1/2）：browser 伪标签激活时替换 DocBar 的一行。
 * ←/→/⟳(加载中变□停止) + URL 输入回车跳转 + 「存入知识库」+ 划线三件（模式开关/清单 popover/划线入库）
 * + 「在系统浏览器打开」逃生钮；底缘一条加载进度（加载中可见）。
 * popover 打开期间主进程让位 WebContentsView（原生视图盖在 renderer DOM 之上）。
 */
export function BrowserBar({ state }: { state: WebTabState }) {
  const [draft, setDraft] = useState(state.url)
  const [editing, setEditing] = useState(false)
  const [listOpen, setListOpen] = useState(false)
  const [list, setList] = useState<WebAnnoList | null>(null)
  // 导航由主进程事件回推：非编辑态下输入框跟随真实地址
  useEffect(() => {
    if (!editing) setDraft(state.url)
  }, [state.url, editing])
  // 卸载（切走/关标签）时视图让位收回，主进程 overlayOpen 不悬挂
  useEffect(() => () => void backend.webOverlay(false).catch(() => {}), [])

  const openList = async () => {
    const root = vaultRoot()
    if (!root) return
    if (listOpen) {
      setListOpen(false)
      await backend.webOverlay(false).catch(() => {})
      return
    }
    setListOpen(true)
    await backend.webOverlay(true).catch(() => {})
    try {
      setList(await backend.webAnnotList(state.key, root))
    } catch {
      setList(null)
    }
  }
  const delAnno = async (id: string) => {
    const root = vaultRoot()
    if (!root) return
    await backend.webAnnotDelete(state.key, id, root).catch(() => {})
    try {
      setList(await backend.webAnnotList(state.key, root))
    } catch {
      // 列表刷新失败保持现状
    }
  }
  return (
    <div className="relative flex h-docbar flex-none flex-col justify-center border-b border-line-soft bg-paper px-3 text-caption text-faint">
      <div className="flex items-center gap-2">
        <button type="button" aria-label="网页后退" title="后退" disabled={!state.canBack} onClick={() => webAction('back')} className={btn}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3.5L5.5 8l4.5 4.5" />
          </svg>
        </button>
        <button type="button" aria-label="网页前进" title="前进" disabled={!state.canForward} onClick={() => webAction('forward')} className={btn}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6 3.5L10.5 8L6 12.5" />
          </svg>
        </button>
        {state.loading ? (
          <button type="button" aria-label="停止加载" title="停止加载" onClick={() => webAction('stop')} className={btn}>
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="4" y="4" width="8" height="8" rx="1" />
            </svg>
          </button>
        ) : (
          <button type="button" aria-label="重新加载" title="重新加载" onClick={() => webAction('reload')} className={btn}>
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5V6h-3.5" fill="none" />
            </svg>
          </button>
        )}
        <input
          aria-label="网页地址"
          spellCheck={false}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              const url = normalizeUrl(draft)
              setDraft(url)
              webNavigateTo(url)
              e.currentTarget.blur()
            }
          }}
          className="min-w-0 flex-1 rounded-sm border border-line bg-paper-deep px-2 py-0.5 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard focus:border-accent"
        />
        {/* 划线模式开关：开 = 选区即现「划线」微钮 */}
        <button
          type="button"
          aria-label="划线模式"
          aria-pressed={!!state.annotOn}
          title={state.annotOn ? '划线模式：开（选区即现划线钮）' : '划线模式：关'}
          onClick={toggleAnnotMode}
          className={state.annotOn ? modeOn : btn}
        >
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10.5 2.5l3 3-6.5 6.5-3.5 1 1-3.5z" fill="none" />
            <path d="M3.5 13.5h9" />
          </svg>
        </button>
        {/* 划线清单 popover（本页划线列表/批注/跳转/删除） */}
        <button type="button" aria-label="划线清单" title="划线清单" onClick={() => void openList()} className={listOpen ? modeOn : btn}>
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6 4.5h7M6 8h7M6 11.5h7" fill="none" />
            <circle cx="3.4" cy="4.5" r="1" />
            <circle cx="3.4" cy="8" r="1" />
            <circle cx="3.4" cy="11.5" r="1" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="划线入库"
          title="划线入库（引用块+来源+锚点）"
          onClick={() => void importWebAnnotations()}
          className="flex-none rounded-sm border border-line px-2.5 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          划线入库
        </button>
        <button
          type="button"
          aria-label="存入知识库"
          title="存入知识库"
          onClick={() => void saveWebPage()}
          className="flex-none rounded-sm border border-accent px-2.5 py-0.5 text-caption text-accent-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-soft"
        >
          存入知识库
        </button>
        <button
          type="button"
          aria-label="在系统浏览器打开"
          title="在系统浏览器打开"
          onClick={() => void backend.openExternal(state.url)}
          className="flex-none rounded-sm border border-line px-2.5 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          系统浏览器
        </button>
      </div>
      {/* 划线清单浮层：本页划线列表 + 批注 + 跳转/删除；missed = DOM 变化失效静默跳过计数 */}
      {listOpen && list && (
        <div role="dialog" aria-label="划线清单" className="absolute right-3 top-[calc(100%+4px)] z-50 max-h-80 w-96 overflow-auto rounded-md border border-line bg-paper p-2 text-caption shadow-lg">
          <div className="mb-1 flex items-center justify-between text-faint">
            <span>本页划线（{list.annotations.length}）</span>
            <button
              type="button"
              aria-label="关闭划线清单"
              onClick={() => {
                setListOpen(false)
                void backend.webOverlay(false).catch(() => {})
              }}
              className={btn}
            >
              <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
              </svg>
            </button>
          </div>
          {list.missed > 0 && <div className="mb-1 text-faint">另有 {list.missed} 条划线因页面变化未能定位（已保留）</div>}
          {list.annotations.map(a => (
            <div key={a.id} className="border-b border-line-soft py-1 last:border-b-0">
              <button
                type="button"
                className="block w-full truncate text-left text-ink hover:text-accent-ink"
                title="跳转到划线"
                onClick={() => {
                  setListOpen(false)
                  void backend.webOverlay(false).catch(() => {})
                  void backend.webAnnotJump(state.key, a.id).catch(() => {})
                }}
              >
                {a.quote}
              </button>
              <div className="mt-0.5 flex items-center gap-1">
                <input
                  aria-label="划线批注"
                  placeholder="批注（可选）"
                  defaultValue={a.note ?? ''}
                  onBlur={e => {
                    const root = vaultRoot()
                    if (root) void backend.webAnnotNote(state.key, a.id, e.target.value, root).catch(() => {})
                  }}
                  className="min-w-0 flex-1 rounded-sm border border-line bg-paper-deep px-1 py-0.5 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard focus:border-accent"
                />
                <button type="button" aria-label={`删除划线：${a.quote.slice(0, 12)}`} title="删除" onClick={() => void delAnno(a.id)} className={btn}>
                  <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                  </svg>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {/* 加载进度：不定长推进条（加载中可见，完成即隐） */}
      <div aria-hidden="true" className={cls('absolute inset-x-0 bottom-0 h-px overflow-hidden', state.loading ? 'block' : 'hidden')}>
        <div className="nova-web-progress h-full w-1/3 bg-accent" />
      </div>
    </div>
  )
}
