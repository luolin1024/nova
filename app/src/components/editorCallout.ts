import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'

/**
 * Obsidian 式 Callout 渲染（T-60）：`> [!type] 自定义标题` 的引用块渲染为带类型图标与配色的
 * 提示块。纯装饰实现——源码仍是原始文本（`[!type]` 保留在正文里），序列化输出不变，落盘语法不丢；
 * 光标落在标记 `[!type]` 上时显示原文可编辑，移开即恢复所见即所得（与双链胶囊同一口径）。
 * 别名归一：summary/tldr→abstract、hint/important→tip、check/done→success、help/faq→question、
 * caution/attention→warning、fail/missing→failure、error→danger、cite→quote；未知类型按 note 降级
 * （图标与配色用 note，标题仍显示用户写的类型名之后的部分）。
 */

const key = new PluginKey('NOVA_CALLOUT')

/** 首段文本 `[!type]` 标记（允许 Obsidian 的折叠后缀 + / -，折叠态不支持，仅识别） */
const MARK = /^\[!([a-zA-Z]+)\]([+-]?)\s*/

type Kind = { icon: string }
/** 每类的内联 SVG（24 viewBox 描边风格，fill=none stroke=currentColor，颜色由 CSS 按 kind 注入） */
const KINDS: Record<string, Kind> = {
  note: { icon: 'M12 4v10m0 0l-4-4m4 4l4-4M5 20h14' },
  abstract: { icon: 'M4 6h16M4 10h16M4 14h10M4 18h7' },
  info: { icon: 'M12 8h.01M11 12h1v5h1M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z' },
  todo: { icon: 'M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9' },
  tip: { icon: 'M9 18h6M10 21h4M12 3a6 6 0 0 1 3 11c-.6.5-1 1-1 2h-4c0-1-.4-1.5-1-2a6 6 0 0 1 3-11Z' },
  success: { icon: 'M8 12l3 3 6-7M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z' },
  question: { icon: 'M9.5 9a2.5 2.5 0 1 1 3.4 2.3c-.7.3-1.4.9-1.4 1.7v.5M12 17h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z' },
  warning: { icon: 'M12 4L2 20h20L12 4Zm0 6v5m0 3h.01' },
  failure: { icon: 'M6 6l12 12M18 6L6 18M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z' },
  danger: { icon: 'M13 2L4 14h6l-1 8 9-12h-6l1-8Z' },
  bug: { icon: 'M8 6h8v5a4 4 0 0 1-8 0V6Zm0 2H4m4 4H3m5 3-3 3m10-12h4m-4 4h5m-5 3 3 3M10 3h4' },
  example: { icon: 'M4 5h6v6H4V5Zm0 8h6v6H4v-6Zm10-8h6v6h-6V5Zm0 8h6v6h-6v-6Z' },
  quote: { icon: 'M7 7h4v6a4 4 0 0 1-4 4M15 7h4v6a4 4 0 0 1-4 4' },
}

/** Obsidian 别名 → 主类型（大小写不敏感在匹配处先转小写） */
const ALIASES: Record<string, string> = {
  summary: 'abstract',
  tldr: 'abstract',
  hint: 'tip',
  important: 'tip',
  check: 'success',
  done: 'success',
  help: 'question',
  faq: 'question',
  caution: 'warning',
  attention: 'warning',
  fail: 'failure',
  missing: 'failure',
  error: 'danger',
  cite: 'quote',
}

function icon(kind: string): string {
  const d = KINDS[kind]?.icon ?? KINDS.note!.icon
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`
}

/** 引用块首段以 `[!type]` 开头时返回 { 标记长度, 归一类型 }；否则 null（普通引用不装饰） */
function calloutHead(quote: ProseNode): { markLen: number; kind: string } | null {
  const first = quote.firstChild
  if (!first || first.type.name !== 'paragraph') return null
  const text = first.firstChild
  if (!text || !text.isText || !text.text) return null
  const m = MARK.exec(text.text)
  if (!m) return null
  const raw = m[1].toLowerCase()
  const kind = ALIASES[raw] ?? (KINDS[raw] ? raw : 'note')
  return { markLen: m[0].length, kind }
}

function build(state: EditorState): DecorationSet {
  const sel = state.selection
  const out: Decoration[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'blockquote') return true
    const head = calloutHead(node)
    if (!head) return true
    // 标记文本的位置：引用块开口 1 位 + 首段开口 1 位 = pos + 2
    const markFrom = pos + 2
    const markTo = markFrom + head.markLen
    // 光标落在标记上：显示原文可编辑（参照 wiki 胶囊的编辑态规则）；两种情况都继续下钻，
    // 嵌套引用里的 callout（`> > [!note]`）也要拿到自己的装饰
    if (sel.from <= markTo && sel.to >= markFrom) return true
    out.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: 'nova-callout',
        'data-callout': head.kind,
      }),
    )
    out.push(Decoration.inline(markFrom, markTo, { class: 'nova-callout-mark' }))
    out.push(
      Decoration.widget(markFrom, () => {
        const el = document.createElement('span')
        el.className = 'nova-callout-icon'
        el.setAttribute('contenteditable', 'false')
        el.innerHTML = icon(head.kind)
        return el
      }),
    )
    // 无自定义标题：补默认标题（类型名），与 Obsidian 行为一致
    const first = node.firstChild!
    if (first.textContent.length === head.markLen) {
      const label = head.kind
      out.push(
        Decoration.widget(markTo, () => {
          const el = document.createElement('span')
          el.className = 'nova-callout-title'
          el.setAttribute('contenteditable', 'false')
          el.textContent = label.charAt(0).toUpperCase() + label.slice(1)
          return el
        }),
      )
    }
    return true
  })
  return DecorationSet.create(state.doc, out)
}

export const calloutDecorations = $prose(
  () =>
    new Plugin({
      key,
      props: {
        decorations: build,
      },
    }),
)
