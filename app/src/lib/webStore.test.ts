// 运行：node --test src/lib/webStore.test.ts
//
// 网页伪标签会话态（REBUILD-PLAN v2 阶段 1）：web://state 只镜像本窗已知 key（T-136①
// 分窗口径：web 视图是窗私有的，未知 key 忽略——采纳会造出指向已死视图的幻影标签）、
// closeTab 释放。仓库 node --test 口径（openLink.test.ts 同款）：补 .ts 后缀 resolve 钩子 +
// 浏览器最小存根。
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
const g = globalThis as Record<string, unknown>
g.window = g
g.dispatchEvent = () => true
g.document = { documentElement: { dataset: {} } }
g.matchMedia = () => ({ matches: false })

import assert from 'node:assert/strict'
import test from 'node:test'

// store.ts 依赖浏览器存根先就位，故动态 import（模块装载边界即被测前提，openLink.test.ts 同款）
const store = await import('./store.ts')
const { demo } = await import('./demo.ts')

const webTabs = () => store.getState().tabs.filter(t => t.path.startsWith('web:'))

test('web 会话态（T-136①分窗口径）：已知 key 镜像 + path 跟随；未知 key 忽略；关标签释放', async () => {
  await store.openVault(demo.root)
  const before = store.getState().tabs.length

  // 开网页标签：本窗建标签收口在 openWebTab（demo 后端返回伪 key，无真实视图）
  await store.openWebTab('https://x.com/a')
  const tab = webTabs()[0]!
  const key = store.getState().webTabs[tab.id]!.key
  assert.ok(key, 'webOpen 已返回视图句柄 key')

  // 已知 key：镜像会话态 + 标签 path 跟随（标签条显示名联动）
  store.onWebState({ key, url: 'https://x.com/b', loading: false, title: 'B', canBack: true, canForward: false })
  assert.equal(store.getState().webTabs[tab.id]?.url, 'https://x.com/b')
  assert.equal(store.getState().webTabs[tab.id]?.canBack, true)
  assert.equal(webTabs()[0]?.path, 'web:https://x.com/b')
  assert.equal(webTabs()[0]?.history.length, 1, '导航不写标签级 history（视图内前进后退）')

  // 未知 key（他窗视图 / close 尾流 / 建标签前首帧）：忽略，不采纳成幻影死标签
  store.onWebState({ key: 'w-other-window', url: 'https://y.com', loading: false, title: '', canBack: false, canForward: false })
  assert.equal(store.getState().tabs.length, before + 1, '未知 key 不建标签')
  assert.equal(webTabs().length, 1)

  // 关标签：webTabs 条目随标签一起释放；释放后同 key 事件也不再镜像
  await store.closeTab(tab.id)
  assert.equal(store.getState().webTabs[tab.id], undefined, 'webTabs 条目已释放')
  store.onWebState({ key, url: 'https://x.com/c', loading: false, title: 'C', canBack: false, canForward: false })
  assert.equal(store.getState().tabs.length, before, '释放后不复活标签')
})

test('web 采纳通道（_blank）：web://adopt 建签建条目，后续 web://state 常规镜像', async () => {
  await store.openVault(demo.root)
  const before = store.getState().tabs.length
  await store.onWebAdopt({ key: 'w-blank', url: 'https://z.com/x' })
  const tab = webTabs().at(-1)!
  assert.equal(tab.path, 'web:https://z.com/x', '采纳即新标签（真浏览器 _blank 语义）')
  assert.equal(store.getState().webTabs[tab.id]?.key, 'w-blank', 'webTabs 条目已挂视图句柄')
  store.onWebState({ key: 'w-blank', url: 'https://z.com/y', loading: false, title: 'Z', canBack: true, canForward: false })
  assert.equal(store.getState().webTabs[tab.id]?.url, 'https://z.com/y', '采纳后 state 常规镜像')
  assert.equal(webTabs().at(-1)?.path, 'web:https://z.com/y', '标签 path 跟随导航')
})
