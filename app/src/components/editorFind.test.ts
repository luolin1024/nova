// 运行：node --test src/components/editorFind.test.ts
// 文内查找四态（有结果 / 高亮 / 上下键跳转 / 无结果）+ 真机狗粮 P1 的两类回归：
// ① 统计不再依赖装饰回调的「最后写入」（旧实现会被后登记的空文档视图覆盖成 无结果）；
// ② 正在销毁的旧视图不拦截 refresh 派发、不参与统计；
// ③ 查找开启期间编辑正文，命中坐标随事务重算，跳转不拿旧坐标越界（验收打回②）。
// 不起 DOM：ProseMirror 的视图契约用最小假视图满足（state / dispatch / isDestroyed），
// 假视图的 EditorState 带 Plugin 实例，事务会真实走 apply 钩子。
// 模块持全局视图登记：每个测试结束把本测试登记的视图全部注销，保持用例间互不污染。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema, Slice, type Node as PmNode } from '@milkdown/kit/prose/model'
import { EditorState, type Plugin, type Transaction } from '@milkdown/kit/prose/state'
import type { DecorationSet, EditorView } from '@milkdown/kit/prose/view'
import { findDecorations, setFindQuery, findStep, clearFind, forgetFindView } from './editorFind.ts'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    text: { group: 'inline' },
  },
})

const docOf = (text: string): PmNode =>
  schema.topNodeType.create(null, [schema.node('paragraph', null, text ? [schema.text(text)] : [])])

interface FakeView {
  readonly state: EditorState
  readonly isDestroyed: boolean
  readonly dispatched: number
}

/** 派发即应用事务的最小假视图；EditorState 带 Plugin 实例（apply 钩子生效），装饰走 props.decorations 直接求值 */
function fakeView(
  inst: FindPlugin,
  text: string,
  opts: { destroyed?: boolean; boom?: boolean; focused?: boolean } = {},
): FakeView {
  let st = EditorState.create({ doc: docOf(text), plugins: [inst as unknown as Plugin] })
  let dispatched = 0
  return {
    get state() {
      return st
    },
    get isDestroyed() {
      return opts.destroyed ?? false
    },
    get dispatched() {
      return dispatched
    },
    // 打磨六波 4：激活视图 = 焦点所在视图；假视图带 hasFocus 桩参与「跟随激活窗格」的判定
    hasFocus() {
      return opts.focused ?? false
    },
    dispatch(tr: Transaction) {
      dispatched++
      if (opts.boom) throw new Error('视图正在拆除')
      st = st.apply(tr)
    },
  }
}

type Deco = { from: number; to: number; type?: { attrs?: { class?: string } } }
type FindPlugin = { spec: { view: (v: EditorView) => { destroy(): void }; props: { decorations: (s: EditorState) => DecorationSet } } }

/** 触发 $prose 懒加载并取到 Plugin 实例（与 milkdown 加载动作相同，ctx 用桩） */
async function loadPlugin(): Promise<FindPlugin> {
  const fakeCtx = {
    wait: async () => {},
    update: (_k: unknown, fn: (ps: unknown[]) => unknown[]) => void fn([]),
  }
  const slice = findDecorations as unknown as {
    (ctx: typeof fakeCtx): () => Promise<void>
    plugin?: () => FindPlugin
  }
  await slice(fakeCtx)()
  const inst = slice.plugin?.()
  assert.ok(inst, '$prose 应已创建 Plugin 实例')
  return inst
}

test('四态：有结果 / 高亮 / 上下键跳转 / 无结果', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    // 有结果 + 高亮
    const main = fakeView(inst, '第二段要被高亮的目标词在这里。')
    reg(main)
    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 }, '主视图文档里应命中 1 处')
    const decos = inst.spec.props.decorations(main.state).find() as Deco[]
    assert.equal(decos.length, 1)
    assert.equal(decos[0].type?.attrs?.class, 'nova-find-active', '唯一命中即当前命中，画 active 高亮')

    // 上下键跳转：两处命中，Enter 走到下一处并选中，末尾回绕，Shift+Enter 退回
    forgetFindView(main as unknown as EditorView)
    clearFind()
    const two = fakeView(inst, '目标词一，目标词二。')
    reg(two)
    assert.deepEqual(setFindQuery('目标词'), { total: 2, active: 0 })
    assert.deepEqual(findStep(1), { total: 2, active: 1 }, '下一个')
    const sel = two.state.selection
    assert.ok(sel.from > 0 && sel.to > sel.from, '跳转后应选中命中处')
    assert.deepEqual(findStep(1), { total: 2, active: 0 }, '末尾回绕')
    assert.deepEqual(findStep(-1), { total: 2, active: 1 }, '上一个')

    // 无结果：装饰为空；空查询 = 清除
    assert.deepEqual(setFindQuery('不存在的词'), { total: 0, active: -1 })
    assert.equal((inst.spec.props.decorations(two.state).find() as Deco[]).length, 0, '无命中时不画装饰')
    assert.deepEqual(setFindQuery('   '), { total: 0, active: -1 }, '空查询 = 清除')
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})

test('回归（狗粮 P1）：后登记的空文档视图不再把统计覆盖成 无结果', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    const main = fakeView(inst, '第二段要被高亮的目标词在这里。')
    const split = fakeView(inst, '') // 分屏打开的第二篇：空文档，后登记
    reg(main)
    reg(split)

    // 旧实现：装饰回调按登记序最后写入 → matches = 分屏的 0 → 显示 无结果
    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 }, '统计应来自主视图的文档')
    assert.equal((inst.spec.props.decorations(split.state).find() as Deco[]).length, 0, '分屏自己的文档没有命中，不画装饰')
    assert.deepEqual(findStep(1), { total: 1, active: 0 }, '跳转按主视图的命中走')
    assert.ok(main.dispatched >= 2, '主视图收到刷新与跳转派发')
    assert.equal(split.dispatched, 2, '分屏只收到两次装饰刷新派发（查询与跳转各一次），选中/重算不经过它')
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})

test('回归（狗粮 P1）：正在销毁的旧视图不拦截刷新派发，也不参与统计', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    const stale = fakeView(inst, '', { destroyed: true, boom: true }) // 已销毁且派发即抛
    const live = fakeView(inst, '目标词在这里。')
    reg(stale)
    reg(live)

    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 }, '销毁中的视图应被跳过，统计来自活视图')
    assert.equal(stale.dispatched, 0, '销毁中的视图不应被派发（更不应让 forEach 中断）')
    assert.deepEqual(findStep(1), { total: 1, active: 0 })

    // MarkdownEditor 清理路径的同步注销（验收打回①调整顺序后真正生效的语义）：摘掉后不再派发、不再参与统计
    const liveDispatches = live.dispatched
    forgetFindView(live as unknown as EditorView)
    assert.deepEqual(setFindQuery('目标词'), { total: 0, active: -1 }, '只剩已销毁视图 = 没有编辑器可查')
    assert.equal(live.dispatched, liveDispatches, '注销后的视图不再收到刷新派发')
    assert.deepEqual(findStep(1), { total: 0, active: -1 })
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})

test('回归（验收②）：查找开启期间编辑正文，命中坐标随事务重算，跳转不抛错且落点新鲜', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    const main = fakeView(inst, '目标词在这里。' + '这一段故意写得很长。'.repeat(20))
    reg(main)
    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 })

    // 编辑事务：整个正文换成极短的、不含查询词的文档——旧坐标 from=1,to=4 已越出新文档边界，
    // 陈旧坐标会让 TextSelection.create 抛 RangeError
    const tr = main.state.tr.replace(0, main.state.doc.content.size, new Slice(docOf('好').content, 0, 0))
    main.dispatch(tr)
    assert.deepEqual(findStep(1), { total: 0, active: -1 }, '编辑后命中应已随事务重算为 0，跳转原样返回而非越界抛错')

    // 再编辑成含查询词的长文：重算后跳转落在新鲜坐标上（不再命中旧位置 1..4）
    const tr2 = main.state.tr.replace(0, main.state.doc.content.size, new Slice(docOf('前缀。目标词挪到了后面。').content, 0, 0))
    main.dispatch(tr2)
    assert.deepEqual(findStep(1), { total: 1, active: 0 }, '新文档命中 1 处')
    const sel = main.state.selection
    assert.equal(sel.from, '前缀。'.length + 1, '跳转选中的是重算后的新鲜坐标')
    assert.equal(sel.to, sel.from + '目标词'.length)
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})

test('打磨六波 4：查找跟随激活窗格——焦点在分屏视图时统计与跳转作用于它，主区不动', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    const main = fakeView(inst, '这里没有那个词。')
    const split = fakeView(inst, '目标词只在分屏这篇里。', { focused: true })
    reg(main)
    reg(split)
    const mainSelBefore = main.state.selection

    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 }, '统计来自持焦点的分屏视图')
    assert.deepEqual(findStep(1), { total: 1, active: 0 })
    const sel = split.state.selection
    assert.ok(sel.from > 0 && sel.to > sel.from, '跳转选中分屏视图里的命中处')
    // 装饰刷新广播到全部视图（当前命中高亮要在每个窗格重画），选区只进分屏：
    // 分屏 = 刷新×2 + 跳转选区×1；主区 = 刷新×2、无跳转
    assert.equal(split.dispatched, 3)
    assert.equal(main.dispatched, 2)
    assert.equal(main.state.selection.eq(mainSelBefore), true, '主区视图不接收跳转选区')
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})

test('打磨六波 4：没有视图持焦点（焦点在查找输入框）→ 回落最早登记的视图（主区）', async () => {
  const inst = await loadPlugin()
  const registered: EditorView[] = []
  const reg = (v: FakeView): void => {
    const ev = v as unknown as EditorView
    registered.push(ev)
    inst.spec.view(ev)
  }
  try {
    const main = fakeView(inst, '目标词在主区。')
    const split = fakeView(inst, '目标词在分屏。')
    reg(main)
    reg(split)
    assert.deepEqual(setFindQuery('目标词'), { total: 1, active: 0 }, '统计回落主区视图的文档')
    assert.deepEqual(findStep(1), { total: 1, active: 0 })
    assert.ok(main.state.selection.from > 0, '跳转落在主区视图')
  } finally {
    registered.forEach(v => forgetFindView(v))
    clearFind()
  }
})
