/**
 * 插件注册表 v1（ADR-056/057、33-插件规范 §3/§4/§5）。
 * 这里是纯逻辑：Manifest v1 校验、bundled 官方插件目录（三件）、启停状态（settings 惯例持久化）。
 * 视图组件装配在 `src/plugins/`（官方插件目录：manifest + 视图包装）；本文件不 import 任何组件，
 * node --test 可直接单测（33 规范 §7 W-P1）。
 */

/** 顶层插件视图键（s.view 的插件子集；knowledge/home 是核心视图，不归插件） */
export type PluginViewKey = 'projects' | 'automation' | 'learning' | 'hub'

/** v1 新增的官方档顶级视图权限（33 规范 §3）；sandbox 档不得声明 */
export const VIEW_PERMISSIONS = ['view.projects', 'view.automation', 'view.learning', 'view.hub'] as const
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

/** 插件 Manifest v1（33 规范 §3）：official 的 entry 是视图注册名，sandbox 的 entry 是 iframe 入口相对路径。
 *  `contributes.views` 可选（贡献点 v0）：旧 manifest 无该字段 = 不贡献任何图标，不报错（兼容性见 pluginRegistry.test.ts） */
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
  contributes?: { views?: ContributedView[] }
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
    const view = typeof entry === 'object' && entry !== null ? (entry as { view?: unknown }).view : undefined
    if (typeof view !== 'string' || !view.trim()) {
      throw new Error(`官方插件清单缺少视图入口（entry.view）：${name}`)
    }
  } else if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error(`插件清单缺少入口（entry）：${name}`)
  } else if (entry.startsWith('/') || (entry as string).includes('\\') || (entry as string).split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error(`清单入口必须是插件目录内的相对路径：${entry}`)
  }
  const minAppVersion = typeof v.minAppVersion === 'string' ? v.minAppVersion.trim() : ''
  if (!minAppVersion) throw new Error(`清单缺少最低应用版本（minAppVersion）：${name}`)
  // 贡献声明（贡献点 v0）：字段缺席 = 无贡献（旧 manifest 兼容，不报错）；存在但形状非法按无效清单拒绝
  let contributes: PluginManifestV1['contributes']
  if (v.contributes !== undefined) {
    if (typeof v.contributes !== 'object' || v.contributes === null) {
      throw new Error(`清单的 contributes 必须是对象：${name}`)
    }
    const views = (v.contributes as { views?: unknown }).views
    if (views !== undefined) {
      if (!Array.isArray(views)) throw new Error(`清单的 contributes.views 必须是数组：${name}`)
      const parsed = views.map(item => {
        const view = typeof (item as { view?: unknown })?.view === 'string' ? ((item as { view: string }).view).trim() : ''
        if (!view) throw new Error(`contributes.views[] 缺少 view 键：${name}`)
        const it = item as { label?: unknown; icon?: unknown; order?: unknown }
        return {
          view,
          ...(typeof it.label === 'string' && it.label.trim() ? { label: it.label.trim() } : {}),
          ...(typeof it.icon === 'string' && it.icon.trim() ? { icon: it.icon.trim() } : {}),
          ...(typeof it.order === 'number' && Number.isFinite(it.order) ? { order: it.order } : {}),
        }
      })
      if (parsed.length > 0) contributes = { views: parsed }
    }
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
  /** 挂载的顶层视图（s.view） */
  view: PluginViewKey
  /** 顶级视图权限（与 view 一一对应） */
  permission: ViewPermission
  /** 导航/命令面板用的中文名（Ribbon/命令面板按注册表生成入口） */
  navLabel: string
  /** 视图贡献声明（manifest.contributes.views 同形，PRD §7.3） */
  contributes: { views: ContributedView[] }
}

export const OFFICIAL_PLUGINS: OfficialPluginEntry[] = [
  { id: 'official.projects', name: 'Projects', version: '1.0.0', description: '项目管理与任务看板', view: 'projects', permission: 'view.projects', navLabel: '项目', contributes: { views: [{ view: 'projects', label: '项目', icon: 'projects', order: 10 }] } },
  { id: 'official.automation', name: 'Automation', version: '1.0.0', description: '自动化工作流与执行历史', view: 'automation', permission: 'view.automation', navLabel: '自动化', contributes: { views: [] } },
  { id: 'official.learning', name: 'Learning', version: '1.0.0', description: '学习中心：资料、计划与掌握度', view: 'learning', permission: 'view.learning', navLabel: '学习', contributes: { views: [{ view: 'learning', label: '学习', icon: 'learning', order: 12 }] } },
  { id: 'official.hub', name: 'Hub', version: '1.0.0', description: '信息中心：RSS/GitHub 订阅收集入库', view: 'hub', permission: 'view.hub', navLabel: '信息中心', contributes: { views: [{ view: 'hub', label: '信息中心', icon: 'hub', order: 11 }] } },
]

/** Work OS 主页（核心能力，非插件）：经同一贡献管线进顶栏（PRD §7.3「官方三插件即此形态」） */
export const HOME_CONTRIBUTION: ContributedView & { key: 'home' } = { view: 'home', label: '主页', icon: 'home', order: 13, key: 'home' }

/**
 * 顶栏视图贡献聚合（贡献点 v0 的 registry 侧）：核心主页贡献 + 启用插件的 manifest 声明，
 * 按 order 稳定排序。停用插件 → 其声明消失（33 规范 §4 生命周期联动）。
 * manifests = 安装目录清单（manifest.contributes 已过 validateManifestV1 校验）。
 */
export function contributedViews(
  settings: { official_plugins?: Record<string, boolean> },
  manifests: { id: string; contributes?: { views?: ContributedView[] } }[],
): (ContributedView & { pluginId: string | null })[] {
  const out: (ContributedView & { pluginId: string | null })[] = [{ ...HOME_CONTRIBUTION, pluginId: null }]
  for (const m of manifests) {
    if (!officialEnabled(settings, m.id)) continue
    for (const v of m.contributes?.views ?? []) out.push({ ...v, pluginId: m.id })
  }
  return out.sort((a, b) => (a.order ?? 99) - (b.order ?? 99) || a.view.localeCompare(b.view))
}

/** 目录条目的完整 Manifest v1（官方档：随包签发） */
export function officialManifestOf(entry: OfficialPluginEntry): PluginManifestV1 {
  return validateManifestV1({
    id: entry.id,
    name: entry.name,
    version: entry.version,
    tier: 'official',
    entry: { view: `${entry.name}View` },
    // 权限清单取 §3 枚举白名单（六 v0 项 + 三视图项）：官方门面走 authorize_root（§2），不在权限清单里另造字段
    permissions: [entry.permission],
    minAppVersion: '0.1.0',
    description: entry.description,
    author: 'Nova Official',
    contributes: { views: entry.contributes.views },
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
  /** 打开库内文档：切回知识库视图并打开该篇 */
  openDoc(path: string): void
}
