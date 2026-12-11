// 标签组布局持久化（工作模式重构 PRD §2：布局只含笔记标签；0aa 的会话标签键随会话标签制一并废除）。
// 本文件是纯逻辑（落盘键映射 + 还原校验），UI/时序在 store.ts（rememberLayout / openVault）。

import type { TabLayout } from './backend'

/** 工具伪标签（统一标签页架构 2026-12-10 负责人裁定）：六钮全部开标签——
 *  path = `tool:<kind>`，kind ∈ ai/timers/todos/home/graph + 贡献视图键（projects/learning…）。
 *  与 web: 同为会话态：不写标签级 history、不入落盘布局 */
export const TOOL_PREFIX = 'tool:'
export const isToolPath = (path: string): boolean => path.startsWith(TOOL_PREFIX)
export const toolKind = (path: string): string => path.slice(TOOL_PREFIX.length)

/** 工具标签的标题（标签条 titleOf 用）；贡献视图键不在表里时直接用键名 */
export const TOOL_LABELS: Record<string, string> = {
  ai: 'AI助手',
  timers: '定时任务',
  todos: '任务清单',
  home: '主页',
  graph: '全局图谱',
  projects: '项目',
  learning: '学习',
  hub: '信息中心',
}

/** 还原计划里的一条：按路径重建标签 */
export type RestoredTab = string

export interface RestorePlan {
  tabs: RestoredTab[]
  active: RestoredTab | null
  split: RestoredTab[]
  splitActive: RestoredTab | null
}

/** 遗留键（0aa 的 convid/<id> / conv/<tabId>）：布局里遇到一律摘除（会话不再是标签） */
function parseKey(key: string, notePaths: Set<string>): string | null {
  if (key.startsWith('convid/') || key.startsWith('conv/')) {
    console.debug(`[tabLayout] 布局里的会话键已废弃（工作模式重构），摘除：${key}`)
    return null
  }
  // 笔记键：磁盘上已不在清单里的（被删/被外部移走）静默摘除
  if (!notePaths.has(key)) {
    console.debug(`[tabLayout] 恢复布局时笔记已不存在，摘除标签：${key}`)
    return null
  }
  return key
}

/**
 * 校验并解析一份落盘布局：被删笔记 / 遗留会话键静默摘除；
 * 活动指针落在被摘除的键上时清空（不算错）。返回的清单保持落盘顺序。
 */
export function restoreLayout(layout: TabLayout, notePaths: Set<string>): RestorePlan {
  const tabs = layout.tabs.map(k => parseKey(k, notePaths)).filter((t): t is string => t !== null)
  const split = layout.split.map(k => parseKey(k, notePaths)).filter((t): t is string => t !== null)
  const active = layout.active ? parseKey(layout.active, notePaths) : null
  const splitActive = layout.split_active ? parseKey(layout.split_active, notePaths) : null
  // 活动指针必须指向还存在的标签（主列/右列各自核对自己的清单）
  return {
    tabs,
    active: active && tabs.includes(active) ? active : null,
    split,
    splitActive: splitActive && split.includes(splitActive) ? splitActive : null,
  }
}

/** 当前标签条状态 → 落盘布局（store.rememberLayout 的纯映射，测试直接打这里）。
 *  布局只含笔记标签：web: 网页伪标签是会话态（REBUILD-PLAN v2 阶段 1），一律不入盘 */
export function buildTabLayout(
  tabs: { id: number; path: string }[],
  activeId: number | null,
  splitPaths: string[],
  splitActive: string | null,
): TabLayout {
  const notes = tabs.filter(t => !t.path.startsWith('web:') && !isToolPath(t.path))
  const keys = notes.map(t => t.path)
  const active = notes.find(t => t.id === activeId)?.path ?? null
  return { tabs: keys, active, split: splitPaths, split_active: splitActive }
}
