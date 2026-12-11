/**
 * MarkdownEditor 输入打磨的纯逻辑：双链补全的选区计算、全角括号识别。
 */

/**
 * 双链补全确认的选区计算：删光标前 `deleteBefore` 个字符（`[[query`），在原处插入 `text`。
 * 插入必须走 PM 事务（execCommand 会被 wiki-hide 装饰切碎的 DOM 文本节点把插入点骗到 ]] 前），
 * 事务之后光标要显式落在插入文本末尾之后——三个位置都由这里给出唯一答案。
 */
export function wikiInsertRange(
  cursor: number,
  deleteBefore: number,
  text: string,
): { from: number; to: number; cursorAfter: number } {
  const from = Math.max(0, cursor - deleteBefore)
  return { from, to: cursor, cursorAfter: from + text.length }
}

/** 文本里所有连续全角「【【」的码元区间（不重叠）；单个【与【标题】这类正常全角括号不动 */
export function findFullwidthDouble(text: string): [number, number][] {
  const out: [number, number][] = []
  for (let i = text.indexOf('【【'); i >= 0; i = text.indexOf('【【', i + 2)) out.push([i, i + 2])
  return out
}
