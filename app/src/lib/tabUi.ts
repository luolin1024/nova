/**
 * per-tab UI 状态（T-128②）：每篇文档自己的滚动位置与光标/选区偏移。
 * 存放 = localStorage 可弃缓存（键 = 库根|文档路径，设备本地，丢了无所谓），条目 LRU 封顶。
 * 保存 = 防抖写（变更驱动）+ tabUiFlush（切签 / beforeunload 强制落盘）；恢复由装载方读回
 * （滚动在 App 的滚动容器、光标在编辑器装载时就地恢复，均带就绪条件，不猜时序）。
 */

export interface TabUiState {
  /** 滚动容器 scrollTop；0 = 顶部（恢复为 no-op） */
  scroll: number
  /** 光标/选区偏移（ProseMirror 文档坐标）；-1 = 从未记录（不恢复） */
  anchor: number
  head: number
}

const STORAGE_KEY = 'nova-tabui'
const CAP = 500
const DEBOUNCE_MS = 300
const EMPTY: TabUiState = { scroll: 0, anchor: -1, head: -1 }

/** Map 迭代序 = 插入序：读/写即挪到末尾，天然构成 LRU */
const map = new Map<string, TabUiState>()
const dirty = new Set<string>()
let timer = 0

try {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (raw) for (const [k, v] of JSON.parse(raw) as [string, TabUiState][]) map.set(k, v)
} catch {
  // 缓存不可读（损坏 / 被禁用）：可弃缓存按空开始
}

const keyOf = (root: string, path: string) => `${root}|${path}`

/** 读一篇的 UI 状态；没有记录给空值（不恢复） */
export function tabUiOf(root: string, path: string): TabUiState {
  return map.get(keyOf(root, path)) ?? EMPTY
}

/** 合并记录一篇的 UI 状态（部分更新）；防抖写盘，切签 / 关窗用 tabUiFlush 强制 */
export function tabUiSave(root: string, path: string, patch: Partial<TabUiState>): void {
  const k = keyOf(root, path)
  const next = { ...(map.get(k) ?? EMPTY), ...patch }
  map.delete(k) // 重插到末尾 = LRU 触碰
  map.set(k, next)
  if (map.size > CAP) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
      dirty.delete(oldest)
    }
  }
  dirty.add(k)
  if (!timer) timer = window.setTimeout(tabUiFlush, DEBOUNCE_MS)
}

/** 把防抖待写立即落盘（切签 / beforeunload 调用；幂等） */
export function tabUiFlush(): void {
  if (timer) {
    window.clearTimeout(timer)
    timer = 0
  }
  if (!dirty.size) return
  dirty.clear()
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...map]))
  } catch {
    // 写不进去（配额 / 被禁用）：可弃缓存放弃即可
  }
}
