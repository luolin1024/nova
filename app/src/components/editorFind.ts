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
 * 查找态按文档隔离（T-128② per-tab）：每篇文档有自己的 {query, active}，编辑器视图装载时按
 * 文档路径登记键——切签即切到那篇自己的查找态，新挂载的编辑器只采用自己键的状态，绝不吃别的签的。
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
/** 视图登记：视图 → 所属文档路径（'' = 插件加载瞬间的未键控兜底，registerFindView 随即覆写） */
const views = new Map<EditorView, string>()
/** 每篇文档自己的查找态（键 = 文档路径；会话内保留，切签即切换、切回即恢复） */
const finds = new Map<string, FindState>()
/** 激活视图文档里的全部命中（文档坐标）；查询为空或没有编辑器时为空 */
let matches: FindRange[] = []

/**
 * 当前窗格的编辑器视图（打磨六波 4：查找跟随激活窗格）：焦点所在视图优先（分屏/主区谁有焦点查谁），
 * 没有视图持焦点（焦点在查找输入框等）回落最早登记且未销毁的那个（主区编辑器）。
 */
export function activeView(): EditorView | null {
  let first: EditorView | null = null
  for (const v of views.keys()) {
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

/** 激活视图的滚动容器视口矩形（DocFind 浮层锚点：跟随激活窗格右上角）；没有编辑器返回 null */
export function activePaneRect(): { top: number; right: number } | null {
  const v = activeView()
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
  views.forEach((_, v) => {
    if (v.isDestroyed) return
    try {
      v.dispatch(v.state.tr.setMeta(key, true))
    } catch {
      // 视图正在拆除（编辑器重建的异步销毁窗口）：跳过即可
    }
  })
}

/** 按给定查找态从指定状态重算命中 */
function collect(state: EditorState, f: FindState | null): FindRange[] {
  const out: FindRange[] = []
  if (f?.query) {
    let pos = 0
    state.doc.forEach(child => {
      walk(child, pos, false, f.query, out)
      pos += child.nodeSize
    })
  }
  return out
}

/** 统计与跳转的唯一事实来源：从激活视图当前文档直接算，不依赖装饰回调是否被调度过 */
function recompute() {
  const v = activeView()
  if (v) adopt(v)
  else matches = []
}

/** 采纳一份文档的命中为当前统计（该篇自己的 active 夹回有效区间） */
function adopt(v: EditorView): void {
  const f = finds.get(views.get(v) ?? '')
  matches = collect(v.state, f ?? null)
  if (f) f.active = matches.length ? Math.min(Math.max(f.active, 0), matches.length - 1) : -1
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
  // 纯函数：只按本视图自己的文档 + 本篇自己的查找态画装饰（per-tab，不吃别的签的）；
  // state → 所属视图 → 键（视图数 ≤ 2，线性扫够用）
  let f: FindState | null = null
  for (const [v, k] of views) {
    if (v.state === state) {
      f = finds.get(k) ?? null
      break
    }
  }
  const ms = collect(state, f)
  const active = f && f.active >= 0 && f.active < ms.length ? f.active : -1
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
        views.set(view, '')
        return {
          destroy() {
            views.delete(view)
          },
        }
      },
      props: { decorations: build },
      // 查找开启期间文档被编辑：命中坐标随事务重算，findStep 不会拿着旧坐标越界（验收打回②）。
      // 只认激活视图的事务（oldState 即激活视图当前态），且只在「这篇自己的查找态在场」时才算
      //（per-tab：没有查找态的文档编辑不做 O(n) 扫描）。
      state: {
        init: () => null,
        apply: (tr, _value, oldState) => {
          const v = activeView()
          if (tr.docChanged && v && v.state === oldState && finds.has(views.get(v) ?? '')) adopt(v)
          return null
        },
      },
    }),
)

/**
 * 编辑器视图就绪：按文档路径键控登记（T-128②），本篇自己的查找态立即生效——
 * 装饰重画、统计切到本篇、浮层（监听 nova:find-refresh）随之对齐。
 */
export function registerFindView(view: EditorView, docPath: string): void {
  views.set(view, docPath)
  refresh()
  recompute()
  window.dispatchEvent(new CustomEvent('nova:find-refresh'))
}

/** 编辑器开始销毁时同步注销（销毁是异步的，晚一步就会把事务派发给正在拆除的视图） */
export function forgetFindView(view: EditorView): void {
  views.delete(view)
}

function stats(): FindStats {
  const v = activeView()
  const f = v ? finds.get(views.get(v) ?? '') : undefined
  return { total: matches.length, active: f?.query ? f.active : -1 }
}

/** 浮层初始化用：读一篇文档的查找态（DocFind 按签重挂载时反映活动签状态） */
export function findStateOf(docPath: string): FindState | null {
  return finds.get(docPath) ?? null
}

/** 浮层挂载 / 视图就绪时重算统计（从激活视图直接算，不依赖装饰回调） */
export function findStatsNow(): FindStats {
  recompute()
  return stats()
}

/** 设置查询词（空串 = 清除）；返回命中统计。写入激活视图所属文档自己的查找态 */
export function setFindQuery(query: string): FindStats {
  const q = query.trim()
  if (!q) {
    clearFind()
    return { total: 0, active: -1 }
  }
  const v = activeView()
  const myKey = (v && views.get(v)) || ''
  const prev = finds.get(myKey)
  finds.set(myKey, { query: q, active: prev?.query === q ? prev.active : 0 })
  recompute()
  refresh()
  return stats()
}

/** 跳到下/上一个命中：选中并滚进视口；返回命中统计。没有编辑器或没有命中时原样返回 */
export function findStep(delta: 1 | -1): FindStats {
  const v = activeView()
  const f = v ? finds.get(views.get(v) ?? '') : undefined
  if (!v || !f) return stats()
  recompute() // 事务后坐标新鲜化（验收②）：命中按当前文档重算，陈旧坐标不再越界
  if (matches.length === 0) return stats()
  f.active = (f.active + delta + matches.length) % matches.length
  const m = matches[f.active]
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

/** 清除查找态：全部文档的装饰与高亮一并撤掉（浮层关闭时调用；切签不清，切回即恢复） */
export function clearFind(): void {
  if (finds.size === 0 && matches.length === 0) return
  finds.clear()
  matches = []
  refresh()
}
