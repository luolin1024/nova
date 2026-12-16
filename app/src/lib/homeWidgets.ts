/** 主页仪表盘（T-112）：widget 注册表 + 配置合并纯函数 + 日期小工具。
 *  纯逻辑文件（node --test 直测）；UI 在 components/HomeView.tsx。 */

/** 一张内置卡：id 进配置，title 是卡片与「编辑」popover 里的显示名 */
export interface HomeWidgetDef {
  id: string
  title: string
}

/** 8 内置卡：默认全显、此序即默认序（上手极简：零配置即完整仪表盘）；活跃项目在栏首（PRD §5-1 三秒可达） */
export const HOME_WIDGETS: readonly HomeWidgetDef[] = [
  { id: 'projects', title: '活跃项目' },
  { id: 'growth', title: '成长统计' },
  { id: 'streak', title: '连击' },
  { id: 'ai', title: '继续上次 AI 会话' },
  { id: 'recent', title: '最近笔记' },
  { id: 'runs', title: '进行中' },
  { id: 'jump', title: '快速跳转' },
  { id: 'today', title: '今日日志' },
]

/** localStorage「nova-home-widgets」的形态：{order:[],hidden:[]} */
export interface HomeWidgetConfig {
  order: string[]
  hidden: string[]
}

export const HOME_WIDGETS_KEY = 'nova-home-widgets'

export function defaultWidgetConfig(): HomeWidgetConfig {
  return { order: HOME_WIDGETS.map(w => w.id), hidden: [] }
}

/**
 * 容错合并（localStorage 存档 → 生效配置）：未知 id 剔除、缺省 id 按默认序补齐、
 * order 去重、hidden 只留已知 id；saved 非法（非对象/坏 JSON 的产物）整体回默认。
 */
export function mergeWidgetConfig(defaults: readonly string[], saved: unknown): HomeWidgetConfig {
  const known = new Set(defaults)
  if (typeof saved !== 'object' || saved === null) return { order: [...defaults], hidden: [] }
  const raw = saved as { order?: unknown; hidden?: unknown }
  const order: string[] = []
  if (Array.isArray(raw.order)) {
    for (const id of raw.order) {
      if (typeof id === 'string' && known.has(id) && !order.includes(id)) order.push(id)
    }
  }
  for (const id of defaults) if (!order.includes(id)) order.push(id)
  const hidden = Array.isArray(raw.hidden)
    ? [...new Set(raw.hidden.filter((id): id is string => typeof id === 'string' && known.has(id)))]
    : []
  return { order, hidden }
}

/** 读取（隐私模式等读不到 / 坏档 = 默认全显，不影响主页可用） */
export function loadWidgetConfig(): HomeWidgetConfig {
  try {
    const raw = localStorage.getItem(HOME_WIDGETS_KEY)
    return mergeWidgetConfig(HOME_WIDGETS.map(w => w.id), raw === null ? null : JSON.parse(raw))
  } catch {
    return defaultWidgetConfig()
  }
}

export function saveWidgetConfig(cfg: HomeWidgetConfig): void {
  try {
    localStorage.setItem(HOME_WIDGETS_KEY, JSON.stringify(cfg))
  } catch {
    // 写不进去就放弃：只是卡片布局偏好
  }
}

// ---------- 日期纯函数（连击 / 周热力 / 本周新增；today/now 注入便于测试） ----------

/** 本地日期 YYYY-MM-DD（不走 toISOString：按 UTC 会跨时区错一天） */
export function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 含 today 在内的最近 n 天日期（升序；跨月/跨年按本地日历算） */
export function lastNDates(n: number, today: Date): string[] {
  const out: string[] = []
  for (let i = n - 1; i >= 0; i--) {
    out.push(localDateStr(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)))
  }
  return out
}

/** 连击天数：从 today 倒数连续写日；今天还没写不打断（当天未结束，从昨天起算） */
export function streakOf(days: ReadonlySet<string>, today: Date): number {
  let n = 0
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  if (!days.has(localDateStr(cursor))) cursor.setDate(cursor.getDate() - 1)
  while (days.has(localDateStr(cursor))) {
    n++
    cursor.setDate(cursor.getDate() - 1)
  }
  return n
}

/** 本周新增篇数（NoteMeta.mtime 秒；now 毫秒注入便于测试） */
export function newThisWeek(metas: readonly { mtime: number }[], now: number): number {
  const weekAgo = Math.floor(now / 1000) - 7 * 24 * 3600
  return metas.filter(m => m.mtime >= weekAgo).length
}
