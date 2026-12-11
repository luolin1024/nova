/**
 * 任务清单的纯逻辑（工作模式重构 PRD §0.6）：笔记勾选项的勾选回写。
 * 勾选回写 = 读盘现取内容 → 翻转目标行的勾选标记 → 经 saveNote 哈希链写回
 * （保存落点每次现取，0h F1 教训；重索引后 index.db 的 todos 自动跟上）。
 */

/** 翻转第 line 行（0 起）的 `- [ ]` ↔ `- [x]`；该行不是勾选行（已被外部改动）返回 null */
export function flipCheckline(content: string, line: number): string | null {
  const lines = content.split('\n')
  const target = lines[line]
  if (target === undefined) return null
  const flipped = target.replace(/^(\s*(?:[-*+]) \[)( |x|X)(\])/, (_, head, mark, tail) => `${head}${mark === ' ' ? 'x' : ' '}${tail}`)
  if (flipped === target) return null
  lines[line] = flipped
  return lines.join('\n')
}
