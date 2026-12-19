import { useSyncExternalStore } from 'react'
import {
  backend,
  isDesktop,
  MIN_LIBRARY_NOTES,
  type AppSettings,
  type ThinkingKey,
  type Cite,
  type ChunkHit,
  type LocationSuggest,
  type NoteMeta,
  type ReadResult,
  type SyncResult,
  type UpdateAutoEvent,
  type VaultEventPayload,
  type ResearchTask,
} from './backend'
import type { AiStep } from './aiPanel'
import { resolveRuntime } from './agentTasks'
import { telemetry } from './telemetry'
import { convertLinks, countLinks } from './linkConvert'
import type { LinkFormat } from './links'
import { remoteIndexAllowed } from './embedConsent'
import { applyFrontmatter, type Props as FrontmatterProps } from './frontmatter'
import { armRoot, markTask } from './onboarding'
import { formatMarkdown } from './prettierFormat'
import type { PluginInfo } from './plugins/manifest'
import { officialPanelOpen } from './pluginRegistry'
import type { RegisteredCommand } from './plugins/bridge'
import {
  LOGGED_OUT,
  authedCall,
  classifyAccountError,
  fetchEntitlements,
  reduceAccount,
  type AccountErrorShape,
  type AccountDevice,
  type AccountState,
  type Entitlements,
} from './account'
import { nextActiveAfterRemove, reordered, splitGuard } from './splitPane'
import { buildTabLayout, isToolPath, restoreLayout, TOOL_LABELS, TOOL_PREFIX, toolKind } from './tabLayout'
import { parseSteps } from './aiPanel'
import { scheduleCloudAutoSync } from './sync/cloudIo'
import { WEB_PREFIX, annotationsMarkdown, isWebPath, pageFileName, pageMarkdown, webLabel, webUrl, type WebAnnoItem, type WebAnnoList, type WebTabState } from './web'
import { previewKind, relativeMarkdownLink } from './fileTypes'
import { loadRecentOpens, pushRecentOpen, rememberRecentOpen } from './recentOpens'
import { appendBlock as appendBlockMd } from './blockDnd'

/**
 * 应用状态：一个普通的可变对象 + useSyncExternalStore，不引入状态库。
 * 标签、历史、面板开合都是窗口本地状态，不写盘；需要记住的只有设置（整对象经 backend.setSettings 保存）。
 * App 是唯一订阅者，子组件只拿 props。
 */

export type Mode = AppSettings['mode']
export type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error'
type WidthKey = 'sidebar_width' | 'panel_width' | 'ai_width'

/** AI 坞（打磨六波 2026-12-04）：右侧坞与文档组件面板同位互斥，宽度随设置落盘（280–600，沿旧橡皮筋区间） */
export const AI = { min: 280, max: 600, def: 344 } as const

/** 标签 = 当前路径 + 这个标签自己的前进 / 后退历史（统一标签页架构 2026-12-10：标签承载笔记
 *  （md/预览）、网页伪标签与工具伪标签（六钮），不再有整屏工作模式） */
export interface Tab {
  id: number
  path: string
  history: string[]
  index: number
}

/** 模板选择卡的会话态（T-120⑤）：items = templates_folder 下的 .md 备选；resolve(null) = 取消。
 *  mode 仅作展示上下文（create = 新建落 dir；insert = 插当前光标），App 据此渲染同一张卡 */
export interface TemplatePick {
  mode: 'create' | 'insert'
  dir: string
  items: { path: string; name: string }[]
  resolve(templatePath: string | null): void
}

/** AI 推荐位置建议卡的会话态（W4Rec）：suggest = 首轮建议（卡只在有建议时开）；resolve(null) = 原落点继续。
 *  params 与 backend.recommendLocation 同参面（root 由 pickLocation 从会话态补上） */
export interface LocationPick {
  params: { root: string; title?: string; contentHint?: string }
  suggest: LocationSuggest
  resolve(dir: string | null): void
}

/** 任务清单筛选三态（PRD §2 状态流转；store 会话态，跨模式切换保持） */
export type TodosFilter = 'all' | 'open' | 'done'
/** 任务清单视图三态（T-130③：清单 / 四象限 / 时间；store 会话态，跨模式切换保持） */
export type TodosViewMode = 'list' | 'quad' | 'time'

/** 一个会话的会话流状态（按会话隔离，键 = 会话句柄 id）：坞与 AI 会话模式同源呈现当前活跃会话；
 *  流式中切换模式不停轮（PRD §0.3/§0.5）。role='summary' 是 /compact 的压缩摘要卡（落库同角色） */
export interface AiSession {
  messages: AiChatMsg[]
  /** 当前会话 id（null = 新对话；轮末 ai_chat_save 建会话后回填，落库语义与时机不变） */
  conversationId: number | null
  /** 一轮对话进行中 */
  streaming: boolean
  /** 斜杠内置命令的单行反馈（Codex 式折叠态：命令回显 + 状态点） */
  cmd: { name: string; state: 'run' | 'ok' | 'err'; text: string } | null
  /** 本轮失败 / 命令拦截的报错（会话维度：切走再切回仍在） */
  error: string | null
  /** 本会话的研究任务（T-182 会话归属）：随会话切换/落库收编在 store 层换血，面板只渲染 */
  research: ResearchTask[]
  /** 非致命提示（检索降级、未知技能按普通对话发送等） */
  notice: string | null
  /** 会话级模型档案覆盖（条 15 快速切换器）：档案 id，null = 跟随设置里的活跃档案；不写回设置 */
  modelOverride: string | null
  /** 思考深度覆盖：'default' = 跟随档案；不写回设置，随会话句柄存活 */
  thinkingOverride: ThinkingKey
  /** 本会话句柄挂着的 Bot（T-52；null = 普通对话）：Bot 会话的每轮以 SOUL.md 作为追加 system。
   *  坞与 AI 会话模式同源（同一句柄），切换器在任何表面改，两个表面一致 */
  bot: string | null
  /** 会话级运行时（T-114）：'pi-sdk' | 系统 agent id | null = 跟随设置默认。切换即存会话
   *  （落 ai_conversations.runtime），不重置历史 */
  runtimeOverride: string | null
}

/** 会话清单里的一条（ai_conversations 行；store 镜像：标题栏标签、对话目的地列表与坞历史下拉同源） */
export interface AiConversationInfo {
  id: number
  title: string
  created_at: number
  updated_at: number
  /** 会话级运行时（T-114）：null = 跟随设置默认 */
  runtime: string | null
}

const EMPTY_SESSION: AiSession = { messages: [], conversationId: null, streaming: false, cmd: null, error: null, notice: null, research: [], modelOverride: null, thinkingOverride: 'default', bot: null, runtimeOverride: null }

export interface State {
  booted: boolean
  settings: AppSettings
  root: string | null
  metas: NoteMeta[]
  tabs: Tab[]
  activeId: number | null
  /** 当前标签的编辑器正文；savedContent / hash 是落盘基线 */
  content: string
  savedContent: string
  hash: string
  saveState: SaveState
  /** 冲突时磁盘上的正文；null = 文件已不存在 */
  conflictCurrent: string | null
  /** 冲突时磁盘内容的哈希：选「覆盖磁盘」时作为新的基线传出（S3：saveNote 不再接受无哈希） */
  conflictHash: string
  error: string | null
  /** 每次装载 +1：编辑器按它重建，迟到的回调按它丢弃 */
  loadSeq: number
  /** 这次装载后把焦点交给编辑器：用户主动导航为 true；外部变化引起的重载不抢焦点 */
  focusEditor: boolean
  /** 索引进度；null = 就绪 */
  index: { done: number; total: number } | null
  focus: boolean
  paletteOpen: boolean
  settingsOpen: boolean
  /** 关联信息版本号：保存 / 同步后 +1，驱动文档面板与目录树重新拉取 */
  infoTick: number
  toast: { id: number; text: string } | null
  /** 模板选择卡（T-120⑤）：非空 = 卡开着；由 App 的 TemplatePicker 呈现 */
  templatePick: TemplatePick | null
  /** AI 推荐位置建议卡（W4Rec）：非空 = 卡开着；由 App 的 LocationPickCard 呈现 */
  locationPick: LocationPick | null
  /** 库根日期日志的迁移提示（T-120④）：待移文件清单；null = 无或已忽略（会话级，不持久化） */
  journalMigrate: string[] | null
  /** 内置向量模型的一键下载确认框（情境触发，永不自动，ADR-048） */
  embedPrompt: boolean
  /** 已安装插件清单（ADR-052） */
  plugins: PluginInfo[]
  /** 正在展示的插件面板（插件 id）；null = 关闭 */
  pluginPanel: string | null
  /** 插件经桥登记的命令面板命令 */
  pluginCommands: { pluginId: string; pluginName: string; command: RegisteredCommand }[]
  /** 账号状态（W3a / PRD 字段表 account.state）：只影响云服务，不参与任何本地功能判定（ADR-042） */
  account: AccountState
  /** 右列（分屏列，`24` §7.2 两列简化版）打开的文档清单（有序）；空数组 = 单列模式。会话态不持久化 */
  splitPaths: string[]
  /** 浏览器伪标签的会话态（键 = 标签 id）：主进程 web://state 事件驱动的镜像（REBUILD-PLAN v2 阶段 1） */
  webTabs: Record<number, WebTabState>
  /** 右列当前显示的文档；null = 右列收起 */
  splitActive: string | null
  /** 右列「把焦点交给刚打开/切换的那篇」的请求序号：openSplit / activateRightTab 换显示文档时 +1，SplitPane 消费 */
  splitFocusSeq: number
  /** 右列当前显示这篇有未保存的更改（统一标签条：脏点跟随标签画在标题栏） */
  paneDirty: boolean
  /** 右键「加入 AI 对话引用」积累的显式引用文档（库内路径，展开后的 .md 清单）；会话态，AI 面板 ask 时附加 */
  pendingCitations: string[]
  /** 右槽两值（PRD §11.3 / CONTEXT「右缘图标条与面板」）：comp=组件栏（默认）/ dock=AI 对话坞。
   *  会话态不持久化；Ctrl+J 在面板开着时 comp↔dock 切换，五钮头部组件钮置 comp、✦ 置 dock（写入即开区） */
  rightSlot: 'comp' | 'dock'
  /** 右区开/收（⛶ 面板钮，与 rightSlot 正交）：收=右槽连五钮头部整列隐藏，开=显示 rightSlot 当前值。
   *  会话态不持久化（沿 rightSlot 现状）；默认开（右槽常驻沿旧观感） */
  rightSlotOpen: boolean
  /** 列1 收起（布局七件 4，ChatGPT 式）：知识库/AI 会话模式左栏连宽度分隔条整列隐藏（组件不卸载）；
   *  三图标行「向左收起」钮 + Ctrl+B 同通道，模式栏「知识库」钮在收起态下先展开；会话态不持久化 */
  col1Collapsed: boolean
  /** 专注模式的 AI 浮层（六项打磨）：独立于右槽的会话态，Esc / 再按 Ctrl+J 收回 */
  focusAiOpen: boolean
  /** 切库弹层（PRD §11.6/§11.10）：📚 切库钮与命令面板项共用的开合；会话态，Esc/点外收 */
  vaultMenuOpen: boolean
  /** 文内查找浮层开着（Ctrl+F，浮层跟随当前激活窗格）；findSeq 每次打开 +1 用于收回焦点 */
  findOpen: boolean
  findSeq: number
  /** 会话流状态按会话隔离（PRD §0.3 多会话并行沿用）：键 = 会话句柄 id。
   *  坞与 AI 会话模式同源呈现 aiActiveId 指向的会话；落库语义与时机不变（轮末 ai_chat_save） */
  aiSessions: Record<number, AiSession>
  /** 当前活跃会话句柄 id（null = 无会话）：坞内呈现即当前会话，流式中切换模式不停轮 */
  aiActiveId: number | null
  /** 会话清单镜像（ai_conversations；refreshAiConversations 维护）：AI 会话模式列表与坞历史下拉同源 */
  aiConvs: AiConversationInfo[]
  /** 会话清单装载失败的原因（T-145：不再静默吞成空列表；空态给出原因与重试，成功装载即清） */
  aiConvsError: string | null
  /** 任务清单筛选（s23.1 断言补齐：原先 useState 随模式切换重挂载重置——提升进 store 会话态，跨模式保持，不持久化） */
  todosFilter: TodosFilter
  /** 任务清单视图（T-130③，同 todosFilter 口径：会话态跨模式保持，不持久化） */
  todosViewMode: TodosViewMode
  /** 已检查到的可用更新（启动静默检查 / 设置「关于」手动检查写入；chrome 下载钮与关于节共用）；null = 无 */
  updateReady: { rid: number; version: string } | null
  /** 更新下载安装进行中（两处入口共用同一在途态，防双击重复触发） */
  updateInstalling: boolean
  /** T-169 自动更新后台态（main 每日检查/自动下载广播的投影；设置页更新行显示下载进度与就绪态） */
  updateAuto: { phase: 'idle' | 'downloading' | 'downloaded' | 'failed'; version: string | null; percent: number }
}

/** AI 会话流里的一条（AIPanel 的 Msg 提升进 store；steps 从 ai_messages.steps 解析） */
export interface AiChatMsg {
  role: 'user' | 'assistant' | 'summary' | 'cli'
  content: string
  cites: Cite[]
  /** 库里的消息 id（历史/重载后带；旁注轮的删除用） */
  id?: number
  /** 这次回答检索到的资料，按编号排（仅正在生成的那条带） */
  hits?: ChunkHit[]
  /** 工具环步骤（随轮末 ai_chat_save 落库；历史消息从库里解析） */
  steps?: AiStep[]
  /** 用户消息：这次提问显式引用的文档（气泡下方标注来源） */
  docs?: { path: string; title: string }[]
  /** 裁定补充节 3：/btw 收进主线的旁注轮（带「旁注」徽标，可删；不收 = 零痕迹） */
  btw?: boolean
}

export const SIDEBAR = { min: 200, max: 420, def: 272 } as const
export const PANEL = { min: 240, max: 560, def: 304 } as const
const AUTOSAVE_IDLE_MS = 500
const RECENT_MAX = 50
/** 最近激活的文档路径（会话内存；插入链接回退「最近访问的 md」用，跨重启交给 recentOpens） */
let recentDocPaths: string[] = []
const THEME_MIRROR = 'nova-theme'

const NO_SETTINGS: AppSettings = {
  recent_vaults: [],
  last_vault: null,
  mode: 'journal',
  theme: 'system',
  journal_folder: 'journal',
  pages_folder: 'pages',
  last_doc: {},
  sidebar_width: SIDEBAR.def,
  panel_width: PANEL.def,
  show_props_top: false,
  shortcuts: {},
  version_stars: {},
  favorites: {},
  ai_read_at: {},
  account: { api_base: '' },
  ai_width: AI.def,
  delete_mode: 'trash',
  delete_confirm: true,
  visible_types: ['image', 'pdf', 'txt'],
  official_plugins: {},
  link_format: 'wiki',
  paste_image_policy: 'local',
  image_dir: 'attachments',
  left_pane: 'files',
  open_links_in: 'browser',
  ai_connections: [],
  ai_models: [],
  active_chat_model_id: '',
  active_embed_model_id: null,
  editor_font_size: 17,
  editor_line_height: 1.85,
  editor_font_family: '',
  editor_dialog_preview: false,
  auto_update: true,
}

const initial: State = {
  booted: false,
  settings: NO_SETTINGS,
  root: null,
  metas: [],
  tabs: [],
  activeId: null,
  content: '',
  savedContent: '',
  hash: '',
  saveState: 'saved',
  conflictCurrent: null,
  conflictHash: '',
  error: null,
  loadSeq: 0,
  focusEditor: false,
  index: null,
  focus: false,
  paletteOpen: false,
  settingsOpen: false,
  infoTick: 0,
  vaultMenuOpen: false,
  toast: null,
  templatePick: null,
  locationPick: null,
  journalMigrate: null,
  embedPrompt: false,
  plugins: [],
  pluginPanel: null,
  pluginCommands: [],
  account: LOGGED_OUT,
  splitPaths: [],
  splitActive: null,
  splitFocusSeq: 0,
  paneDirty: false,
  pendingCitations: [],
  rightSlot: 'comp',
  rightSlotOpen: true,
  col1Collapsed: false,
  focusAiOpen: false,
  findOpen: false,
  findSeq: 0,
  aiSessions: {},
  aiActiveId: null,
  aiConvs: [],
  aiConvsError: null,
  todosFilter: 'all',
  todosViewMode: 'list',
  updateReady: null,
  updateInstalling: false,
  updateAuto: { phase: 'idle', version: null, percent: 0 },
  webTabs: {},
}

let state: State = initial
const listeners = new Set<() => void>()

function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  for (const l of listeners) l()
}

export function useStore(): State {
  return useSyncExternalStore(
    cb => {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    () => state,
  )
}

/** 非订阅场景读当前状态（插件桥的 deps 回调在事件里执行，拿当下的 root/tab） */
export function getState(): State {
  return state
}

// ---------- 主题：设置文件是事实来源，localStorage 只是上次解析结果的镜像 ----------

/** 把主题解析后写到根节点，并更新镜像 */
export function applyTheme(theme: AppSettings['theme']): void {
  const dark =
    theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  try {
    localStorage.setItem(THEME_MIRROR, dark ? 'dark' : 'light')
  } catch {
    // 隐私模式等场景写不进去：只是下次启动失去镜像，不影响功能
  }
}

/** main.tsx 首帧前调用：先按上次的镜像上色，等设置读回来再以设置为准 */
export function applyThemeMirror(): void {
  let mirror: string | null = null
  try {
    mirror = localStorage.getItem(THEME_MIRROR)
  } catch {
    // 读不到镜像就按浅色起步
  }
  document.documentElement.dataset.theme = mirror === 'dark' ? 'dark' : 'light'
}

// ---------- 小工具 ----------

const stem = (p: string) => (p.split('/').pop() ?? p).replace(/\.md$/i, '')
const dirname = (p: string) => p.split('/').slice(0, -1).join('/')
const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
const activeTab = (s: State) => s.tabs.find(t => t.id === s.activeId) ?? null
/** 激活标签的工具 kind（统一标签页架构）；非工具标签（笔记/预览/网页/无标签）= null */
const activeTool = (s: State = state): string | null => {
  const t = activeTab(s)
  return t && isToolPath(t.path) ? toolKind(t.path) : null
}
const isDirty = () => state.content !== state.savedContent
const latestPath = (metas: NoteMeta[]) =>
  metas.reduce<NoteMeta | null>((a, m) => (!a || m.updated_at > a.updated_at ? m : a), null)?.path ?? null

export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
export const vaultName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() ?? root
export const titleOf = (key: string) =>
  isToolPath(key)
    ? TOOL_LABELS[toolKind(key)] ?? toolKind(key)
    : isWebPath(key)
      ? webLabel(webUrl(key))
      : state.metas.find(m => m.path === key)?.title ?? stem(key)

/** 当前库的收藏（A1）：仍是库内路径的排前面，已改名/删除的条目不再展示（数据留盘，恢复同名即回来） */
export function favoritesOf(): string[] {
  const root = state.root
  if (!root) return []
  return state.settings.favorites[root] ?? []
}

/** 收藏/取消收藏（A1）：settings.favorites[root] 里增删一项并持久化 */
export function toggleFavorite(path: string): void {
  const root = state.root
  if (!root) return
  const cur = state.settings.favorites[root] ?? []
  const next = cur.includes(path) ? cur.filter(p => p !== path) : [...cur, path]
  const favorites = { ...state.settings.favorites }
  if (next.length) favorites[root] = next
  else delete favorites[root]
  void saveSettings({ favorites })
  toast(cur.includes(path) ? '已取消收藏' : '已收藏')
}

/** 拼接条件类名：假值跳过 */
export const cls = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ')

function readIn(root: string, path: string, quiet = false): Promise<ReadResult | null> {
  return backend.readNote(root, path).catch(() => {
    if (!quiet) toast(`无法打开「${stem(path)}」：文件可能已被移动或删除，可从文件树重新打开`)
    return null
  })
}

function sameRoot(root?: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return !!root && !!state.root && norm(root) === norm(state.root)
}

// ---------- 轻提示 ----------

let toastTimer = 0
/** 同文案 30s 内去重：后台任务逐批重复上报同一故障时只提示一次，不再连环轰炸（1214 修复 #6） */
const TOAST_DEDUPE_MS = 30_000
let lastToast: { text: string; at: number } | null = null
export function toast(text: string): void {
  const now = Date.now()
  if (lastToast && lastToast.text === text && now - lastToast.at < TOAST_DEDUPE_MS) return
  lastToast = { text, at: now }
  window.clearTimeout(toastTimer)
  set({ toast: { id: now, text } })
  toastTimer = window.setTimeout(() => set({ toast: null }), 5000)
}
export function dismissToast(): void {
  window.clearTimeout(toastTimer)
  set({ toast: null })
}

// ---------- 编辑器上报与自动保存 ----------

/** 当前编辑器实例（MarkdownEditor 的 ref），由 App 的 ref 回调写入 */
let editor: { flush(): Promise<string>; syncBaseline?(markdown: string): void; insertMarkdown?(text: string): void; appendBlock?(md: string): boolean } | null = null
export function setEditor(handle: { flush(): Promise<string>; syncBaseline?(markdown: string): void; insertMarkdown?(text: string): void; appendBlock?(md: string): boolean } | null): void {
  editor = handle
}

/**
 * 最近打开的 md 笔记（预览视图「插入链接」的目标）；没有 = 按钮禁用（PRD：无激活笔记时禁用）。
 * T-128②：打开统一为「未开新建」后各签 history 只剩单项，标签序 ≠ 最近访问——按本会话
 * 最近激活序列（recentDocPaths）取「仍开着的最近 md」；重启后 recentOpens 兜底；两者都无迹
 * （会话恢复未走 load 的标签）再按标签序扫 history。
 */
export function lastNotePath(): string | null {
  const isMd = (p: string) => !!p && !previewKind(p, state.settings.visible_types)
  const tab = state.tabs.find(t => t.id === state.activeId)
  if (tab && isMd(tab.path)) return tab.path
  const opened = new Set(state.tabs.map(t => t.path))
  for (const source of [recentDocPaths, loadRecentOpens()]) {
    for (const p of source) if (isMd(p) && opened.has(p)) return p
  }
  for (const t of tab ? [tab, ...state.tabs] : state.tabs) {
    for (let i = t.index; i >= 0; i--) {
      const p = t.history[i]
      if (isMd(p)) return p
    }
  }
  return null
}

/**
 * 预览视图的「插入相对路径链接」：markdown 链接写进当前编辑器（光标处）。
 * 目标笔记的编辑器不在场（预览占了主区）时走读盘追加 + 带哈希保存（S3 同一冲突口径），
 * 编辑器重新装载即见。没有可写入的笔记 = no-op（按钮已禁用，兜底再拦一次）。
 */
export async function insertFileLink(file: string): Promise<void> {
  const target = lastNotePath()
  if (!target) return
  const dir = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : ''
  const link = relativeMarkdownLink(dir, file)
  const tab = activeTab(state)
  if (tab && tab.path === target && editor) {
    editor.insertMarkdown?.(link)
    toast(`已在「${titleOf(target)}」插入链接`)
    return
  }
  const root = state.root
  if (!root) return
  try {
    const r = await backend.readNote(root, target)
    const next = `${r.content}${!r.content || r.content.endsWith('\n') ? '' : '\n'}\n${link}\n`
    const saved = await backend.saveNote(root, target, next, r.hash)
    if (saved.conflict) {
      toast('这篇笔记被外部修改过，链接没有写入；请先处理冲突')
      return
    }
    toast(`已在「${titleOf(target)}」插入链接`)
  } catch (e) {
    toast(`插入失败：${e instanceof Error ? e.message : String(e)}。可重试一次`)
  }
}

/** 文内查找入口（Ctrl+F）：浮层是全局单份，位置由 editorFind 的激活视图（当前窗格）决定；没有任何编辑器时无效 */
export function openFind(): void {
  if (!editor && state.splitPaths.length === 0) return
  set(s => ({ findOpen: true, findSeq: s.findSeq + 1 }))
}

/** 关闭文内查找浮层（Esc / 关闭钮）：高亮由 App 的 onClose 通道（editorFind.clearFind）撤掉 */
export function closeFind(): void {
  set({ findOpen: false })
}

/** 当前这篇笔记的编辑器序列化不出来（B1 类缺陷）：期间 save 一律失败，用户不得离开这篇笔记 */
let serializeFailed = false

/** 编辑器上报：gen = 上报所属的装载代次，上一代编辑器迟到的上报直接丢弃 */
export function onEdit(gen: number, markdown: string): void {
  if (state.loadSeq !== gen || state.content === markdown) return
  serializeFailed = false
  set({ content: markdown, saveState: state.saveState === 'saved' ? 'dirty' : state.saveState })
  armAutosave()
}

/**
 * 编辑器序列化失败（某种格式组合让 getMarkdown 抛异常，B1）：置「保存失败」，
 * 横幅和状态栏跟着显示，不再假显示「已保存」；并置 serializeFailed 拦截，
 * save()/flush() 返回 false，切笔记 / 关标签 / 切库 / 改名 / 删除的
 * 「保存不了就不离开」逻辑自动生效——否则编辑器里的改动会随切换静默丢失。
 * 编辑器仍按自己的退避定时重试，这里对重复失败去重，重试期间不反复触发重渲染。
 */
export function onSerializeError(err: unknown): void {
  serializeFailed = true
  if (state.saveState === 'error') return
  const detail = err instanceof Error ? err.message : String(err)
  set({
    saveState: 'error',
    error: `这篇笔记暂时无法生成保存内容（${detail}），输入仍在编辑器里，正在自动重试；若一直失败，可暂时撤销最近应用的格式`,
  })
}

/**
 * 编辑器序列化恢复成功（编辑器在上一次报错后的首次成功序列化时通知）：
 * 解除拦截。内容与落盘一致（没有要保存的东西，比如用户撤销了触发格式）时
 * 顺带清掉错误态；有未保存内容则交给下一次保存去清。
 */
export function onSerializeOk(): void {
  serializeFailed = false
  if (state.saveState === 'error' && state.content === state.savedContent) set({ saveState: 'saved', error: null })
}

let autosaveTimer = 0
let saveQueue: Promise<unknown> = Promise.resolve()
let saving = 0

function armAutosave(): void {
  window.clearTimeout(autosaveTimer)
  // 冲突时不自动重试：等用户在「重新加载 / 覆盖」里选
  if (!isDirty() || state.saveState === 'conflict') return
  autosaveTimer = window.setTimeout(() => void save(), AUTOSAVE_IDLE_MS)
}

/** 保存排队执行：前一次没结束前不发第二次，否则会拿旧 hash 被误判成冲突 */
function save(overwrite = false): Promise<boolean> {
  const run = saveQueue.then(() => {
    // 序列化不出来时不得落盘：content 还是旧值，persist 会「保存成功」并把错误态清掉，
    // 而编辑器里的实际内容根本没进来——返回 false，让调用方留在当前笔记
    if (serializeFailed) return false
    return overwrite || isDirty() ? persist(overwrite) : true
  })
  saveQueue = run.catch(() => undefined)
  return run
}

async function persist(overwrite: boolean): Promise<boolean> {
  const s = state
  const tab = activeTab(s)
  if (!s.root || !tab) return true
  // 预览 / 网页 / 工具标签没有编辑器与正文通道：无东西可落盘，直接放行
  if (previewKind(tab.path, s.settings.visible_types) || isWebPath(tab.path) || isToolPath(tab.path)) return true
  const { root } = s
  const { path } = tab
  let { content } = s
  const live = () => state.loadSeq === s.loadSeq
  window.clearTimeout(autosaveTimer)
  saving++
  set({ saveState: 'saving' })
  try {
    const r = await backend.saveNote(root, path, content, overwrite ? s.conflictHash : s.hash)
    if (!live()) return true
    if (r.conflict) {
      set({ saveState: 'conflict', conflictCurrent: r.current, conflictHash: r.hash })
      return false
    }
    set(cur => ({
      hash: r.hash,
      savedContent: content,
      // 保存期间又有输入：仍是未保存，下面重新计时
      saveState: cur.content === content ? 'saved' : 'dirty',
      conflictCurrent: null,
      error: null,
      infoTick: cur.infoTick + 1,
    }))
    telemetry.trackSave(path, content) // edit_saved 日计数 + 双链新增 + 闭环窗口（数据不出网，见 lib/telemetry）
    scheduleCloudAutoSync(root) // W3c：编辑落盘后防抖自动云同步（开关关闭/未登录时内部静默跳过）
    armAutosave()
    return true
  } catch (e) {
    if (live()) set({ saveState: 'error', error: e instanceof Error ? e.message : String(e) })
    return false
  } finally {
    saving--
  }
}

/** 立即落盘编辑器里的最新正文。false = 有更改没能保存（冲突 / 出错），调用方不得离开这篇笔记 */
export function flush(): Promise<boolean> {
  const s = state
  return (async () => {
    if (editor && s.activeId !== null) {
      try {
        // 编辑器的 flush 自己判断「自上次上报后是否真的变了」，变了才经 onChange → onEdit 更新正文。
        // 这里不能拿序列化结果和落盘正文比：Crepe 会规范化源码（列表 `-` → `*`、去掉末尾空行），
        // 没编辑过的笔记两者本来就不同，一比就把规范化结果当成修改写回磁盘。
        await editor.flush()
      } catch {
        // 编辑器尚未就绪：没有可落盘的新内容
      }
    }
    return save()
  })()
}

/** 手动格式化当前文档（ADR-047：命令面板入口）。flush 失败或内容没变时不动 */
export async function formatDoc(): Promise<void> {
  if (state.root === null || activeTab(state) === null) return
  if (!(await flush())) return
  const cur = state
  const formatted = await formatMarkdown(cur.content)
  if (formatted === cur.content || state.content !== cur.content) return
  // 基线同步：格式化是整理不是编辑，编辑器不当作用户改动上报
  editor?.syncBaseline?.(formatted)
  set({ content: formatted, saveState: cur.saveState === 'saved' ? 'dirty' : cur.saveState })
  await save()
}

/**
 * 双链格式批量互转（T-60）：当前笔记按目标格式转换全部双链。
 * 走既有保存协议（flush → saveNote 带 hash 冲突检测），成功后从盘重载——转换不像保存时格式化
 * 会被再次应用，不重载的话下一次编辑会把旧正文连新改的字符一起写回，转换结果就被冲掉了。
 */
export async function convertLinksDoc(fmt: LinkFormat): Promise<void> {
  if (state.root === null || activeTab(state) === null) return
  if (!(await flush())) return
  const cur = state
  const n = countLinks(cur.content, fmt)
  if (n === 0) {
    toast('没有可转换的双链')
    return
  }
  const next = convertLinks(cur.content, fmt)
  if (next === cur.content || state.content !== cur.content) return
  const tab = activeTab(state)!
  try {
    const r = await backend.saveNote(state.root!, tab.path, next, cur.hash)
    if (r.conflict) {
      toast('文件已被外部修改，链接没有转换；请先处理冲突')
      return
    }
    set({ content: next, savedContent: next, hash: r.hash, infoTick: state.infoTick + 1 })
    await reload()
    toast(`已转换 ${n} 处双链`)
  } catch {
    toast('链接转换写入失败，可重试一次')
  }
}

/**
 * 全库批量互转（T-60）：沿 rename 的批量口径——逐文件读 → 纯函数转换 → saveNote 原子写，
 * 外部改过 / 读不到的文件按冲突跳过，不做半改写。当前笔记被转换时从盘重载（理由同上）。
 */
export async function convertLinksVault(fmt: LinkFormat): Promise<void> {
  if (state.root === null) return
  if (!(await flush())) {
    toast('有笔记没保存成：先保存，再运行全库互转')
    return
  }
  const root = state.root
  const activePath = activeTab(state)?.path ?? null
  let metas: NoteMeta[]
  try {
    metas = await backend.listNotesAll(root)
  } catch {
    toast('全库互转失败：清单读取失败')
    return
  }
  let changed = 0
  let links = 0
  let skipped = 0
  let activeDone = false
  for (const meta of metas) {
    let r: ReadResult
    try {
      r = await backend.readNote(root, meta.path)
    } catch {
      skipped++
      continue
    }
    const n = countLinks(r.content, fmt)
    if (n === 0) continue
    const next = convertLinks(r.content, fmt)
    if (next === r.content) continue
    try {
      const w = await backend.saveNote(root, meta.path, next, r.hash)
      if (w.conflict) {
        skipped++
        continue
      }
      changed++
      links += n
      if (meta.path === activePath) activeDone = true
    } catch {
      skipped++
    }
  }
  if (activeDone) await reload() // 当前笔记从盘重载：编辑器正文以文件为准
  toast(`全库互转完成：${changed} 篇 · ${links} 处链接${skipped ? ` · ${skipped} 篇跳过（冲突或不可读）` : ''}`)
}

/**
 * 属性面板写回 frontmatter（ADR-047 决策 3）：Markdown 是事实来源，面板只是投影。
 * 走既有保存协议（flush → saveNote 带 hash 冲突检测），不另开写路径；成功后从盘重载编辑器。
 */
export async function setNoteProps(props: FrontmatterProps): Promise<boolean> {
  const s = state
  const root = s.root
  const tab = activeTab(s)
  if (!root || !tab) return false
  if (!(await flush())) {
    toast('有更改没能保存，属性没有写入')
    return false
  }
  const cur = state
  const next = applyFrontmatter(cur.content, props)
  if (next === null) {
    toast('frontmatter 不是标准 YAML，请在正文中直接编辑')
    return false
  }
  if (next === cur.content) return true
  try {
    const r = await backend.saveNote(root, tab.path, next, cur.hash)
    if (r.conflict) {
      toast('文件已被外部修改，属性没有写入；请先处理冲突')
      return false
    }
    set({ content: next, savedContent: next, hash: r.hash, infoTick: state.infoTick + 1 })
    await reload() // 从盘重载：编辑器与面板都以文件为准
    return true
  } catch {
    toast('属性写入失败')
    return false
  }
}

// ---------- 装载 ----------

let navSeq = 0
/** 标签与会话句柄共用的自增 id（命名空间不同，互不相干；标签只承载笔记，会话句柄活在 aiSessions） */
let idSeq = 0

/** 读到正文后同批落地：路径、正文、基线 hash 一起换（不变量 1）。tab = null 表示没有打开的文档 */
function settle(tab: Tab | null, r: ReadResult | null, extra: Partial<State> = {}): void {
  // 装载即换文档（含用户选「重新加载」主动放弃编辑器内容的场景）：上一篇的序列化拦截随之失效
  serializeFailed = false
  set(cur => ({
    tabs: tab
      ? cur.tabs.some(t => t.id === tab.id)
        ? cur.tabs.map(t => (t.id === tab.id ? tab : t))
        : [...cur.tabs, tab]
      : [],
    activeId: tab?.id ?? null,
    content: r?.content ?? '',
    savedContent: r?.content ?? '',
    hash: r?.hash ?? '',
    saveState: 'saved',
    conflictCurrent: null,
    conflictHash: '',
    error: null,
    // 默认不抢焦点（外部变化引起的重载）；用户主动导航的调用方在 extra 里打开
    focusEditor: false,
    loadSeq: cur.loadSeq + 1,
    ...extra,
  }))
}

/** 把 tab.path 装进编辑器：先落盘当前文档，读到正文后再切换。
 * 目标已在右列（C6/两列）时先收右列那个标签（落盘成功才收），守住「两列不同时显示同一篇文档」 */
async function load(tab: Tab, focus = true): Promise<void> {
  const root = state.root
  if (!root) return
  if (state.splitPaths.includes(tab.path) && !(await closeRightTab(tab.path))) {
    toast('分屏里的这篇有未保存的更改，先在分屏里处理冲突')
    return
  }
  if (!(await flush())) return
  // 网页伪标签（阶段 1）：无编辑器与正文通道，复用预览装载路径；视图激活交主进程
  if (isWebPath(tab.path)) {
    settle(tab, null, { focusEditor: false })
    const s = state.webTabs[tab.id]
    if (s) void backend.webActivate(s.key).catch(() => {})
    return
  }
  // 工具伪标签（统一标签页架构）：无编辑器与正文通道，落位即可；六种工具视图由 App 按激活标签挂载
  if (isToolPath(tab.path)) {
    settle(tab, null, { focusEditor: false })
    return
  }
  // 非 md 可见类型（六项打磨）：预览视图复用标签页框架，不读正文进编辑器通道
  if (previewKind(tab.path, state.settings.visible_types)) {
    settle(tab, null, { focusEditor: false })
    return
  }
  const seq = ++navSeq
  const r = await readIn(root, tab.path)
  if (seq !== navSeq || !r) return
  recentDocPaths = pushRecentOpen(recentDocPaths, tab.path, RECENT_MAX)
  settle(tab, r, { focusEditor: focus })
}

/**
 * 打开笔记（唯一入口）。语义统一（T-128①）：同路径的文档签已存在 → 激活它（含它自己的历史定位），
 * 不存在 → 新建文档签。不再有「替换当前标签」的导航分支（旧分支会让图谱「开笔记 + 关图谱签」
 * 的关签竞态顶掉装载——closeTab 与 load 抢 navSeq，笔记永远打不开）。
 * newTab 参数仅为既有调用方保留，统一后不再分流。
 * focusEditor = false 时焦点留在原处（目录树里用键盘打开，↑↓ 要能继续走）。
 * source：来自搜索/图谱/语义检索时记 30 分钟闭环窗口（F8，查询词与目标文件名不采集）。
 */
export async function openPath(path: string, _newTab?: boolean, focusEditor = true, source?: 'search' | 'graph' | 'semantic'): Promise<void> {
  if (source) telemetry.noteOpen()
  // 最近打开（SRCH-HIST-01）：工具伪标签与 Web 标签不算笔记，不记
  if (!isToolPath(path) && !isWebPath(path)) rememberRecentOpen(path)
  const open = state.tabs.find(t => t.path === path)
  if (open) {
    if (open.id !== state.activeId) await activateTab(open.id)
    return
  }
  await load({ id: ++idSeq, path, history: [path], index: 0 }, focusEditor)
}

/** 库内绝对路径 → 库内相对路径（'/' 分隔）；越出库根返回 null。Windows 大小写不敏感按分隔符接界 */
export function relInside(root: string, abs: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, '/')
  const r = norm(root).replace(/\/+$/, '').toLowerCase()
  const a = norm(abs).toLowerCase()
  if (a === r || !a.startsWith(r + '/')) return null
  const raw = norm(abs).slice(norm(root).replace(/\/+$/, '').length + 1)
  return raw.replace(/\\/g, '/')
}

/** T-115：OS 右键/文件关联送来的绝对路径。库内文件按相对路径直开；库外文件先把它所在目录
 * 开成库（与「目录右键=作为库打开」同一条链），再以相对路径打开文档 */
export async function openPathFromOs(abs: string): Promise<void> {
  const root = state.root
  if (root) {
    const rel = relInside(root, abs)
    if (rel !== null) return openPath(rel, true)
  }
  const i = Math.max(abs.lastIndexOf('\\'), abs.lastIndexOf('/'))
  if (i <= 0) return
  await openVault(abs.slice(0, i))
  await openPath(abs.slice(i + 1), true)
}

/** 待直达的项目卡（openProjectCard 预置，ProjectsView 挂载/已在场时消费一次） */
let pendingProjectPath: string | null = null

/** 主页项目卡 / 命令面板「项目：<名称>」直达：开项目标签并定位到该项目看板（≤2 击，AC4） */
export function openProjectCard(path: string): void {
  pendingProjectPath = path
  openToolTab('projects')
}

/** ProjectsView 取走待直达的卡路径（取后即清） */
export function takePendingProject(): string | null {
  const p = pendingProjectPath
  pendingProjectPath = null
  return p
}

/** 工具伪标签开/聚焦（统一标签页架构 2026-12-10 负责人裁定）：六钮全部改开标签——
 *  单实例：同 kind 已开即聚焦不重复开。AI 标签顺带确保有可呈现的活跃会话 */
export function openToolTab(kind: string): void {
  const path = TOOL_PREFIX + kind
  const open = state.tabs.find(t => t.path === path)
  if (open) {
    if (open.id !== state.activeId) void activateTab(open.id)
    return
  }
  if (kind === 'ai') ensureActiveConversation()
  void load({ id: ++idSeq, path, history: [path], index: 0 })
}

/** 关掉一个 kind 的全部工具标签（插件停用时其视图标签随之摘除） */
export function closeToolTab(kind: string): void {
  for (const t of [...state.tabs]) if (t.path === TOOL_PREFIX + kind) void closeTab(t.id)
}

/** 模式栏「知识库」钮：确保有一个笔记标签被呈现——有（含预览）就聚焦最近一枚，
 *  一枚都没有就开主页标签兜底（空编辑器没有可交互的东西） */
export async function focusDocTab(): Promise<void> {
  const doc = state.tabs.find(t => !isToolPath(t.path) && !isWebPath(t.path))
  if (doc) {
    if (doc.id !== state.activeId) await activateTab(doc.id)
    return
  }
  openToolTab('home')
}

/** 网页标签（REBUILD-PLAN v2 阶段 1）：网页链接目的地 browser 的落点——标签条伪标签 web:{url}，
 *  主进程 WebContentsView（persist:web 分区）。同 URL 已开则聚焦；否则一律新标签（真浏览器语义：
 *  网页导航在视图内走 BrowserBar 前进后退，不写标签级 history）。演示回退（非桌面）只有会话态标签 */
export async function openWebTab(url: string): Promise<void> {
  const open = state.tabs.find(t => t.path === WEB_PREFIX + url)
  if (open) {
    if (open.id !== state.activeId) await activateTab(open.id)
    return
  }
  const { key } = await backend.webOpen(url, state.root)
  // invoke 返回前主进程可能已推首帧事件：onWebState 只镜像已知 key，未知 key（含这些首帧）
  // 被忽略——本窗建标签收口在这里，不会出第二条
  const tab: Tab = { id: ++idSeq, path: WEB_PREFIX + url, history: [WEB_PREFIX + url], index: 0 }
  set(cur => ({ webTabs: { ...cur.webTabs, [tab.id]: { key, url, loading: true, title: webLabel(url), canBack: false, canForward: false, annotOn: false } } }))
  await load(tab)
}

/** 当前激活标签的浏览器会话态；非网页标签 = null */
export function activeWebState(): WebTabState | null {
  return state.activeId !== null ? state.webTabs[state.activeId] ?? null : null
}


/** 库根（组件只读访问：划线 popover 等需要 root 下发主进程的面） */
export const vaultRoot = (): string | null => state.root

/** 划线模式开关（阶段 2）：乐观镜像 + web://state.annotOn 回推纠正；无库不开启（无处落盘） */
export function toggleAnnotMode(): void {
  const s = state
  const web = activeWebState()
  if (!web || s.activeId === null || !s.root) return
  const on = !web.annotOn
  set(cur => ({ webTabs: { ...cur.webTabs, [cur.activeId as number]: { ...cur.webTabs[cur.activeId as number], annotOn: on } } }))
  void backend.webAnnotMode(web.key, on, s.root).catch(() => {})
}

/**
 * 「划线入库」（阶段 2）：本页全部划线 + 可选批注 → Markdown（引用块 + source/锚点引用）落库根目录，
 * 标题重名避让，成功后打开该文档标签。
 */
export async function importWebAnnotations(): Promise<void> {
  const web = activeWebState()
  const s = state
  if (!web || !s.root) return
  let list: WebAnnoList
  try {
    list = await backend.webAnnotList(web.key, s.root)
  } catch (e) {
    toast(`划线读取失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const annos: WebAnnoItem[] = list.annotations
  if (!annos.length) {
    toast('本页还没有划线')
    return
  }
  const name = `划线 · ${pageFileName(list.title || webLabel(list.url))}`
  let file = `${name}.md`
  for (let n = 2; s.metas.some(m => m.path === file); n++) file = `${name} ${n}.md`
  try {
    const md = annotationsMarkdown(list.title, list.url, annos, `.nova/web-annotations/${list.anchor}.json`, new Date().toISOString())
    await backend.saveNote(s.root, file, md, '')
    await sync()
    await openPath(file, true)
    toast(`已入库 ${annos.length} 条划线：${file.replace(/\.md$/, '')}`)
  } catch (e) {
    toast(`划线入库失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 主进程 web://state 推送：只镜像本窗已知 key 的会话态 + 标签 path 跟随（标签条显示名联动）。
 *  未知 key 忽略（T-136①分窗口径）：web 视图是窗私有的，本窗收到的未知 key 只可能是
 *  close 尾流或采纳前的首帧——按旧逻辑全窗广播采纳会造出指向已死视图的幻影标签 */
export function onWebState(s: WebTabState): void {
  const id = Number(Object.keys(state.webTabs).find(k => state.webTabs[Number(k)].key === s.key) ?? NaN)
  if (Number.isNaN(id)) return
  const next = WEB_PREFIX + s.url
  set(cur => ({
    webTabs: { ...cur.webTabs, [id]: s },
    tabs: cur.tabs.map(t => (t.id === id && t.path !== next ? { ...t, path: next } : t)),
  }))
}

/** 主进程自开的 web 标签（_blank/window.open）：显式采纳——建签 + 建 webTabs 条目，
 *  后续 web://state 常规镜像（视图主进程已建，不走 backend.webOpen）；_blank=真浏览器新标签语义 */
export async function onWebAdopt(a: { key: string; url: string }): Promise<void> {
  const tab: Tab = { id: ++idSeq, path: WEB_PREFIX + a.url, history: [WEB_PREFIX + a.url], index: 0 }
  set(cur => ({ webTabs: { ...cur.webTabs, [tab.id]: { key: a.key, url: a.url, loading: true, title: webLabel(a.url), canBack: false, canForward: false, annotOn: false } } }))
  await load(tab)
}

/** 浏览器工具栏动作：back / forward / reload / stop（作用于当前激活网页标签） */
export function webAction(action: 'back' | 'forward' | 'reload' | 'stop'): void {
  const s = activeWebState()
  if (s) void backend.webAction(s.key, action).catch(() => {})
}

/** URL 输入回车跳转（当前激活网页标签） */
export function webNavigateTo(url: string): void {
  const s = activeWebState()
  if (s) void backend.webNavigate(s.key, url).catch(() => {})
}

/** 关标签时释放对应的主进程视图（非网页标签 no-op） */
function releaseWeb(id: number): void {
  const s = state.webTabs[id]
  if (!s) return
  void backend.webClose(s.key).catch(() => {})
  set(cur => {
    const webTabs = { ...cur.webTabs }
    delete webTabs[id]
    return { webTabs }
  })
}

/**
 * 「存入知识库」（阶段 1 注入式重生）：活页 DOM 注入 Readability+Turndown 提取（主进程）
 * → Markdown（frontmatter source + 抓取时间）落库根目录，标题重名避让，成功后打开该文档标签。
 */
export async function saveWebPage(): Promise<void> {
  const web = activeWebState()
  const s = state
  if (!web || !s.root) return
  let page: { title: string; md: string }
  try {
    page = await backend.webExtract(web.key)
  } catch (e) {
    toast(`提取失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const name = pageFileName(page.title)
  let file = `${name}.md`
  for (let n = 2; s.metas.some(m => m.path === file); n++) file = `${name} ${n}.md`
  try {
    await backend.saveNote(s.root, file, pageMarkdown(page.title, web.url, page.md, new Date().toISOString()), '')
    await sync()
    await openPath(file, true)
    toast(`已存入知识库：${file.replace(/\.md$/, '')}`)
  } catch (e) {
    toast(`存入失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

export async function activateTab(id: number): Promise<void> {
  const tab = state.tabs.find(t => t.id === id)
  if (!tab || id === state.activeId) return
  await load(tab)
}

export async function closeTab(id: number): Promise<void> {
  const s = state
  const i = s.tabs.findIndex(t => t.id === id)
  if (i < 0) return
  releaseWeb(id)
  const rest = s.tabs.filter(t => t.id !== id)
  if (id !== s.activeId) {
    set({ tabs: rest })
    return
  }
  // 关的是当前标签：有更改没保存成就留下来处理
  if (!(await flush())) return
  const seq = ++navSeq
  // 下一站按就近原则挑，但避开右列正在显示的那篇——主区再显示它就两列同显一篇（P2 复审）；
  // 右列标签不动，要点开它走标签条（主区显示即收右列那格，与 load 同口径）
  let next: Tab | null = rest[Math.min(i, rest.length - 1)]
  if (next && next.path === state.splitActive) next = rest.find(t => t.path !== state.splitActive) ?? null
  const noRead = !!next && (isWebPath(next.path) || isToolPath(next.path))
  const r = next && !noRead ? await readIn(state.root ?? '', next.path, true) : null
  if (seq !== navSeq) return
  settle(noRead || r ? next : null, r, { tabs: rest, focusEditor: true })
}

async function closePath(path: string): Promise<void> {
  for (const tab of state.tabs.filter(t => t.path === path)) await closeTab(tab.id)
}

export async function go(delta: number): Promise<void> {
  const tab = activeTab(state)
  const index = tab ? tab.index + delta : -1
  if (!tab || index < 0 || index >= tab.history.length) return
  await load({ ...tab, index, path: tab.history[index] })
}

export function cycleTab(delta: number): void {
  const { tabs, activeId } = state
  if (tabs.length < 2) return
  const i = tabs.findIndex(t => t.id === activeId)
  void activateTab(tabs[(i + delta + tabs.length) % tabs.length].id)
}

// ---------- 冲突与保存失败 ----------

/** 放弃本地更改、改用磁盘版本；文件已不存在则关掉标签 */
export async function reload(): Promise<void> {
  const s = state
  const tab = activeTab(s)
  if (!s.root || !tab) return
  await saveQueue // 等在途的保存结束，避免它随后把旧基线写回来
  const seq = ++navSeq
  const disk = await readIn(s.root, tab.path, true)
  if (seq !== navSeq) return
  if (disk) settle(tab, disk, { focusEditor: true })
  else settle(null, null, { tabs: s.tabs.filter(t => t.id !== tab.id), focusEditor: true })
}

/** 用本地正文覆盖磁盘版本（不再带 hash 校验） */
export async function overwrite(): Promise<void> {
  if (!(await save(true))) toast('覆盖失败，更改仍保留在编辑器里')
}

// ---------- 知识库 ----------

let booted = false

/** 窗口标题跟随库身份（T-128④）：frameless 窗口的标题由页面 document.title 承载，任务栏/dock 随之正确。
 * 无库（选库界面）= 「Nova」；开库 / 切库在库身份落定处调用 */
function applyWinTitle(): void {
  document.title = state.root ? `${vaultName(state.root)} — Nova` : 'Nova'
}

/** 启动：读设置 → 有上次的库就直接打开（pick=true 跳过恢复：T-125 任务栏「新建窗口」
 * 的旗标窗 ?pick=1 落在选库界面，不自动开上库） */
export async function boot(pick = false): Promise<void> {
  if (booted) return
  booted = true
  let settings: AppSettings
  try {
    settings = await backend.getSettings()
  } catch {
    settings = NO_SETTINGS
    toast('设置读取失败，已使用默认值')
  }
  set({
    settings: {
      ...settings,
      sidebar_width: clamp(settings.sidebar_width, SIDEBAR.min, SIDEBAR.max),
      panel_width: clamp(settings.panel_width, PANEL.min, PANEL.max),
      ai_width: clamp(settings.ai_width ?? AI.def, AI.min, AI.max),
    },
  })
  applyTheme(settings.theme)
  applyEditorPrefs(settings)
  // T-114 首启扫描：settings 里还没有扫描结果时探测一次本机 agent（并发 `--version`，结果落 settings）
  if (isDesktop && !settings.agents_found?.length) {
    void backend
      .agentScan()
      .then(r => saveSettings({ agents_found: r.found, agents_enabled: r.enabled, agent_default_runtime: r.default }))
      .catch(() => {})
  }
  if (settings.last_vault && !pick) await openVault(settings.last_vault)
  else {
    set({ booted: true })
    applyWinTitle()
  }
  // 插件清单装载（ADR-052）；启用的插件随后由 PluginPanel 建立桥会话
  void loadPlugins()
  // app_started（consent 未决时先积压，同意后补发）+ 已结束周的 weekly_rollup（未同意时不发）
  telemetry.appStarted(state.metas.length)
  telemetry.maybeRollup()
}

export async function pickVault(): Promise<void> {
  let dir: string | null
  try {
    dir = await backend.pickFolder()
  } catch (e) {
    // 壳侧 pick_folder 失败（如 sidecar 未接，__grant_open 拿不到凭据）必须显式回显，不能静默吞掉
    toast(`打开知识库失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (dir) await openVault(dir)
}

/** 新建文件夹建库（首启第三选项，M1-01/M1-03；2026-12-01 裁定 F-2：空文件夹可直接建库）。
 * 与「打开知识库文件夹」同一个原生对话框——Windows 的文件夹对话框自带「新建文件夹」按钮，
 * 选或建皆可；仅换标题提示。空目录由 openVault 推断为 created_new（遥测口径不变）。 */
export async function newVaultFolder(): Promise<void> {
  let dir: string | null
  try {
    dir = await backend.pickFolder('新建文件夹：选择或新建一个文件夹作为知识库')
  } catch (e) {
    toast(`新建知识库失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (dir) await openVault(dir)
}

/** 载入示例库（首启第三选项，`04-sample-library.md`）：后端把包内资源复制到用户目录，这里照常打开。
 * 载入失败不关首启页（按钮还在 = M1-04 的重试入口）。 */
export async function loadSampleLibrary(): Promise<void> {
  let dir: string
  try {
    dir = await backend.loadSampleLibrary()
  } catch (e) {
    toast(`示例库载入失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  await openVault(dir, 'sample_library')
}

export async function openVault(root: string, origin?: 'sample_library'): Promise<void> {
  // origin：示例库入口显式传 'sample_library'，其余按内容推断（见下方 libraryOpened）
  if (state.root === root) return
  // 切库前先把当前文档落盘；分屏全部落盘收起（D1：分屏会话态不跨库泄漏，落不了就不切）
  if (!(await flush())) return
  if (!(await closeSplit())) {
    toast('分屏里的这篇有未保存的更改，先在分屏里处理冲突')
    return
  }
  // AI 显式引用是库内路径，与分屏同为会话态，随切库一并清空（D1 同口径）；会话流状态同库同清。
  // 库根日志迁移提示同为库域会话态：切库重置（每库各问一次，「忽略」只压当前库的这次会话）
  journalMigrateIgnored = false
  set({ pendingCitations: [], aiSessions: {}, aiActiveId: null, journalMigrate: null })
  window.clearTimeout(autosaveTimer)
  const seq = ++navSeq
  // 计时起点必须在 open_vault 之前：小库的后台索引可能在命令返回前就跑完
  telemetry.indexStarted()
  let opened
  try {
    opened = await backend.openVault(root)
  } catch {
    telemetry.indexFailed() // open/索引失败分支：first_index_done=0（每安装至多一条）
    toast(`无法打开知识库「${vaultName(root)}」，文件夹可能已不存在`)
    set({ booted: true })
    return
  }
  // 旧五表迁移失败提示送达（FunTestW7 F1，PRD §8）：数据已保留，重启后自动重试
  if (opened.migration_error) toast(`项目数据迁移失败：${opened.migration_error}。旧数据已保留，重启应用后自动重试`)
  // 容量门：open 只回摘要（协议铁律「无全量端点」），清单走 list_notes 分页按需拉取。
  // 分页清单中途失败（T-135①）与 open_vault 失败同口径收口：提示 + booted 置位后退出，
  // 不整链拒绝——booted 不置位会卡在无提示的空白首屏
  let metas: NoteMeta[]
  try {
    metas = await backend.listNotesAll(root)
  } catch {
    telemetry.indexFailed()
    toast(`无法读取知识库「${vaultName(root)}」的笔记清单，请重新打开`)
    set({ booted: true })
    return
  }
  if (seq !== navSeq) return
  // 会话清单先落镜像（AI 会话模式列表与坞历史下拉同源）；装载失败记原因（列表空态可见可重试），成功即清
  let convs: AiConversationInfo[]
  try {
    convs = await backend.aiConversations(root)
    if (seq === navSeq) set({ aiConvsError: null })
  } catch (e) {
    if (seq === navSeq) set({ aiConvsError: e instanceof Error ? e.message : String(e) })
    convs = []
  }
  // 按落盘布局重建标签组（工作模式重构 PRD §2：tab_layout 只含笔记标签）；
  // 无落盘布局（旧设置）或布局全被摘除时回退旧行为：last_doc → 最近更新一篇
  const layout = state.settings.tab_layout?.[root]
  const plan = layout ? restoreLayout(layout, new Set(metas.map(m => m.path))) : null
  const hasPlan = !!plan && (plan.tabs.length > 0 || plan.split.length > 0)
  const last = state.settings.last_doc[root]
  const fallbackNote = metas.some(m => m.path === last) ? last : opened.latest?.path ?? latestPath(metas)
  const mainList: string[] = hasPlan ? plan!.tabs : fallbackNote ? [fallbackNote] : []
  const splitList: string[] = hasPlan ? plan!.split : []
  const activeIdx = hasPlan && plan!.active ? mainList.indexOf(plan!.active!) : mainList.length > 0 ? 0 : -1
  const splitActiveIdx = hasPlan && plan!.splitActive ? splitList.indexOf(plan!.splitActive!) : -1
  const tabs: Tab[] = mainList.map(path => ({ id: ++idSeq, path, history: [path], index: 0 }))
  const splitPaths = splitList
  const activeTab = tabs.find(t => t.path === mainList[activeIdx]) ?? tabs[0] ?? null
  if (seq !== navSeq) return
  const r = activeTab ? await readIn(root, activeTab.path, true) : null
  if (seq !== navSeq) return
  // T-77：示例库入口挂上引导（清单只在该库出现；跳过/全部完成即不再出现）
  if (origin === 'sample_library') armRoot(root)
  set({
    booted: true,
    root,
    metas,
    // 索引进度只由事件驱动：后台任务可能在本响应到达前就跑完，按返回值置「索引中」会卡住
    index: null,
    // 分屏是会话态，与标签一样不跨库保留（D1；closeSplit 已落盘，这里按布局重建）
    splitPaths,
    splitActive: splitActiveIdx >= 0 ? splitPaths[splitActiveIdx] ?? null : null,
    aiConvs: convs,
    infoTick: state.infoTick + 1,
  })
  // 容量门④：扫描在途且首屏无内容可落（冷库）→ 不落空标签，等 vault-scan-done 回真值再落兜底
  if (activeTab || !opened.scan_in_progress) settle(activeTab, r, { tabs, focusEditor: true })
  // 窗口标题跟随库身份（T-128④）：root 已落定（失败早退路径不动标题，保持旧库）
  applyWinTitle()
  // origin 由调用方显式给定（裁定：telemetry 不做推断）：示例库入口传 sample_library；
  // 打开已有内容 = opened_existing；空文件夹落成新库 = created_new
  telemetry.libraryOpened(metas.length, origin ?? (metas.length > 0 ? 'opened_existing' : 'created_new'))
  // 空库/已索引库（indexing=0）后端不会发 vault-index-done：首索引视作即时完成，否则服务端会把
  // 「有 app_started 无 first_index」误判成中途放弃——新建空库正是 V4 人群。
  // 容量门④：扫描转后台时 indexing 恒 0，真完成事件随后照发（scan_in_progress 拦住这里的早退）
  if (opened.indexing === 0 && !opened.scan_in_progress) telemetry.indexDone()
  void saveSettings({
    last_vault: root,
    recent_vaults: [root, ...state.settings.recent_vaults.filter(v => v !== root)].slice(0, 8),
  })
}

/** 从库里重建一个会话的消息（打开历史会话共用；含步骤解析，与落库口径一致） */
export function loadConversationMessages(key: number, root: string, conversationId: number): void {
  void backend
    .aiMessages(root, conversationId)
    .then(records =>
      aiUpdate(key, s =>
        s.conversationId === conversationId
          ? {
              ...s,
              messages: records.map(m => ({
                id: m.id,
                role: m.role,
                content: m.content,
                cites: m.cites,
                steps: m.role === 'assistant' ? parseSteps(m.steps) : undefined,
              })),
            }
          : s,
      ),
    )
    .catch(e => aiUpdate(key, s => ({ ...s, error: e instanceof Error ? e.message : String(e) })))
}

/** 增量同步清单。recheck = 顺带核对当前文档在磁盘上是否被外部改动 */
export async function sync(recheck = false): Promise<void> {
  const root = state.root
  if (!root) return
  let r: SyncResult
  try {
    r = await backend.syncVault(root)
  } catch {
    return // 下一次文件事件会再试
  }
  if (state.root !== root) return
  // 清单按增量并回（协议铁律：sync 不整份回传），再排回清单口径（updated_at 倒序、path 升序）
  const merged = new Map(state.metas.map(m => [m.path, m]))
  for (const p of r.removed) merged.delete(p)
  for (const m of r.upserted) merged.set(m.path, m)
  const metas = [...merged.values()].sort((a, b) => b.updated_at - a.updated_at || (a.path < b.path ? -1 : 1))
  set({ metas, infoTick: state.infoTick + 1 })
  refreshJournalMigrate(metas)
  void reindexAi()
  if (recheck) await recheckDoc()
}

async function recheckDoc(): Promise<void> {
  const cur = state
  const tab = activeTab(cur)
  if (!cur.root || !tab) return
  if (isToolPath(tab.path)) return // 工具标签不属于 vault 文件：vault-fs-changed 不得关闭
  // 有保存在途：这次变化多半是我们自己写的，以保存返回的 hash 为准
  if (saving > 0) return
  const disk = await readIn(cur.root, tab.path, true)
  if (state.loadSeq !== cur.loadSeq) return // 期间装载过别的文档
  if (disk && disk.hash === cur.hash) return
  // 先把编辑器里还没上报的输入落盘：真有未保存的更改，这一步会撞出冲突横幅而不是丢字
  if (!(await flush())) return
  if (disk) settle(tab, disk)
  else await closeTab(tab.id) // 文件已不存在且没有未保存内容
}

export function onIndexProgress(p: VaultEventPayload): void {
  if (p.done !== undefined && p.total !== undefined && sameRoot(p.root)) {
    set({ index: { done: p.done, total: p.total } })
  }
}

export function onIndexDone(p: VaultEventPayload): void {
  if (sameRoot(p.root)) {
    set({ index: null, infoTick: state.infoTick + 1 })
    telemetry.indexDone() // 首索引完成 → first_index{done:1, 耗时桶}（每安装一条，其余索引忽略）
    void reindexAi()
    // 容量门：清单在行落库后才拉得到——首次/批量索引完成即补拉（新增行进清单，标题随行回真值）
    void backend
      .listNotesAll(p.root)
      .then(metas => {
        if (sameRoot(p.root)) set({ metas, infoTick: state.infoTick + 1 })
      })
      .catch(() => {})
  }
}

/** 容量门④：后台开库扫描完成（`vault-scan-done`）。冷库首屏兜底标签此时才有真值落位；
 * 暖库行态已落位 / 用户已自行开篇时不抢编辑器，清单等 vault-index-done 补拉 */
export async function onScanDone(p: VaultEventPayload): Promise<void> {
  if (!sameRoot(p.root) || !p.latest) return
  const root = state.root
  if (activeTab(state) || !root) return
  const tab: Tab = { id: ++idSeq, path: p.latest.path, history: [p.latest.path], index: 0 }
  const r = await readIn(root, p.latest.path, true)
  if (!sameRoot(p.root) || activeTab(state)) return // 期间切库或用户已自行开篇
  settle(tab, r, { focusEditor: true })
}

let fsTimer = 0
export function onFsChanged(p: VaultEventPayload): void {
  if (!sameRoot(p.root)) return
  window.clearTimeout(fsTimer)
  fsTimer = window.setTimeout(() => void sync(true), 150)
}

// ---------- 新建 / 重命名 / 删除 ----------

// ---------- 模板（T-120⑤：Obsidian 核心 Templates 对齐 + 日志模板绑定） ----------

const pad2 = (n: number) => String(n).padStart(2, '0')
/** 本地日期 YYYY-MM-DD（③ 今日日志与模板 {{date}} 共用一个口径） */
const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
/** 本地时间 HH:mm（模板 {{time}}） */
const localNowTime = () => {
  const d = new Date()
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 模板变量替换（⑤c/d）：{{title}}/{{date}}/{{time}}；date = 本地 YYYY-MM-DD、time = HH:mm */
function renderTemplate(tpl: string, title: string, date: string, time: string): string {
  return tpl.replaceAll('{{title}}', title).replaceAll('{{date}}', date).replaceAll('{{time}}', time)
}

/** 读库内模板文件正文；不存在 / 读取失败 = null（回默认正文，不挡创建） */
async function readTemplateFile(rel: string): Promise<string | null> {
  try {
    return (await backend.readNote(state.root!, rel)).content
  } catch {
    return null
  }
}

/** templates_folder 下的 .md 清单（库内相对路径）；缺夹 / 空夹 = 空清单（新建保持现状直建）。
 *  templates_folder 是可选设置键（T-118⑥ 契约）：缺省回 templates */
async function listTemplates(): Promise<string[]> {
  const s = state
  if (!s.root) return []
  try {
    const nodes = await backend.getTree(s.root, s.settings.templates_folder || 'templates')
    return nodes.filter(n => n.kind === 'file' && /\.md$/i.test(n.path)).map(n => n.path)
  } catch {
    return []
  }
}

/** 模板选择卡（⑤b/c）：备选清单已由调用方拉好；resolve(null) = 取消（新建取消 = 不建） */
function pickTemplate(mode: 'create' | 'insert', dir: string, items: string[]): Promise<string | null> {
  // 执行器形态是必须的：resolver 要存进 templatePick 卡由 App 回调（ts-lib ES2022 无 withResolvers）
  return new Promise(resolve => {
    set({
      templatePick: {
        mode,
        dir,
        items: items.map(p => ({ path: p, name: p.split('/').pop() ?? p })),
        resolve: chosen => {
          set({ templatePick: null })
          resolve(chosen)
        },
      },
    })
  })
}

/** 用渲染后的内容覆盖刚建好的笔记（首存前置：用户还没见过默认正文，无二次闪烁） */
async function overwriteNewNote(path: string, content: string): Promise<void> {
  const root = state.root!
  const disk = await backend.readNote(root, path)
  await backend.saveNote(root, path, content, disk.hash)
}

/**
 * 确保某日日志存在并返回路径（③/⑤d 统一落点）：走 create_note kind=journal 同一条链
 * （该日已存在 = 后端短路直接返回）。配置了 journal_template 且模板文件存在时，以模板内容
 * （{{date}} = 该日志日期）覆盖默认正文——只在磁盘还是 create_note 默认稿时覆盖，绝不顶掉已写的正文。
 */
async function ensureJournal(date: string): Promise<string> {
  const s = state
  const path = joinPath(s.settings.journal_folder, `${date}.md`)
  if (s.metas.some(m => m.path === path)) return path
  const tplRel = s.settings.journal_template
  const tpl = tplRel ? await readTemplateFile(tplRel) : null
  await backend.createNote(s.root!, 'journal', date)
  if (tpl) {
    try {
      const disk = await backend.readNote(s.root!, path)
      if (disk.content === `# ${date}\n\n`) {
        await backend.saveNote(s.root!, path, renderTemplate(tpl, date, date, localNowTime()), disk.hash)
      }
    } catch {
      // 模板套用失败不挡建日志：默认正文照常打开
    }
  }
  await sync()
  return path
}

/** 在 dir 下新建 `<name>.md`（重名自动追加序号），返回相对路径；content 给定时以它为初始正文
 *  （模板渲染后的结果，{{title}} 用最终文件名——重名后缀已在 file 里） */
// ---------- AI 推荐存放位置（W4Rec：本地向量检索 → 目录聚合；AI 只产建议不落盘） ----------

/** 一轮建议：库 <10 篇或无信号返回 null，调用方直接走原流程；失败按无信号处置（只读建议，无数据风险） */
async function suggestLocation(title?: string, contentHint?: string): Promise<LocationSuggest | null> {
  const root = state.root
  if (!root || state.metas.length < MIN_LIBRARY_NOTES) return null
  try {
    return await backend.recommendLocation(root, title, contentHint)
  } catch (e) {
    console.warn('recommend_location 失败', e)
    return null
  }
}

/** 建议卡会话态（App 的 LocationPickCard 呈现，同 TemplatePick 形态）：resolve(null) = 原落点继续 */
function pickLocation(params: { title?: string; contentHint?: string }, suggest: LocationSuggest): Promise<string | null> {
  return new Promise(resolve => {
    set({
      locationPick: {
        params: { root: state.root!, ...params },
        suggest,
        resolve: dir => {
          set({ locationPick: null })
          resolve(dir)
        },
      },
    })
  })
}

/** 活跃笔记正文摘录（新建流程的 content_hint 信号）：去 frontmatter 取前 300 字（后端 HINT_CAP 同口径） */
const contentExcerpt = (content: string) => content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim().slice(0, 300)

async function createUnder(dir: string, name: string, content?: string): Promise<string | null> {
  const s = state
  const safe = name.replace(/[\\/:*?"<>|]/g, '').trim()
  if (!s.root || !safe) return null
  const target = dir || s.settings.pages_folder
  let file = `${safe}.md`
  for (let n = 2; s.metas.some(m => m.path === joinPath(target, file)); n++) file = `${safe} ${n}.md`
  const path = joinPath(target, file)
  const title = file.replace(/\.md$/, '')
  const body = content === undefined ? `# ${title}\n\n` : renderTemplate(content, title, localToday(), localNowTime())
  await backend.saveNote(s.root, path, body, '')
  await sync()
  return path
}

/** 标签栏 + / 侧栏「新建」：日志流模式建今日日志，知识库模式建普通笔记
 *  （模板夹非空时先出模板选择，⑤b；取消 = 不建） */
export async function newNote(): Promise<void> {
  const s = state
  if (!s.root) return
  try {
    if (s.settings.mode === 'journal') {
      await openJournalDate(localToday())
      return
    }
    // W4Rec：库够大且 AI 有信号 → 先出建议卡；[存这里] 建到推荐目录（模板流程照走），取消 = 原落点。
    // 正文空（侧栏新建时编辑器常无内容）→ 回退活跃文档签文件名词干作 title 信号（W4Fix5）；
    // 工具签 / 网页签 / 无签不回退——无信号维持静默原落点
    const hint = contentExcerpt(state.content)
    const tab = activeTab(s)
    const title = hint || !tab || isToolPath(tab.path) || isWebPath(tab.path) ? undefined : stem(tab.path)
    const sug = await suggestLocation(title, hint)
    if (sug) {
      const dir = await pickLocation({ title, contentHint: hint }, sug)
      if (dir) {
        await createIn(dir, true)
        return
      }
    }
    const tpls = await listTemplates()
    const tpl = tpls.length ? await pickTemplate('create', s.settings.pages_folder, tpls) : null
    if (tpls.length && !tpl) return
    const meta = await backend.createNote(s.root, 'page')
    if (tpl) {
      const body = await readTemplateFile(tpl)
      if (body !== null) await overwriteNewNote(meta.path, renderTemplate(body, stem(meta.path), localToday(), localNowTime()))
    }
    await sync()
    await openPath(meta.path, true)
  } catch {
    toast('新建失败')
  }
}

/** 右槽日期组件 / Ctrl+Shift+J / 侧栏今日日志的同一落点（修订七 + ③）：该日日志已存在 = 直接打开；
 *  不存在 = 按该日新建（journal_date，含日志模板绑定）再打开。打开语义 = sync → openPath */
export async function openJournalDate(date: string): Promise<void> {
  const s = state
  if (!s.root) return
  try {
    const path = await ensureJournal(date)
    await openPath(path, true)
  } catch {
    toast('打开日志失败')
  }
}

/** 任务清单筛选切换（store 会话态，s23.1 跨模式保持） */
export function setTodosFilter(f: TodosFilter): void {
  set({ todosFilter: f })
}

/** 任务清单视图切换（store 会话态，T-130③ 跨模式保持） */
export function setTodosViewMode(v: TodosViewMode): void {
  set({ todosViewMode: v })
}

/** 目录树某一行上的「新建」：落到该行所在的目录；withTemplate（文件树入口，⑤b）且模板夹非空时
 *  先出模板选择，取消 = 不建；快捷键新建不走模板（2 秒直达） */
export async function createIn(dir: string, withTemplate = false): Promise<string | null> {
  if (!state.root) return null
  let content: string | undefined
  if (withTemplate) {
    const tpls = await listTemplates()
    const tpl = tpls.length ? await pickTemplate('create', dir, tpls) : null
    if (tpls.length && !tpl) return null
    content = (tpl ? await readTemplateFile(tpl) : null) ?? undefined
  }
  const path = await createUnder(dir, '未命名', content)
  if (path) await openPath(path, true)
  return path
}

/** 快速新建（Ctrl+N，六项打磨）：有激活笔记落同目录（根级笔记 → 库根 → createUnder 的 pages 兜底，
 * 与「无激活笔记」同一落点——复修①：裸 slice 会把「根笔记.md」算成「根笔记.m」假目录），没有落默认 pages */
export async function quickNewNote(): Promise<void> {
  const cur = activeTab(state)
  await createIn(cur ? dirname(cur.path) : '')
}

/** 定位当前文件（Ctrl+Shift+R）：文件树滚动 + 高亮当前文件（树自己监听事件；侧栏收起时无操作） */
export function revealActiveNote(): void {
  window.dispatchEvent(new CustomEvent('nova:reveal-path'))
}

/** 编辑器 [[ 补全 / 命令面板按标题新建：AI 推荐位置同卡（W4Rec）——有建议出卡确认，[存这里] 建到推荐目录；
 *  库太小 / 无信号 / 取消 = 原落点（活跃笔记同级目录）直建。路径返回后由调用方打开 */
export async function createByTitle(title: string): Promise<string | null> {
  const cur = activeTab(state)
  const fallback = cur ? dirname(cur.path) : ''
  const sug = await suggestLocation(title)
  if (sug) {
    const dir = await pickLocation({ title }, sug)
    if (dir) return createUnder(dir, title)
  }
  return createUnder(fallback, title)
}

/** 目录树右键「新建子文件夹」：建在 dir 下（重名后端追加序号）；目录树不走索引，sync 拉一次即见 */
export async function createDirIn(dir: string): Promise<void> {
  const root = state.root
  if (!root) return
  await backend.createDir(root, dir, '新建文件夹')
  await sync()
}

// ---------- AI 显式引用文档（打磨轮 3 N1：右键「加入 AI 对话引用」） ----------

/** 引用清单上限：文件夹引用会展开成库内全部笔记，封顶防提示词失控 */
export const CITATION_CAP = 30

/** 引用目标展开成 .md 路径清单：文件原样；文件夹按路径前缀取库内笔记（即 metas 全集） */
export function expandCitation(path: string, metas: NoteMeta[]): string[] {
  if (metas.some(m => m.path === path)) return [path]
  const prefix = path.endsWith('/') ? path : `${path}/`
  return metas.filter(m => m.path.startsWith(prefix)).map(m => m.path)
}

/** 加入引用：文件加一篇，文件夹展开成库内笔记；顺带打开 AI 面板让结果可见 */
export function addCitation(path: string): void {
  const docs = expandCitation(path, state.metas)
  if (docs.length === 0) {
    toast('这个文件夹里还没有笔记')
    return
  }
  const fresh = docs.filter(p => !state.pendingCitations.includes(p))
  const room = Math.max(0, CITATION_CAP - state.pendingCitations.length)
  const take = fresh.slice(0, room)
  if (take.length === 0) {
    toast(room === 0 ? `引用清单已满（${CITATION_CAP} 篇）` : '已在引用清单里')
    return
  }
  set({ pendingCitations: [...state.pendingCitations, ...take] })
  openAiDock() // 顺带打开 AI 坞，让结果可见
  const dropped = fresh.length - take.length
  if (dropped > 0) toast(`引用清单已满（${CITATION_CAP} 篇），未加入 ${dropped} 篇`)
}

/** 面板「引用文档」区移除一篇 */
export function removeCitation(path: string): void {
  if (!state.pendingCitations.includes(path)) return
  set({ pendingCitations: state.pendingCitations.filter(p => p !== path) })
}

export async function renamePath(path: string, next: string): Promise<void> {
  const s = state
  if (!s.root || path === next) return
  // S11①：改名前一律 flush，不再只看「活动标签是不是被改名的那篇」。后端改名时会改写正开着
  // 的别的笔记（反链改写），它们的未保存输入若不先落盘，随后要么进冲突、要么随重读丢失。
  // 分屏正显的文档同理（T-135③）：改名后 SplitPane 按 [root,path] 重载盘上内容，不先落盘
  // 就会把分屏里未保存的输入静默覆盖掉。落不了盘（冲突 / 序列化失败）就不改名。
  if (!(await flush())) throw new Error('有未保存的更改，改名已取消')
  if (!(await flushPane())) throw new Error('有未保存的更改，改名已取消')
  await backend.renamePath(s.root, path, next)
  await sync()
  // 打开着的标签跟着改路径，历史记录一并改写
  set({
    tabs: state.tabs.map(t => ({
      ...t,
      path: t.path === path ? next : t.path,
      history: t.history.map(p => (p === path ? next : p)),
    })),
  })
  // 右列标签与收藏里登记的路径一并跟上（活动中的那篇跟着换显示路径）
  if (state.splitPaths.includes(path))
    set({ splitPaths: state.splitPaths.map(p => (p === path ? next : p)), splitActive: state.splitActive === path ? next : state.splitActive })
  const favs = state.settings.favorites[s.root]
  if (favs?.includes(path)) void saveSettings({ favorites: { ...state.settings.favorites, [s.root]: favs.map(p => (p === path ? next : p)) } })
  const tab = activeTab(state)
  // 重新读盘刷新基线 hash：后端改名时可能顺手改写了正文
  if (tab?.path === next) await load(tab)
}

/** 删除后的共同收尾（trash / permanent 共用）：同步清单、关标签、清收藏死项 */
async function afterDelete(path: string): Promise<void> {
  await sync()
  await closePath(path)
  const root = state.root
  const favs = root ? state.settings.favorites[root] : undefined
  if (root && favs?.includes(path)) {
    void saveSettings({ favorites: { ...state.settings.favorites, [root]: favs.filter(p => p !== path) } })
  }
}

export async function trashPath(path: string): Promise<void> {
  const s = state
  if (!s.root) return
  // 先落盘再删：未保存的更改跟着进 .trash，可恢复；落不了盘就不删
  if (!(await flush())) return
  // 停掉自动保存，否则它会把刚删掉的文件又写回来
  window.clearTimeout(autosaveTimer)
  await backend.trashPath(s.root, path)
  markTask('trash') // T-77 埋点：删除到回收站（永久删除不计）
  await afterDelete(path)
}

/** 永久删除（删除方式=permanent，弹窗确认后走这里）：跳过 .trash 物理删除（六项打磨） */
export async function deletePermanent(path: string): Promise<void> {
  const s = state
  if (!s.root) return
  if (!(await flush())) return
  window.clearTimeout(autosaveTimer)
  try {
    await backend.deletePermanent(s.root, path)
  } catch (e) {
    toast(`删除失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  await afterDelete(path)
}

/**
 * 「移动到…」（打磨 4 A1）：复用改名事务（vault::rename 单事务过三表主人，跨目录即移动），
 * 反链同样跟着改写；重名自动追加「 2」「 3」（沿回收站恢复的 unique_path 惯例）。
 * 占用判定只需落点目录的一层清单（树游标 {root, dir}，铁律无全量端点）：
 * dest 恒为 `targetDir/<名称>`，同层文件/目录撞名即算占用。
 * 移回自己所在的目录 = no-op（复核打回①：先于占用判断短路，否则文件自己占住落点，
 * 会被重名循环误加「 2」改了名）。
 */
export async function movePath(path: string, targetDir: string): Promise<void> {
  const s = state
  if (!s.root) return
  const name = path.split('/').pop() ?? path
  if (targetDir === path || targetDir.startsWith(`${path}/`)) {
    toast('不能移动到它自己或它的子目录里')
    return
  }
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  if (targetDir === parent) return
  const taken = new Set((await backend.getTree(s.root, targetDir)).map(n => n.path))
  let dest = targetDir ? `${targetDir}/${name}` : name
  for (let n = 2; taken.has(dest); n++) {
    const m = /^(.*?)(\.[^.]*)?$/.exec(name)
    dest = `${targetDir}/${m?.[1] ?? name} ${n}${m?.[2] ?? ''}`
  }
  if (dest === path) return
  await renamePath(path, dest)
  toast(`已移动到 ${targetDir || '库根'}`)
}

/**
 * 恢复历史版本（S20 防丢稿）：恢复会用磁盘内容重建编辑器，未保存的输入没有任何快照就没了。
 * 与改名同一条红线——先 flush 当前编辑器把未保存输入落盘（恢复面板只对当前笔记开放），
 * 落不了盘（冲突 / 序列化失败）就不恢复。false = 恢复未执行。
 */
export async function restoreVersionSafe(root: string, path: string, id: number): Promise<boolean> {
  if (!(await flush())) return false
  await backend.restoreVersion(root, path, id)
  return true
}

/** 在系统资源管理器中显示（A1）：仅用户右键主动触发；路径越界由 revealTarget 拒绝 */
export async function revealPath(rel: string): Promise<void> {
  const root = state.root
  if (!root) return
  try {
    if (!(await backend.revealInExplorer(root, rel))) toast('桌面版才支持在资源管理器中显示')
  } catch {
    toast('无法打开资源管理器')
  }
}

/** 悬空链接一键重建：按目标文本新建同名笔记并打开它。
 *  落点与双链点击自动创建一致（T-120⑤：pages_folder 默认落点；带路径的按路径）——
 *  裸名直传会在库根落文件，与另一建缺失笔记面行为分裂（FuncTest AC3c 实证） */
export async function recreateNote(target: string): Promise<void> {
  const s = state
  if (!s.root) return
  try {
    const rel = target.includes('/') ? target : `${s.settings.pages_folder.replace(/\/+$/, '')}/${target}`
    const path = await backend.recreateNote(s.root, rel)
    await sync()
    await openPath(path, true)
  } catch (e) {
    toast(`重建失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

// ---------- 设置与界面状态 ----------

let settingsSeq = 0

/** 整对象保存：先更新内存，再以 Rust 返回的结果为准 */
export async function saveSettings(patch: Partial<AppSettings>): Promise<void> {
  const next = { ...state.settings, ...patch }
  const seq = ++settingsSeq
  set({ settings: next })
  applyEditorPrefs(next)
  try {
    const saved = await backend.setSettings(next)
    if (seq === settingsSeq) set({ settings: saved })
  } catch {
    toast('设置保存失败')
  }
}

// ---------- 更新分发（chrome 下载钮与设置「关于」共用同一份在途更新） ----------

/** 记录可用更新（null = 清除）；只由两处检查入口写入 */
export function setUpdateReady(u: { rid: number; version: string } | null): void {
  set({ updateReady: u })
}

/** 自动更新广播入 store（found 同步 updateReady 供 chrome 下载钮；同版不重复打扰提示由调用方判） */
export function applyUpdateAuto(e: UpdateAutoEvent): void {
  if (e.phase === 'found' && e.version && e.rid !== undefined) setUpdateReady({ rid: e.rid, version: e.version })
  if (e.phase === 'progress') set({ updateAuto: { phase: 'downloading', version: e.version ?? null, percent: e.percent ?? 0 } })
  else if (e.phase === 'downloading') set({ updateAuto: { phase: 'downloading', version: e.version ?? null, percent: 0 } })
  else if (e.phase === 'downloaded') set({ updateAuto: { phase: 'downloaded', version: e.version ?? null, percent: 100 } })
  else if (e.phase === 'failed') set({ updateAuto: { phase: 'failed', version: e.version ?? null, percent: 0 } })
}

/** 下载并安装在途更新：Electron 装完自启退出（NSIS 契约）；失败 toast 并保留可重试。返回是否成功 */
export async function installReadyUpdate(): Promise<boolean> {
  const u = state.updateReady
  if (!u || state.updateInstalling) return false
  set({ updateInstalling: true })
  try {
    await backend.downloadAndInstallUpdate(u.rid)
    set({ updateReady: null, updateInstalling: false })
    toast('安装完成，重启 Nova 后生效')
    return true
  } catch (e) {
    set({ updateInstalling: false })
    toast(`更新下载失败：${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

let docTimer = 0
/** 记住「这个库上次打开的文档」，防抖写回设置 */
export function rememberDoc(): void {
  window.clearTimeout(docTimer)
  docTimer = window.setTimeout(() => {
    const { root, settings } = state
    const tab = activeTab(state)
    if (root && tab && !isToolPath(tab.path) && settings.last_doc[root] !== tab.path) {
      void saveSettings({ last_doc: { ...settings.last_doc, [root]: tab.path } })
    }
  }, 300)
}

let layoutTimer = 0
/** 记住这个库的标签条布局（工作模式重构 PRD §2：布局只含笔记标签），防抖写回设置。
 *  last_doc 同步保留作恢复兜底 */
export function rememberLayout(): void {
  window.clearTimeout(layoutTimer)
  layoutTimer = window.setTimeout(() => {
    const { root, settings } = state
    if (!root) return
    const entry = buildTabLayout(state.tabs, state.activeId, state.splitPaths, state.splitActive)
    const prev = settings.tab_layout?.[root]
    if (prev && JSON.stringify(prev) === JSON.stringify(entry)) return
    void saveSettings({ tab_layout: { ...(settings.tab_layout ?? {}), [root]: entry } })
  }, 300)
}

/** 列1 面板切换（PRD §1/§7.4）：files/log/star 是组织轴面板（files ↔ log 两端：知识库态 ↔ 日志态），
 *  随设置落盘，重启还原；搜索改全局弹窗后不再是列1 面板（旧落盘 search 值由后端回落 files） */
export function setPane(pane: AppSettings['left_pane']): void {
  void saveSettings({ left_pane: pane })
}

/** 右槽两值写入（PRD §11.3）：comp=组件栏 / dock=AI 对话坞；写入即开区（五钮头部置值语义：置值且开） */
export function setRightSlot(slot: 'comp' | 'dock'): void {
  set({ rightSlot: slot, rightSlotOpen: true })
}

/** ⛶ 面板钮（PRD §11.7）：开/收整个右区（与 rightSlot 正交）；收=右槽连五钮头部整列隐藏 */
export function toggleRightSlot(): void {
  set(s => ({ rightSlotOpen: !s.rightSlotOpen }))
}

/** 列1 收起/展开（布局七件 4）：三图标行「向左收起」钮 + Ctrl+B 同通道；收=列1 连分隔条整列隐藏 */
export function toggleCol1(): void {
  set(s => ({ col1Collapsed: !s.col1Collapsed }))
}

/** 模式栏「知识库」钮（布局七件 4）：列1 收起态下任何模式点击先展开列1（进知识库模式必见列1） */
export function expandCol1(): void {
  set({ col1Collapsed: false })
}

/** 今日笔记（③ 修复双份根因）：不再硬编码库根 `${date}.md`、不再绕过 vault::create 的已存在短路——
 *  与右槽日期组件同一条 openJournalDate 链（create_note kind=journal，落 journal_folder 设置） */
export async function openTodayNote(): Promise<void> {
  await openJournalDate(localToday())
}

/** 「插入模板」（⑤c）：模板选择 → 变量替换（{{title}} = 当前笔记）→ 当前光标处插入 */
export async function insertTemplateAtCursor(): Promise<void> {
  const s = state
  if (!s.root) return
  const cur = activeTab(s)
  if (!cur || isToolPath(cur.path)) {
    toast('先打开一篇笔记再插入模板')
    return
  }
  const tpls = await listTemplates()
  if (!tpls.length) {
    toast(`模板文件夹（${s.settings.templates_folder || 'templates'}/）还是空的`)
    return
  }
  const tpl = await pickTemplate('insert', '', tpls)
  if (!tpl) return
  try {
    const body = await readTemplateFile(tpl)
    if (body !== null) editor?.insertMarkdown?.(renderTemplate(body, stem(cur.path), localToday(), localNowTime()))
  } catch (e) {
    toast(`插入失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

// ---------- 库根日期日志的一次性迁移提示（T-120④，会话级不持久化） ----------

let journalMigrateIgnored = false

/** 库根的 `YYYY-MM-DD.md` 清单（历史版本把日志落在库根）；无 → null（不提示） */
function rootJournalFiles(metas: NoteMeta[]): string[] | null {
  const folder = state.settings.journal_folder
  if (journalMigrateIgnored || !folder) return null
  const files = metas.filter(m => !m.path.includes('/') && /^\d{4}-\d{2}-\d{2}\.md$/.test(m.path)).map(m => m.path)
  return files.length ? files : null
}

/** sync 后刷新迁移提示；已忽略后不再出现 */
function refreshJournalMigrate(metas: NoteMeta[]): void {
  if (state.journalMigrate === null) {
    const files = rootJournalFiles(metas)
    if (files) set({ journalMigrate: files })
  }
}

/** [移入]：逐个 movePath 进日志文件夹（重名守卫在 movePath）；出错即停并保留剩余清单 */
export async function migrateRootJournals(): Promise<void> {
  const paths = state.journalMigrate
  if (!paths?.length) return
  const folder = state.settings.journal_folder
  for (const [i, p] of paths.entries()) {
    try {
      await movePath(p, folder)
    } catch (e) {
      toast(`移入失败：${e instanceof Error ? e.message : String(e)}`)
      set({ journalMigrate: paths.slice(i) })
      return
    }
  }
  set({ journalMigrate: null })
}

/** [忽略]：本会话不再提示（不持久化，重启应用下次开库还会问一次） */
export function dismissJournalMigrate(): void {
  journalMigrateIgnored = true
  set({ journalMigrate: null })
}

export function setMode(mode: Mode): void {
  void saveSettings({ mode })
}

/** 拖动中只改内存，松手（commit）才写盘 */
export function setWidth(which: WidthKey, width: number, commit = false): void {
  const patch = which === 'sidebar_width' ? { sidebar_width: width } : which === 'ai_width' ? { ai_width: width } : { panel_width: width }
  set(s => ({ settings: { ...s.settings, ...patch } }))
  if (commit) void saveSettings(patch)
}

export function toggle(key: 'focus' | 'paletteOpen' | 'settingsOpen' | 'vaultMenuOpen'): void {
  // 退出专注时顺带收掉专注浮层（浮层只在专注下有意义）
  if (key === 'focus') {
    set(s => (s.focus ? { focus: false, focusAiOpen: false } : { focus: true }))
    return
  }
  set(s => ({ [key]: !s[key] } as Partial<State>))
}

/** 坞交接（PRD §7.2 单向）：AI 标签点笔记引用 → 笔记进 doc 标签 + 文件树定位 + 会话收进右坞
 *  （默认 280 宽）。回 AI 标签走模式栏图标（坞没有反向切换钮）。流式中的会话不中断 */
export function handoffToKnowledge(target: string, heading: string | null): void {
  set({ rightSlot: 'dock', rightSlotOpen: true })
  void saveSettings({ ai_width: 280 })
  void openPath(target, false).then(() => {
    if (heading) window.dispatchEvent(new CustomEvent('nova:goto-heading', { detail: heading.split(' > ').at(-1) }))
    // 文件树定位（PRD s23.3）：树监听 nova:reveal-path，展开祖先 + 滚动高亮
    revealActiveNote()
  })
}


/** 会话级模型档案 / 思考深度覆盖（条 15 快速切换器）：只写会话流状态，不落设置 */
export function setAiOverride(key: number, patch: { modelOverride?: string | null; thinkingOverride?: ThinkingKey; runtimeOverride?: string | null }): void {
  if (!state.aiSessions[key]) return
  aiUpdate(key, s => ({ ...s, ...patch }))
}

/** Bot 切换器（T-52）：给「当前活跃会话句柄」挂 Bot（null = 普通对话）。
 *  挂在句柄上让坞与 AI 会话模式同源；调用方先完成会话切换再挂（openConversation 可能
 *  复用旧句柄或新建句柄，挂错键就把 Bot 丢了） */
export function setActiveBot(name: string | null): void {
  const key = state.aiActiveId
  if (key !== null && state.aiSessions[key]) aiUpdate(key, s => ({ ...s, bot: name }))
}

// ---------- 编辑器偏好（条 12）：设置是事实来源，CSS 变量是应用面 ----------

/** 把编辑器偏好写到根节点（字号 px / 行高倍数 / 字体族；空字体族回落内置栈）。boot 与保存后都调用 */
export function applyEditorPrefs(settings: Pick<AppSettings, 'editor_font_size' | 'editor_line_height' | 'editor_font_family'>): void {
  try {
    const el = document.documentElement
    el.style.setProperty('--nova-size-editor-body', `${settings.editor_font_size}px`)
    el.style.setProperty('--nova-editor-line-height', String(settings.editor_line_height))
    el.style.setProperty('--nova-font-editor', settings.editor_font_family.trim() ? settings.editor_font_family : 'var(--nova-font-ui)')
  } catch {
    // 无 DOM（单测）或写不进去：仅失去实时应用，设置本身不受影响
  }
}

// ---------- AI 坞与会话（双表面同源：坞 = 知识库右栏快捷表面，AI 会话模式 = 整屏表面） ----------
// 坞与 AI 会话模式共享同一活跃会话（store 单一活跃会话）：坞内呈现即当前会话，
// 流式中切换模式 / 坞交接不停轮（PRD §0.3/§0.4）。AI 会话模式内无右坞，Ctrl+J = 聚焦 composer。

/** 确保有可呈现的活跃会话（坞 / AI 会话模式 / 程序化外发的前置）：没有就后台开一个新会话 */
export function ensureActiveConversation(): void {
  if (state.aiActiveId === null) openConversation(state.root, null)
}

/** 打开 AI 坞（命令面板 / 右键「加入引用」）：开坞即收文档面板并确保右区开着；AI 会话模式内无坞（聚焦 composer） */
export function openAiDock(): void {
  if (activeTool() === 'ai') {
    focusComposer()
    return
  }
  ensureActiveConversation()
  set({ rightSlot: 'dock', rightSlotOpen: true })
}

/** 右槽两态切换（Ctrl+J 专用）：右区开着时组件栏 ↔ AI 坞；收着时先开区并切到坞。
 *  AI 标签内无坞：Ctrl+J 改为聚焦当前会话 composer；其余工具标签无槽语义 */
export function toggleAiDock(): void {
  if (activeTool() === 'ai') {
    focusComposer()
    return
  }
  if (activeTool() !== null) return
  if (!state.rightSlotOpen) {
    ensureActiveConversation()
    set({ rightSlot: 'dock', rightSlotOpen: true })
    return
  }
  if (state.rightSlot !== 'dock') ensureActiveConversation()
  set(s => ({ rightSlot: s.rightSlot === 'dock' ? 'comp' : 'dock' }))
}

/** AI 会话模式内 Ctrl+J：聚焦当前会话的 composer（会话区经 nova:focus-composer 事件响应） */
export function focusComposer(): void {
  window.dispatchEvent(new CustomEvent('nova:focus-composer'))
}

/** 专注浮层开合（六项打磨）：只在专注模式下有意义；Ctrl+J / Esc 收放，专注模式不退出。
 *  打开前确保有可呈现的活跃会话（坞与浮层同源呈现当前会话） */
export function toggleFocusAi(): void {
  if (!state.focus) return
  if (!state.focusAiOpen) ensureActiveConversation()
  set(s => ({ focusAiOpen: !s.focusAiOpen }))
}

// ---------- 会话句柄与会话流状态（PRD §0.3 多会话并行沿用） ----------
// 会话 = AI 会话模式的左栏条目 + 活跃会话（坞同源显示）。会话流状态按会话隔离（键 = 会话句柄 id）：
// 各会话独立 run、互不阻塞；同一会话同时只有一个运行回合（拦截在 AIPanel 的 session.streaming 守卫）。
// 落库语义与时机不变（轮末 ai_chat_save）。

/** 读一个会话的会话流状态；键还不存在（坞暂无活跃会话）时给空会话（只读兜底） */
export function aiSessionOf(key: number): AiSession {
  return state.aiSessions[key] ?? EMPTY_SESSION
}

/** 更新一个会话的会话流状态（AIPanel 的事件回调都汇到这里）。
 *  T-171：回合收尾（streaming 翻 false）时若用户正看着这个会话（活跃句柄），顺带标已读——
 *  看完的回合不再亮绿点；切走后才完成的回合保持未读，交会话列表绿点提示 */
export function aiUpdate(key: number, fn: (s: AiSession) => AiSession): void {
  const prev = state.aiSessions[key] ?? EMPTY_SESSION
  const next = fn(prev)
  set(s => ({ aiSessions: { ...s.aiSessions, [key]: fn(s.aiSessions[key] ?? EMPTY_SESSION) } }))
  if (prev.streaming && !next.streaming && state.aiActiveId === key && next.conversationId !== null && state.root) {
    markConversationRead(state.root, next.conversationId)
  }
}

/** 会话已读标记（T-171）：settings.ai_read_at[`${root}|${会话id}`] = 最近打开时刻（epoch 秒）。
 *  打开会话（点列表 / 坞历史 / fork 呈现）与「正看着的会话回合收尾」都走这里；随设置落盘，重启还在 */
export function markConversationRead(root: string, convId: number): void {
  const map = state.settings.ai_read_at ?? {}
  const at = Math.floor(Date.now() / 1000)
  const k = `${root}|${convId}`
  if ((map[k] ?? 0) >= at) return
  void saveSettings({ ai_read_at: { ...map, [k]: at } })
}

/** 读一个会话的已读时刻（epoch 秒；无记录 = 0） */
export function aiReadAtOf(root: string, convId: number): number {
  return state.settings.ai_read_at?.[`${root}|${convId}`] ?? 0
}

/** 会话列表的一行（T-171 两模式通用）：已落库会话（id 在册）+ 尚未落库的活动会话（首轮在跑 / 已有消息，
 *  轮末 ai_chat_save 才建会话——期间列表也必须有行，「＋新对话」立即可见）。status 供行内状态图标 */
export interface AiConvRow {
  /** 会话 id；null = 还没落库的活动会话（点击走 handleKey） */
  id: number | null
  /** 会话句柄 id；null = 纯落库会话（无在跑句柄） */
  key: number | null
  title: string
  /** 排序键：落库行 = updated_at；未落库行 = 当前时刻（恒排最前） */
  updatedAt: number
  /** running = 有句柄正在流式；unread = 完成后没打开过（绿点）；null = 无状态 */
  status: 'running' | 'unread' | 'error' | null
  /** 会话运行时（已按 T-114 解析为具体 id：覆盖 > 设置默认 > pi-sdk）：行首智能体图标按此渲染 */
  runtime: string
}

/** 两模式通用的会话列表数据（AI 标签左栏与坞历史下拉同源）：落库镜像 + 未落库活动会话合并，
 *  近更新在前；运行中 / 完成未读状态按会话句柄与 ai_read_at 判定 */
export function aiConvRows(root: string | null): AiConvRow[] {
  if (!root) return []
  const rows: AiConvRow[] = state.aiConvs.map(c => {
    let running = false
    let active = false
    let err = false
    for (const [k, h] of Object.entries(state.aiSessions)) {
      if (h.conversationId !== c.id) continue
      running ||= h.streaming
      active ||= Number(k) === state.aiActiveId
      err ||= h.error !== null && !h.streaming
    }
    return {
      id: c.id,
      key: null,
      title: c.title,
      updatedAt: c.updated_at,
      status: running ? 'running' : err ? 'error' : !active && c.updated_at > aiReadAtOf(root, c.id) ? 'unread' : null,
      runtime: resolveRuntime(c.runtime, state.settings),
    }
  })
  for (const [k, h] of Object.entries(state.aiSessions)) {
    if (h.conversationId !== null) continue
    const title = h.messages.find(m => m.role === 'user')?.content ?? ''
    // UiuxT171 P2：激活中的空句柄例外进列表（＋新对话后立现「新对话」行，不等首字符）
    if (!title && !h.streaming && Number(k) !== state.aiActiveId) continue
    rows.push({ id: null, key: Number(k), title: title.slice(0, 30) || '新对话', updatedAt: Math.floor(Date.now() / 1000), status: h.streaming ? 'running' : h.error ? 'error' : null, runtime: resolveRuntime(h.runtimeOverride, state.settings) })
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 呈现一个已在场的会话句柄（列表点开未落库的活动会话；不改会话流状态） */
export function presentAiSession(key: number): void {
  if (state.aiSessions[key]) set({ aiActiveId: key })
}

/** 会话滚动位（s23.1 断言补齐：PRD §4「会话滚动位跨模式保持」）：会话句柄 → transcript scrollTop。
 *  放 store 模块级映射而非响应式 State：滚动事件高频，进 State 会拖累整面板逐帧重渲染；会话态随窗口生命周期 */
const aiScrollPos = new Map<number, number>()

/** transcript 滚动时记下位置（AIPanel onScroll） */
export function aiScrollSave(key: number, top: number): void {
  aiScrollPos.set(key, top)
}

/** 重挂载（模式整屏切换）时读回位置；无记录给 null（走既有滚到底） */
export function aiScrollOf(key: number): number | null {
  return aiScrollPos.get(key) ?? null
}

/** 摘除一个会话句柄的运行态：取消在途回合（已收到的照常落库，AI-09）、删会话流状态、
 *  活跃指针顺移到剩余句柄。会话数据本身在库里不动 */
function dropSession(id: number): void {
  void backend.aiCancelChat(id).catch(() => {})
  const nextSessions = { ...state.aiSessions }
  delete nextSessions[id]
  const successor = Object.keys(nextSessions).map(Number).find(n => n !== id) ?? null
  set({ aiSessions: nextSessions, aiActiveId: state.aiActiveId === id ? successor : state.aiActiveId })
}

/** 打开会话（新建 convId=null 或从列表点开）。已有同会话的句柄就呈现它，不造同会话双句柄 */
export function openConversation(root: string | null, convId: number | null): void {
  if (!root) return
  if (convId !== null) {
    markConversationRead(root, convId) // T-171：点开 = 已读，列表绿点熄灭
    const hit = Object.entries(state.aiSessions).find(([, s]) => s.conversationId === convId)
    if (hit) {
      const id = Number(hit[0])
      // T-145：句柄曾装载失败（transcript 空 + 报错在身）重开即重试装载——列表点击恒有响应，错误可操作
      if (hit[1].error !== null && hit[1].messages.length === 0 && !hit[1].streaming) {
        aiUpdate(id, s => ({ ...s, error: null }))
        loadConversationMessages(id, root, convId)
      }
      set({ aiActiveId: id })
      void loadSessionResearch(id, root, convId) // T-182：会话视图清单随切换换血
      return
    }
  } else {
    // T-145：新对话不堆叠空句柄——干净空句柄（未发言/未运行/无报错/无研究卡）直接呈现，不再另造
    const blank = Object.entries(state.aiSessions).find(
      ([, s]) => s.conversationId === null && s.messages.length === 0 && !s.streaming && s.error === null && s.research.length === 0,
    )
    if (blank) {
      const id = Number(blank[0])
      set({ aiActiveId: id })
      void loadSessionResearch(id, root, null) // T-182：句柄视图清单刷新（任务可能在其他表面被清理/新增）
      return
    }
  }
  const id = ++idSeq
  set(s => ({
    aiSessions: { ...s.aiSessions, [id]: { ...EMPTY_SESSION, conversationId: convId } },
    aiActiveId: id,
  }))
  if (convId !== null) {
    loadConversationMessages(id, root, convId)
    // T-114：会话级运行时随会话恢复（清单镜像里带 runtime；读不到不拦会话打开）
    void backend
      .aiConversations(root)
      .then(convs => {
        const rt = convs.find(c => c.id === convId)?.runtime ?? null
        aiUpdate(id, s => (s.runtimeOverride === rt ? s : { ...s, runtimeOverride: rt }))
      })
      .catch(() => {})
  } else void refreshAiConversations(root)
  void loadSessionResearch(id, root, convId) // T-182：新句柄的研究清单（未落库=句柄归属）
}

/** 会话视图研究清单装载（T-182）：只取归属当前会话/句柄的任务写进会话记录；失败不拦会话打开 */
export function loadSessionResearch(id: number, root: string, convId: number | null): void {
  void backend
    .researchListFor(root, convId, id)
    .then(tasks => aiUpdate(id, s => ({ ...s, research: tasks })))
    .catch(() => {})
}

/** 会话清单镜像刷新（打开会话 / 落库建会话 / fork / 改名 / 删除后调用；列表与坞历史下拉随之更新） */
export async function refreshAiConversations(root: string | null): Promise<void> {
  if (!root) {
    set({ aiConvs: [], aiConvsError: null })
    return
  }
  // T-145：装载失败不再吞成空列表（列表恒空没说法）——原因进镜像，空态给出重试；成功装载即清
  try {
    const convs = await backend.aiConversations(root)
    if (state.root === root) set({ aiConvs: convs as AiConversationInfo[], aiConvsError: null })
  } catch (e) {
    if (state.root === root) set({ aiConvsError: e instanceof Error ? e.message : String(e) })
  }
}

/** 删除会话（坞历史下拉 / AI 会话模式列表）：库里的会话与消息删除，其句柄与运行态随之摘除，无半态 */
export async function deleteAiConversation(root: string, convId: number): Promise<void> {
  await backend.aiDeleteConversation(root, convId).catch(() => {})
  for (const [id, s] of Object.entries(state.aiSessions)) {
    if (s.conversationId === convId) dropSession(Number(id))
  }
  await refreshAiConversations(root)
}

// ---------- 统一标签条（2026-12-04 打磨五波，`24` §7.2 两列简化版；四宫格已裁） ----------
// 所有标签只活在顶部标题栏一条里：主列标签 = tabs（Tab 对象），右列标签 = splitPaths（有序路径），
// 位置由所在数组表达。口径：左列（主区）与右列不同时显示同一篇文档——主区走 store 的保存通道，
// 右列有自己的保存门（lib/splitPane createSplitSaver），写盘路径不相交；主区要显示右列那篇时
// 先收右列那个标签，杜绝同文件双视图写竞争。单列是默认；右列由用户拖出来，关空即收（标题栏整条随收）。

/** 右列编辑器的句柄（与主编辑器独立，flush 各自上报；只有活动中的那篇挂编辑器）；false = 有更改没能落盘 */
let paneEditor: { flush(): Promise<boolean>; appendBlock?(md: string): boolean } | null = null
export function setPaneEditor(handle: { flush(): Promise<boolean>; appendBlock?(md: string): boolean } | null): void {
  paneEditor = handle
}

/** 右列未保存标记（SplitPane 编辑器上报；标题栏在右列活动标签上画脏点） */
export function setPaneDirty(dirty: boolean): void {
  if (state.paneDirty !== dirty) set({ paneDirty: dirty })
}

export async function flushPane(): Promise<boolean> {
  try {
    return (await paneEditor?.flush()) ?? true
  } catch {
    return true // 编辑器尚未就绪：没有可落盘的新内容
  }
}

/**
 * T-88 跨文档块拖动：把块 Markdown 落到目标文档末尾（确认浮层通过后调用）。
 * 目标在主列/右列挂着编辑器 → 走编辑器事务（可撤销，随后照常自动保存）；
 * 其余（没打开的文档）→ 读盘追加 + 带哈希保存（S3 冲突口径同 insertFileLink）。
 * false = 没写成（编辑器未就绪 / 盘上冲突 / 读取失败），调用方提示，块不丢内容（还在确认浮层那一步的意图里）。
 */
export async function appendBlockToDoc(target: string, blockMd: string): Promise<boolean> {
  const s = state
  if (!s.root) return false
  if (activeTab(s)?.path === target && editor?.appendBlock) {
    if (!editor.appendBlock(blockMd)) {
      toast('目标文档还在装载，请重新拖放一次')
      return false
    }
    return true
  }
  if (s.splitActive === target && paneEditor?.appendBlock) {
    if (!paneEditor.appendBlock(blockMd)) {
      toast('目标文档还在装载，请重新拖放一次')
      return false
    }
    return true
  }
  try {
    const r = await backend.readNote(s.root, target)
    const saved = await backend.saveNote(s.root, target, appendBlockMd(r.content, blockMd), r.hash)
    if (saved.conflict) {
      toast('目标笔记刚被外部修改过，块没有写入；请重新拖放')
      return false
    }
    return true
  } catch (e) {
    toast(`插入失败：${e instanceof Error ? e.message : String(e)}。可重试一次`)
    return false
  }
}

/**
 * 右列打开一篇（文件树拖入右列 / 双链并排跳转 / 主区标签拖入）：没有就追加为右列标签并
 * 显示它（替换右列当前显示的那篇——原文档留在右列标签条里，不丢）；已在右列只提升显示。
 * 落不了盘（右列当前篇冲突）就不换。
 */
export function openSplit(path: string): void {
  const s = state
  if (!s.root) return
  if (previewKind(path, s.settings.visible_types)) {
    toast('预览文件不支持分屏，在主区打开即可')
    return
  }
  const reason = splitGuard(activeTab(s)?.path ?? null, null, path)
  if (reason) {
    toast(reason)
    return
  }
  if (s.splitPaths.includes(path)) {
    activateRightTab(path)
    return
  }
  void (async () => {
    // 右列空着时没有挂编辑器、无可落盘的东西：直接开（同步落地，拖拽即开）
    if (state.splitPaths.length > 0 && !(await flushPane())) {
      toast('分屏当前这篇有未保存的更改，先处理冲突')
      return
    }
    set({ splitPaths: [...state.splitPaths, path], splitActive: path, splitFocusSeq: state.splitFocusSeq + 1 })
  })()
}

/** 提升右列某篇为显示文档（右列标签条点击）：先落盘正在显示的那篇，落不了就不换 */
export function activateRightTab(path: string): void {
  if (state.splitActive === path) return
  if (path === activeTab(state)?.path) {
    toast('这一篇已在主编辑区打开')
    return
  }
  void (async () => {
    if (!(await flushPane())) {
      toast('分屏当前这篇有未保存的更改，先处理冲突')
      return
    }
    if (state.splitPaths.includes(path)) set({ splitActive: path, splitFocusSeq: state.splitFocusSeq + 1 })
  })()
}

/** 关右列一个标签（右列标签条关闭钮 / 主区要显示这篇）：显示中的这篇先落盘，落不了就留下 */
export async function closeRightTab(path: string): Promise<boolean> {
  if (!state.splitPaths.includes(path)) return true
  if (state.splitActive === path && !(await flushPane())) return false
  set({ splitPaths: state.splitPaths.filter(p => p !== path), splitActive: nextActiveAfterRemove(state.splitPaths, path) })
  return true
}

/**
 * 统一标签条拖拽排序：同列内把 path 挪到 target 前/后。只换顺序，不换两列显示、不落盘。
 * column 由落点所在的标签组显式给出（同一篇文档可能两列各有一枚标签，路径本身判断不了）；
 * 跨列换列不走这里（标题栏落点分流到 moveTabToRight / detachToMain）；无效落点不动。
 */
export function reorderTab(path: string, target: string, after: boolean, column: 'left' | 'right'): void {
  const s = state
  if (column === 'left') {
    if (!s.tabs.some(t => t.path === path)) return
    const order = reordered(
      s.tabs.map(t => t.path),
      path,
      target,
      after,
    )
    if (!order) return
    const byPath = new Map(s.tabs.map(t => [t.path, t] as const))
    set({ tabs: order.map(p => byPath.get(p)!) })
    return
  }
  const order = reordered(s.splitPaths, path, target, after)
  if (order) set({ splitPaths: order })
}

/** 收起右列（Esc / 切库 / 关窗）：显示中的这篇先落盘，落不了就整列留下处理 */
export async function closeSplit(): Promise<boolean> {
  if (state.splitPaths.length === 0) return true
  if (!(await flushPane())) return false
  set({ splitPaths: [], splitActive: null })
  return true
}

/**
 * 主区标签拖入右列（跨列拖拽 = 标签搬家）：那篇进右列并显示（替换当前显示的那篇），
 * 主区的标签关掉——右列若已有这篇就只提升显示、关主区冗余标签。
 * 顺序即不变量（P2 复审）：先落盘主区、先落盘右列、再关主区标签（主区从此不再显示这篇），
 * 全部落不了盘就原样中止——任何一步失败都发生在改状态之前，一篇文档同一时刻只在一个窗格显示。
 */
export function moveTabToRight(path: string): void {
  const s = state
  if (!s.root) return
  const tab = s.tabs.find(t => t.path === path)
  if (!tab) return // 不是主区标签（比如右列标签拖回右列）：无动作
  if (s.splitPaths.includes(path)) {
    activateRightTab(path)
    void closeTab(tab.id)
    return
  }
  void (async () => {
    if (!(await flush())) return // 主区这篇落不了盘：留在主区，哪也不去
    // 右列空着时没有挂编辑器、无可落盘的东西：直接开（同步落地，拖拽即搬家）
    if (state.splitPaths.length > 0 && !(await flushPane())) {
      toast('分屏当前这篇有未保存的更改，先处理冲突')
      return
    }
    const t = state.tabs.find(t => t.path === path)
    if (t) await closeTab(t.id)
    if (state.tabs.some(t => t.path === path)) return // 主区没关成（关前又有输入没落盘）：不搬家
    set({ splitPaths: [...state.splitPaths, path], splitActive: path, splitFocusSeq: state.splitFocusSeq + 1 })
  })()
}

/**
 * 右列标签拖回主列（跨列拖拽 = 标签搬家）：主列新开/聚焦这个标签
 * （不顶掉主列正在显示的那篇——其他标签原地不动），load/closeRightTab 的 flush 守卫收掉右列那份，
 * 右列关空即回到单列。
 */
export async function detachToMain(path: string): Promise<void> {
  await openPath(path, true)
  if (state.splitPaths.includes(path)) await closeRightTab(path)
}

/** 双链目标的解析名（⑥）：剥 |别名 与 #锚点（Obsidian 语义 [[目标#节|别名]]），trim 后返回 */
function wikiTargetName(raw: string): string {
  return raw.split('|')[0].split('#')[0].trim()
}

/**
 * 解析口径与 Rust resolve_target 一致（ADR-058：md 链接目标多为路径形）：
 * 完整相对路径 → 文件名（=标题）→ 兜底 stem
 */
function findNoteByTarget(t: string): NoteMeta | undefined {
  return state.metas.find(m => m.path === t || m.path === `${t}.md`) ?? state.metas.find(m => m.title === t) ?? state.metas.find(m => stem(m.path) === t)
}

/**
 * 未解析双链的自动创建（⑥）：含 / 按库内相对路径建（父目录逐级补齐，已有目录不重复建）；
 * 纯名沿新建笔记默认落点 pages_folder；正文 `# {名称}`，走 saveNote 的 create-only 索引链路。
 */
async function createForLink(target: string): Promise<string | null> {
  const s = state
  if (!s.root) return null
  if (!target.includes('/')) return createUnder('', target)
  const segs = target.split('/').filter(Boolean)
  const name = (segs.pop() ?? '').replace(/\.md$/i, '').trim() || '未命名'
  let dir = ''
  for (const seg of segs) {
    const kids = await backend.getTree(s.root, dir).catch(() => [])
    if (!kids.some(k => k.kind === 'dir' && k.name === seg)) await backend.createDir(s.root, dir, seg)
    dir = dir ? `${dir}/${seg}` : seg
  }
  const path = dir ? `${dir}/${name}.md` : `${name}.md`
  await backend.saveNote(s.root, path, `# ${name}\n\n`, '')
  await sync()
  return path
}

/**
 * 双链跳转 = 在右列打开目标（A2 语义保留）：当前文档不动，源与目标并排。
 * 目标未解析 = 自动创建再并排打开（⑥）；已在右列只提升显示；已在显示中则仅请求焦点
 * （双链点击 = 用户要去那篇）；目标就是主区这篇时原地不动。
 */
export function openBesideByTitle(raw: string): void {
  const t = wikiTargetName(raw)
  if (!t) return
  const meta = findNoteByTarget(t)
  if (!meta) {
    void createForLink(t)
      .then(path => path && openSplit(path))
      .catch(() => toast(`创建「${t}」失败`))
    return
  }
  if (meta.path === activeTab(state)?.path) return // 目标就是主区这篇：源与目标已经并排
  if (state.splitActive === meta.path) {
    set({ splitFocusSeq: state.splitFocusSeq + 1 })
    return
  }
  openSplit(meta.path)
}

/** 按标题打开主区导航（反链、命令面板等）：目标未解析 = 自动创建并打开（⑥） */
export function openByTitle(raw: string): void {
  const t = wikiTargetName(raw)
  if (!t) return
  const meta = findNoteByTarget(t)
  if (meta) {
    void openPath(meta.path, false)
    return
  }
  void createForLink(t)
    .then(path => (path ? openPath(path, false) : toast(`没有找到「${t}」`)))
    .catch(() => toast(`创建「${t}」失败`))
}

// ---------- 重要版本标记（打磨轮 C8④） ----------
// 最小侵入（ADR-029 版本语义不动）：星标只进 settings.json，不碰 SQLite versions 表；
// 版本按上限清理后残留的 id 查不到对应版本，无害。

export function versionStarKey(root: string, path: string): string {
  return `${root}|${path}`
}

export function toggleVersionStar(map: Record<string, number[]>, key: string, id: number): Record<string, number[]> {
  const cur = new Set(map[key] ?? [])
  if (!cur.delete(id)) cur.add(id)
  const next = { ...map }
  if (cur.size) next[key] = [...cur].sort((a, b) => a - b)
  else delete next[key]
  return next
}

// ---------- 插件系统 v0（ADR-052） ----------

/** 启动/刷新插件清单；官方插件由 Rust 侧随包补装 */
export async function loadPlugins(): Promise<void> {
  let plugins: PluginInfo[]
  try {
    plugins = await backend.pluginList()
  } catch {
    return
  }
  set(cur => ({
    plugins,
    // 面板或清单里已消失的插件：收掉面板与登记过的命令（官方服务型面板不在沙箱清单里，启用中即保留）
    pluginPanel: cur.pluginPanel && (plugins.some(p => p.id === cur.pluginPanel && p.enabled) || officialPanelOpen(cur.settings, cur.pluginPanel)) ? cur.pluginPanel : null,
    pluginCommands: cur.pluginCommands.filter(c => plugins.some(p => p.id === c.pluginId && p.enabled)),
  }))
}

/** 启用/停用。启用即会话建立（PluginPanel 挂 iframe），停用即销毁 */
export async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  try {
    await backend.pluginSetEnabled(id, enabled)
  } catch (e) {
    toast(`操作失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  await loadPlugins()
}

/** 卸载并清除数据（官方插件 Rust 侧会拒绝） */
export async function uninstallPlugin(id: string): Promise<void> {
  try {
    await backend.pluginUninstall(id)
  } catch (e) {
    toast(`卸载失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  await loadPlugins()
  toast('插件已卸载，数据已清除')
}

export function openPluginPanel(id: string): void {
  set({ pluginPanel: id })
}

export function closePluginPanel(): void {
  set({ pluginPanel: null })
}

export function registerPluginCommand(pluginId: string, pluginName: string, command: RegisteredCommand): void {
  set(cur =>
    cur.pluginCommands.some(c => c.pluginId === pluginId && c.command.id === command.id)
      ? cur
      : { pluginCommands: [...cur.pluginCommands, { pluginId, pluginName, command }] },
  )
}

export function clearPluginCommands(pluginId: string): void {
  set(cur => ({ pluginCommands: cur.pluginCommands.filter(c => c.pluginId !== pluginId) }))
}

/** 插件读当前文档（note.read）：先落盘，再交出当前正文 */
export async function pluginReadNote(): Promise<{ path: string; title: string; content: string }> {
  const s = state
  const tab = activeTab(s)
  if (!s.root || !tab) throw new Error('当前没有打开的文档')
  if (!(await flush())) throw new Error('当前文档有未保存的更改')
  const cur = state
  const curTab = activeTab(cur)
  if (!curTab || curTab.path !== tab.path) throw new Error('当前文档已切换')
  return { path: curTab.path, title: titleOf(curTab.path), content: cur.content }
}

/** 插件写当前文档（note.write）：走既有保存协议（flush → saveNote 带 hash 冲突检测） */
export async function pluginWriteNote(content: string): Promise<boolean> {
  const s = state
  const tab = activeTab(s)
  if (!s.root || !tab) throw new Error('当前没有打开的文档')
  if (!(await flush())) throw new Error('有未保存的更改，写入被拒绝')
  const cur = state
  const curTab = activeTab(cur)
  if (!curTab || curTab.path !== tab.path) throw new Error('当前文档已切换')
  const r = await backend.saveNote(s.root, tab.path, content, cur.hash)
  if (r.conflict) throw new Error('文件已被外部修改，写入被拒绝；请先处理冲突')
  set({ content, savedContent: content, hash: r.hash, infoTick: state.infoTick + 1 })
  await reload() // 从盘重载：编辑器以文件为准
  return true
}

// ---------- AI ----------

let aiConfigured: boolean | null = null

/** AI 是否已配置好（本地模型 + 自带 Key，不依赖订阅）。第一次问到时才向后端取，之后沿用 */
export async function aiReady(): Promise<boolean> {
  if (aiConfigured === null) aiConfigured = (await backend.aiStatus().catch(() => null))?.configured ?? false
  return aiConfigured
}

/** 让后端补语义索引：正文变过的笔记重切片，缺向量的切片送去向量化。没配置好时什么都不做。
 * S18：非本机向量端点的整库建索引必须用户确认过（AI 面板首次弹确认、选择持久化）——
 * 没同意或拒绝过就静默跳过，同步后的自动补索引不再把整库正文发去云端 */
export async function reindexAi(): Promise<void> {
  const root = state.root
  if (!root || !(await aiReady())) return
  const st = await backend.aiStatus().catch(() => null)
  if (!st || !remoteIndexAllowed(st)) return
  await backend.aiIndex(root).catch(() => {})
}

/** 模型设置改过之后调用：下次重新向后端问「配置好没有」 */
export function aiConfigChanged(): void {
  aiConfigured = null
}

// ---------- 内置向量模型（ADR-048：按需下载，永不自动） ----------

/** 本次会话里拒绝过下载就不再问；「一次性确认」以会话为界 */
let embedDeclined = false
/** 弹确认框期间后来的调用并到同一个 Promise 上 */
let embedPending: Promise<boolean> | null = null
let embedResolve: ((ok: boolean) => void) | null = null

/**
 * 即将用到 RAG（AI 面板提问 / 语义搜索）且向量功能未就绪时调用：
 * 就绪 → true；未就绪 → 弹一次性确认（含模型体积），确认后下载并索引完成再返回 true；
 * 拒绝 → 记住选择并返回 false，调用方照常走纯对话 / 关键词降级。应用启动时绝不调用。
 */
export function ensureEmbedReady(): Promise<boolean> {
  if (embedDeclined || !isDesktop) return Promise.resolve(false)
  if (embedPending) return embedPending
  embedPending = (async () => {
    const st = await backend.aiStatus().catch(() => null)
    if (!st) return false
    if (st.embed_ready) return true
    return new Promise<boolean>(resolve => {
      embedResolve = resolve
      set({ embedPrompt: true })
    })
  })()
  return embedPending.finally(() => {
    embedPending = null
    embedResolve = null
  })
}

/** 用户点了确认框的「下载」：组件负责下载与进度展示，成功后调这里 */
export function embedPromptConfirmed(): void {
  embedResolve?.(true)
  set({ embedPrompt: false })
  aiConfigChanged()
  void reindexAi()
}

/** 用户点了「暂不」：保持纯对话降级，本次会话不再问 */
export function embedPromptDeclined(): void {
  embedDeclined = true
  embedResolve?.(false)
  set({ embedPrompt: false })
}

// ---------- 账号（W3a / ADR-049） ----------
// 状态机与错误归类在 lib/account.ts（纯函数，有单测）；这里只做后端接线。
// 红线（ADR-042）：登录失败/断网只影响云服务，不阻塞编辑器任何路径——以下动作全部只被设置页账号分组调用。

export type AccountOutcome = { ok: true; state: AccountState } | { ok: false; err: AccountErrorShape }
export type DeviceListOutcome = { ok: true; devices: AccountDevice[] } | { ok: false; err: AccountErrorShape }

function applyAccount(next: AccountState): void {
  set({ account: next })
}

/** 后端 AccountState → 状态机事件（登录成功是全新会话） */
function fromBackend(st: { state: 'logged_out' | 'logged_in'; email: string | null }): AccountState {
  return st.state === 'logged_in' && st.email ? reduceAccount(state.account, { type: 'login_success', email: st.email }) : LOGGED_OUT
}

function fail(e: unknown): AccountOutcome {
  const err = classifyAccountError(e)
  // 会话被服务端判死（Rust 刷新失败已清会话）：同步置 logged_out 并提示重登
  if (err.code === 'NEED_RELOGIN') applyAccount(LOGGED_OUT)
  return { ok: false, err }
}

export type RegisterOutcome = { ok: true; email_verified: boolean } | { ok: false; err: AccountErrorShape }

export async function accountRegister(email: string, password: string): Promise<RegisterOutcome> {
  try {
    const r = await backend.accountRegister(email, password)
    return { ok: true, email_verified: r.email_verified } // 注册成功不自动登录：回登录表单
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

export async function accountLogin(email: string, password: string): Promise<AccountOutcome> {
  try {
    const st = fromBackend(await backend.accountLogin(email, password))
    applyAccount(st)
    return { ok: true, state: st }
  } catch (e) {
    return fail(e)
  }
}

export async function accountLogout(): Promise<AccountOutcome> {
  try {
    applyAccount(fromBackend(await backend.accountLogout()))
    return { ok: true, state: LOGGED_OUT }
  } catch (e) {
    // 服务端异常也保持本地登出语义（Rust 侧断网本就不阻塞登出；到这里只剩意外错误）
    applyAccount(LOGGED_OUT)
    return fail(e)
  }
}

/** 会话恢复（设置页打开时静默尝试一次）：logged_out 且钥匙串还有 refresh token → 刷新回 logged_in；失败忽略 */
export async function accountRestore(): Promise<void> {
  if (!isDesktop || state.account.state === 'logged_in') return
  try {
    applyAccount(fromBackend(await backend.accountRefresh()))
  } catch {
    // 无令牌/已失效/断网：保持 logged_out，不提示（ADR-042：不得打扰本地使用）
  }
}

export async function accountDevices(): Promise<DeviceListOutcome> {
  try {
    const devices = await authedCall(
      () => backend.accountDevices(),
      async () => {
        applyAccount(fromBackend(await backend.accountRefresh()))
      },
    )
    return { ok: true, devices }
  } catch (e) {
    return failDevice(e)
  }
}

export async function accountUnbind(deviceId: string): Promise<DeviceListOutcome> {
  try {
    const devices = await authedCall(
      () => backend.accountUnbind(deviceId),
      async () => {
        applyAccount(fromBackend(await backend.accountRefresh()))
      },
    )
    return { ok: true, devices }
  } catch (e) {
    return failDevice(e)
  }
}

/** 申请注销：7 天冷静期（可撤销），到期删云端数据；本地库不受影响（ADR-049） */
export async function accountDelete(): Promise<AccountOutcome> {
  try {
    const info = await authedCall(
      () => backend.accountDelete(),
      async () => {
        applyAccount(fromBackend(await backend.accountRefresh()))
      },
    )
    const next = reduceAccount(state.account, { type: 'deletion_pending', purge_at: info.purge_at })
    applyAccount(next)
    return { ok: true, state: next }
  } catch (e) {
    return fail(e)
  }
}

export async function accountCancelDelete(): Promise<AccountOutcome> {
  try {
    await authedCall(
      () => backend.accountCancelDelete(),
      async () => {
        applyAccount(fromBackend(await backend.accountRefresh()))
      },
    )
    const next = reduceAccount(state.account, { type: 'deletion_cancelled' })
    applyAccount(next)
    return { ok: true, state: next }
  } catch (e) {
    return fail(e)
  }
}

// 免登录解绑 / 找回 / 邮箱验证（免登录端点，不动会话镜像；错误码与文案由 Rust 原样透传）
export type PlainOutcome = { ok: true } | { ok: false; err: AccountErrorShape }

export async function accountUnbindRequest(email: string, deviceId: string): Promise<PlainOutcome> {
  try {
    await backend.accountUnbindRequest(email, deviceId)
    return { ok: true }
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

export async function accountUnbindConfirm(email: string, deviceId: string, code: string): Promise<PlainOutcome> {
  try {
    await backend.accountUnbindConfirm(email, deviceId, code)
    return { ok: true }
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

export async function accountRecoverRequest(email: string): Promise<PlainOutcome> {
  try {
    await backend.accountRecoverRequest(email)
    return { ok: true }
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

export async function accountRecoverConfirm(token: string, newPassword: string): Promise<PlainOutcome> {
  try {
    await backend.accountRecoverConfirm(token, newPassword)
    return { ok: true }
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

export async function accountVerifyEmail(token: string): Promise<PlainOutcome> {
  try {
    await backend.accountVerifyEmail(token)
    return { ok: true }
  } catch (e) {
    return { ok: false, err: classifyAccountError(e) }
  }
}

function failDevice(e: unknown): DeviceListOutcome {
  const err = classifyAccountError(e)
  if (err.code === 'NEED_RELOGIN') applyAccount(LOGGED_OUT)
  return { ok: false, err }
}

// ---------- 权益感知（PRD 2026-12-05）：设置·账号组三只读行 ----------
// 判定唯一来源 = GET /v1/entitlements；这里只接线，展示映射在 lib/account.ts（纯函数，有单测）。

/** 静默拉取：未登录在 Rust 侧短路（NEED_RELOGIN → null，不发请求）；离线/超时/5xx/401 终态 → null（三行 `--`），零弹窗零 accMsg（PRD §3）。不读全局镜像：设置挂载路径的登录态以本地 syncAcc 为准 */
export function accountEntitlements(): Promise<Entitlements | null> {
  if (!isDesktop) return Promise.resolve(null)
  return fetchEntitlements(
    () =>
      authedCall(
        () => backend.accountEntitlements(),
        async () => {
          applyAccount(fromBackend(await backend.accountRefresh()))
        },
      ),
    () => applyAccount(LOGGED_OUT), // 401 终态：沿既有「清会话停手」语义，镜像回 logged_out（三行随现状隐藏）
  )
}

