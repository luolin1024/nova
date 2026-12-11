import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, TextSelection, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { findMatches, type FindRange } from '../lib/findMatch.ts'

/**
 * 文内查找（Ctrl+F）：查询词高亮 + 逐个跳转。装饰与 wikiDecorations 同一范式——
 * 全文扫描文本节点，命中处 `Decoration.inline`；跳转选中命中处并显式 DOM 滚动（PM 事务级
 * scrollIntoView 以持有焦点为前提，焦点在查找框里时不滚——打磨六波 4 的跳转修复）。
 * 统计不走装饰回调的副作用：装饰重算属于每个视图自身，主编辑器与分屏、以及异步销毁的旧视图
 * 都会竞争最后写入；统计一律从激活视图（焦点优先，回落最早登记）的文档直接算出（真机狗粮 P1 的根因）。
 * ponytail: 全文档逐节点 indexOf 扫描 O(n)，万级长文需换增量装饰。
 */

export interface FindStats {
  /** 命中总数 */
  total: number
  /** 当前命中（0 起）；无命中时为 -1 */
  active: number
}

interface FindState {
  query: string
  active: number
}

const key = new PluginKey('NOVA_FIND')
const views = new Set<EditorView>()
let find: FindState | null = null
/** 激活视图文档里的全部命中（文档坐标）；查询为空或没有编辑器时为空 */
let matches: FindRange[] = []

/**
 * 当前窗格的编辑器视图（打磨六波 4：查找跟随激活窗格）：焦点所在视图优先（分屏/主区谁有焦点查谁），
 * 没有视图持焦点（焦点在查找输入框等）回落最早登记且未销毁的那个（主区编辑器）。
 */
export function activeView(): EditorView | null {
  let first: EditorView | null = null
  for (const v of views) {
    if (v.isDestroyed) continue
    first ??= v
    try {
      if (v.hasFocus()) return v
    } catch {
      // 假视图（单测）没有 hasFocus：按登记序
    }
  }
  return first
}

/** 兼容旧口径的视图入口（同 activeView） */
function view(): EditorView | null {
  return activeView()
}

/** 激活视图的滚动容器视口矩形（DocFind 浮层锚点：跟随激活窗格右上角）；没有编辑器返回 null */
export function activePaneRect(): { top: number; right: number } | null {
  const v = view()
  if (!v) return null
  let dom: HTMLElement | null = null
  try {
    dom = v.dom as HTMLElement
  } catch {
    return null
  }
  if (!dom?.getBoundingClientRect) return null
  for (let p: HTMLElement | null = dom.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if (oy === 'auto' || oy === 'scroll') {
      const r = p.getBoundingClientRect()
      return { top: r.top, right: r.right }
    }
  }
  return null
}

/** 让装饰重算：一次不改文档的事务广播给所有登记的视图；销毁中的视图跳过且不中断其余视图 */
function refresh() {
  views.forEach(v => {
    if (v.isDestroyed) return
    try {
      v.dispatch(v.state.tr.setMeta(key, true))
    } catch {
      // 视图正在拆除（编辑器重建的异步销毁窗口）：跳过即可
    }
  })
}

/** 按当前查询从给定状态重算命中；同时把 active 夹回有效区间 */
function collect(state: EditorState): FindRange[] {
  const out: FindRange[] = []
  if (find?.query) {
    let pos = 0
    state.doc.forEach(child => {
      walk(child, pos, false, find!.query, out)
      pos += child.nodeSize
    })
  }
  return out
}

/** 统计与跳转的唯一事实来源：从激活视图当前文档直接算，不依赖装饰回调是否被调度过 */
function recompute() {
  const v = view()
  if (v) adopt(v.state)
  else {
    matches = []
    if (find) find.active = -1
  }
}

/** 采纳一份文档的命中为当前统计（active 夹回有效区间） */
function adopt(state: EditorState): void {
  matches = collect(state)
  if (find) find.active = matches.length ? Math.min(Math.max(find.active, 0), matches.length - 1) : -1
}

/** 深度优先遍历文本节点；行内代码与代码块内不查找（同 wikiDecorations 口径） */
function walk(node: ProseNode, pos: number, inCode: boolean, query: string, out: FindRange[]) {
  if (node.isText) {
    if (node.text && !inCode && !node.marks.some(m => m.type.name === 'inlineCode')) {
      out.push(...findMatches(node.text, query, pos))
    }
    return
  }
  const code = inCode || node.type.name === 'code_block'
  let off = pos + 1
  node.forEach(child => {
    walk(child, off, code, query, out)
    off += child.nodeSize
  })
}

function build(state: EditorState): DecorationSet {
  // 纯函数：只按本视图自己的文档画装饰，不回写模块命中（那是 recompute 的职责）
  const ms = collect(state)
  const active = find && find.active >= 0 && find.active < ms.length ? find.active : -1
  const decos = ms.map((m, i) =>
    Decoration.inline(m.from, m.to, { class: i === active ? 'nova-find-active' : 'nova-find-hit' }),
  )
  return DecorationSet.create(state.doc, decos)
}

export const findDecorations = $prose(
  () =>
    new Plugin({
      key,
      view(view) {
        views.add(view)
        return {
          destroy() {
            views.delete(view)
          },
        }
      },
      props: { decorations: build },
      // 查找开启期间文档被编辑：命中坐标随事务重算，findStep 不会拿着旧坐标越界（验收打回②）。
      // 只认激活视图的事务（oldState 即激活视图当前态）；别的窗格里的编辑不接管统计。
      state: {
        init: () => null,
        apply: (tr, _value, oldState, newState) => {
          if (tr.docChanged && find && view()?.state === oldState) adopt(newState)
          return null
        },
      },
    }),
)

/** 编辑器开始销毁时同步注销（销毁是异步的，晚一步就会把事务派发给正在拆除的视图） */
export function forgetFindView(view: EditorView): void {
  views.delete(view)
}

function stats(): FindStats {
  return { total: matches.length, active: find?.query ? find.active : -1 }
}

/** 设置查询词（空串 = 清除）；返回命中统计 */
export function setFindQuery(query: string): FindStats {
  const q = query.trim()
  if (!q) {
    clearFind()
    return { total: 0, active: -1 }
  }
  const keep = find?.query === q ? (find?.active ?? 0) : 0
  find = { query: q, active: keep }
  recompute()
  refresh()
  return stats()
}

/** 跳到下/上一个命中：选中并滚进视口；返回命中统计。没有编辑器或没有命中时原样返回 */
export function findStep(delta: 1 | -1): FindStats {
  const v = view()
  if (!v || !find || matches.length === 0) return stats()
  find.active = (find.active + delta + matches.length) % matches.length
  const m = matches[find.active]
  // 选中命中处；滚动显式走 DOM——PM 事务的 scrollIntoView 以「编辑器持有焦点」为前提，
  // 焦点在查找输入框里时它会被静默跳过（打磨六波 4 跳转不动的根因，与大纲点击同因）
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, m.from, m.to)))
  try {
    const at = v.domAtPos(m.from)
    const el = at.node instanceof Element ? at.node : at.node.parentElement
    el?.scrollIntoView({ block: 'center' })
  } catch {
    // 命中处恰被并发编辑移除：装饰与统计随后随事务重算，这里不滚动即可
  }
  refresh()
  return stats()
}

/** 清除查找态：装饰与高亮一并撤掉 */
export function clearFind(): void {
  if (!find) {
    matches = []
    return
  }
  find = null
  matches = []
  refresh()
}
