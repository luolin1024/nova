/**
 * 最近打开（T-62 SRCH-HIST-01）：打开笔记时记录路径，内存态 + localStorage 双持。
 * 只存本机（与 searchHistory 同口径：不进遥测、不进任何同步通道，零查询词采集）。
 */

const KEY = 'nova-recent-opens'
export const RECENT_MAX = 8

/** 纯函数：新路径置顶、去重、截断；空路径忽略 */
export function pushRecentOpen(list: readonly string[], path: string, max = RECENT_MAX): string[] {
  if (!path) return [...list]
  return [path, ...list.filter(p => p !== path)].slice(0, max)
}

export function loadRecentOpens(): string[] {
  try {
    const raw = localStorage.getItem(KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : []
  } catch {
    return [] // 隐私模式等读不到：只是没有最近打开，不影响其他功能
  }
}

export function saveRecentOpens(list: readonly string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, RECENT_MAX)))
  } catch {
    // 写不进去就放弃：只是便利功能
  }
}

/** 打开即记录（store.openPath 调用；工具伪标签不算笔记，由调用方排除） */
export function rememberRecentOpen(path: string): void {
  if (!path) return
  saveRecentOpens(pushRecentOpen(loadRecentOpens(), path))
}
