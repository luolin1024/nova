import type { Ctx } from '@milkdown/kit/ctx'
import { remarkPluginsCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core'
import { $nodeSchema, $markSchema } from '@milkdown/kit/utils'

/**
 * 富文本格式扩展（2026-11-30，用户要求对标飞书/Typora）：
 * - 字色：`<span data-nova-color="#e03e3e">文字</span>`（行内 HTML，Obsidian 也能渲染）
 * - 高亮：`<mark data-nova-highlight="#fff3a3">文字</mark>`
 * - 对齐：单行 `<p data-nova-align="center">文字</p>`（仅单行，块级 HTML 在 Milkdown 中不渲染）
 *
 * 落盘是纯 Markdown（行内 HTML 是 CommonMark 的一部分），编辑器内 WYSIWYG。
 * 解析：remark 转换器把分隔标签合并成自定义 mdast 节点；序列化：mark 用 `withMark('html', 开标签)`，
 * 配合自定义 html stringify 处理器补文字与闭标签。
 */

/** 颜色预设（工具条取用） */
export const COLOR_PRESETS = ['#e03e3e', '#f2994a', '#f2c94c', '#27ae60', '#2d9cdb', '#2f80ed', '#9b51e0', '#828282']
export const HIGHLIGHT_PRESETS = ['#fff3a3', '#d3f3ee', '#d9f2d9', '#ffe0e6', '#eae4f7', '#e8e8e8']

const COLOR_RE = /^<span data-nova-color="([^"]+)">$/
const HIGHLIGHT_RE = /^<mark data-nova-highlight="([^"]+)">$/
const ALIGN_FULL_RE = /^<p data-nova-align="(center|right|left)">([\s\S]*)<\/p>$/
const isClose = (v: string, tag: string) => v === `</${tag}>`

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

/**
 * B4 第 4 条：颜色 / 对齐值白名单。笔记文件里的值不可信，
 * 白名单外的颜色 / 对齐一律落回默认，杜绝任意内容拼进 style 与标签属性。
 * 颜色白名单取两份预设的并集（字色 / 高亮的值都只经 style 的 color 与 background-color 面，共用一套安全值）。
 * （渲染侧的内联 style 因此只可能由预设值构成；改成类名渲染属于 B4 后续项，不在本次范围。）
 */
const COLOR_WHITELIST = new Set([...COLOR_PRESETS, ...HIGHLIGHT_PRESETS])
const ALIGN_WHITELIST: Record<string, true> = { left: true, center: true, right: true }
const DEFAULT_COLOR = COLOR_PRESETS[0]
const DEFAULT_HIGHLIGHT = HIGHLIGHT_PRESETS[0]

export const colorOf = (v: string | undefined, fallback: string): string =>
  v !== undefined && COLOR_WHITELIST.has(v) ? v : fallback
export const alignOf = (v: string | undefined): string => (v !== undefined && ALIGN_WHITELIST[v] ? v : 'center')

/** 在同一父节点里把 开标签/文字…/闭标签 合并成一个自定义 mdast 节点；嵌套的标签对递归合并（S22）。导出仅为测试 */
export function mergeSpans(children: MdNode[]): MdNode[] {
  const out: MdNode[] = []
  for (let i = 0; i < children.length; i++) {
    const c = children[i]
    if (c.type !== 'html') {
      out.push(c)
      continue
    }
    const mColor = c.value?.match(COLOR_RE)
    const mHi = c.value?.match(HIGHLIGHT_RE)
    if (mColor || mHi) {
      const tag = mColor ? 'span' : 'mark'
      const type = mColor ? 'novaColor' : 'novaHighlight'
      const data = { color: colorOf(mColor?.[1] ?? mHi?.[1], mColor ? DEFAULT_COLOR : DEFAULT_HIGHLIGHT) }
      const inner: MdNode[] = []
      let j = i + 1
      let closed = false
      let depth = 0
      while (j < children.length) {
        const v = children[j].type === 'html' ? (children[j].value ?? '') : ''
        if (depth === 0 && isClose(v, tag)) {
          closed = true
          break
        }
        // 同名标签按深度配对：内层的开/闭标签留在 inner 里交给递归，不提前截断
        if (v.match(mColor ? COLOR_RE : HIGHLIGHT_RE)) depth++
        else if (depth > 0 && isClose(v, tag)) depth--
        inner.push(children[j])
        j++
      }
      if (closed && inner.some(n => n.type !== 'html')) {
        // 内层的标签对（如字色里的高亮）递归合并，不再留给上层遗漏
        out.push({ type, data, children: mergeSpans(inner) })
        i = j
        continue
      }
    }
    out.push(c)
  }
  return out
}

/** remark 转换器：合并分隔标签、还原对齐行。以 ConfigReady 阶段直接进 remarkPluginsCtx（见 novaFormatConfig） */
const transformerPlugin = function (this: { parse(input: string): unknown }) {
  // unified 冻结时以 remark 处理器自身为 this 调用 attacher（unified lib/index.js freeze()），
  // 借它的 parse 把对齐段落里的纯文本重新按 Markdown 解析——否则链接等行内语法只显示成字面文本（S22）。
  // transformer 运行在 freeze 之后，此时 parse() 内部的 freeze() 直接返回，不会重入。
  const processor = this
  return (tree: unknown) => {
    /** `<p data-nova-align="center">文字</p>` 这类行是 remark 的块级 html 叶子：拆回 paragraph + 行内标签，交给 mergeSpans */
    function expandAlignLeaf(children: MdNode[]): MdNode[] {
      return children.map(c => {
        if (c.type !== 'html' || c.children) return c
        const m = (c.value ?? '').match(ALIGN_FULL_RE)
        if (!m) return c
        // 行内标签拆成 html token，让 mergeSpans 合成 novaColor / novaHighlight；
        // 标签之外的纯文本重新过一次 remark 的 parse（只取段落级行内节点，对齐行里不会出现合法的块级语法）：
        // 链接、加粗等 Markdown 行内语法不再变成字面文本（S22）
        const kids: MdNode[] = []
        for (const seg of m[2].split(/(<[^>]+>)/)) {
          if (!seg) continue
          if (/^<[^/]/.test(seg) || /^<\//.test(seg)) kids.push({ type: 'html', value: seg })
          else {
            // remark 的 Node 与这里的 MdNode 结构兼容，唯 data 类型（Data vs Record）不重合，收一次口
            const root = processor.parse(seg) as MdNode
            kids.push(...(root.children ?? []).flatMap(b => (b.type === 'paragraph' ? (b.children ?? []) : [])))
          }
        }
        return { type: 'novaAlign', data: { align: m[1] }, children: mergeSpans(kids) }
      })
    }
    const walk = (node: MdNode): void => {
      if (node.children) {
        // 先把块级 html 对齐叶子还原为段落，再递归子层、最后在本层合并 span/mark
        if (node.type !== 'paragraph') node.children = expandAlignLeaf(node.children)
        node.children.forEach(walk)
        node.children = mergeSpans(node.children)
      }
    }
    walk(tree as MdNode)
  }
}

// ---------- mdast → ProseMirror ----------

const novaColorMark = $markSchema('novaColor', () => ({
  attrs: { color: { default: '#e03e3e', validate: 'string' } },
  inclusive: false,
  parseDOM: [{ tag: 'span[data-nova-color]', getAttrs: dom => ({ color: (dom as HTMLElement).getAttribute('data-nova-color') ?? '' }) }],
  toDOM: node => ['span', { 'data-nova-color': colorOf(node.attrs.color, DEFAULT_COLOR), style: `color:${colorOf(node.attrs.color, DEFAULT_COLOR)}` }],
  parseMarkdown: {
    match: node => node.type === 'novaColor',
    runner: (state, node, markType) => {
      const color = colorOf(((node.data ?? {}) as Record<string, string>).color, DEFAULT_COLOR)
      state.openMark(markType, { color })
      state.next((node.children ?? []) as never)
      state.closeMark(markType)
    },
  },
  toMarkdown: {
    match: mark => mark.type.name === 'novaColor',
    runner: (state, mark) => {
      state.withMark(mark, 'html', `<span data-nova-color="${colorOf(mark.attrs.color, DEFAULT_COLOR)}">`)
    },
  },
}))

const novaHighlightMark = $markSchema('novaHighlight', () => ({
  attrs: { color: { default: '#fff3a3', validate: 'string' } },
  inclusive: false,
  parseDOM: [{ tag: 'mark[data-nova-highlight]', getAttrs: dom => ({ color: (dom as HTMLElement).getAttribute('data-nova-highlight') ?? '' }) }],
  toDOM: node => ['mark', { 'data-nova-highlight': colorOf(node.attrs.color, DEFAULT_HIGHLIGHT), style: `background-color:${colorOf(node.attrs.color, DEFAULT_HIGHLIGHT)}` }],
  parseMarkdown: {
    match: node => node.type === 'novaHighlight',
    runner: (state, node, markType) => {
      const color = colorOf(((node.data ?? {}) as Record<string, string>).color, DEFAULT_HIGHLIGHT)
      state.openMark(markType, { color })
      state.next((node.children ?? []) as never)
      state.closeMark(markType)
    },
  },
  toMarkdown: {
    match: mark => mark.type.name === 'novaHighlight',
    runner: (state, mark) => {
      state.withMark(mark, 'html', `<mark data-nova-highlight="${colorOf(mark.attrs.color, DEFAULT_HIGHLIGHT)}">`)
    },
  },
}))

const novaAlignSchema = $nodeSchema('novaAlign', () => ({
  attrs: { align: { default: 'center', validate: 'string' } },
  content: 'inline*',
  group: 'block',
  defining: true,
  parseDOM: [{ tag: 'p[data-nova-align]', getAttrs: dom => ({ align: (dom as HTMLElement).getAttribute('data-nova-align') ?? 'center' }) }],
  toDOM: node => ['p', { 'data-nova-align': alignOf(node.attrs.align), style: `text-align:${alignOf(node.attrs.align)}` }, 0],
  parseMarkdown: {
    match: node => node.type === 'novaAlign',
    runner: (state, node, type) => {
      const align = alignOf(((node.data ?? {}) as Record<string, string>).align)
      state.openNode(type, { align })
      state.next((node.children ?? []) as never)
      state.closeNode()
    },
  },
  toMarkdown: {
    match: node => node.type.name === 'novaAlign',
    runner: (state, node) => {
      state.openNode('novaAlign', undefined, { data: { align: alignOf(node.attrs.align) } })
      state.next(node.content)
      state.closeNode()
    },
  },
}))

/** remark-stringify 的处理器状态面（第三参）：handlers + containerPhrasing（state 自带的子节点序列化方法） */
type StrState = {
  handlers: Record<string, (n: MdNode, parent: unknown, state: unknown, info: unknown) => string>
  containerPhrasing: (node: MdNode, info: unknown) => string
}
type StrHandler = (node: MdNode, parent: unknown, state: unknown, info: unknown) => string

/** 自定义 stringify 处理器：带 children 的 html 节点补回文字与闭标签；novaAlign 渲染为 p 标签 */
function injectStringifyHandlers(ctx: Ctx): void {
  const htmlHandler: StrHandler = (node, _parent, state, info) => {
    if (!node.children || node.children.length === 0) return node.value ?? ''
    // 子节点交给 state.containerPhrasing：它会把 info 传给每个子节点的处理器。
    // 逐子节点手工调用漏掉 info 时，link 处理器读 info.before 直接抛 TypeError（B1），
    // 含链接的对齐 / 划字段落从此无法序列化，编辑静默丢失。
    const inner = (state as StrState).containerPhrasing(node, info)
    const open = node.value ?? ''
    const close = `</${open.match(/^<([a-z]+)/)?.[1] ?? 'span'}>`
    return open + inner + close
  }
  const alignHandler: StrHandler = (node, _parent, state, info) => {
    const align = alignOf((node.data as { align?: string } | undefined)?.align)
    const inner = (state as StrState).containerPhrasing(node, info)
    return `<p data-nova-align="${align}">${inner}</p>`
  }
  ctx.update(remarkStringifyOptionsCtx, opts => ({
    ...opts,
    handlers: { ...((opts.handlers as Record<string, unknown>) ?? {}), html: htmlHandler, novaAlign: alignHandler },
  }))
}

/** CSS：编辑器内的 WYSIWYG 呈现（toDOM 已带行内样式，这里只管圆角与内边距） */
export const novaFormatCss = `
.ProseMirror span[data-nova-color] { border-radius: 2px; }
.ProseMirror mark[data-nova-highlight] { border-radius: 2px; padding: 0 2px; }
`

export const novaFormat = [novaColorMark, novaHighlightMark, novaAlignSchema].flat()

/**
 * 必须在 ConfigReady 阶段生效（init / schema 在其后一次性读取并创建 remark 处理器），
 * 所以这条要作为 editor.config 的回调使用，而不是普通插件——
 * 普通插件等 InitReady 后再注册 remark 插件，processor 已建好，转换器永远进不去。
 */
export const novaFormatConfig = (ctx: Ctx): void => {
  injectStringifyHandlers(ctx)
  ctx.update(remarkPluginsCtx, rp => [...rp, { plugin: transformerPlugin, options: {} }])
}

