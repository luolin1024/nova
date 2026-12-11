// 运行：node --test src/lib/onboarding.test.ts
//
// T-77 引导纯逻辑：完成派生 / 首次-跳过-重唤出三态 / 气泡一次性 / 显式埋点广播。
// onboarding.ts 的依赖是无扩展名 import（打包器口径），须先 register resolve 钩子才能加载；
// 静态 import 会被提升到 register() 之前执行，因此这里必须动态导入（模块加载边界用例，同 store.test.ts）。
import { register } from 'node:module'
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^[.\\/]/.test(specifier)) {
      try {
        return await nextResolve(specifier + '.ts', context)
      } catch {
        // 不是缺扩展名：按原始错误抛
      }
    }
    throw e
  }
}`),
  import.meta.url,
)

import assert from 'node:assert/strict'
import test from 'node:test'
import type { OnboardState } from './onboarding.ts'

const {
  BUBBLES,
  FRESH,
  TASKS,
  armRoot,
  armedRoot,
  deriveDone,
  isComplete,
  markDone,
  markSeen,
  markTask,
  onExternalMark,
  pendingBubble,
  readOnboard,
  restartOnboarding,
  reveal,
  shouldShowChecklist,
  writeOnboard,
} = await import('./onboarding.ts')

/** Node 无 localStorage：进程内装内存桩，每个用例前重置 */
const g = globalThis as Record<string, unknown>
let mem = new Map<string, string>()
function freshLs(): void {
  mem = new Map()
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
  }
}

type DetectInput = Parameters<typeof deriveDone>[0]
/** 构造 deriveDone 的 store 片段：结构拍平，只带检测用到的三个字段 */
const det = (over: { content?: string; aiAsked?: boolean; graphOpen?: boolean } = {}): DetectInput =>
  ({
    content: over.content ?? '',
    aiSessions: over.aiAsked ? { 1: { messages: [{ role: 'user', content: '问', cites: [] }] } } : {},
    tabs: over.graphOpen ? [{ id: 1, path: 'tool:graph', history: ['tool:graph'], index: 0 }] : [],
  }) as unknown as DetectInput

test('读取容错：无存值 / 坏 JSON → 全新态；未知任务 id 与未知气泡键过滤；skipped 只认布尔真', () => {
  freshLs()
  assert.deepEqual(readOnboard(), FRESH)
  mem.set('nova_onboarding', '{oops')
  assert.deepEqual(readOnboard(), FRESH)
  mem.set('nova_onboarding', JSON.stringify({ done: ['wikilink', 'nope'], skipped: 'yes', seen: ['graph', 42] }))
  const v = readOnboard()
  assert.deepEqual(v.done, ['wikilink'])
  assert.equal(v.skipped, false)
  assert.deepEqual(v.seen, ['graph'])
})

test('完成派生：双链正文 / AI 提问 / 图谱标签各算一项；空白态零误报', () => {
  assert.deepEqual(deriveDone(det()), [])
  assert.deepEqual(deriveDone(det({ content: '见 [[另一篇]]' })), ['wikilink'])
  assert.deepEqual(deriveDone(det({ aiAsked: true })), ['ai'])
  assert.deepEqual(deriveDone(det({ graphOpen: true })), ['graph'])
  assert.deepEqual(deriveDone(det({ content: '[[a]]', aiAsked: true, graphOpen: true })), ['wikilink', 'ai', 'graph'])
})

test('标记幂等：markDone 重复记一次；全部完成才 isComplete', () => {
  let v: OnboardState = FRESH
  v = markDone(v, 'wikilink')
  v = markDone(v, 'wikilink')
  assert.deepEqual(v.done, ['wikilink'])
  assert.equal(isComplete(v), false)
  for (const t of TASKS) v = markDone(v, t.id)
  assert.equal(isComplete(v), true)
})

test('三态①首次：示例库在库且未跳过未完成 → 出现；别的库 / 未挂载 → 不出', () => {
  freshLs()
  armRoot('D:/demo')
  assert.equal(armedRoot(), 'D:/demo')
  const v = readOnboard()
  assert.equal(shouldShowChecklist('D:/demo', 'D:/demo', v), true)
  assert.equal(shouldShowChecklist('D:/demo', 'D:/other', v), false, '清单只挂示例库')
  assert.equal(shouldShowChecklist(null, 'D:/demo', v), false, '没挂载不出（非示例库入口）')
})

test('三态②跳过：落盘后不再出现；重唤出 reveal 清跳过与完成、气泡已看保留', () => {
  freshLs()
  armRoot('D:/demo')
  let v = markDone(readOnboard(), 'search')
  writeOnboard({ ...v, skipped: true })
  v = readOnboard()
  assert.equal(v.skipped, true)
  assert.equal(shouldShowChecklist('D:/demo', 'D:/demo', v), false)
  // 命令面板「重看引导」：清单重新走一遍
  v = reveal(v)
  assert.equal(v.skipped, false)
  assert.deepEqual(v.done, [])
  assert.deepEqual(v.seen, [])
  assert.equal(shouldShowChecklist('D:/demo', 'D:/demo', v), true)
  // 已看完气泡再重唤：气泡已看态保留（讲一次就够）
  v = markSeen(v, 'graph')
  assert.deepEqual(reveal(v).seen, ['graph'])
})

test('三态③全部完成：isComplete → 不再出现；写读往返一致', () => {
  freshLs()
  armRoot('D:/demo')
  let v = FRESH
  for (const t of TASKS) v = markDone(v, t.id)
  writeOnboard(v)
  assert.equal(isComplete(readOnboard()), true)
  assert.equal(shouldShowChecklist('D:/demo', 'D:/demo', readOnboard()), false)
})

test('气泡一次一个：四个主视图各讲一次；笔记标签 / 无标签 / 非引导视图不误报；看过不再讲', () => {
  freshLs()
  let v = FRESH
  assert.equal(pendingBubble('tool:graph', v), 'graph')
  assert.equal(pendingBubble('tool:ai', v), 'ai')
  assert.equal(pendingBubble('tool:todos', v), 'todos')
  assert.equal(pendingBubble('web:https://example.com', v), 'web')
  assert.equal(pendingBubble('notes/a.md', v), null)
  assert.equal(pendingBubble('tool:home', v), null)
  assert.equal(pendingBubble(null, v), null)
  v = markSeen(v, 'graph')
  assert.equal(pendingBubble('tool:graph', v), null)
  // 文案齐备：四视图都有标题与一句话讲解
  for (const k of ['graph', 'ai', 'todos', 'web']) {
    assert.ok(BUBBLES[k]?.title, `缺 ${k} 标题`)
    assert.ok(BUBBLES[k]?.text, `缺 ${k} 讲解`)
  }
})

test('显式埋点：markTask 落盘并广播；退订后不再广播；restartOnboarding 清清单并广播', () => {
  freshLs()
  const hits: number[] = []
  const off = onExternalMark(() => hits.push(hits.length + 1))
  markTask('trash')
  assert.deepEqual(readOnboard().done, ['trash'])
  assert.deepEqual(hits, [1])
  off()
  markTask('search')
  assert.deepEqual(hits, [1], '退订后不再广播')
  assert.deepEqual(readOnboard().done, ['trash', 'search'])
  restartOnboarding()
  assert.deepEqual(readOnboard().done, [])
  assert.equal(readOnboard().skipped, false)
})
