// 运行：node --test src/lib/webStore.test.ts
//
// 网页伪标签会话态（REBUILD-PLAN v2 阶段 1）：web://state 镜像/采纳、closeTab 释放。
// 仓库 node --test 口径（openLink.test.ts 同款）：补 .ts 后缀 resolve 钩子 + 浏览器最小存根。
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

/** store 异步 settle 轮询（store.test.ts 同款 10ms 步进，非固定等待） */
async function until(check: () => boolean, ticks = 100): Promise<void> {
  for (let i = 0; i < ticks && !check(); i++) await new Promise(r => setTimeout(r, 10))
  assert.ok(check(), '条件在时限内未满足')
}

test('web 会话态：未知 key 采纳新标签并聚焦 / 已知 key 镜像 + path 跟随 / 关标签释放', async () => {
  await store.openVault(demo.root)
  const before = store.getState().tabs.length

  // 未知 key = 主进程自开（target=_blank）：采纳为新标签并聚焦
  store.onWebState({ key: 'w1', url: 'https://x.com/a', loading: true, title: '', canBack: false, canForward: false })
  await until(() => store.getState().tabs.length === before + 1)
  assert.equal(store.getState().activeId, webTabs()[0]?.id, '采纳的标签成为活跃标签')
  assert.equal(webTabs()[0]?.path, 'web:https://x.com/a')

  // 已知 key：镜像会话态 + 标签 path 跟随（标签条显示名联动）
  store.onWebState({ key: 'w1', url: 'https://x.com/b', loading: false, title: 'B', canBack: true, canForward: false })
  const id = webTabs()[0]!.id
  assert.equal(store.getState().webTabs[id]?.url, 'https://x.com/b')
  assert.equal(store.getState().webTabs[id]?.canBack, true)
  assert.equal(webTabs()[0]?.path, 'web:https://x.com/b')
  assert.equal(webTabs()[0]?.history.length, 1, '导航不写标签级 history（视图内前进后退）')

  // 采纳第二个标签后关第一个：webTabs 条目随标签一起释放
  store.onWebState({ key: 'w2', url: 'https://y.com', loading: false, title: '', canBack: false, canForward: false })
  await until(() => store.getState().tabs.length === before + 2)
  await store.closeTab(webTabs()[0]!.id)
  assert.equal(store.getState().webTabs[id], undefined, 'webTabs 条目已释放')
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
