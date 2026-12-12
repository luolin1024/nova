import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import type * as MermaidNS from 'mermaid'

/**
 * ```mermaid 代码块的图渲染（T-60）：装饰实现，源码仍是原始文本，序列化输出不变。
 * 预览渲染在代码块下方（Markdown 是事实来源，图为投影）；光标落进块内 = 编辑源码态，不出预览，
 * 移开即渲染（与双链胶囊编辑态同一口径）。渲染失败降级为错误提示条，代码块本身始终可编辑。
 * 包体红线（动态 import 的理由）：mermaid 静态 import 会整包进主 bundle，必须经 `await import('mermaid')`
 * 首用加载为独立 chunk——静态 import 在此处不可用，这是任务红线不是省事。
 */

const key = new PluginKey('NOVA_MERMAID')

type MermaidModule = typeof MermaidNS
type MermaidApi = MermaidModule['default']
let mod: MermaidModule | null = null
let inited = false
let seq = 0
/** 按源码缓存渲染结果：装饰随事务重建，未变化的块不重复渲染 */
const cache = new Map<string, Promise<{ ok: true; svg: string } | { ok: false; msg: string }>>()

async function load(): Promise<MermaidApi> {
  if (!mod) mod = await import('mermaid')
  if (!inited) {
    mod.default.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict' })
    inited = true
  }
  return mod.default
}

function render(code: string): Promise<{ ok: true; svg: string } | { ok: false; msg: string }> {
  let p = cache.get(code)
  if (!p) {
    if (cache.size > 100) cache.clear() // ponytail: 会话级缓存上限 100 条，超限整体清空；百万行级再改 LRU
    p = (async () => {
      try {
        const mm = await load()
        const { svg } = await mm.render(`nova-mm-${seq++}`, code)
        return { ok: true as const, svg }
      } catch (e) {
        return { ok: false as const, msg: e instanceof Error ? e.message : String(e) }
      }
    })()
    cache.set(code, p)
  }
  return p
}

function widget(code: string): () => HTMLElement {
  return () => {
    const el = document.createElement('div')
    el.className = 'nova-mermaid'
    el.setAttribute('contenteditable', 'false')
    el.textContent = '渲染中…'
    void render(code).then(r => {
      if (!el.isConnected) return // 装饰已随事务重建，结果写进旧节点无害
      if (r.ok) {
        el.classList.add('nova-mermaid-ok')
        el.innerHTML = r.svg
      } else {
        el.classList.add('nova-mermaid-err')
        el.textContent = `Mermaid 语法错误：${r.msg}`
      }
    })
    return el
  }
}

function build(state: EditorState): DecorationSet {
  const sel = state.selection
  const out: Decoration[] = []
  state.doc.descendants((node: ProseNode, pos: number) => {
    if (node.type.name !== 'code_block') return true
    if ((node.attrs.language ?? '') !== 'mermaid') return true
    const from = pos
    const to = pos + node.nodeSize
    // 空块（只写了 ```mermaid 还没写内容）不渲染，避免悬空的错误提示
    if (!node.textContent.trim()) return false
    // 光标在块内 = 编辑源码：不出预览
    if (sel.from <= to && sel.to >= from) return false
    out.push(
      Decoration.widget(to, widget(node.textContent), {
        side: 1,
        // 关键词让 PM 跨事务复用同一 widget DOM：源码没变时预览不闪「渲染中…」
        key: `mermaid-${to}-${node.textContent}`,
      }),
    )
    return false
  })
  return DecorationSet.create(state.doc, out)
}

export const mermaidDecorations = $prose(
  () =>
    new Plugin({
      key,
      props: {
        decorations: build,
      },
    }),
)
