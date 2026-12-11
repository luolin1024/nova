/**
 * 命令面板搜索历史（C8①）：最近 N 条查询词，只存本机 localStorage，零外发
 *（与 `18` 数据安全口径一致：查询词不进遥测、不进任何同步通道）。
 */

const KEY = 'nova-search-history'
export const HISTORY_MAX = 10

/** 纯函数：新的查询词置顶、去重、截断；空白词忽略 */
export function pushSearchHistory(list: readonly string[], q: string, max = HISTORY_MAX): string[] {
  const text = q.trim()
  if (!text) return [...list]
  return [text, ...list.filter(x => x !== text)].slice(0, max)
}

export function loadSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, HISTORY_MAX) : []
  } catch {
    return [] // 隐私模式等读不到：只是没有历史，不影响搜索
  }
}

export function saveSearchHistory(list: readonly string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, HISTORY_MAX)))
  } catch {
    // 写不进去就放弃：历史只是便利功能
  }
}
