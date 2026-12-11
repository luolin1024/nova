/**
 * 大纲/搜索/引用的标题跳转定位（打磨六波 2 从 MarkdownEditor 抽出的纯函数）：
 * 文本匹配按 trim 口径（Markdown 标题行常带尾随空格），同名标题取光标之后的第一个、到末尾回绕到第一个。
 */
import type { Node as PmNode } from '@milkdown/kit/prose/model'

/** 返回该标题的正文位置（TextSelection 可用坐标）；没有匹配返回 null */
export function findHeadingPos(doc: PmNode, want: string, cursor: number): number | null {
  const text = want.trim()
  const positions: number[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'heading' && node.textContent.trim() === text) positions.push(pos + 1)
  })
  if (positions.length === 0) return null
  return positions.find(p => p > cursor) ?? positions[0]
}
