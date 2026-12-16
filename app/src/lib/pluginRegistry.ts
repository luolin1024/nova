/**
 * 插件注册表 v1（ADR-056/057、33-插件规范 §3/§4/§5）。
 * 这里是纯逻辑：Manifest v1 校验、bundled 官方插件目录（三件）、启停状态（settings 惯例持久化）。
 * 视图组件装配在 `src/plugins/`（官方插件目录：manifest + 视图包装）；本文件不 import 任何组件，
 * node --test 可直接单测（33 规范 §7 W-P1）。类型从 `plugins/manifest` 只取型不引运行时。
 */
import type { PluginInfo } from './plugins/manifest'

/** 顶层插件视图键（s.view 的插件子集；knowledge/home 是核心视图，不归插件）。hub 已迁沙箱包（T-121 ④），不再是官方视图键 */
export type PluginViewKey = 'projects' | 'automation' | 'messaging'

/** v1 新增的官方档顶级视图权限（33 规范 §3）；sandbox 档不得声明 */
export const VIEW_PERMISSIONS = ['view.projects', 'view.automation', 'view.messaging'] as const
export type ViewPermission = (typeof VIEW_PERMISSIONS)[number]

/** 完整权限白名单 = sandbox 六项（沿 v0）+ 官方三视图项；未知权限一律拒绝 */
export const PERMISSION_WHITELIST = [
  'commands',
  'sidebar',
  'note.read',
  'note.write',
  'settings.storage',
  'sync.webdav',
  ...VIEW_PERMISSIONS,
] as const

/** 视图贡献声明（贡献点 v0，PRD §7.3 / 33 规范 §3.1）：已启用插件经它把视图图标放进顶栏。
 *  `view` = 挂载的视图键；`label` 顶栏 tooltip；`icon` 图标注册表键（缺省用品牌点阵）；`order` 越小越靠前 */
export interface ContributedView {
  view: string
  label?: string
  icon?: string
  order?: number
}

/** 命令贡献声明（贡献点 v1，T-55）：已启用插件把命令接进命令面板；`id` 插件内唯一，`title` 为面板展示文案 */
export interface ContributedCommand {
  id: string
  title: string
}

/** 侧栏入口贡献声明（贡献点 v1，T-55）：已启用插件在插件抽屉（侧边栏入口）挂一块面板；`icon` 注册表键可缺省 */
export interface ContributedSidebarEntry {
  id: string
  title: string
  icon?: string
}

/** 贡献条目里的字符串字段（条目非对象 / 键缺 / 类型不符 = 空串；调用方决定必填与否） */
function strField(item: unknown, key: string): string {
  if (item === null || typeof item !== 'object' || !(key in item)) return ''
  const rec = item as Record<string, unknown> // 动态键名读取；存在性已由上一行 `in` 检查
  const value: unknown = rec[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** views 贡献条目解析（贡献点 v0 原口径抽成函数）：view 必填，label/icon/order 可选 */
function parseViewList(raw: unknown, name: string): ContributedView[] {
  if (!Array.isArray(raw)) throw new Error(`清单的 contributes.views 必须是数组：${name}`)
  return raw.map(item => {
    const view = strField(item, 'view')
    if (!view) throw new Error(`contributes.views[] 缺少 view 键：${name}`)
    const label = strField(item, 'label')
    const icon = strField(item, 'icon')
    const order: unknown = item !== null && typeof item === 'object' && 'order' in item ? item.order : undefined
    return {
      view,
      ...(label ? { label } : {}),
      ...(icon ? { icon } : {}),
      ...(typeof order === 'number' && Number.isFinite(order) ? { order } : {}),
    }
  })
}

/** commands 贡献条目解析（贡献点 v1，T-55）：id/title 必填，插件内 id 唯一 */
function parseCommandList(raw: unknown, name: string): ContributedCommand[] {
  if (!Array.isArray(raw)) throw new Error(`清单的 contributes.commands 必须是数组：${name}`)
  const parsed = raw.map(item => ({ id: strField(item, 'id'), title: strField(item, 'title') }))
  if (parsed.some(c => !c.id || !c.title)) throw new Error(`contributes.commands[] 需要 id 与 title：${name}`)
  if (parsed.some((c, i) => parsed.findIndex(x => x.id === c.id) !== i)) throw new Error(`contributes.commands 的 id 重复：${name}`)
  return parsed
}

/** sidebar 贡献条目解析（贡献点 v1，T-55）：id/title 必填，icon 可选，插件内 id 唯一 */
function parseSidebarList(raw: unknown, name: string): ContributedSidebarEntry[] {
  if (!Array.isArray(raw)) throw new Error(`清单的 contributes.sidebar 必须是数组：${name}`)
  const parsed = raw.map(item => {
    const base = { id: strField(item, 'id'), title: strField(item, 'title') }
    const icon = strField(item, 'icon')
    return icon ? { ...base, icon } : base
  })
  if (parsed.some(s => !s.id || !s.title)) throw new Error(`contributes.sidebar[] 需要 id 与 title：${name}`)
  if (parsed.some((s, i) => parsed.findIndex(x => x.id === s.id) !== i)) throw new Error(`contributes.sidebar 的 id 重复：${name}`)
  return parsed
}

/** 插件 Manifest v1（33 规范 §3）：official 的 entry 是视图注册名，sandbox 的 entry 是 iframe 入口相对路径。
 * `contributes` 可选（视图贡献 v0 + 命令/侧栏贡献 v1，T-55 对齐）：旧 manifest 无该字段 = 不贡献任何东西，不报错（兼容性见 pluginRegistry.test.ts） */
export interface PluginManifestV1 {
  id: string
  name: string
  version: string
  tier: 'official' | 'sandbox'
  entry: { view: string } | string
  permissions: string[]
  minAppVersion: string
  description: string
  author: string
  contributes?: { views?: ContributedView[]; commands?: ContributedCommand[]; sidebar?: ContributedSidebarEntry[] }
}

/** 官方插件 id 命名空间：`official.<slug>`（小写字母数字连字符下划线）；第三方用反域名，禁止 official. 前缀 */
const OFFICIAL_ID_RE = /^official\.[a-z0-9][a-z0-9_-]*$/

/**
 * Manifest v1 校验（33 规范 §3：id 命名空间 / 权限白名单 / 未知权限拒绝）：
 * 字段齐全、tier 与 id 命名空间一致、official 必须带视图入口、
 * 权限全部在白名单里且 view.* 仅官方档可声明。失败抛中文错误。
 */
export function validateManifestV1(value: unknown): PluginManifestV1 {
  if (typeof value !== 'object' || value === null) throw new Error('清单不是 JSON 对象')
  const v = value as Record<string, unknown>
  const name = typeof v.name === 'string' ? v.name.trim() : ''
  if (!name) throw new Error('清单缺少插件名称（name）')
  const version = typeof v.version === 'string' ? v.version.trim() : ''
  if (!version) throw new Error(`清单缺少版本号（version）：${name}`)
  const id = typeof v.id === 'string' ? v.id.trim() : ''
  const tier = v.tier === 'official' || v.tier === 'sandbox' ? v.tier : null
  if (!tier) throw new Error(`清单的 tier 必须是 official 或 sandbox：${name}`)
  if (tier === 'official' && !OFFICIAL_ID_RE.test(id)) {
    throw new Error(`官方插件 id 必须是 official.<slug>：${id || '（缺失）'}`)
  }
  if (tier === 'sandbox' && (!id || id.startsWith('official.'))) {
    throw new Error(`第三方插件 id 不得使用 official. 命名空间：${id || '（缺失）'}`)
  }
  if (!Array.isArray(v.permissions) || v.permissions.some(p => typeof p !== 'string')) {
    throw new Error(`清单的 permissions 必须是字符串数组：${name}`)
  }
  for (const p of v.permissions as string[]) {
    if (!(PERMISSION_WHITELIST as readonly string[]).includes(p)) {
      throw new Error(`未知权限「${p}」：允许的权限是 ${PERMISSION_WHITELIST.join('、')}`)
    }
    if ((VIEW_PERMISSIONS as readonly string[]).includes(p) && tier !== 'official') {
      throw new Error(`顶级视图权限「${p}」仅官方插件可声明：${name}`)
    }
  }
  const entry = v.entry
  if (tier === 'official') {
    // 官方入口二形（T-48）：视图型 entry.view（挂顶级视图）/ 服务型 entry.service（无视图，如 PicGo）
    const eo = typeof entry === 'object' && entry !== null ? entry : undefined
    const okView = eo !== undefined && 'view' in eo && typeof eo.view === 'string' && !!eo.view.trim()
    const okService = eo !== undefined && 'service' in eo && typeof eo.service === 'string' && !!eo.service.trim()
    if (!okView && !okService) throw new Error(`官方插件清单缺少入口（entry.view / entry.service）：${name}`)
  } else if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error(`插件清单缺少入口（entry）：${name}`)
  } else if (entry.startsWith('/') || (entry as string).includes('\\') || (entry as string).split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error(`清单入口必须是插件目录内的相对路径：${entry}`)
  }
  const minAppVersion = typeof v.minAppVersion === 'string' ? v.minAppVersion.trim() : ''
  if (!minAppVersion) throw new Error(`清单缺少最低应用版本（minAppVersion）：${name}`)
  // 贡献声明（视图 v0 + 命令/侧栏 v1，T-55 对齐）：字段缺席 = 无贡献（旧 manifest 兼容，不报错）；存在但形状非法按无效清单拒绝
  let contributes: PluginManifestV1['contributes'] | undefined
  if (v.contributes !== undefined) {
    if (typeof v.contributes !== 'object' || v.contributes === null) {
      throw new Error(`清单的 contributes 必须是对象：${name}`)
    }
    const c = v.contributes
    const views: unknown = 'views' in c ? c.views : undefined
    const commands: unknown = 'commands' in c ? c.commands : undefined
    const sidebar: unknown = 'sidebar' in c ? c.sidebar : undefined
    const acc: PluginManifestV1['contributes'] = {}
    if (views !== undefined) acc.views = parseViewList(views, name)
    if (commands !== undefined) acc.commands = parseCommandList(commands, name)
    if (sidebar !== undefined) acc.sidebar = parseSidebarList(sidebar, name)
    if ((acc.views?.length ?? 0) + (acc.commands?.length ?? 0) + (acc.sidebar?.length ?? 0) > 0) contributes = acc
  }
  return {
    id,
    name,
    version,
    tier,
    entry: entry as PluginManifestV1['entry'],
    permissions: v.permissions as string[],
    minAppVersion,
    description: typeof v.description === 'string' ? v.description : '',
    author: typeof v.author === 'string' ? v.author : '',
    ...(contributes ? { contributes } : {}),
  }
}

/** bundled 官方插件目录（33 规范 §5 抽取计划）：随包默认启用，可停用不可卸载 */
export interface OfficialPluginEntry {
  id: string
  name: string
  version: string
  description: string
  /** 挂载的顶层视图（s.view）；服务型插件（如 PicGo）无视图，不占导航 */
  view?: PluginViewKey
  /** 顶级视图权限（与 view 一一对应）；服务型插件无 */
  permission?: ViewPermission
  /** 导航/命令面板用的中文名（Ribbon/命令面板按注册表生成入口） */
  navLabel: string
  /** 贡献声明（manifest.contributes 同形）：视图 v0 + 命令/侧栏 v1（T-55） */
  contributes: { views: ContributedView[]; commands?: ContributedCommand[]; sidebar?: ContributedSidebarEntry[] }
}

export const OFFICIAL_PLUGINS: OfficialPluginEntry[] = [
  { id: 'official.projects', name: 'Projects', version: '1.0.0', description: '项目管理与任务看板', view: 'projects', permission: 'view.projects', navLabel: '项目', contributes: { views: [{ view: 'projects', label: '项目', icon: 'projects', order: 10 }] } },
  { id: 'official.automation', name: 'Automation', version: '1.0.0', description: '自动化任务与执行历史', view: 'automation', permission: 'view.automation', navLabel: '自动化', contributes: { views: [] } },
  { id: 'official.messaging', name: 'Messaging', version: '1.0.0', description: '消息通道：飞书/QQ 机器人收发对话（凭据只存本机钥匙串，纯客户端不托管账号）', view: 'messaging', permission: 'view.messaging', navLabel: '消息通道', contributes: { views: [{ view: 'messaging', label: '消息通道', icon: 'messaging', order: 12 }], commands: [{ id: 'open', title: '打开消息通道' }] } },
]

/** Work OS 主页（核心能力，非插件）：经同一贡献管线进顶栏（PRD §7.3「官方三插件即此形态」） */
export const HOME_CONTRIBUTION: ContributedView & { key: 'home' } = { view: 'home', label: '主页', icon: 'home', order: 13, key: 'home' }

/** 沙箱清单的顶栏视图贡献 → 注册表口径（T-122）：Rust 侧只透传不校验形状，这里容错归一——畸形声明 = 无贡献不炸 */
function sandboxContributionViews(p: { contributions?: unknown }): ContributedView[] {
  const c: unknown = p.contributions
  if (c === null || typeof c !== 'object' || !('views' in c)) return []
  const raw: unknown = (c as Record<string, unknown>).views
  if (!Array.isArray(raw)) return []
  const out: ContributedView[] = []
  for (const item of raw) {
    const view = strField(item, 'id')
    const label = strField(item, 'title')
    if (!view || !label) continue
    const icon = strField(item, 'icon')
    out.push(icon ? { view, label, icon } : { view, label })
  }
  return out
}

/** 贡献入口的宿主面（T-122）：沙箱贡献 = 插件抽屉（openPluginPanel）；官方/核心贡献 = 顶栏工具标签 */
export function isPanelContribution(c: { pluginId: string | null }): boolean {
  return c.pluginId !== null && !c.pluginId.startsWith('official.')
}

/**
 * 顶栏视图贡献聚合（贡献点 v0 的 registry 侧 + T-122 沙箱汇入）：核心主页贡献 + 启用插件的 manifest 声明
 * + 启用的已装沙箱插件 contributions.views，按 order 稳定排序。停用/卸载插件 → 其声明消失（33 规范 §4 生命周期联动）。
 * manifests = 官方内置清单（contributes 已过校验）；sandbox = 安装目录清单（plugin_list 返回，已启用标志随行）。
 */
export function contributedViews(
  settings: { official_plugins?: Record<string, boolean> },
  manifests: { id: string; contributes?: { views?: ContributedView[] } }[],
  sandbox: Pick<PluginInfo, 'id' | 'enabled' | 'contributions'>[] = [],
): (ContributedView & { pluginId: string | null })[] {
  const out: (ContributedView & { pluginId: string | null })[] = [{ ...HOME_CONTRIBUTION, pluginId: null }]
  for (const m of manifests) {
    if (!officialEnabled(settings, m.id)) continue
    for (const v of m.contributes?.views ?? []) out.push({ ...v, pluginId: m.id })
  }
  // 沙箱视图贡献（T-122）：启用插件归一汇入（{id,title,icon} → {view,label,icon}）；停用/卸载 → s.plugins 刷新后自然消失
  for (const p of sandbox) {
    if (!p.enabled) continue
    for (const v of sandboxContributionViews(p)) out.push({ ...v, pluginId: p.id })
  }
  // 重名仲裁（T-122）：同名 view 键先入者胜——核心主页/官方内置在前，沙箱声明让位
  const seen = new Set<string>()
  const merged = out.filter(c => {
    if (seen.has(c.view)) return false
    seen.add(c.view)
    return true
  })
  return merged.sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.view.localeCompare(b.view))
}
/**
 * 命令贡献聚合（贡献点 v1，T-55）：启用插件的 manifest 声明，保声明顺序；停用即摘除。
 * 运行时实现由装配层（plugins/index.tsx）按 (pluginId, id) 提供，宿主面 = 命令面板。
 */
export function contributedCommands(
  settings: { official_plugins?: Record<string, boolean> },
  manifests: { id: string; contributes?: { commands?: ContributedCommand[] } }[],
): (ContributedCommand & { pluginId: string })[] {
  const out: (ContributedCommand & { pluginId: string })[] = []
  for (const m of manifests) {
    if (!officialEnabled(settings, m.id)) continue
    for (const c of m.contributes?.commands ?? []) out.push({ ...c, pluginId: m.id })
  }
  return out
}

/** 侧栏入口贡献聚合（贡献点 v1，T-55）：启用插件在插件抽屉的面板声明，保声明顺序；宿主面 = 插件抽屉 */
export function contributedSidebarEntries(
  settings: { official_plugins?: Record<string, boolean> },
  manifests: { id: string; contributes?: { sidebar?: ContributedSidebarEntry[] } }[],
): (ContributedSidebarEntry & { pluginId: string })[] {
  const out: (ContributedSidebarEntry & { pluginId: string })[] = []
  for (const m of manifests) {
    if (!officialEnabled(settings, m.id)) continue
    for (const s of m.contributes?.sidebar ?? []) out.push({ ...s, pluginId: m.id })
  }
  return out
}

/** 该 id 是否为当前可打开的官方侧栏面板（面板随启停；store 清理面板指针时用） */
export function officialPanelOpen(settings: { official_plugins?: Record<string, boolean> }, id: string): boolean {
  return OFFICIAL_PLUGINS.some(e => e.id === id && !!e.contributes.sidebar?.length && officialEnabled(settings, e.id))
}

/** 目录条目的完整 Manifest v1（官方档：随包签发）；服务型插件（无 view）以 entry.service 声明入口 */
export function officialManifestOf(entry: OfficialPluginEntry): PluginManifestV1 {
  return validateManifestV1({
    id: entry.id,
    name: entry.name,
    version: entry.version,
    tier: 'official',
    entry: entry.view ? { view: `${entry.name}View` } : { service: entry.id },
    // 权限清单取 §3 枚举白名单：视图型只声明视图权限（官方门面走 authorize_root，§2）；服务型无权限
    permissions: entry.permission ? [entry.permission] : [],
    minAppVersion: '0.1.0',
    description: entry.description,
    author: 'Nova Official',
    contributes: {
      views: entry.contributes.views,
      ...(entry.contributes.commands?.length ? { commands: entry.contributes.commands } : {}),
      ...(entry.contributes.sidebar?.length ? { sidebar: entry.contributes.sidebar } : {}),
    },
  })
}

/**
 * 启停状态（33 规范 §4 生命周期，沿 settings 惯例持久化）：
 * `settings.official_plugins` 只落停用项（id → false），缺省 = 启用（bundled 默认启用，用户体验零变化）。
 */
export function officialEnabled(settings: { official_plugins?: Record<string, boolean> }, id: string): boolean {
  return settings.official_plugins?.[id] !== false
}

/** 启停表的纯翻转：启用 = 摘除键（落盘只存停用项）；停用 = 记 false */
export function toggleOfficialPlugin(map: Record<string, boolean> | undefined, id: string, enabled: boolean): Record<string, boolean> {
  const next = { ...(map ?? {}) }
  if (enabled) delete next[id]
  else next[id] = false
  return next
}

/** 插件视图的装配上下文（App 在挂载时传入；视图组件不直接依赖 App） */
export interface PluginViewContext {
  root: string
  /** 知识库笔记清单（文档关联区数据源） */
  metas: { path: string; title: string }[]
  /** 当前打开的笔记（工具标签在场时为 null）；项目「关联当前笔记」一键追加用 */
  activeDoc: string | null
  /** 打开库内文档：切回知识库视图并打开该篇 */
  openDoc(path: string): void
}
