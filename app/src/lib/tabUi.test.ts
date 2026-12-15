// 运行：node --test src/lib/tabUi.test.ts
// per-tab UI 状态契约（T-128② / AC4）：保存即入内存 map（打字后立刻切签不丢最后光标——
// 切签的 tabUiFlush 只是把同一份 map 落 localStorage，防抖窗口内的写入不依赖 flush 也立即可恢复）、
// patch 部分合并、flush 幂等落盘、重启（新模块实例）读回、LRU 封顶逐旧。
// Node 里补 window/localStorage 最小存根 + register 补 .ts 后缀 resolve 钩子（store.test.ts 同款，
// 静态 import 会先于 stub/register 求值，必须动态）。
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

/** 内存 localStorage：记录 setItem 次数供幂等断言；模块 load 期读不到就当空缓存（可弃缓存口径） */
function makeStorage() {
  const store = new Map<string, string>()
  let writes = 0
  return {
    store,
    writes: () => writes,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      writes++
      store.set(k, v)
    },
  }
}

const g = globalThis as Record<string, unknown>
const storage = makeStorage()
g.window = { setTimeout: (fn: () => void) => setTimeout(fn), clearTimeout: (t: number) => clearTimeout(t) }
g.localStorage = storage
g.setTimeout = g.setTimeout ?? ((fn: () => void) => setTimeout(fn))

import assert from 'node:assert/strict'
import test from 'node:test'

const { tabUiOf, tabUiSave, tabUiFlush } = await import('./tabUi.ts')
const KEY = { root: '/vault', path: 'pages/长文.md' }

test('保存即入内存 map：打字后立刻切签（未 flush）也能读回最后光标', () => {
  tabUiSave(KEY.root, KEY.path, { anchor: 5707, head: 5753 })
  const ui = tabUiOf(KEY.root, KEY.path)
  assert.equal(ui.anchor, 5707)
  assert.equal(ui.head, 5753)
  assert.equal(ui.scroll, 0)
})

test('patch 部分合并：滚动与光标各自记录互不覆盖', () => {
  tabUiSave(KEY.root, 'pages/另篇.md', { scroll: 11239 })
  tabUiSave(KEY.root, 'pages/另篇.md', { anchor: 42, head: 42 })
  const ui = tabUiOf(KEY.root, 'pages/另篇.md')
  assert.equal(ui.scroll, 11239)
  assert.equal(ui.anchor, 42)
})

test('flush 落盘 + 新模块实例（重启）读回；空 flush 不重复写', () => {
  tabUiSave(KEY.root, KEY.path, { anchor: 5707, head: 5753, scroll: 11239 })
  const before = storage.writes()
  tabUiFlush()
  assert.equal(storage.writes(), before + 1)
  const raw = JSON.parse(storage.getItem('nova-tabui') ?? '[]') as [string, { anchor: number }][]
  const hit = raw.find(([k]) => k === '/vault|pages/长文.md')
  assert.ok(hit, '落盘含长文条目')
  assert.equal(hit[1].anchor, 5707)
  // 幂等：无脏项的 flush 不再写
  tabUiFlush()
  assert.equal(storage.writes(), before + 1)
})

test('LRU 封顶：最旧条目被逐出，最近的保留', async () => {
  const { tabUiOf: of2, tabUiSave: save2, tabUiFlush: flush2 } = await import('./tabUi.ts?lru')
  for (let i = 0; i < 500; i++) save2('/v', `p/${i}.md`, { anchor: i })
  save2('/v', 'p/kept.md', { anchor: 999 })
  assert.equal(of2('/v', 'p/kept.md').anchor, 999)
  assert.equal(of2('/v', 'p/0.md').anchor, -1, '最旧条目已逐出')
  assert.doesNotThrow(() => flush2())
})

test('读不存在的条目给空值（-1 不恢复）', () => {
  assert.equal(tabUiOf('/nope', 'x.md').anchor, -1)
})
