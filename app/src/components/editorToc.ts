import { Plugin, PluginKey, TextSelection, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { collectTocEntries, isTocLine, type TocEntry } from '../lib/editorToc'
import { findHeadingPos } from '../lib/jumpHeading'

/**
 * TOC（T-49）：`[toc]` 段落装饰为目录块。纯装饰实现——源码仍是原始文本，序列化输出不变；
 * 光标落在 `[toc]` 段内显示原文可编辑，移开即渲染（与 callout / 双链胶囊编辑态同一口径）。
 * 条目点击 = 跳到对应标题（复用 lib/jumpHeading 的 trim 匹配），滚动走显式 DOM
 * scrollIntoView（PM 事务的 scrollIntoView 在编辑器失焦时会被跳过，见 MarkdownEditor gotoHeading）。
 */

const key = new PluginKey('NOVA_TOC')

function tocWidget(entries: TocEntry[]): () => HTMLElement {
  return () => {
    const nav = document.createElement('nav')
    nav.className = 'nova-toc'
    nav.setAttribute('contenteditable', 'false')
    nav.setAttribute('aria-label', '目录')
    if (entries.length === 0) {
      nav.classList.add('nova-toc-empty')
      nav.textContent = '目录：文中暂无标题'
      return nav
    }
    const title = document.createElement('div')
    title.className = 'nova-toc-title'
    title.textContent = '目录'
    nav.appendChild(title)
    for (const e of entries) {
      const a = document.createElement('a')
      a.className = 'nova-toc-item'
      a.dataset.target = e.text
      // 层级缩进：每级 14px，从 10px 起步
      a.style.paddingLeft = `${(e.level - 1) * 14 + 10}px`
      a.textContent = e.text
      nav.appendChild(a)
    }
    return nav
  }
}

function build(state: EditorState): DecorationSet {
  const sel = state.selection
  const out: Decoration[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'paragraph') return true
    if (!isTocLine(node.textContent)) return true
    const from = pos
    const to = pos + node.nodeSize
    // 光标落进标记段（内容区间 from+1..to-1）= 编辑态：显示原文，不出目录
    if (sel.from <= to - 1 && sel.to >= from + 1) return false
    const entries = collectTocEntries(state.doc)
    out.push(Decoration.node(from, to, { class: 'nova-toc-para' }))
    // 隐藏 `[toc]` 原文（复用 wiki-hide 的 display:none）
    out.push(Decoration.inline(from + 1, from + 1 + node.textContent.length, { class: 'wiki-hide' }))
    // key 带全部条目：标题没变时跨事务复用同一 widget DOM，不闪
    out.push(Decoration.widget(to, tocWidget(entries), { side: 1, key: `toc-${entries.map(e => `${e.level}:${e.text}`).join('\n')}` }))
    return false
  })
  return DecorationSet.create(state.doc, out)
}

/** mousedown 时刻命中的条目（点击会先动光标进标记段触发编辑态、销毁条目 DOM，
 * click 时 target 退化——与双链胶囊同一根因，按下先记下目标） */
let pendingToc: string | null = null

export const tocDecorations = $prose(
  () =>
    new Plugin({
      key,
      props: {
        decorations: build,
        handleDOMEvents: {
          mousedown: (_view, event) => {
            const el = (event.target as HTMLElement | null)?.closest?.('.nova-toc-item') as HTMLElement | null
            pendingToc = el?.dataset.target ?? null
            return false
          },
        },
        handleClick: view => {
          const target = pendingToc
          pendingToc = null
          if (!target) return false
          const pos = findHeadingPos(view.state.doc, target, 0)
          if (pos === null) return false
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)))
          const dom = view.nodeDOM(pos - 1) as HTMLElement | null
          ;((dom?.firstElementChild as HTMLElement | null) ?? dom)?.scrollIntoView({ block: 'center' })
          view.focus()
          return true
        },
      },
    }),
)
