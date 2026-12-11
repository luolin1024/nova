import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { mdHrefTarget } from '../lib/assets'

/**
 * `[[双链]]`、行内 md 链接与 `#标签` 的所见即所得装饰（源码仍是原始文本）。
 * 双链：括号隐藏，目标（有别名时只显示别名）渲染为功能蓝文本，点击按目标名打开笔记；
 *       目标不在已知标题里 = 未解析，渲染为虚线 + 警告色。
 *       光标贴着某条双链时该链接显示原文（不隐藏括号）——隐藏括号会把 DOM 光标吸附进胶囊，
 *       续输的文字会落进链接里（N2）；移开光标即恢复所见即所得。
 * md 链接（ADR-058）：Milkdown 已把 `[文字](x.md)` 解析为 link mark——href 判库内 .md 时
 *       整段文字渲染为同款胶囊（brand 色、悬空虚线），点击与 [[ ]] 同一打开链路；
 *       http(s) 等外部链接保持既有 <a> 样式不装饰。
 * 标签：`#标签` 渲染为胶囊。
 * ponytail: 全文档文本扫描 O(n) 且每次视图更新重算（含纯选区事务），万级长文需改为增量装饰。
 */

const WIKI = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g
/** 与 lib/links.ts 的 TAG_RE 同一语义（Rust 侧解析器一致）：# 前必须是空白或行首 */
const TAG = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu

const key = new PluginKey('NOVA_WIKI_PILL')
/** 每个编辑器实例的胶囊点击处理方（按视图登记）：主编辑器与多分屏各自一份，点击落在哪个视图就路由给谁 */
const openHandlers = new Map<EditorView, (name: string) => void>()
/** 已知笔记标题（小写），用来区分已解析 / 未解析链接 */
let known = new Set<string>()

/** 视图创建后登记：胶囊点击后按标题打开目标笔记。分屏多实例互不串线（A2 根因修复：
 * 旧实现是数组 + 「最后一个登记的生效」，多窗格下会把主区点击路由给别的窗格的处理方） */
export function setWikiOpenHandler(view: EditorView, fn: (name: string) => void): void {
  openHandlers.set(view, fn)
}

export function setWikiTitles(titles: string[]) {
  known = new Set(titles.map(t => t.trim().toLowerCase()))
  // 标题变化（如补全里新建了笔记）后让装饰重算：一次不改文档的事务即可
  for (const v of openHandlers.keys()) v.dispatch(v.state.tr.setMeta(key, true))
}

/** 编辑器开始销毁时同步注销（视图与其处理方一并）。销毁本身是异步的，晚一步就可能把事务派发给上下文已经拆掉的视图 */
export function forgetWikiView(view: EditorView) {
  openHandlers.delete(view)
}

function decorate(text: string, pos: number, out: Decoration[], sel: { from: number; to: number } | null) {
  const links: [number, number][] = []
  WIKI.lastIndex = 0
  for (let m = WIKI.exec(text); m; m = WIKI.exec(text)) {
    const from = m.index
    const to = from + m[0].length
    const target = m[1].trim()
    const alias = m[2]
    links.push([from, to])
    // 光标贴着这条双链（正在编辑它）时不隐藏括号、不渲染胶囊：隐藏的 ]] 是 display:none，
    // 浏览器会把贴边光标吸附进胶囊，续输的文字落进链接里（N2 根因）。编辑态显示原文，移开光标恢复所见即所得
    if (sel && sel.from <= pos + to && sel.to >= pos + from) continue
    const resolved = known.has(target.split('#')[0].trim().toLowerCase())
    const pillFrom = alias === undefined ? from + 2 : to - 2 - alias.length
    out.push(Decoration.inline(pos + from, pos + pillFrom, { class: 'wiki-hide' }))
    out.push(Decoration.inline(pos + to - 2, pos + to, { class: 'wiki-hide' }))
    if (pillFrom < to - 2) {
      out.push(
        Decoration.inline(pos + pillFrom, pos + to - 2, {
          class: resolved ? 'wiki-pill' : 'wiki-pill wiki-unresolved',
          'data-target': target,
        }),
      )
    }
  }
  TAG.lastIndex = 0
  for (let m = TAG.exec(text); m; m = TAG.exec(text)) {
    // Obsidian 语义：纯数字不是标签（#123 不算，#12a 算）
    if (/^\p{N}+$/u.test(m[1])) continue
    const from = m.index + m[0].indexOf('#')
    const to = from + 1 + m[1].length
    if (links.some(([a, b]) => from < b && to > a)) continue
    out.push(Decoration.inline(pos + from, pos + to, { class: 'nova-tag' }))
  }
}

/** 深度优先遍历文本节点；行内代码与代码块内不做装饰 */
function walk(node: ProseNode, pos: number, inCode: boolean, out: Decoration[], sel: { from: number; to: number } | null) {
  if (node.isText) {
    // Milkdown 行内码的 mark 类型名是 inlineCode（parseDOM tag "code"）——只判 'code' 永远
    // 不中，行内代码里的 [[…]] 会被误装饰成胶囊（ADR-045 编辑器侧缺口）
    if (!node.text || inCode || node.marks.some(m => m.type.name === 'inlineCode')) return
    // ADR-058：link mark 的 href 指向库内 .md 时按双链胶囊装饰（整段文字一个胶囊，点击同链路）
    const link = node.marks.find(m => m.type.name === 'link')
    if (link) {
      const target = mdHrefTarget(String(link.attrs.href ?? ''))
      if (target) {
        const resolved = known.has(target.split('#')[0].trim().toLowerCase())
        out.push(
          Decoration.inline(pos, pos + node.nodeSize, {
            class: resolved ? 'wiki-pill' : 'wiki-pill wiki-unresolved',
            'data-target': target,
          }),
        )
      }
      return
    }
    decorate(node.text, pos, out, sel)
    return
  }
  const code = inCode || node.type.name === 'code_block'
  let off = pos + 1
  node.forEach(child => {
    walk(child, off, code, out, sel)
    off += child.nodeSize
  })
}

function build(state: EditorState): DecorationSet {
  // 选区随装饰一起算（PM 每次视图更新都会重取 decorations，含纯选区事务）：编辑中的链接显示原文
  const sel = { from: state.selection.from, to: state.selection.to }
  const decos: Decoration[] = []
  // 顶层子节点从位置 0 起依次排开；每个节点的「开口」占 1 位，所以它的内容从 pos + 1 开始
  let pos = 0
  state.doc.forEach(child => {
    walk(child, pos, false, decos, sel)
    pos += child.nodeSize
  })
  return DecorationSet.create(state.doc, decos)
}

/** mousedown 时刻命中的胶囊（A2 根因修复）：按下落进胶囊会把光标放进链接里，N2 的
 * 「光标贴着链接显示原文」规则随选区事务摘掉胶囊装饰 → span 被销毁 → mouseup/click 的
 * target 退化到 body，handleClick 里 closest('.wiki-pill') 永远扑空（双链点击失效）。
 * 所以在 mousedown 记下目标，click（mouseup 落点 ≈ down 落点才触发）时按记录路由。 */
let pendingWiki: { view: EditorView; name: string } | null = null

export const wikiDecorations = $prose(
  () =>
    new Plugin({
      key,
      props: {
        decorations: build,
        handleDOMEvents: {
          mousedown: (view, event) => {
            const name = ((event.target as HTMLElement | null)?.closest?.('.wiki-pill') as HTMLElement | null)?.dataset.target
            pendingWiki = name && openHandlers.has(view) ? { view, name } : null
            return false
          },
        },
        handleClick: view => {
          const hit = pendingWiki
          pendingWiki = null
          if (!hit || hit.view !== view) return false
          const handler = openHandlers.get(view)
          if (!handler) return false
          handler(hit.name)
          return true
        },
      },
    }),
)
