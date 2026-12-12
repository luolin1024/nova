/**
 * TOC（T-49）纯函数：`[toc]` 标记识别与目录条目收集。
 * Crepe 的 remark 把 `[toc]` 解析为普通段落文本（无专门节点），目录渲染是装饰层
 * （components/editorToc.ts）；本文件只做无 DOM 的判定与收集，供装饰层与单测共用。
 */
import type { Node as PmNode } from '@milkdown/kit/prose/model'

/** 段落整行是否是 TOC 标记：首尾空白与大小写都宽容（GitHub / Typora 口径） */
export function isTocLine(text: string): boolean {
  return text.trim().toLowerCase() === '[toc]'
}

export interface TocEntry {
  /** 标题级别 1-6（h1..h6） */
  level: number
  /** 标题文本（trim 口径，与 lib/jumpHeading 的跳转匹配一致） */
  text: string
}

/** 按文档顺序收集全部标题；空标题也收（跳转时 findHeadingPos 同样按文本匹配，空对空无副作用） */
export function collectTocEntries(doc: PmNode): TocEntry[] {
  const out: TocEntry[] = []
  doc.descendants(node => {
    if (node.type.name === 'heading') out.push({ level: Number(node.attrs.level) || 1, text: node.textContent.trim() })
  })
  return out
}
