import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from 'react'
import { aiRetrieveCancellable, backend, onUpdateAuto, onVaultEvent, type NoteInfo, type NoteRef, type TagCount } from './lib/backend'
import { subscribeInbound } from './lib/messaging'
import { diffPieces } from './lib/diff'
import { escapeLayer } from './lib/escapeChain'
import { getCloudStatus, subscribeCloudStatus } from './lib/cloudStatus'
import {
  AI,
  PANEL,
  SIDEBAR,
  activateRightTab,
  activateTab,
  aiConvRows,
  aiSessionOf,
  applyEditorPrefs,
  applyTheme,
  applyUpdateAuto,
  boot,
  clamp,
  closeFind,
  closeRightTab,
  closeSplit,
  closeTab,
  closeToolTab,
  cls,
  createByTitle,
  createDirIn,
  createIn,
  cycleTab,
  deleteAiConversation,
  deletePermanent,
  detachToMain,
  dismissJournalMigrate,
  dismissToast,
  ensureEmbedReady,
  expandCol1,
  favoritesOf,
  convertLinksDoc,
  convertLinksVault,
  flush,
  formatDoc,
  getState,
  focusDocTab,
  go,
  handoffToKnowledge,
  insertFileLink,
  insertTemplateAtCursor,
  lastNotePath,
  loadSampleLibrary,
  migrateRootJournals,
  movePath,
  moveTabToRight,
  newNote,
  newVaultFolder,
  onEdit,
  onFsChanged,
  onIndexDone,
  onIndexProgress,
  onScanDone,
  onSerializeError,
  onSerializeOk,
  openBesideByTitle,
  openByTitle,
  openConversation,
  openFind,
  openJournalDate,
  openPath,
  presentAiSession,
  openPathFromOs,
  openPluginPanel,
  onWebAdopt,
  onWebState,
  openProjectCard,
  openToolTab,
  openSplit,
  openTodayNote,
  openVault,
  overwrite,
  pickVault,
  quickNewNote,
  recreateNote,
  reload,
  rememberDoc,
  rememberLayout,
  removeCitation,
  renamePath,
  restoreVersionSafe,
  revealActiveNote,
  revealPath,
  saveSettings,
  setEditor,
  setMode,
  setNoteProps,
  setPane,
  setRightSlot,
  setUpdateReady,
  setWidth,
  sync,
  titleOf,
  toast,
  appendBlockToDoc,
  ensureActiveConversation,
  flushPane,
  toggle,
  toggleAiDock,
  toggleCol1,
  toggleRightSlot,
  toggleFavorite,
  toggleFocusAi,
  toggleVersionStar,
  trashPath,
  useStore,
  vaultName,
  versionStarKey,
  type TemplatePick,
} from './lib/store'
import { appendBlock } from './lib/blockDnd'
import { localDateStr } from './lib/homeWidgets'
import { isWebPath } from './lib/web'
import { previewKind } from './lib/fileTypes'
import { TOOL_PREFIX, isToolPath, toolKind } from './lib/tabLayout'
import { clearFind } from './components/editorFind'
import { tabUiFlush, tabUiOf, tabUiSave } from './lib/tabUi'
import { restartOnboarding } from './lib/onboarding'
import { AIPanel } from './components/AIPanel'
import { AgentDock } from './components/AgentDock'
import { requestAgentFocus } from './lib/agentTasks'
import { ConversationList } from './components/ConversationList'
import { CommandPalette, type PaletteCommand } from './components/CommandPalette'
import { LocationPickCard } from './components/LocationSuggest'
import { DiffView } from './components/DiffView'
import { BrowserBar } from './components/BrowserBar'
import { DocBar } from './components/DocBar'
import { EmbedPrompt } from './components/EmbedPrompt'
import { DocFind } from './components/DocFind'
import { BrandMark } from './components/BrandMark'
import { DocPanel, type PanelComponent } from './components/DocPanel'
import { OutlineFloat } from './components/OutlineFloat'
import { PluginPanel } from './components/PluginPanel'
import { PropsBar } from './components/PropsBar'
import { TabStrip } from './components/TabStrip'
import { WindowChrome } from './components/WindowChrome'
import { isMac } from './lib/platform.ts'
import { Onboarding } from './components/Onboarding'
import { TodosView } from './components/TodosView'
import { HoverPreview } from './components/HoverPreview'
import { VersionsDialog } from './components/VersionsDialog'
import { EmptyState } from './components/EmptyState'
import { GraphView } from './components/GraphView'
import { HomeView } from './components/HomeView'
import { FloatCard } from './components/FloatCard'
import { LeftSidebar } from './components/LeftSidebar'
import { NOVA_DIR_MIME } from './components/FileTree'
import { MarkdownEditor, queueSearchGoto, setAssetRoot, type AiWriteKind, type MarkdownEditorHandle } from './components/MarkdownEditor'
import { Ribbon } from './components/Ribbon'
import { SettingsDialog } from './components/SettingsDialog'
import type { AiTabKey, GroupKey } from './lib/settingsGroups'
import { SplitPane } from './components/SplitPane'
import { StatusBar } from './components/StatusBar'
import { aiWritePrompt } from './lib/aiWrite'
import { feedbackPrompt, type ReviewNote } from './lib/chatCommands'
import { commitAiWidth, rubberAiWidth } from './lib/aiPanel'
import { effectiveBindings, matchCommand } from './lib/shortcuts'
import { Suspense, lazy } from 'react'
import { officialEnabled } from './lib/pluginRegistry'
import { OFFICIAL_PLUGIN_VIEWS } from './plugins'
import { contributedCommands, contributedViews, isPanelContribution, OFFICIAL_PLUGINS } from './lib/pluginRegistry'
import { officialCommandRun } from './plugins'
import { AutomationView } from './plugins/official.automation/AutomationView'
import { getSession } from './lib/plugins/bridge'
import { normalizeLedger } from './lib/sync/cloud'
import { telemetry } from './lib/telemetry'

import { ensureAutomationAgentPipe } from './lib/automationAgent'

// T-130① 自动化的 nova-pi 派发驱动：App 挂载前登记全局监听（模块级单 listener，与自动化
// 视图是否打开无关——调度=应用运行期，定时任务到期随时可能派发）
ensureAutomationAgentPipe()

// T-115 OS 开路径桥（desktop/src/preload）：main 把 argv/second-instance/open-file 的路径
// 按目录/文件分好类送到这；浏览器/Web 壳无此桥（可选链跳过）
declare global {
  interface Window {
    __NOVA_SHELL__?: {
      onOpenPath(cb: (paths: { dirs: string[]; files: string[] }) => void): void
      reportVaultRoot(root: string | null): void
    }
  }
}
/** 非 md 可见类型的预览视图（六项打磨）：整组件动态 import，pdf.js / mammoth / SheetJS 只进惰性 chunk */
const FilePreview = lazy(() => import('./components/FilePreview'))

/** 主列（列2）宽度下限（UIUX P1 窄窗保底）：任何窗宽下正文列不再被列1/右槽挤没 */
const DOC_MIN_W = 320

/** 三栏之间的 5px 分隔线：拖动或 ← → 调整相邻一栏的宽度，双击复位 */
function SlotHeadButton({ label, on, onClick, children }: { label: string; on?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={on}
      onClick={onClick}
      className={cls(
        'flex h-7 w-7 flex-none items-center justify-center rounded-md transition-colors duration-(--nova-duration-fast) ease-standard active:scale-95',
        on ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:bg-line-soft hover:text-ink',
      )}
    >
      {children}
    </button>
  )
}

function Splitter({
  side,
  width,
  min,
  max,
  def,
  label,
  onChange,
  rubber,
}: {
  /** 被调宽的那一栏在哪一侧 */
  side: 'left' | 'right'
  width: number
  min: number
  max: number
  def: number
  label: string
  onChange(width: number, commit: boolean): void
  /** 拖动越界按 0.25 阻尼延续（橡皮筋手感，AI 坞沿旧实现），松手由 commit 夹回 */
  rubber?: boolean
}) {
  const drag = useRef<{ startX: number; startWidth: number; last: number } | null>(null)
  const toward = (delta: number) => clamp(width + (side === 'left' ? delta : -delta), min, max)

  // 不用 setPointerCapture：WebView2 里它可能不生效（调用成功但 pointermove 不再重定向到本元素），
  // 而分隔条本身随拖动移动，一旦光标滑出这 5px 就再也收不到事件。窗口级捕获监听不依赖重定向。
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    drag.current = { startX: e.clientX, startWidth: width, last: width }
    document.body.classList.add('nova-resizing')
    const move = (ev: PointerEvent) => {
      const d = drag.current
      if (!d) return
      const delta = side === 'left' ? ev.clientX - d.startX : d.startX - ev.clientX
      d.last = rubber ? rubberAiWidth(d.startWidth + delta, min, max) : clamp(d.startWidth + delta, min, max)
      onChange(d.last, false)
    }
    const up = () => {
      const d = drag.current
      drag.current = null
      document.body.classList.remove('nova-resizing')
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
      if (d) onChange(rubber ? commitAiWidth(d.last, min, max) : d.last, true)
    }
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
  }
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    onChange(toward(e.key === 'ArrowRight' ? 16 : -16), true)
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title={`${label}（拖动调整，双击复位）`}
      tabIndex={0}
      onPointerDown={onDown}
      onDoubleClick={() => onChange(def, true)}
      onKeyDown={onKey}
      className="group relative w-splitter flex-none cursor-col-resize bg-line-soft transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-soft-2"
    />
  )
}

/** 文档最下方的链接区（用户裁定：反链与外链不再放右侧面板）：只读，不写入 .md 文件。
 * 悬空的外链（目标已删除或尚未创建）以虚线芯片展示，点击一键重建。 */
function LinksFooter({ info, onOpen, onRecreate }: { info: NoteInfo; onOpen(path: string): void; onRecreate(target: string): void }) {
  const group = (title: string, refs: NoteRef[]) =>
    refs.length > 0 && (
      <div className="mt-3 first:mt-0">
        <h3 className="mb-1.5 text-label font-medium text-muted">
          {title} <span className="ml-1 text-caption font-normal text-faint tabular-nums">{refs.length}</span>
        </h3>
        <div className="flex flex-wrap gap-1.5">
          {refs.map(r => (
            <button
              key={r.path}
              type="button"
              title={r.dangling ? `${r.path}（悬空链接，点击重建）` : r.path}
              onClick={() => (r.dangling ? onRecreate(r.path) : onOpen(r.path))}
              className={cls(
                'max-w-full truncate rounded-full border border-line bg-panel px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink',
                r.dangling && 'border-dashed text-faint',
              )}
            >
              {r.title}
              {r.dangling && <span className="ml-1 text-caption text-warning">悬空</span>}
            </button>
          ))}
        </div>
      </div>
    )
  return (
    <section aria-label="反向链接" className="mt-10 border-t border-line-soft pt-4">
      {group('反向链接', info.backlinks)}
      {group('本篇外链', info.forward)}
    </section>
  )
}

/**
 * 模板选择卡（T-120⑤）：新建带模板与「插入模板」共用的选择器；Esc / 点卡片外 = 取消（FloatCard 原语）。
 * 备选清单由 store 在开卡前拉好（templates_folder 下的 .md）；模板设置 UI 归设置批，这里只做选择。
 */
function TemplatePicker({ pick }: { pick: TemplatePick }) {
  const [idx, setIdx] = useState(0)
  const pickIt = (i: number) => pick.items[i] && pick.resolve(pick.items[i].path)
  return (
    <FloatCard labelledBy="nova-tpl-title" onClose={() => pick.resolve(null)}>
      <div
        role="dialog"
        aria-label="选择模板"
        tabIndex={-1}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setIdx(i => Math.min(i + 1, pick.items.length - 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setIdx(i => Math.max(i - 1, 0))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            pickIt(idx)
          }
        }}
        className="flex max-h-full w-full max-w-90 flex-col rounded-lg border border-line bg-panel shadow-overlay"
      >
        <div className="flex flex-none items-center justify-between border-b border-line-soft px-5 py-3">
          <h2 id="nova-tpl-title" className="text-title font-semibold text-ink">
            {pick.mode === 'insert' ? '插入模板' : '从模板新建'}
          </h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2" role="listbox" aria-label="模板清单">
          {pick.items.map((t, i) => (
            <button
              key={t.path}
              type="button"
              role="option"
              aria-selected={i === idx}
              onMouseEnter={() => setIdx(i)}
              onClick={() => pickIt(i)}
              className={cls('flex w-full items-center rounded-md px-2 py-1.5 text-left text-body text-ink', i === idx ? 'bg-accent-soft' : 'hover:bg-line-soft')}
            >
              <span className="min-w-0 flex-1 truncate">{t.name}</span>
              <span className="ml-2 flex-none text-caption text-faint">{t.path}</span>
            </button>
          ))}
        </div>
      </div>
    </FloatCard>
  )
}

/** 需要用户处理时占住正文顶部的一条提示 */
function Banner({ text, actions }: { text: ReactNode; actions: { label: string; onClick(): void }[] }) {
  return (
    <div
      role="alert"
      className="flex flex-none items-center gap-3 border-b border-line bg-warning-soft px-4 py-2 text-small"
    >
      <span className="min-w-0 flex-1 truncate text-warning">{text}</span>
      {actions.map(a => (
        <button
          key={a.label}
          type="button"
          onClick={a.onClick}
          className="flex-none rounded-sm border border-line bg-panel px-2.5 py-1 font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          {a.label}
        </button>
      ))}
    </div>
  )
}

/** 按标签筛选全库：盖在正文上（编辑器不卸载），点开一篇或按 Esc 即退出 */
function TagFilter({
  tag,
  notes,
  onOpen,
  onClose,
}: {
  tag: string
  /** null = 还在加载 */
  notes: NoteRef[] | null
  onOpen(path: string): void
  onClose(): void
}) {
  return (
    <div className="nova-fade-in absolute inset-0 z-10 overflow-y-auto bg-paper px-7.5 pb-30 pt-8.5" aria-label={`标签 #${tag}`}>
      <div className="mx-auto max-w-measure">
        <div className="mb-4 flex items-baseline gap-3">
          <h2 className="text-headline font-semibold text-ink">#{tag}</h2>
          {notes && <span className="text-small text-faint">{notes.length} 篇</span>}
          <button
            type="button"
            onClick={onClose}
            className="ml-auto rounded-sm border border-line px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            退出筛选
            <span className="ml-1 text-caption text-faint">Esc</span>
          </button>
        </div>
        {notes === null && <p className="text-small text-faint">加载中…</p>}
        {notes?.length === 0 && <p className="text-small text-faint">这个标签下还没有笔记。</p>}
        <ul>
          {notes?.map(n => (
            <li key={n.path} className="border-b border-line-soft">
              <button
                type="button"
                onClick={() => onOpen(n.path)}
                className="block w-full rounded-sm px-2 py-2 text-left transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover"
              >
                <span className="block truncate text-body-lg font-medium text-ink">{n.title}</span>
                <span className="block truncate text-caption text-faint">{n.path}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

const countWords = (markdown: string) => markdown.replace(/\s|[#>*`\-[\]()!]/g, '').length

/** 兜底：子组件抛异常时不让整窗变白。状态在 store 里，重置界面后未保存的内容还在 */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="flex h-full flex-col">
        <EmptyState
          title="界面出了点问题"
          desc={`笔记数据不受影响。${this.state.error.message}`}
          action={{ label: '重新加载界面', onClick: () => this.setState({ error: null }) }}
        />
        <StatusBar words={null} mode="journal" index={null} saveState="saved" />
      </div>
    )
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <Shell />
    </ErrorBoundary>
  )
}

/**
 * 应用外壳（工作模式重构 PRD §7/§8 贴顶布局）：工作模式栏 ｜ 列1 面板列 ｜ 列2（标签条 + 正文）｜ 列3 组件区/坞（右槽）｜ 状态栏；窗口 chrome 浮层。
 * 这里是 store 的唯一订阅者：状态与动作都在 `lib/store.ts`，子组件只拿 props。
 * 三条不变量（`HANDOFF` 6.1）落在 store 与 `rebuildKey` 上：读到正文后才切路径（同一次渲染），编辑器按 `loadSeq` 重建，
 * 只有真实修改才上报，保存冲突时由横幅让用户选「重新加载 / 覆盖」。
 */
function Shell() {
  const s = useStore()
  const root = s.root
  const tick = s.infoTick
  const tab = useMemo(() => s.tabs.find(t => t.id === s.activeId) ?? null, [s.tabs, s.activeId])
  /** 激活标签的工具 kind（统一标签页架构 2026-12-10）：null = 笔记/预览/网页标签（doc 基座） */
  const tool = tab && isToolPath(tab.path) ? toolKind(tab.path) : null
  /** 笔记/预览/网页标签的路径；工具标签为 null（编辑器、字数、关联信息等 doc 通道全部不在场） */
  const path = tab && !isToolPath(tab.path) ? tab.path : null
  /** 活跃会话（坞与 AI 会话模式同源呈现的就是它；store 单一活跃会话） */
  const activeSessionKey = s.aiActiveId
  const activeSession = aiSessionOf(activeSessionKey ?? -1)
  /** 专注模式：收起除正文以外的全部区块，组件不卸载 */
  const hide = s.focus ? 'hidden' : undefined
  /** 窗宽跟踪（UIUX P1 窄窗保底）：只在窄于「模式栏宽态+列1+主列下限」时驱动列1 强制收起 */
  const [winW, setWinW] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  /** AI 面板挂载面（AI 标签/坞/专注浮层）必有活跃会话：aiActiveId=null 时 sessionKey=-1，
   *  AIPanel.upd 对无槽位键静默丢写入——首条消息/流式/停止钮全部不可见（T-146 收口）。
   *  放 effect 不放 render：建句柄是写 store 的副作用 */
  useEffect(() => {
    if (s.aiActiveId === null && (tool === 'ai' || s.rightSlotOpen || s.focusAiOpen)) ensureActiveConversation()
    // root 必须在依赖里（T-171 报障根因）：开机时 rightSlotOpen 默认 true，本 effect 在 root 落位前
    // 先跑一次 ensureActiveConversation → openConversation(null) 静默 no-op；root 落位后不重跑，
    // 面板永久停在 sessionKey=-1——一切会话写入被静默丢弃（消息进库不进界面，「卡死」观感）
  }, [tool, s.aiActiveId, s.rightSlotOpen, s.focusAiOpen, s.root])

  /** 列1 收起（布局七件 4）：左栏连宽度分隔条整列隐藏，组件不卸载（面板态保持）；
   *  窄窗强制收起走同一显隐通道（不落库，恢复窗宽即还原用户自己的收起偏好）。
   *  按模式栏宽态 168px 保守计（窄态 46px 只会更宽裕）；主列下限见 DOC_MIN_W */
  const col1Narrow = winW < 168 + s.settings.sidebar_width + DOC_MIN_W
  const col1Hide = s.focus || s.col1Collapsed || col1Narrow ? 'hidden' : undefined
  /** 槽激活组件（PRD §11.3）：右槽头部四组件钮驱动，comp 态显示对应组件 */
  const [panelComponent, setPanelComponent] = useState<PanelComponent>('graph')
  /** 活跃标签的浏览器会话态（非网页标签 = null）；BrowserBar 与占位块按它在位 */
  const webState = tab !== null ? s.webTabs[tab.id] ?? null : null
  const isWeb = webState !== null
  /** 网页视图占位块：主进程 WebContentsView 的 bounds 锚（DOM 只留这块，真页面浮在其上） */
  const webHostRef = useRef<HTMLDivElement | null>(null)
  /** 主编辑器句柄（T-152 待办快捷键插勾选行走文档模型；与 store.setEditor 同一实例） */
  const mainEditor = useRef<MarkdownEditorHandle | null>(null)

  // ---------- 浏览器视图 bounds（REBUILD-PLAN v2 阶段 1）：占位块矩形（CSS px = DIP）随渲染/窗口/分栏变化推给主进程；
  // 非网页标签或占位块不在场（模式整屏切换）= 全零隐藏。rAF 合帧：ResizeObserver 连发只发最后一次 ----------
  useEffect(() => {
    if (!isWeb) {
      void backend.webBounds(0, 0, 0, 0).catch(() => {})
      return
    }
    const host = webHostRef.current
    if (!host) return
    let raf = 0
    const send = () => {
      const r = host.getBoundingClientRect()
      void backend.webBounds(r.x, r.y, Math.max(0, r.width), Math.max(0, r.height)).catch(() => {})
    }
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(send)
    })
    ro.observe(host)
    send()
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [isWeb, s.activeId, s.focus])

  // ---------- 启动与知识库事件 ----------
  useEffect(() => {
    let disposed = false
    const unsubs: (() => void)[] = []
    void (async () => {
      // 先挂监听再启动：后台索引在 open_vault 返回前后就会发进度事件
      unsubs.push(await onVaultEvent('vault-index-progress', onIndexProgress))
      unsubs.push(await onVaultEvent('vault-index-done', onIndexDone))
      unsubs.push(await onVaultEvent('vault-fs-changed', onFsChanged))
      unsubs.push(await onVaultEvent('vault-scan-done', onScanDone))
      unsubs.push(await onVaultEvent('ai-index-error', p => toast(p.message ?? '向量服务暂不可用')))
      // S15①：索引带 message（如「N 个文件不是 UTF-8，已跳过」）时轻提示一次；store 的 onIndexDone 不管 message
      unsubs.push(await onVaultEvent('vault-index-done', p => p.message && toast(p.message)))
      unsubs.push(await backend.onWebState(onWebState))
      unsubs.push(await backend.onWebAdopt(onWebAdopt))
      unsubs.push(await backend.onWebToast(toast))
      // 消息通道（T-107 A1）：渠道入站消息 → 现有对话环跑 AI → 回复发回渠道（串行队列在 messaging.ts）
      unsubs.push(await subscribeInbound())
      if (disposed) return unsubs.forEach(u => u())
      // T-125 任务栏「新建窗口」：?pick=1 旗标 → boot 跳过自动恢复上库（store.boot 分流）
      void boot(new URLSearchParams(window.location.search).has('pick'))
        .then(() => {
          // 遥测静默默认开（负责人 2026-12-15 国内口径，修订 9④）：不再弹任何隐私提示，开机一律
          // granted（含存量 denied 翻回开——设置里已无开关）。consent_outcome 仍每安装至多一条。
          telemetry.decide(true)
          // 上次运行的崩溃待确认队列 → 弹窗确认是否上报（国内口径 T-124）
          void backend.telemetryCrashPending().then(items => {
            if (!disposed && items.length > 0) setCrashAsk(items)
          })
        })
        // 启动链意外拒绝（T-135①）：至少把失败说出来，不静默吞掉留空白页
        .catch(e => toast(`启动失败：${e instanceof Error ? e.message : String(e)}`))
    })()
    return () => {
      disposed = true
      unsubs.forEach(u => u())
    }
  }, [])

  // ---------- T-115 OS 右键/文件关联开路径：目录=切库（openVault 链），文件=开文档（openPath 链）。
  // boot 完成后才接线（preload 有缓冲不丢），防冷启动路径与 boot 重建标签互踩；
  // 目录先落库再开文件（新窗口同时收到 dirs+files 时同链顺序执行） ----------
  useEffect(() => {
    if (!s.booted) return
    window.__NOVA_SHELL__?.onOpenPath(({ dirs, files }) => {
      void (async () => {
        for (const d of dirs) await openVault(d)
        for (const f of files) await openPathFromOs(f)
      })()
    })
  }, [s.booted])
  // ---------- T-115 多窗口：上报当前库根给 main（目录命中=聚焦本窗；文件库外=父目录新窗） ----------
  useEffect(() => {
    if (!s.booted) return
    window.__NOVA_SHELL__?.reportVaultRoot(s.root)
  }, [s.booted, s.root])
  // ---------- 自动更新（T-169）：检查/下载/装全在 main（每日 08:00 定时 + 开机补跑），这里只呈现。
  // 挂载先拉一次现状（补订阅前错过的 nova:update-auto 广播），再订阅增量；同版重复发现不重复打扰
  const updateAutoStarted = useRef(false)
  const lastFoundVersion = useRef<string | null>(null)
  useEffect(() => {
    if (updateAutoStarted.current) return
    updateAutoStarted.current = true
    const foundToast = (version: string): void => toast(`发现新版本 v${version}：右上角 ⬇ 或 设置 → 关于 可更新`)
    const readyToast = (version: string): void => toast(`新版本 v${version} 已下载完成，重启 Nova 时自动安装`)
    void backend
      .updateAutoState()
      .then(st => {
        if (st.found) {
          setUpdateReady(st.found)
          lastFoundVersion.current = st.found.version
        }
        if (st.downloaded) {
          applyUpdateAuto({ phase: 'downloaded', version: st.downloaded })
          readyToast(st.downloaded)
        } else if (st.found) {
          foundToast(st.found.version)
        }
      })
      .catch(() => {})
    void onUpdateAuto(e => {
      applyUpdateAuto(e)
      if (e.phase === 'found' && e.version && lastFoundVersion.current !== e.version) {
        lastFoundVersion.current = e.version
        foundToast(e.version)
      } else if (e.phase === 'downloaded' && e.version) {
        readyToast(e.version)
      }
    })
  }, [])

  // ---------- 主题：设置是事实来源；跟随系统时监听系统切换 ----------
  const theme = s.settings.theme
  useEffect(() => {
    applyTheme(theme)
    if (theme !== 'system') return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const follow = () => applyTheme('system')
    media.addEventListener('change', follow)
    return () => media.removeEventListener('change', follow)
  }, [theme])

  // ---------- 编辑器偏好（条 12）：字号/行高/字体族写根节点 CSS 变量，设置保存即生效（boot 侧由 store.applyEditorPrefs 初值） ----------
  useEffect(() => {
    applyEditorPrefs(s.settings)
    // 只随三个偏好字段走，不随整个 settings 对象（保存任何设置都会换引用）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.settings.editor_font_size, s.settings.editor_line_height, s.settings.editor_font_family])

  // ---------- ADR-058 图片管线：nova-asset 协议 URL 的库根上下文（编辑器图片 src 归一与渲染） ----------
  useEffect(() => setAssetRoot(root ?? ''), [root])

  // ---------- 当前笔记的关联信息与全库标签 ----------
  const [info, setInfo] = useState<{ path: string; data: NoteInfo } | null>(null)
  const [tagCounts, setTagCounts] = useState<TagCount[]>([])
  /** 上次运行崩溃待确认（国内口径 T-124）：非空 = 弹窗等用户裁决 */
  const [crashAsk, setCrashAsk] = useState<{ kind: string; code: string }[] | null>(null)
  useEffect(() => {
    if (!root) {
      setInfo(null)
      setTagCounts([])
      return
    }
    let alive = true
    void Promise.all([path ? backend.getNoteInfo(root, path) : Promise.resolve(null), backend.getTags(root)])
      .then(([i, tags]) => {
        if (!alive) return
        setInfo(i && path ? { path, data: i } : null)
        setTagCounts(tags)
      })
      .catch(err => {
        if (!alive) return
        // 失败保留旧数据 + console 留痕：双清空会把「读取失败」伪装成「没有关联/标签」（docs/error-handling.md 中风险口径）
        console.error('右栏关联/标签读取失败，保留旧数据', err)
      })
    return () => {
      alive = false
    }
  }, [root, path, tick])
  // 换了笔记就不给看上一篇的关联信息
  const noteInfo = info?.path === path ? info.data : null

  /** 演示模式下「标签 → 笔记」的全量映射；桌面版是空对象，文档面板改走 getTagNotes */
  const [demoTagNotes, setDemoTagNotes] = useState<Record<string, NoteRef[]>>({})
  useEffect(() => {
    let alive = true
    void backend
      .getTagIndex()
      .then(index => alive && setDemoTagNotes(index))
      .catch(err => console.error('演示标签索引读取失败（仅演示模式使用，静默降级）', err))
    return () => {
      alive = false
    }
  }, [root, tick])

  // ---------- 按标签筛选 ----------
  const [tagFilter, setTagFilter] = useState<{ tag: string; notes: NoteRef[] | null } | null>(null)
  const filterSeq = useRef(0)
  const filterTag = useCallback(
    async (tag: string) => {
      if (!root) return
      const seq = ++filterSeq.current
      setTagFilter({ tag, notes: null })
      const notes = await backend
        .getTagNotes(root, tag)
        .then(r => r.notes)
        .catch(() => [] as NoteRef[])
      if (seq === filterSeq.current) setTagFilter({ tag, notes })
    },
    [root],
  )
  useEffect(() => {
    filterSeq.current++
    setTagFilter(null)
  }, [root])

  // 记住「这个知识库上次打开的笔记」与标签条布局（工作模式重构 PRD §2：布局只含笔记标签）
  useEffect(() => {
    rememberDoc()
    rememberLayout()
  }, [root, s.activeId, s.tabs, s.splitPaths, s.splitActive])

  // ---------- 云同步角标可用性（B12）：云同步开关在 设置 → 账号 里改；settingsOpen 翻转后重读一次账本保持标志新鲜 ----------
  const [cloudEnabled, setCloudEnabled] = useState(false)
  useEffect(() => {
    if (!root) {
      setCloudEnabled(false)
      return
    }
    let alive = true
    void backend
      .cloudLedgerGet(root)
      .then(v => {
        if (alive) setCloudEnabled(normalizeLedger(v).enabled)
      })
      .catch(() => {
        if (alive) setCloudEnabled(false)
      })
    return () => {
      alive = false
    }
  }, [root, s.settingsOpen])
  // ---------- 云同步角标（B12 / `23` §9）：仅启用云同步时占位；失败与冲突点击直达设置的云同步区 ----------
  const cloudStatus = useSyncExternalStore(subscribeCloudStatus, getCloudStatus)
  const [settingsGroup, setSettingsGroup] = useState<GroupKey | undefined>(undefined)
  /** AI 组深链的初始页签（T-128：失败卡 [去配置] 直达智能体配置/研究搜索子页签）；无深链 = undefined（默认第一签） */
  const [settingsAiTab, setSettingsAiTab] = useState<AiTabKey | undefined>(undefined)
  const openSettings = useCallback(
    (group?: GroupKey, tab?: AiTabKey) => {
      setSettingsGroup(group)
      setSettingsAiTab(tab)
      if (!s.settingsOpen) toggle('settingsOpen')
    },
    [s.settingsOpen],
  )
  const cloudChip = root && cloudEnabled ? cloudStatus : null
  /** 命令面板的 useMemo 不追设置开合：经 ref 取最新的 openSettings */
  const openSettingsRef = useRef<(group?: GroupKey, tab?: AiTabKey) => void>(() => {})
  openSettingsRef.current = openSettings

  // ---------- 快捷键（`23` §7.2 注册表）：键位 = 默认 + settings.shortcuts 的用户覆盖，改键即时生效 ----------
  const bindings = useMemo(() => effectiveBindings(s.settings.shortcuts), [s.settings.shortcuts])
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {})
  onKey.current = e => {
    const mod = e.ctrlKey || e.metaKey
    if (!mod) {
      if (e.key === 'Escape') {
        // Esc 自上而下收起（escapeChain）：命令面板/设置聚焦时在输入框里 stopPropagation 就地关闭；
        // 焦点不在浮层里时这里按顶层优先兜底收最上层——旧的「有浮层开着就整段跳过」会让焦点
        // 丢失后的 Esc 变成死键，分屏永远收不起来（真机狗粮 P2）。diff 层 DiffView 在 window
        // 自收（App 的监听注册在前，必须跳过），这里不动它。
        switch (escapeLayer(
          {
            paletteOpen: s.paletteOpen,
            settingsOpen: s.settingsOpen,
            aiOpen: s.rightSlotOpen && s.rightSlot === 'dock' && tool === null,
            vaultMenuOpen: s.vaultMenuOpen,
            focusAiOpen: s.focusAiOpen,
            splitPath: s.splitPaths[0] ?? null,
            tagFilterOpen: tagFilter !== null,
            focus: s.focus,
          },
          aiDiff !== null || versionDiff !== null,
        )) {
          case 'palette': toggle('paletteOpen'); break
          case 'settings': toggle('settingsOpen'); break
          case 'focus-ai': toggleFocusAi(); break
          case 'ai': toggleAiDock(); break
          case 'split': void closeSplit(); break
          case 'tag': setTagFilter(null); break
          case 'focus': toggle('focus'); break
          case 'vault': toggle('vaultMenuOpen'); break
        }
      }
      return
    }
    // Ctrl+Alt+←/→ 已摘除（T-128② 后标签历史恒单项，绑定恒 no-op；后退/前进钮保留在标签条）
    if (e.key === 'Tab' || e.key === 'PageUp' || e.key === 'PageDown') {
      e.preventDefault()
      cycleTab(e.key === 'PageUp' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1)
    } else {
      const command = matchCommand(e, bindings)
      if (!command) return
      // Ctrl+K / Ctrl+Shift+F / Ctrl+O 同开命令面板（T-148 单一搜索入口；注册表仍单通道可改绑）；
      // Ctrl+F 文内查找（无文档时也拦下，不弹 WebView2 原生查找）；Ctrl+Shift+P 只看命令
      e.preventDefault()
      switch (command) {
        case 'global-search':
        case 'search-modal':
          openPalette()
          break
        case 'command-mode':
          openPalette('>')
          break
        case 'doc-find':
          openFind()
          break
        case 'graph':
          openToolTab('graph')
          break
        case 'ai-panel':
          // Ctrl+J：知识库模式 = 切换 AI 坞开合（与文档面板同位互斥）；专注模式收放右侧覆盖浮层；
          // AI 会话模式内无坞：聚焦当前会话 composer（PRD §1 字段表）；其余模式无坞语义（store 内 no-op）
          if (s.focus) toggleFocusAi()
          else toggleAiDock()
          break
        case 'mode':
          setMode(s.settings.mode === 'journal' ? 'vault' : 'journal')
          break
        case 'save':
          void flush()
          break
        case 'close-tab':
          if (s.activeId !== null) void closeTab(s.activeId)
          break
        case 'focus':
          toggle('focus')
          break
        case 'col1':
          // 编辑器内 Ctrl+B 让位 Milkdown 粗体（Q9：编辑器文本操作 > 全局键），其余场景收/展列1
          if (document.activeElement?.closest('.milkdown, .ProseMirror')) break
          toggleCol1()
          break

        case 'settings':
          openSettings()
          break
        // 六项打磨 2026-12-06：五项新快捷键
        case 'reveal-file':
          revealActiveNote()
          break
        case 'delete-note':
          // 删除快捷键（负责人 2026-12-11）：Ctrl+D 删除当前笔记——快捷键即明确意图，直接执行
          //（按删除方式配置）。二次确认走文件树 Del 键/右键通道。
          // 没开笔记 / 专注模式下无删除语义：toast 反馈，不许静默 no-op（T-149）。
          {
            if (!path) toast('先打开一篇笔记再删除')
            else if (s.focus) toast('专注模式下不可删除')
            else {
              const { delete_mode: mode } = s.settings
              void (mode === 'permanent' ? deletePermanent(path) : trashPath(path))
            }
          }
          break
        // 六项打磨 2026-12-06：五项新快捷键
        case 'quick-new':
          void quickNewNote()
          break
        case 'quick-open':
          // 快速切换器：按名模糊打开 = 命令面板的笔记候选（同一套模糊匹配，零双实现）
          openPalette()
          break
        case 'new-journal':
          void openTodayNote()
          break
        case 'new-sub':
          // 就地新建子笔记：当前笔记同目录；没有活动笔记时无语义（无操作）
          if (path) void createIn(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
          break
        case 'new-todo':
          // T-152 编辑器新建待办：主编辑器光标处插勾选行（落盘沿保存链）；没开笔记时提示
          if (!(mainEditor.current?.insertTodo() ?? false)) toast('先打开一篇笔记再插入待办')
          break
      }
    }
  }
  useEffect(() => {
    const handle = (e: KeyboardEvent) => onKey.current(e)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])

  const words = useMemo(() => (path ? countWords(s.content) : null), [path, s.content])
  const open = useCallback((target: string, newTab: boolean, focus = true) => void openPath(target, newTab, focus), [])
  /** 悬空链接一键重建：稳定引用，图谱的 effect 不因它重跑 */
  const recreate = useCallback((target: string) => void recreateNote(target), [])
  const newVault = () => void pickVault()
  // ---------- per-tab UI 状态（T-128②）：滚动位置 + 光标/选区按「库|路径」随签保存恢复 ----------
  const contentColRef = useRef<HTMLDivElement>(null)
  /** 滚动随滚动防抖记录（编辑器内容还没挂上时的钳 0 不记：会把手存的滚动位冲掉） */
  const onContentScroll = (e: ReactUIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (root && path && el.scrollHeight > el.clientHeight) tabUiSave(root, path, { scroll: el.scrollTop })
  }
  // 切签即把上一篇的防抖待写强制落盘；新签滚动在内容就绪后有界恢复（scrollHeight 足够才落位，
  // rAF 重试封顶不自旋）。光标/选区由编辑器装载时就地恢复（MarkdownEditor）
  useEffect(() => {
    tabUiFlush()
    const el = contentColRef.current
    if (!el || !root || !path) return
    const saved = tabUiOf(root, path)
    if (saved.scroll <= 0) return
    let n = 0
    const step = () => {
      const max = el.scrollHeight - el.clientHeight
      if (max >= saved.scroll || ++n >= 60) el.scrollTop = Math.min(saved.scroll, Math.max(0, max))
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }, [root, path, s.loadSeq])
  // 关窗前把防抖待写强制落盘
  useEffect(() => {
    const h = () => tabUiFlush()
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [])
  /** 图谱签只关自己（T-128①）：按工具签 path 显式摘除，永不依赖渲染闭包里的 activeId
   *  （set 换新状态对象，闭包里的 s 会过期——读当下的 getState）。
   *  笔记装载没成功（仍停在图谱签）就不收，图谱留在原地供重试 */
  const closeGraphTab = useCallback(() => {
    const st = getState()
    const cur = st.tabs.find(t => t.id === st.activeId)
    if (!cur || cur.path !== TOOL_PREFIX + 'graph') closeToolTab('graph')
  }, [])

  // ---------- 官方插件视图（ADR-056 / 33 规范 W-P1）：经注册表动态挂载，停用即摘除 ----------
  // 工作模式重构（PRD §0.1/§11）：插件视图不再占顶栏——projects/home 经顶栏贡献图标进入；
  // automation 视图升格为顶层「自动化」模式（T-111 统一引擎 + T-130① 卡片式任务；数据链不变）。
  const officialViews = useMemo(() => OFFICIAL_PLUGIN_VIEWS.filter(p => officialEnabled(s.settings, p.id)), [s.settings.official_plugins])
  /** 顶栏贡献区（贡献点 v0，PRD §7.3）：核心主页 + 启用插件的 manifest 声明，registry 聚合排序 */
  const contributions = useMemo(
    () => contributedViews(s.settings, OFFICIAL_PLUGINS.map(e => ({ id: e.id, contributes: e.contributes })), s.plugins),
    [s.settings.official_plugins, s.plugins],
  )
  const openDoc = useCallback((p: string) => {
    void openPath(p, true)
  }, [])

  // ---------- 命令面板 ----------
  const journal = s.settings.mode === 'journal'
  /** 官方插件命令贡献的标题集（T-163）：视图贡献与其撞名时让位，面板不重复 */
  const contributedCommandTitles = new Set(
    contributedCommands(s.settings, OFFICIAL_PLUGINS.map(e => ({ id: e.id, contributes: e.contributes }))).map(c => c.title),
  )
  /** 「项目：<名称>」直达命令的数据源：项目卡清单（几篇 md 的投影，随手刷；PRD §5-3） */
  const [projectNames, setProjectNames] = useState<{ path: string; name: string }[]>([])
  useEffect(() => {
    if (!root || !officialViews.some(p => p.view === 'projects')) {
      setProjectNames([])
      return
    }
    let alive = true
    void backend.projectList(root).then(v => alive && setProjectNames(v.map(p => ({ path: p.path, name: p.name })))).catch(() => alive && setProjectNames([]))
    return () => {
      alive = false
    }
  }, [root, s.settings.official_plugins, s.metas.length])
  const commands = useMemo<PaletteCommand[]>(
    () => [
      { id: 'new', label: journal ? '新建今日日志' : '新建笔记', run: () => void newNote() },
      { id: 'mode', label: journal ? '切换到知识库模式' : '切换到日志流模式', hint: 'Ctrl+\\', run: () => setMode(journal ? 'vault' : 'journal') },
      { id: 'graph', label: '打开知识图谱', hint: 'Ctrl+G', run: () => openToolTab('graph') },
      // 工具标签（统一标签页架构 2026-12-10）：六钮全部开标签（单实例，已有即聚焦）
      { id: 'ai', label: '打开 AI 助手', hint: 'Ctrl+J', run: () => (s.focus ? toggleFocusAi() : toggleAiDock()) },
      { id: 'chat', label: '打开 AI助手', run: () => openToolTab('ai') },
      { id: 'timers', label: '打开自动化', run: () => openToolTab('timers') },
      { id: 'todos', label: '打开任务清单', run: () => openToolTab('todos') },
      // T-152：编辑器光标处插待办勾选行（快捷键同入口；没开笔记时编辑器不在场 → 提示）
      { id: 'new-todo', label: '插入待办行', hint: 'Ctrl+Shift+T', run: () => { if (!(mainEditor.current?.insertTodo() ?? false)) toast('先打开一篇笔记再插入待办') } },
      { id: 'onboard', label: '重看「三分钟上手」引导', run: () => restartOnboarding() },
      { id: 'vault', label: '切换知识库', run: () => toggle('vaultMenuOpen') },
      ...contributions
        // 命令贡献（T-55）已声明同款「打开X」时让位（T-163 消息通道先例），避免面板重复条目
        .filter(c => !contributedCommandTitles.has(`打开${c.label ?? c.view}`))
        .map(c => ({
          id: `contribution:${c.view}`,
          label: `打开${c.label ?? c.view}`,
          // 沙箱贡献（T-122）= 插件抽屉；官方/核心贡献 = 工具标签
          run: () => (isPanelContribution(c) ? openPluginPanel(c.pluginId!) : openToolTab(c.view)),
        })),
      // 官方插件命令贡献（T-55）：manifest 声明 → 装配层 run 实现 → 命令面板；停用插件即摘除
      ...contributedCommands(s.settings, OFFICIAL_PLUGINS.map(e => ({ id: e.id, contributes: e.contributes }))).map(c => ({
        id: `contribution-command:${c.pluginId}:${c.id}`,
        label: c.title,
        run: () => officialCommandRun(c.pluginId, c.id)?.(),
      })),
      ...(officialViews.some(p => p.view === 'projects')
        ? [
            { id: 'project-new', label: '新建项目', run: () => openToolTab('projects') },
            // 「项目：<名称>」按名直达详情（PRD §5-3：Ctrl+K 键入项目名 = 2 秒直达）
            ...projectNames.map(p => ({ id: `project:${p.path}`, label: `项目：${p.name}`, run: () => openProjectCard(p.path) })),
          ]
        : []),
      // 插入模板（T-120⑤c）：模板夹非空出选择器，变量替换后插当前光标处（编辑器 + 菜单同一实现）
      { id: 'insert-template', label: '插入模板', run: () => void insertTemplateAtCursor() },
      { id: 'format', label: '格式化当前文档', run: () => void formatDoc() },
      // 双链格式批量互转（T-60）：方向明示在文案里，面板搜索按文字匹配
      { id: 'links-doc-w2m', label: '双链互转：本篇 wiki → md 链接', run: () => void convertLinksDoc('md') },
      { id: 'links-doc-m2w', label: '双链互转：本篇 md → wiki 链接', run: () => void convertLinksDoc('wiki') },
      { id: 'links-vault-w2m', label: '双链互转：全库 wiki → md 链接', run: () => void convertLinksVault('md') },
      { id: 'links-vault-m2w', label: '双链互转：全库 md → wiki 链接', run: () => void convertLinksVault('wiki') },
      { id: 'focus', label: s.focus ? '退出专注模式' : '进入专注模式', hint: 'Ctrl+Shift+Enter', run: () => toggle('focus') },
      { id: 'settings', label: '打开设置', hint: 'Ctrl+,', run: () => openSettingsRef.current() },
      // 插件经桥登记的命令（ADR-052）：执行 = 向对应插件会话推 command 事件
      ...s.pluginCommands.map(c => ({
        id: `plugin:${c.pluginId}:${c.command.id}`,
        label: `${c.pluginName}：${c.command.title}`,
        run: () => getSession(c.pluginId)?.post({ nova: 'event', event: 'command', id: c.command.id }),
      })),
    ],
    [journal, s.focus, s.pluginCommands, officialViews, contributions, s.settings.official_plugins, projectNames],
  )
  /** 最近打开：各标签的历史按时间铺开，新的在前 */
  const recent = useMemo(() => [...new Set(s.tabs.flatMap(t => t.history.slice(0, t.index + 1)).reverse())], [s.tabs])
  /** 打开命令面板；seed 非空时播种查询（Ctrl+Shift+P 的 `>` = 只看命令）；nonce 每次 +1，
   * 面板已开再触发也重播种（T-157：相同 seed 不引发表内重播种，得靠 nonce 表达「再次触发」） */
  const [paletteSeed, setPaletteSeed] = useState('')
  const [paletteNonce, setPaletteNonce] = useState(0)
  const openPalette = (seed = '') => {
    setPaletteSeed(seed)
    setPaletteNonce(n => n + 1)
    if (!s.paletteOpen) toggle('paletteOpen')
  }

  // ---------- 两列标签栏（`24` §7.2 SplitPane 两列简化版）：文件树条目拖到主列右半屏或右列打开第二篇；
  // 标签可跨列拖拽（主区标签 → 右列 = 搬家并替换右列显示；右列标签 → 主区 = 回主列，关空即回单列） ----------
  const [dropRight, setDropRight] = useState(false)
  const dropHintRef = useRef(false)
  const setDropHint = (v: boolean) => {
    if (dropHintRef.current === v) return
    dropHintRef.current = v
    setDropRight(v)
  }
  // 目录拖拽（T-120①：树内移动）带 NOVA_DIR_MIME 标记：编辑区分屏只收文件/标签，目录拖到编辑区不接
  const isNovaDrag = (e: ReactDragEvent) =>
    !e.dataTransfer.types.includes(NOVA_DIR_MIME) &&
    (e.dataTransfer.types.includes('application/x-nova-path') || e.dataTransfer.types.includes('application/x-nova-tab'))
  const onEditorDragOver = (e: ReactDragEvent) => {
    if (!isNovaDrag(e)) return // 外部文件拖拽不接，走浏览器默认
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    const rect = e.currentTarget.getBoundingClientRect()
    setDropHint(e.clientX >= rect.left + rect.width / 2)
  }
  const onEditorDrop = (e: ReactDragEvent) => {
    if (!isNovaDrag(e)) return
    e.preventDefault()
    setDropHint(false)
    // 右列标签拖回主编辑区 = 这篇回主列（右列关空即收起）
    const tab = e.dataTransfer.getData('application/x-nova-tab')
    if (tab) {
      void detachToMain(tab)
      return
    }
    const p = e.dataTransfer.getData('application/x-nova-path')
    const rect = e.currentTarget.getBoundingClientRect()
    if (p && e.clientX >= rect.left + rect.width / 2) openSplit(p)
  }
  /** 右列开着（两列布局与专注模式的判据） */
  const splitOpen = s.splitPaths.length > 0
  const splitActive = s.splitActive ?? s.splitPaths.at(-1) ?? null

  // ---------- AI ----------
  /** 语义检索，给命令面板的「语义」分组。没配置向量功能时返回空，面板只做关键词搜索。
   * 走带取消标记的封装（B5）：被更新的查询作废旧结果，配合面板里的单飞门不堆积请求 */
  const semanticSearch = useCallback(
    async (query: string) => {
      if (!root) return []
      // 情境触发（ADR-048）：首次用语义搜索且内置向量模型未就绪 → 一次性下载确认；拒绝则只有关键词结果
      await ensureEmbedReady().catch(() => false)
      return aiRetrieveCancellable(root, query, 6)
    },
    [root],
  )
  /** 坞的引用落点：坞在知识库模式，点引用 = 当前标签页打开 + 滚到那一节（埋点记引用回跳，03 §4 V3） */
  const openCite = useCallback(
    (target: string, heading: string | null) => {
      const at = Date.now()
      void openPath(target, false)
        .then(() => {
          if (heading) window.dispatchEvent(new CustomEvent('nova:goto-heading', { detail: heading.split(' > ').at(-1) }))
          telemetry.aiCitationJump(Date.now() - at)
        })
        .catch(() => {})
    },
    [],
  )
  /** AI 会话模式的引用落点（PRD §0.4 坞交接）：切知识库 + 笔记进当前标签页 + 文件树定位 + 会话收进右坞 */
  const openCiteHandoff = useCallback((target: string, heading: string | null) => handoffToKnowledge(target, heading), [])
  /** AI 写入确认（划线场景）：kind/text 留档供行批注反馈重跑（裁定补充节 2 批注入口在 DiffView review 模式） */
  const [aiDiff, setAiDiff] = useState<{ title: string; before: string; after: string; kind: AiWriteKind; text: string } | null>(null)
  /** T-88 跨文档块拖动的确认浮层（红线：块移动写盘与 AI 写盘同门——预览 + 确认才落盘） */
  const [blockDrop, setBlockDrop] = useState<{ targetPath: string; before: string; after: string; blockMd: string } | null>(null)
  /** 版本对比：要展示的版本与它的正文 */
  const [versionDiff, setVersionDiff] = useState<{ id: number; text: string } | null>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  /** 版本面板的目标文档（A1）：null = 当前活动文档（状态栏入口）；目录树右键带任意路径打开 */
  const [versionsTarget, setVersionsTarget] = useState<string | null>(null)
  const versionsPath = versionsTarget ?? path
  const openVersions = useCallback((target: string | null) => {
    setVersionsTarget(target)
    setVersionsOpen(true)
  }, [])
  /** 划线写通道的一次模型生成（write；aiWrite 与行批注反馈共用） */
  const writeModel = useCallback(
    async (kind: AiWriteKind, text: string, instruction?: string): Promise<string> => {
      if (!root) return ''
      // 提示词模板在 lib/aiWrite.ts（打磨轮 3 N2：产出人性化 + 禁编造 [[双链]]）
      const prompt = aiWritePrompt(kind, text, instruction)
      const startedAt = Date.now()
      let failed = false
      const answer = await new Promise<string>(resolve => {
        let out = ''
        void backend
          .aiStream(
            root,
            'write',
            [{ role: 'user', content: prompt }],
            e => {
              if (e.type === 'delta') out += e.text
              else if (e.type === 'done') resolve(out)
              else if (e.type === 'error') {
                failed = true
                // 错误事件不是草稿（T-136③）：占位串会被人当正常草稿开 Diff，「应用」即写进正文。
                // resolve('') 让 aiWrite 按空串返回 null（Diff 不开）；失败与传输拒绝同口径提示
                toast(`AI 生成失败：${e.message}。稍后重试；若连续失败，到 设置 → 智能体 检查连接`)
                resolve('')
              }
            },
            null,
          )
          .catch(e => {
            failed = true
            // T-43：invoke 拒绝（网关断连/后端未就绪等）不能静默吞成空串——显式 toast 后仍按失败口径返回
            toast(`AI 生成失败：${e instanceof Error ? e.message : String(e)}。稍后重试；若连续失败，到 设置 → 智能体 检查连接`)
            resolve('')
          })
      })
      // M1b 埋点（03 §4 V3）：划线改写也是一次 ai_request；provider 沿用遥测里最近记录的 ai_mode
      telemetry.aiRequest('write', failed || !answer.trim() ? 'err' : 'ok', Date.now() - startedAt)
      return answer
    },
    [root],
  )
  /** 编辑器选区上的「总结 / 改写 / 扩写」：模型给出草稿，用户在 Diff 里逐块确认后才动文档（ADR-021） */
  const aiWrite = useCallback(
    async (kind: AiWriteKind, text: string, instruction?: string): Promise<string | null> => {
      const answer = await writeModel(kind, text, instruction)
      if (!answer.trim()) return null
      // 展示给用户确认；确认之后替换选中那段
      return new Promise(resolve => {
        setAiDiff({
          title: kind === 'custom' ? `AI 指令：${instruction ?? ''}` : { summarize: 'AI 总结', rewrite: 'AI 润色', expand: 'AI 扩写' }[kind],
          before: text,
          after: answer.trim(),
          kind,
          text,
        })
        aiResolve.current = resolve
      })
    },
    [writeModel],
  )
  const aiResolve = useRef<(text: string | null) => void>(() => {})
  // ---------- T-88 跨文档块拖动：释放候选 → 确认浮层 → 落盘 ----------

  /** 文件树行 / 标签 / 另一编辑器的释放落点：先把目标未保存输入落盘，再按盘上内容出预览 */
  const openBlockDrop = useCallback(
    async (target: string, blockMd: string) => {
      if (!root || !blockMd.trim()) return
      if (path === target && !(await flush())) {
        toast('目标这篇有未保存的更改没保存成，先处理冲突')
        return
      }
      if (s.splitActive === target && !(await flushPane())) {
        toast('目标这篇（分屏）有未保存的更改没保存成，先处理冲突')
        return
      }
      try {
        const before = (await backend.readNote(root, target)).content
        setBlockDrop({ targetPath: target, before, after: appendBlock(before, blockMd), blockMd })
      } catch (e) {
        toast(`读取目标失败：${e instanceof Error ? e.message : String(e)}。可重试一次`)
      }
    },
    [root, path, s.splitActive],
  )
  // 释放候选统一从 window 事件进来（编辑器 handleDrop / 文件树行 / 标签条都发同一种事件）
  useEffect(() => {
    const onBlockDropEvent = (e: Event) => {
      const d = (e as CustomEvent<{ targetPath: string; blockMd: string }>).detail
      if (d?.targetPath && d.blockMd) void openBlockDrop(d.targetPath, d.blockMd)
    }
    window.addEventListener('nova:block-drop', onBlockDropEvent)
    return () => window.removeEventListener('nova:block-drop', onBlockDropEvent)
  }, [openBlockDrop])
  /** 确认浮层结果：null / 全部拒绝 = 取消；应用 = store 路由落盘（编辑器事务或直写盘） */
  const confirmBlockDrop = useCallback((text: string | null) => {
    const d = blockDropRef.current
    setBlockDrop(null)
    if (!d || text === null || text === d.before) return
    void appendBlockToDoc(d.targetPath, d.blockMd).then(ok => {
      if (ok) toast(`已把块插入「${titleOf(d.targetPath)}」末尾`)
    })
  }, [])
  const blockDropRef = useRef(blockDrop)
  blockDropRef.current = blockDrop

  /** 划线场景的行批注反馈（ChatReview PRD §3 反馈动作）：批注组装成追加指令重新生成草稿——
   *  同一个确认门保持打开（旧 promise 不放行），新草稿替换 after、标题改指回批注指令，
   *  DiffView 按 key 重挂载（pins 清零）；「应用」仍走原确认门落到原选区（二次修改落盘） */
  const aiDiffFeedback = useCallback(
    (notes: ReviewNote[]) => {
      const diff = aiDiffRef.current
      if (!diff || !root || notes.length === 0) return
      // PRD §5：批注所基于的原文已不在当前文档里（被外部改过）→ 提示重批，不发送
      if (path && !s.content.includes(diff.text)) {
        toast('文件内容已变化，批注基于旧版本。请核对新 diff 后重新批注。')
        return
      }
      const instruction = feedbackPrompt(path ?? diff.title, notes)
      void writeModel('custom', diff.text, instruction).then(answer => {
        if (!answer.trim()) return
        setAiDiff(cur => (cur && cur.text === diff.text ? { ...cur, after: answer.trim(), title: `AI 指令：${instruction}` } : cur))
      })
    },
    [root, writeModel, path, s.content],
  )
  const aiDiffRef = useRef(aiDiff)
  aiDiffRef.current = aiDiff

  return (
    <div className={cls('flex h-full flex-col', s.focus && 'nova-focus')}>
      {/* 窗口 chrome（PRD §7.1 贴顶）：三键浮于窗口右上（列3/最右内容之上）；拖拽区在列2 标签条空白段 */}
      {/* 横向工作带（PRD §7.1 贴顶）：模式栏 + 列1 + 主区 + 坞/面板/右缘工具条全高铺满；
          状态栏不属于本行——它在带外做全宽底行（放进本行会被当成一根右列，挤扁主区） */}
      <div className="flex min-h-0 flex-1">
      <Ribbon
        className={hide}
        activeTool={tool}
        onTool={openToolTab}
        onKnowledge={() => {
          // 布局七件 4：列1 收起态下点「知识库」先展开列1（进知识库必见列1）
          if (s.col1Collapsed) expandCol1()
          void focusDocTab()
        }}
        contributions={contributions}
        onSettings={() => openSettings()}
        root={root}
        recent={s.settings.recent_vaults}
        onOpenVault={r => void openVault(r)}
        onPickVault={newVault}
        vaultMenuOpen={s.vaultMenuOpen}
        onVaultMenu={() => toggle('vaultMenuOpen')}
      />
      <div className="relative flex min-h-0 min-w-0 flex-1">
        {/* 列1（统一标签页架构）：笔记/网页标签 = 面板列（含组织轴）；AI 标签 = 会话列表左栏；其余工具标签无左栏 */}
        {root && tool === 'ai' ? (
          <ConversationList
            className={col1Hide}
            rows={aiConvRows(root)}
            activeConversationId={activeSession.conversationId}
            style={{ width: s.settings.sidebar_width }}
            onOpen={id => openConversation(root, id)}
            onOpenLive={presentAiSession}
            onNew={() => openConversation(root, null)}
            onDelete={id => void deleteAiConversation(root, id)}
          />
        ) : root && tool === null ? (
          <LeftSidebar
            className={col1Hide}
            root={root}
            pane={s.settings.left_pane}
            activePath={path}
            metas={s.metas}
            tick={tick}
            favorites={favoritesOf().filter(p => s.metas.some(m => m.path === p))}
            style={{ width: s.settings.sidebar_width }}
            onPane={setPane}
            onSearch={() => openPalette()}
            onCollapse={toggleCol1}
            onTodayNote={() => void openTodayNote()}
            onOpen={open}
            // 文件树入口的新建带模板选择（T-120⑤b）；快捷键 quickNewNote 仍直达（withTemplate=false）
            onCreateIn={dir => createIn(dir, true)}
            onCreateDir={() => {
              void createDirIn('')
              void sync()
            }}
            onRename={renamePath}
            onTrash={trashPath}
            onPermanent={p => deletePermanent(p)}
            onMove={(p, dir) => movePath(p, dir)}
            onToggleFavorite={toggleFavorite}
            onReveal={p => void revealPath(p)}
            onVersions={p => openVersions(p)}
            onRevealActive={revealActiveNote}
            onBlockDrop={(t, md) => void openBlockDrop(t, md)}
          />
        ) : null}
        {/* 列1 宽度拖柄（负责人指令①，2026-12-10）：与右槽同一 Splitter 机制，宽度 200–420 随设置落盘；AI 标签的会话列表同宽同柄 */}
        {root && (tool === null || tool === 'ai') && !s.focus && !s.col1Collapsed && !col1Narrow && (
          <Splitter
            side="left"
            width={s.settings.sidebar_width}
            min={SIDEBAR.min}
            max={SIDEBAR.max}
            def={SIDEBAR.def}
            label="调整文件栏宽度"
            onChange={(w, commit) => setWidth('sidebar_width', w, commit)}
          />
        )}

        <Onboarding />
        {root ? (
          /* 右区（统一标签页架构）：顶部带两格（标签条带｜三键专属盒）+ 内容行（列2｜右槽——右槽只在笔记/网页标签在场） */
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 顶部带（PRD §11.1 两格并排）：标签条带（＋紧跟末标签、空白段拖拽区）｜窗口三键专属盒——盒内嵌，三键结构上永不浮于内容 */}
              <div className={cls('flex h-10 flex-none', hide)}>
                {/* macOS 壳 titleBarStyle hidden：红绿灯落在顶条左端，留出避让区（同段兼拖拽区） */}
                {isMac && <div data-tauri-drag-region className="w-[76px] flex-none self-stretch border-b border-line bg-paper-deep" />}
                <TabStrip
                variant="main"
                tabs={s.tabs}
                activeId={s.activeId}
                dirty={!!path && s.content !== s.savedContent}
                titleOf={titleOf}
                onActivate={id => void activateTab(id)}
                onCloseMain={id => void closeTab(id)}
                onNew={() => void newNote()}
                onBlockDrop={(t, md) => void openBlockDrop(t, md)}
              />
              {/* 标签条带补白段：拖拽区（TabStrip 根可收缩 min-w-0：标签挤不下时条内滚动，三键盒恒在） */}
              <div data-tauri-drag-region className="min-w-10 flex-1 self-stretch border-b border-line bg-paper-deep" />
              <div className="flex h-10 flex-none items-stretch border-b border-line bg-paper-deep">
                {/* 窗口控制专属盒（PRD §11.7）：四键盒——⛶ 面板开/收只在有右槽的标签在场（工具标签无右槽） */}
                <WindowChrome panel={tool === null ? { on: s.rightSlotOpen, onToggle: toggleRightSlot } : undefined} />
              </div>
            </div>
            <div className="flex min-h-0 min-w-0 flex-1">
              <main className="relative flex min-w-[320px] flex-1 flex-col">
          {tool === 'graph' ? (
            /* 全局图谱标签（PRD §9.6）：全屏形态；「返回编辑」/Esc 关标签回笔记；节点在笔记标签打开 */
            <GraphView
              root={root}
              indexing={s.index !== null}
              /* 图谱签关闭/开笔记按序收口（T-128①）：先开/激活笔记签，图谱签只关自己（按 path 显式关，
                 旧实现 closeTab(s.activeId) 闭包过期，会卷入关签竞态把刚激活的笔记签关掉） */
              onClose={() => closeToolTab('graph')}
              onOpen={p => void openPath(p, false, true, 'graph').then(closeGraphTab)}
              onRecreate={p => void recreateNote(p).then(closeGraphTab)}
              onNew={() => void newNote()}
            />
          ) : tool === 'timers' ? (
            /* 自动化标签（PRD §0.8 + T-130①）：automation 视图 = 卡片式定时任务统一入口 */
            <div className="min-h-0 flex-1 overflow-y-auto">
              <AutomationView root={root} />
            </div>
          ) : tool === 'todos' ? (
            <TodosView
              root={root}
              metas={s.metas}
              onJump={p => {
                void openPath(p, false).then(() => revealActiveNote())
              }}
            />
          ) : tool === 'home' ? (
            /* 主页标签（T-112 仪表盘）：7 卡全部走现成数据源与链路；会话/日志/新建接 store 同名函数 */
            <div className="min-h-0 flex-1 overflow-y-auto">
              <HomeView
                root={root}
                onOpenDoc={openDoc}
                onOpenProjects={() => openToolTab('projects')}
                projectsOn={officialViews.some(p => p.view === 'projects')}
                metas={s.metas}

                aiConvs={s.aiConvs}
                onOpenConversation={id => {
                  if (root) openConversation(root, id)
                  openToolTab('ai')
                }}
                onOpenTool={openToolTab}
                onOpenToday={() => void openJournalDate(localDateStr(new Date()))}
                onNewNote={() => void newNote()}
              />
            </div>
          ) : tool === 'ai' ? (
            /* AI 标签（PRD §0.3）：左栏会话列表 + transcript/composer；引用点击 = 坞交接（切笔记标签 + 右坞） */
            <AIPanel
              surface="mode"
              root={root}
              sessionKey={activeSessionKey ?? -1}
              session={activeSession}
              active={!s.focus}
              onOpen={openCiteHandoff}
              citations={s.pendingCitations}
              onRemoveCitation={removeCitation}
              metas={s.metas}
              onOpenConversation={id => root && openConversation(root, id)}
              onOpenSettings={tab => openSettings('ai', tab)}
            />
          ) : tool ? (
            /* 其余贡献视图（projects…）：官方插件视图注册表挂载；停用插件 = 标签随之摘除（store.setPluginEnabled） */
            <div className="min-h-0 flex-1 overflow-y-auto">
              {officialViews.find(p => p.view === tool)?.render?.({ root, metas: s.metas, activeDoc: path, openDoc }) ?? null}
            </div>
          ) : (
            <>
            {webState !== null ? (
            /* 浏览器工具栏（阶段 1）：←/→/⟳/□ + URL 回车跳转 + 存入知识库 + 系统浏览器逃生 */
            <BrowserBar state={webState} />
          ) : (
            <DocBar
              className={hide}
              vaultName={root ? vaultName(root) : ''}
              path={path}
              canBack={!!tab && tab.index > 0}
              canForward={!!tab && tab.index < tab.history.length - 1}
              onBack={() => void go(-1)}
              onForward={() => void go(1)}
              onFocus={() => toggle('focus')}
            />
          )}
          {/* T-120④：库根历史日期日志的一次性迁移提示（会话级；「忽略」本会话不再问） */}
          {s.journalMigrate && (
            <Banner
              text={`检测到 ${s.journalMigrate.length} 篇日志位于库根，移入日志文件夹 ${s.settings.journal_folder}/？`}
              actions={[
                { label: '移入', onClick: () => void migrateRootJournals() },
                { label: '忽略', onClick: dismissJournalMigrate },
              ]}
            />
          )}
          {path && s.saveState === 'conflict' && (
            <Banner
              text={
                s.conflictCurrent === null
                  ? '这篇笔记在磁盘上已不存在，编辑器里的内容还没有保存。'
                  : '这篇笔记在磁盘上被外部修改，编辑器里的内容还没有保存。'
              }
              actions={[
                { label: '重新加载', onClick: () => void reload() },
                { label: '覆盖磁盘', onClick: () => void overwrite() },
              ]}
            />
          )}
          {path && s.saveState === 'error' && (
            <Banner
              text={`保存失败：${s.error ?? '未知原因'}`}
              actions={[{ label: '重试', onClick: () => void flush() }]}
            />
          )}

          <div className="flex min-h-0 min-w-0 flex-1">
            <div
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
              onDragOver={onEditorDragOver}
              onDragLeave={e => {
                if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) setDropHint(false)
              }}
              onDrop={onEditorDrop}
            >
              {path && !s.focus && !isWebPath(path) && <OutlineFloat markdown={s.content} />}
              {dropRight && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 right-0 z-10 flex w-1/2 items-center justify-center border-2 border-dashed border-accent bg-accent-soft/40"
                >
                  <span className="rounded-sm bg-panel px-3 py-1.5 text-body font-medium text-accent-ink">松开，在旁边窗格打开</span>
                </div>
              )}
              <div ref={contentColRef} onScroll={onContentScroll} className="relative min-h-0 h-full overflow-y-auto" data-nova-content-col>
              {path && isWebPath(path) ? (
                /* 网页伪标签（阶段 1）：DOM 只留占位块，真页面在主进程 WebContentsView（bounds 随占位块） */
                <div ref={webHostRef} aria-label="网页视图" className="h-full w-full" />
              ) : path && previewKind(path, s.settings.visible_types) ? (
                /* 非 md 可见类型：预览视图（六项打磨），复用标签页框架；chunk 按需加载 */
                <Suspense fallback={<p className="px-7.5 pt-8.5 text-small text-faint">加载预览…</p>}>
                  <FilePreview root={root!} path={path} canInsert={lastNotePath() !== null} onInsertLink={() => void insertFileLink(path)} />
                </Suspense>
              ) : path ? (
                <div className={cls('mx-auto px-7.5 pb-30', s.focus ? 'max-w-measure-focus pt-14' : 'max-w-measure pt-8.5')}>
                  {/* 属性条（打磨轮 2 ②）：开关打开时 frontmatter 以 chips 呈现在正文最上方 */}
                  {s.settings.show_props_top && noteInfo && <PropsBar info={noteInfo} />}
                  {/* 不加 key：组件按 `path` / `rebuildKey` 在实例内重建编辑器；每次装载 loadSeq 都会变 */}
                  <MarkdownEditor
                    ref={h => {
                      mainEditor.current = h
                      setEditor(h)
                    }}
                    path={path}
                    rebuildKey={String(s.loadSeq)}
                    markdown={s.content}
                    autoFocus={s.focusEditor}
                    notes={s.metas}
                    root={root!}
                    pastePolicy={s.settings.paste_image_policy}
                    deleteMode={s.settings.delete_mode}
                    linkFormat={s.settings.link_format}
                    dialogPreview={s.settings.editor_dialog_preview}
                    onToast={toast}
                    onChange={md => onEdit(s.loadSeq, md)}
                    onSerializeError={onSerializeError}
                    onSerializeOk={onSerializeOk}
                    onCreateNote={createByTitle}
                    onOpenNote={p => void openPath(p, false)}
                    onOpenByTitle={openByTitle}
                    onAiWrite={root ? aiWrite : undefined}
                  />
                  {noteInfo && noteInfo.backlinks.length + noteInfo.forward.length > 0 && (
                    <LinksFooter info={noteInfo} onOpen={p => void openPath(p, false)} onRecreate={recreate} />
                  )}
                </div>
              ) : (
                /* 已开库但所有标签都关掉了：给「新建文档」提示页，不是首启三选一（PRD 验收 2） */
                <EmptyState
                  title="没有打开的文档"
                  desc="新建一篇，或从左侧文件栏里选一篇打开。"
                  action={{ label: '新建文档', onClick: () => void newNote() }}
                />
              )}
              </div>
            {tagFilter && (
              <TagFilter
                tag={tagFilter.tag}
                notes={tagFilter.notes}
                onClose={() => setTagFilter(null)}
                onOpen={p => {
                  setTagFilter(null)
                  void openPath(p, false)
                }}
              />
            )}
            </div>
            {/* 右列（手动分屏保留，PRD §0.5）：主列之外的第二个窗格实例，独立滚动 / 光标 / 保存门，
                自己的窄标签条在列顶。专注模式整体收起。整列是拖放落点：文件树条目拖进来打开，
                主列标签拖进来 = 搬家替换当前显示 */}
            {root && splitOpen && !s.focus && splitActive && (
              <div
                className="flex h-full min-h-0 w-1/2 min-w-70 max-w-[620px] flex-none flex-col border-l border-line"
                onDragOver={e => {
                  if (!isNovaDrag(e)) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = e.dataTransfer.types.includes('application/x-nova-tab') ? 'move' : 'copy'
                }}
                onDrop={e => {
                  if (!isNovaDrag(e)) return
                  e.preventDefault()
                  const tab = e.dataTransfer.getData('application/x-nova-tab')
                  if (tab) {
                    moveTabToRight(tab)
                    return
                  }
                  const p = e.dataTransfer.getData('application/x-nova-path')
                  if (p) openSplit(p)
                }}
              >
                <TabStrip
                  variant="pane"
                  tabs={s.splitPaths}
                  activePath={splitActive}
                  paneDirty={s.paneDirty}
                  titleOf={titleOf}
                  onActivatePath={activateRightTab}
                  onClosePath={p => void closeRightTab(p)}
                  onBlockDrop={(t, md) => void openBlockDrop(t, md)}
                />
                <SplitPane
                  root={root}
                  path={splitActive}
                  titleOf={titleOf}
                  metas={s.metas}
                  focusSeq={s.splitFocusSeq}
                  linkFormat={s.settings.link_format}
                  pastePolicy={s.settings.paste_image_policy}
                  deleteMode={s.settings.delete_mode}
                  dialogPreview={s.settings.editor_dialog_preview}
                  onCloseTab={p => void closeRightTab(p)}
                  onOpenNote={q => void openPath(q, false)}
                  onOpenByTitle={openBesideByTitle}
                />
              </div>
            )}
          </div>
          {tagFilter && (
            <TagFilter
              tag={tagFilter.tag}
              notes={tagFilter.notes}
              onClose={() => setTagFilter(null)}
              onOpen={p => {
                setTagFilter(null)
                void openPath(p, false)
              }}
            />
          )}
          {s.focus && (
            <button
              type="button"
              aria-label="退出专注"
              title="退出专注（Esc）"
              onClick={() => toggle('focus')}
              className="absolute right-6 top-4 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
            >
              退出专注
              <span className="ml-1 text-caption text-faint">Esc</span>
            </button>
          )}
            </>
          )}
              </main>
              {/* 右槽分隔与容器（PRD §11.3）：右槽常驻（无收起态），两态共用一根分隔，宽度随态切设置项；
                  工具标签整列不在场 */}
              {tool === null && !s.focus && s.rightSlotOpen && (
                <Splitter
                  side="right"
                  width={s.rightSlot === 'dock' ? s.settings.ai_width : s.settings.panel_width}
                  min={s.rightSlot === 'dock' ? AI.min : PANEL.min}
                  max={s.rightSlot === 'dock' ? AI.max : PANEL.max}
                  def={s.rightSlot === 'dock' ? AI.def : PANEL.def}
                  label="调整右槽宽度"
                  rubber
                  onChange={(w, commit) => setWidth(s.rightSlot === 'dock' ? 'ai_width' : 'panel_width', w, commit)}
                />
              )}
              {tool === null && (
              <aside
                aria-label="右槽"
                className={cls('flex h-full min-w-0 flex-none flex-col border-l border-line bg-paper', hide, !s.rightSlotOpen && 'hidden')}
                style={{ width: s.rightSlot === 'dock' ? s.settings.ai_width : s.settings.panel_width }}
              >
                {/* 右槽头部六钮横排（PRD §11.3 / 修订七 / CONTEXT「右缘图标条与面板」）：✦=开/收坞；五组件钮=槽切对应组件；与列2 路径行同排 */}
                <div role="group" aria-label="右槽头部" className="flex h-docbar flex-none items-center gap-1 border-b border-line-soft px-2">
                  <SlotHeadButton
                    on={s.rightSlot === 'dock'}
                    label="AI 对话坞（Ctrl+J）"
                    onClick={() => setRightSlot('dock')}
                  >
                    <BrandMark size={14} className={cls('flex-none', s.rightSlot === 'dock' ? 'text-brand' : 'text-faint')} />
                  </SlotHeadButton>
                  <SlotHeadButton
                    on={s.rightSlot === 'comp' && panelComponent === 'graph'}
                    label="局部图谱"
                    onClick={() => {
                      setRightSlot('comp')
                      setPanelComponent('graph')
                    }}
                  >
                    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="4" cy="4" r="2" />
                      <circle cx="12.2" cy="5" r="2" />
                      <circle cx="8" cy="12" r="2" />
                      <path d="M5.9 4.6l4.4.3M4.7 5.9l2.5 4.3M11 6.9l-2 3.2" />
                    </svg>
                  </SlotHeadButton>
                  <SlotHeadButton
                    on={s.rightSlot === 'comp' && panelComponent === 'tags'}
                    label="标签"
                    onClick={() => {
                      setRightSlot('comp')
                      setPanelComponent('tags')
                    }}
                  >
                    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2.5 8.2V3.5A1 1 0 0 1 3.5 2.5h4.7a1 1 0 0 1 .7.3l4.8 4.8a1 1 0 0 1 0 1.4l-4.2 4.2a1 1 0 0 1-1.4 0z" />
                      <circle cx="6" cy="6" r="1.2" />
                    </svg>
                  </SlotHeadButton>
                  <SlotHeadButton
                    on={s.rightSlot === 'comp' && panelComponent === 'backlinks'}
                    label="反链"
                    onClick={() => {
                      setRightSlot('comp')
                      setPanelComponent('backlinks')
                    }}
                  >
                    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M9 2.5h4.5V7" />
                      <path d="M13.2 2.8L7 9" />
                      <path d="M12.5 9.5v3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3" />
                    </svg>
                  </SlotHeadButton>
                  <SlotHeadButton
                    on={s.rightSlot === 'comp' && panelComponent === 'props'}
                    label="属性"
                    onClick={() => {
                      setRightSlot('comp')
                      setPanelComponent('props')
                    }}
                  >
                    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="8" cy="8" r="2.2" />
                      <path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2" />
                    </svg>
                  </SlotHeadButton>
                  <SlotHeadButton
                    on={s.rightSlot === 'comp' && panelComponent === 'date'}
                    label="日期"
                    onClick={() => {
                      setRightSlot('comp')
                      setPanelComponent('date')
                    }}
                  >
                    <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                      <rect x="2.5" y="3.5" width="11" height="10" rx="1" />
                      <path d="M2.5 6.5h11M5.5 1.8v3M10.5 1.8v3" />
                    </svg>
                  </SlotHeadButton>
                </div>
                <div className="relative min-h-0 min-w-0 flex-1">
                  {/* 两态常驻挂载、只切显隐：坞的对话不因切换丢失，流式回合不因互切丢事件 */}
                  <div className={cls('h-full min-h-0', s.rightSlot !== 'comp' && 'hidden')}>
                    <DocPanel
                      root={root}
                      path={path}
                      info={noteInfo}
                      tagCounts={tagCounts}
                      demoTagNotes={demoTagNotes}
                      active={panelComponent}
                      onOpen={(p, tag) => {
                        void openPath(p, false).then(() => {
                          // 标签列表点进来：定位到该标签所在行（编辑器滚到垂直居中）
                          if (tag) window.dispatchEvent(new CustomEvent('nova:goto-tag', { detail: `#${tag}` }))
                        })
                      }}
                      onTagFilter={tag => void filterTag(tag)}
                      onRecreate={recreate}
                      onSetProps={setNoteProps}
                      onOpenJournal={d => void openJournalDate(d)}
                      width="100%"
                    />
                  </div>
                  <div className={cls('h-full min-h-0', s.rightSlot !== 'dock' && 'hidden')}>
                    <AIPanel
                      surface="dock"
                      root={root}
                      sessionKey={activeSessionKey ?? -1}
                      session={activeSession}
                              active={s.rightSlotOpen && s.rightSlot === 'dock'}
                      onOpen={openCite}
                      citations={s.pendingCitations}
                      onRemoveCitation={removeCitation}
                      metas={s.metas}
                      onOpenConversation={id => openConversation(root, id)}
                      onOpenSettings={tab => openSettings('ai', tab)}
                    />
                  </div>
                </div>
              </aside>
            )}
          </div>
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 首启顶条（未开库）：Windows 无原生控件，三键必须在此就在；macOS 红绿灯同款避让。
                外层与已开库孪生分支同款 flex-col 全宽包络——缺 flex-1 时本行按内容收缩成短条（UIUX 审查③） */}
            <div className="flex h-10 flex-none">
              {isMac && <div data-tauri-drag-region className="w-[76px] flex-none self-stretch border-b border-line bg-paper-deep" />}
              <div data-tauri-drag-region className="min-w-10 flex-1 self-stretch border-b border-line bg-paper-deep" />
              <div className="flex h-10 flex-none items-stretch border-b border-line bg-paper-deep">
                <WindowChrome />
              </div>
            </div>
            <main className="relative flex min-w-0 flex-1 flex-col">
            {s.booted ? (
              /* 首启三选一改版（PRD 验收 2 的落点）：打开文件夹 / 示例库 / 新建 */
              <EmptyState
                title="打开一个知识库"
                desc="选择一个装着 Markdown 笔记的文件夹即可，Obsidian 库可以直接打开。数据就是这个文件夹本身。"
                action={{ label: '打开知识库文件夹', onClick: newVault }}
                secondary={{ label: '没有笔记？载入示例库先逛逛', onClick: () => void loadSampleLibrary() }}
                tertiary={{ label: '新建文件夹建库', onClick: () => void newVaultFolder() }}
              />
            ) : null}
            </main>
          </div>
        )}



        {/* 悬浮预览（PRD §0.5）：双链 hover 3s → 白名单 md 渲染浮窗 + 视口避让；点击即开即收 */}
        <HoverPreview
          root={root}
          metas={s.metas}
          onOpen={p => void openPath(p, false)}
        />

        {/* 插件面板（ADR-052）：每个启用的插件一个沙箱 iframe；入口在 设置 → 插件 */}
        <PluginPanel />

        {/* 版本历史（状态栏「保存」片段进入，或目录树右键带目标路径打开——A1）；星标（C8④）只进 settings，不碰版本表 */}
        <VersionsDialog
          open={versionsOpen}
          root={root}
          path={versionsPath}
          tick={tick}
          stars={root && versionsPath ? (s.settings.version_stars[versionStarKey(root, versionsPath)] ?? []) : []}
          onToggleStar={id => {
            if (root && versionsPath) void saveSettings({ version_stars: toggleVersionStar(s.settings.version_stars, versionStarKey(root, versionsPath), id) })
          }}
          onReload={() => {
            // 面板目标就是活动文档时重读进编辑器；否则增量同步让清单与基线跟上
            if (versionsPath === path) void reload()
            else void sync()
          }}
          onDiff={id => {
            if (!root) return
            void backend
              .readVersion(root, versionsPath ?? '', id)
              .then(text => setVersionDiff({ id, text }))
              .catch(() => {})
          }}
          onClose={() => {
            setVersionsOpen(false)
            setVersionsTarget(null)
          }}
        />

        {/* AI 写入前的确认：应用才替换选区，取消什么都不动。埋点记确认结果（03 §4 V3 采纳率）。
            行批注（ChatReview M2）：review 模式变更行可加批注，「反馈给 Agent」组装追加指令重新生成 */}
        {aiDiff && (
          <DiffView
            key={`${aiDiff.after.slice(0, 24)}|${aiDiff.title}`}
            title={aiDiff.title}
            before={aiDiff.before}
            after={aiDiff.after}
            mode="review"
            feedbackTarget={path ?? undefined}
            onFeedback={aiDiffFeedback}
            onDone={text => {
              const decision = text === null ? 'rejected' : text === aiDiff.after ? 'applied_all' : 'applied_partial'
              const blocks = diffPieces(aiDiff.before, aiDiff.after).filter(p => p.kind === 'change').length
              telemetry.aiDiffDecision(decision, blocks)
              setAiDiff(null)
              aiResolve.current(text)
            }}
          />
        )}
        {/* T-88 跨文档块拖动确认浮层：插入位置（目标末尾）预览 + 确认/取消；取消什么都不写 */}
        {blockDrop && (
          <DiffView
            key={`block-drop|${blockDrop.targetPath}|${blockDrop.blockMd.slice(0, 24)}`}
            title={`插入块到「${titleOf(blockDrop.targetPath)}」（末尾）`}
            before={blockDrop.before}
            after={blockDrop.after}
            mode="review"
            onDone={confirmBlockDrop}
          />
        )}
        {/* 版本对比（只读）：「恢复此版本」走恢复流程（目标可能是右键打开的那篇，不一定是活动文档） */}
        {versionDiff && (
          <DiffView
            title="版本对比"
            before={s.content}
            after={versionDiff.text}
            mode="compare"
            onDone={text => {
              setVersionDiff(null)
              if (text !== null && root && versionsPath) {
                const target = versionDiff
                void (async () => {
                  // S20：恢复前先落盘未保存输入，落不了就不恢复（防丢稿）
                  if (!(await restoreVersionSafe(root, versionsPath, target.id))) {
                    toast('先保存当前更改，再恢复版本')
                    return
                  }
                  if (versionsPath === path) void reload()
                  else void sync()
                })()
              }
            }}
          />
        )}

      </div>

      {/* 专注模式 AI 浮层（六项打磨）：右侧覆盖层，Esc / 再按 Ctrl+J 收回，专注模式不退出 */}
      {root && s.focus && s.focusAiOpen && (
        <div
          className="nova-fade-in fixed inset-y-0 right-0 z-(--nova-z-popover) flex flex-col border-l border-line bg-panel shadow-overlay"
          style={{ width: clamp(s.settings.ai_width, AI.min, AI.max) }}
        >
          <div className="flex flex-none items-center justify-between border-b border-line-soft px-4 py-2">
            <span className="text-label font-medium text-muted">AI 助手（专注浮层 · Ctrl+J 收回）</span>
            <button
              type="button"
              aria-label="收回"
              title="收回（Esc）"
              onClick={() => toggleFocusAi()}
              className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
            >
              <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
          <AIPanel
            surface="dock"
            root={root}
            sessionKey={activeSessionKey ?? -1}
            session={activeSession}
            active
            onOpen={openCite}
            citations={s.pendingCitations}
            onRemoveCitation={removeCitation}
            metas={s.metas}
            onOpenConversation={id => root && openConversation(root, id)}
            onOpenSettings={tab => openSettings('ai', tab)}
          />
        </div>
      )}

      </div>

      <StatusBar
        className={hide}
        words={words}
        mode={s.settings.mode}
        index={s.index}
        saveState={path ? s.saveState : 'saved'}
        onVersions={path ? () => openVersions(null) : undefined}
        cloud={cloudChip}
        onCloudClick={() => openSettings('account')}
      />

      {/* 文内查找浮层（Ctrl+F）：全局单份，位置锚在当前激活窗格（editorFind 的激活视图）右上角。
          按签重挂载（key = path）：挂载即读这篇自己的查找态（T-128② per-tab）；关闭 = 全部文档的查找态清空 */}
      {s.findOpen && (
        <DocFind
          key={path ?? ''}
          findKey={path ?? ''}
          focusSeq={s.findSeq}
          onClose={() => {
            clearFind()
            closeFind()
          }}
        />
      )}

      {/* 浮层：搜索结果新建标签打开；反链等在当前标签打开 */}
      <CommandPalette
        root={root}
        open={s.paletteOpen}
        initialQuery={paletteSeed}
        seedNonce={paletteNonce}
        recent={recent}
        metas={s.metas}
        titleOf={titleOf}
        tags={tagCounts.map(t => t.tag)}
        commands={commands}
        onClose={() => toggle('paletteOpen')}
        onOpen={(p, newTab, heading, source, term) => {
          // 命中词定位（SRCH-FULL-02）：先登记、编辑器就绪即消费；同笔记已开经 nova:goto-term 直达
          queueSearchGoto(p, term ?? '')
          void openPath(p, newTab, true, source).then(() => {
            if (heading) window.dispatchEvent(new CustomEvent('nova:goto-heading', { detail: heading.split(' > ').at(-1) }))
            if (term) window.dispatchEvent(new CustomEvent('nova:goto-term', { detail: { path: p, term } }))
          })
        }}
        onTag={tag => void filterTag(tag)}
        onSemantic={semanticSearch}
        onCreate={async title => {
          const created = await createByTitle(title)
          if (created) void openPath(created, true)
        }}
      />

      <SettingsDialog open={s.settingsOpen} settings={s.settings} initialGroup={settingsGroup} initialAiTab={settingsAiTab} onClose={() => toggle('settingsOpen')} onSave={saveSettings} root={root} />

      {/* T-54 全局运行坞：运行中 agent 任务右下角悬浮（任意界面可见，不遮挡正文）；
          点状态块 → 打开 AI 标签页并聚焦对应运行卡。
          T-98⑧：AI 页 / 右坞 AI 的 composer 住右下角，坞让位上移到输入区上方 */}
      <AgentDock
        lift={tool === 'ai' || (s.rightSlotOpen && s.rightSlot === 'dock' && tool === null)}
        onFocus={id => {
          openToolTab('ai')
          requestAgentFocus(id)
        }}
      />

      {/* 模板选择卡（T-120⑤）：store.templatePick 非空即开（新建带模板 / 插入模板共用） */}
      {s.templatePick && <TemplatePicker pick={s.templatePick} />}
      {/* AI 推荐位置建议卡（W4Rec）：store.locationPick 非空即开（新建笔记流程，首轮有建议才开） */}
      {s.locationPick && <LocationPickCard pick={s.locationPick} />}
      {/* 上次运行崩溃待确认（国内口径 T-124）：发送=逐条上报错误类别；不发送=仅清队列 */}
      {crashAsk && (
        <div className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-black/40" role="presentation">
          <div role="dialog" aria-modal="true" aria-label="崩溃报告确认" className="w-[360px] rounded-sm border border-line bg-panel p-4 shadow-overlay">
            <h2 className="pb-1 text-body font-semibold text-ink">上次运行异常退出</h2>
            <p className="pb-3 text-small leading-relaxed text-muted">
              检测到 {crashAsk.length} 条崩溃记录。是否发送崩溃报告帮助我们改进？只上报错误类别与版本，不含笔记内容、文件名与路径。
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void backend.telemetryCrashResolve(false)
                  setCrashAsk(null)
                }}
                className="rounded-sm border border-line bg-panel px-3 py-1.5 text-body text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                不发送
              </button>
              <button
                type="button"
                onClick={() => {
                  void backend.telemetryCrashResolve(true)
                  setCrashAsk(null)
                }}
                className="rounded-sm bg-accent-solid px-3 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
              >
                发送报告
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 内置向量模型的一次性下载确认（情境触发，永不自动，ADR-048） */}
      {s.embedPrompt && <EmbedPrompt />}

      {s.toast && (
        <div
          key={s.toast.id}
          role="status"
          onClick={dismissToast}
          className="nova-fade-in fixed bottom-10 left-1/2 z-(--nova-z-toast) -translate-x-1/2 cursor-pointer rounded-md bg-ink px-4 py-2 text-small text-inverse shadow-card"
        >
          {s.toast.text}
        </div>
      )}
    </div>
  )
}
