/**
 * 插件清单（ADR-052）：字段校验 + 权限白名单。
 * 安装时 Rust 侧同样校验（`plugin.rs` 的 `parse_manifest`）；这里是启动/展示侧的同一份口径。
 */

/** 权限清单 v0.1（ADR-052 + ADR-062）：白名单外的桥调用一律拒绝。v0.1 新增 net.hub / net.picgo（T-121 沙箱包） */
export const PERMISSIONS = ['commands', 'sidebar', 'note.read', 'note.write', 'settings.storage', 'sync.webdav', 'net.hub', 'net.picgo'] as const
export type Permission = (typeof PERMISSIONS)[number]

/** 官方档顶级视图权限（33 规范 §3 v1 新增；仅官方插件可声明，展示层共用一份标签表） */
export const VIEW_PERMISSIONS = ['view.projects', 'view.automation'] as const

/** 顶栏视图贡献（T-122）：已启用插件的顶栏直达入口（沙箱 v0 无视图运行时，点击 = 打开插件抽屉）。
 *  `id` 视图键（与官方内置视图重名时让位）；`title` 顶栏标题/tooltip；`icon` Ribbon 图标注册表键，缺省回落品牌点阵 */
export interface SandboxViewContribution {
  id: string
  title: string
  icon?: string
}

export interface PluginManifest {
  name: string
  version: string
  permissions: string[]
  entry: string
  /** 顶栏视图贡献（T-122）：缺席 = 不贡献（旧清单兼容） */
  contributions?: { views: SandboxViewContribution[] }
}

/** 安装目录里的插件（Rust `plugin_list` 返回） */
export interface PluginInfo extends PluginManifest {
  id: string
  enabled: boolean
  official: boolean
}

/** 授权 UI 里的权限说明 */
export const PERMISSION_LABELS: Record<Permission, string> = {
  commands: '注册命令（接入命令面板）',
  sidebar: '侧边栏入口（插件面板）',
  'note.read': '读取当前文档',
  'note.write': '写入当前文档',
  'settings.storage': '独立的设置存储',
  'sync.webdav': 'WebDAV 同步（宿主代执行网络请求）',
  'net.hub': '信息中心抓取（宿主代执行 RSS/GitHub 请求）',
  'net.picgo': 'PicGo 上传（宿主代执行本机 127.0.0.1 请求）',
}

/** 校验清单：字段齐全、入口是目录内相对路径、权限全在白名单。失败抛中文错误 */
export function validateManifest(value: unknown): PluginManifest {
  if (typeof value !== 'object' || value === null) throw new Error('清单不是 JSON 对象')
  const v = value as Record<string, unknown>
  const name = typeof v.name === 'string' ? v.name.trim() : ''
  if (!name) throw new Error('清单缺少插件名称（name）')
  const version = typeof v.version === 'string' ? v.version.trim() : ''
  if (!version) throw new Error(`清单缺少版本号（version）：${name}`)
  const entry = typeof v.entry === 'string' ? v.entry.trim() : ''
  if (!entry) throw new Error(`清单缺少入口文件（entry）：${name}`)
  if (entry.startsWith('/') || entry.includes('\\') || entry.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error(`清单入口必须是插件目录内的相对路径：${entry}`)
  }
  if (!Array.isArray(v.permissions) || v.permissions.some(p => typeof p !== 'string')) {
    throw new Error(`清单的 permissions 必须是字符串数组：${name}`)
  }
  for (const p of v.permissions as string[]) {
    if (!PERMISSIONS.includes(p as Permission)) {
      throw new Error(`未知权限「${p}」：允许的权限是 ${PERMISSIONS.join('、')}`)
    }
  }
  // 顶栏视图贡献（T-122）：缺席 = 不贡献（旧清单兼容）；声明则须合法形状（id/title 必填、插件内 id 唯一）
  let contributions: PluginManifest['contributions'] | undefined
  if (v.contributions !== undefined) {
    if (typeof v.contributions !== 'object' || v.contributions === null || Array.isArray(v.contributions)) {
      throw new Error(`清单的 contributions 必须是对象：${name}`)
    }
    const views: unknown = (v.contributions as Record<string, unknown>).views
    if (views !== undefined) {
      if (!Array.isArray(views)) throw new Error(`清单的 contributions.views 必须是数组：${name}`)
      const parsed = views.map(item => {
        const rec = (item ?? {}) as Record<string, unknown>
        const id = typeof rec.id === 'string' ? rec.id.trim() : ''
        const title = typeof rec.title === 'string' ? rec.title.trim() : ''
        const icon = typeof rec.icon === 'string' ? rec.icon.trim() : ''
        if (!id || !title) throw new Error(`contributions.views[] 需要 id 与 title：${name}`)
        return icon ? { id, title, icon } : { id, title }
      })
      if (parsed.some((x, i) => parsed.findIndex(y => y.id === x.id) !== i)) {
        throw new Error(`contributions.views 的 id 重复：${name}`)
      }
      if (parsed.length > 0) contributions = { views: parsed }
    }
  }
  return { name, version, entry, permissions: v.permissions as string[], ...(contributions ? { contributions } : {}) }
}

/** 顶级视图权限的说明（33 规范 §3；官方档） */
const VIEW_PERMISSION_LABELS: Record<(typeof VIEW_PERMISSIONS)[number], string> = {
  'view.projects': '顶级视图：项目',
  'view.automation': '顶级视图：自动化',
}

export function permissionLabel(p: string): string {
  return PERMISSION_LABELS[p as Permission] ?? VIEW_PERMISSION_LABELS[p as (typeof VIEW_PERMISSIONS)[number]] ?? p
}
