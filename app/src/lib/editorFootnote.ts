/**
 * 脚注（T-49）纯函数：gfm 预设已把 `[^label]` 解析成 footnote_reference 内联原子节点、
 * `[^label]: 内容` 解析成 footnote_definition 块节点（attrs.label；序列化经 remark-gfm 原样
 * 还原语法），这里只提供 label → 定义 / 引用位置的定位，供点击跳转插件与单测共用。
 */
import type { Node as PmNode } from '@milkdown/kit/prose/model'

export const FOOTNOTE_REF_TYPE = 'footnote_reference'
export const FOOTNOTE_DEF_TYPE = 'footnote_definition'

/** 第一个 label 匹配的脚注定义的内容起点（TextSelection 可用坐标）；没有返回 null */
export function findFootnoteDefPos(doc: PmNode, label: string): number | null {
  let hit: number | null = null
  doc.descendants((node, pos) => {
    if (hit === null && node.type.name === FOOTNOTE_DEF_TYPE && node.attrs.label === label) hit = pos + 1
  })
  return hit
}

/** 光标之后第一个引用该 label 的角标位置（到底回绕到第一个，与标题跳转同一口径）；没有返回 null */
export function findFootnoteRefPos(doc: PmNode, label: string, cursor: number): number | null {
  const positions: number[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === FOOTNOTE_REF_TYPE && node.attrs.label === label) positions.push(pos)
  })
  if (positions.length === 0) return null
  return positions.find(p => p > cursor) ?? positions[0]
}
