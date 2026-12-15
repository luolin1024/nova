import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow as tauriWindow } from '@tauri-apps/api/window'
import { backend, isTauri } from '../lib/backend'
import { isMac } from '../lib/platform.ts'
import { closeSplit, cls, flush, installReadyUpdate, useStore } from '../lib/store'
import { requestWindowClose } from '../lib/windowControls'
import { FeedbackDialog } from './FeedbackDialog'

/** GitHub 仓库主页（chrome logo 钮的落点；负责人裁定走系统默认浏览器） */
const GITHUB_URL = 'https://github.com/luolin1024/nova'

interface Props {
  /** 宿主行布局微调（PRD §11.1：三键为专属盒内嵌单元，不再是 fixed 浮层） */
  className?: string
  /** 面板开/收（图标 = 向右收起.svg，PRD §11.7）：四键盒的第一键 = 开/收整个右区（rightSlotOpen，与槽值正交）；仅在右槽存在的宿主传入（知识库模式），其余模式保持三键 */
  panel?: { on: boolean; onToggle(): void }
}

function WinButton({ label, danger, pressed, viewBox = '0 0 16 16', filled, disabled, onClick, children }: { label: string; danger?: boolean; pressed?: boolean; viewBox?: string; filled?: boolean; disabled?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cls(
        'flex h-9 w-11 flex-none items-center justify-center text-muted transition-colors duration-(--nova-duration-fast) ease-standard disabled:opacity-45',
        danger ? 'hover:bg-danger hover:text-inverse' : 'hover:bg-hover hover:text-ink',
      )}
    >
      <svg className="nova-icon" viewBox={viewBox} style={filled ? { fill: 'currentColor', stroke: 'none' } : undefined} aria-hidden="true">
        {children}
      </svg>
    </button>
  )
}
/**
 * 窗口 chrome（PRD §11.7 修订五 + 2026-12-11 增列 + macOS 原生键适配）：专属盒内嵌单元，嵌在每个
 * 模式顶部行右端（知识库=标签条带行；AI 会话=会话头行右端；自动化/任务清单/贡献视图=各自头行
 * 右端）——结构上永不与任何内容重叠。键序：⛶ 面板开/收（有右槽的宿主才有）→ ⬇ 下载更新（仅在
 * 有可用更新时出现）→ 反馈 → GitHub 仓库 → 最小化/最大化/关闭。macOS 壳走 titleBarStyle hidden，
 * 最小化/最大化/关闭由系统红绿灯承担（原始按钮逻辑），整组不渲染这三键以免重复；Windows 保持
 * frame:false 自绘三键。关闭键走既有保存确认路径（requestWindowClose：flush → closeSplit），不得
 * 绕过防丢稿守卫——macOS 原生红绿灯的 close 由壳拦下转 nova://close-requested，同样走这条链。
 * 浏览器预览（非 Tauri）没有窗口可控制：整组不渲染。
 */
export function WindowChrome({ className, panel }: Props) {
  const win = useMemo(() => (isTauri ? tauriWindow() : null), [])
  const [maximized, setMaximized] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const { updateReady, updateInstalling } = useStore()
  useEffect(() => {
    if (!win) return
    let disposed = false
    let unlisten: (() => void) | null = null
    let unlistenClose: (() => void) | null = null
    void win.onResized(async () => setMaximized(await win.isMaximized())).then(f => {
      if (disposed) f()
      else unlisten = f
    })
    // 壳侧原生关窗（macOS 红绿灯等）：同一防丢稿链收口——先落盘再 approve，失败窗留在原地
    // （横幅/轻提示由 flush / closeSplit 自给）。Tauri 构建不会收到此事件，订阅空挂。
    void listen('nova://close-requested', () => {
      void (async () => {
        try {
          if (await flush() && await closeSplit()) await invoke('plugin:window|approve_close')
          else await invoke('plugin:window|cancel_close')
        } catch {
          await invoke('plugin:window|cancel_close').catch(() => {})
        }
      })()
    }).then(f => {
      if (disposed) f()
      else unlistenClose = f
    }).catch(err => {
      // 监听挂不上 = 壳侧关窗请求将无人应答（窗留在原地）：记日志并回报 cancel，绝不半关
      console.error('[nova] close-requested 监听失败，关窗守卫未就绪', err)
      void invoke('plugin:window|cancel_close').catch(() => {})
    })
    return () => {
      disposed = true
      unlisten?.()
      unlistenClose?.()
    }
  }, [win])

  if (!win) return null
  return (
    <div
      role="group"
      aria-label="窗口控制"
      className={cls('pointer-events-none flex h-10 flex-none items-stretch', className)}
    >
      <div className="pointer-events-auto flex items-stretch">
        {panel && (
          <WinButton label="面板开/收" pressed={panel.on} onClick={panel.onToggle} viewBox="0 0 1024 1024" filled>
            {/* 面板开/收图标 = 向右收起.svg（app/public，负责人供图）原样内联；fill 走 currentColor */}
            <path d="M309.333333 917.333333h405.333334c110.933333 0 202.666667-91.733333 202.666666-202.666666v-405.333334C917.333333 198.4 825.6 106.666667 714.666667 106.666667h-405.333334C198.4 106.666667 106.666667 198.4 106.666667 309.333333v405.333334c0 110.933333 91.733333 202.666667 202.666666 202.666666z m405.333334-746.666666c76.8 0 138.666667 61.866667 138.666666 138.666666v405.333334c0 76.8-61.866667 138.666667-138.666666 138.666666H405.312V170.666667H714.666667zM341.312 170.666667v682.666666H309.333333C232.533333 853.333333 170.666667 791.466667 170.666667 714.666667v-405.333334C170.666667 232.533333 232.533333 170.666667 309.333333 170.666667h31.978667z m200.042667 178.026666a29.184 29.184 0 0 1 38.784 0l158.506666 145.493334 1.450667 1.450666a23.68 23.68 0 0 1-1.472 34.176l-158.464 145.493334-1.578667 1.322666a29.226667 29.226667 0 0 1-37.226666-1.344l-1.450667-1.429333a23.701333 23.701333 0 0 1 1.450667-34.176L680.448 512l-139.093333-127.68-1.450667-1.450667a23.701333 23.701333 0 0 1 1.450667-34.176z" />
          </WinButton>
        )}
        {updateReady && (
          <WinButton
            label={updateInstalling ? '更新下载安装中…' : `下载更新 v${updateReady.version}`}
            disabled={updateInstalling}
            onClick={() => void installReadyUpdate()}
          >
            <path d="M8 2.5v7M4.5 6.5L8 10l3.5-3.5M3 13h10" />
          </WinButton>
        )}
        <WinButton label="反馈" viewBox="0 0 16 16" onClick={() => setFeedbackOpen(true)}>
          <path d="M2.5 4.5A1.5 1.5 0 0 1 4 3h8a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 12 11H5.5l-3 2.4V11z" />
          <path d="M5.2 5.7h5.6M5.2 7.7h3.8" />
        </WinButton>
        <WinButton label="GitHub 仓库（系统浏览器）" viewBox="0 0 16 16" filled onClick={() => void backend.openExternal(GITHUB_URL)}>
          {/* GitHub Mark（octicons mark-github-16）原样内联；fill 走 currentColor */}
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
        </WinButton>
        {feedbackOpen && <FeedbackDialog onClose={() => setFeedbackOpen(false)} />}
        {!isMac && (
          <>
            <WinButton label="最小化" onClick={() => void win.minimize()}>
              <path d="M3.5 8h9" />
            </WinButton>
            <WinButton label={maximized ? '还原' : '最大化'} onClick={() => void win.toggleMaximize()}>
              {maximized ? (
                <>
                  <rect x="3.5" y="5.5" width="7" height="7" rx="1" />
                  <path d="M5.5 3.5h7v7" />
                </>
              ) : (
                <rect x="3.5" y="3.5" width="9" height="9" rx="1" />
              )}
            </WinButton>
            <WinButton
              label="关闭"
              danger
              onClick={() =>
                // 落盘链自身抛错（close 被拒等）：回报 cancel 让壳复位待命，窗留在原地绝不半关
                void requestWindowClose({ flush, closeSplit, close: () => win.close() }).catch(err => {
                  console.error('[nova] 关窗链失败，已回报取消', err)
                  void invoke('plugin:window|cancel_close').catch(() => {})
                })
              }
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </WinButton>
          </>
        )}
      </div>
    </div>
  )
}
