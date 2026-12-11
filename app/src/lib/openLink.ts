/**
 * 链接路由咽喉点（工作模式重构 PRD §0.7 / REBUILD-PLAN v2 阶段 1）：所有网页链接出口经 openLink 单口。
 * 目的地枚举 browser（应用内浏览器标签，默认）/ system（系统浏览器）；设置项 open_links_in
 * + Shift 点击临时反转（两值枚举下反转 = 取另一目的地）；库内引用一律应用内，不经这里。
 * 阅读视图（fetch 管线）已退役——应用内档 = 真 Chromium 网页标签（persist:web 分区）。
 */
import { backend, type AppSettings } from './backend'
import { openWebTab } from './store'

/** 决策日志（s24.1/s24.2 的断言锚点）：一次网页外开一条，含 Shift 反转标记 */
function logDecision(href: string, dest: AppSettings['open_links_in'], inverted: boolean): void {
  console.info(`[openLink] ${JSON.stringify({ href, dest, inverted })}`)
}

/** 网页链接（http/https）的唯一出口；inverted = 用户按住 Shift（调用方读事件传入） */
export async function openLink(href: string, settings: Pick<AppSettings, 'open_links_in'>, inverted = false): Promise<void> {
  if (!/^https?:\/\//i.test(href)) return
  // 目的地：设置值 + Shift 反转（修订六：两值枚举下反转 = 取另一目的地）
  const dest: AppSettings['open_links_in'] = inverted ? (settings.open_links_in === 'browser' ? 'system' : 'browser') : settings.open_links_in
  logDecision(href, dest, inverted)
  if (dest === 'browser') {
    await openWebTab(href)
    return
  }
  await backend.openExternal(href)
}
