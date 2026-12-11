/** 模式栏展开态持久化（localStorage 镜像，同 store.ts 主题镜像做法）：'0'=收起；缺省/其他 = 展开 */
const RAIL_WIDE_KEY = 'nova_rail_wide'

/** 中缀截断：过长库名保留头尾，中段以 … 代替（头 ceil((max-1)/2)，尾 floor((max-1)/2)） */
export function midTruncate(s: string, max: number) {
  if (s.length <= max) return s
  const head = Math.ceil((max - 1) / 2)
  return s.slice(0, head) + '…' + s.slice(-max + 1 + head)
}

/** 窄环境（Node 测试/受限 webview）无 localStorage：按默认展开读，写入静默跳过 */
export function readRailWide() {
  try {
    return localStorage.getItem(RAIL_WIDE_KEY) !== '0'
  } catch {
    return true
  }
}

export function writeRailWide(wide: boolean) {
  try {
    localStorage.setItem(RAIL_WIDE_KEY, wide ? '1' : '0')
  } catch {
    // 无 localStorage：跳过持久化
  }
}
