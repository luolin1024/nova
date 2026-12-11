/** 文内查找的匹配核心（`components/editorFind.ts` 的纯函数部分，node --test 直测） */

export interface FindRange {
  from: number
  to: number
}

/** 一段文本里查询词的全部命中（大小写不敏感，位置相对 base）；重叠命中不重叠计数 */
export function findMatches(text: string, query: string, base = 0): FindRange[] {
  const out: FindRange[] = []
  if (!query) return out
  const hay = text.toLowerCase()
  const needle = query.toLowerCase()
  let at = hay.indexOf(needle)
  while (at >= 0) {
    out.push({ from: base + at, to: base + at + needle.length })
    at = hay.indexOf(needle, at + Math.max(1, needle.length))
  }
  return out
}
