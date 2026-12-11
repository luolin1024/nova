// 运行：node --test src/lib/openLink.test.ts
//
// openLink 目的地分流（REBUILD-PLAN v2 阶段 1）：browser = 标签条 web: 伪标签、system = 外部、Shift 反转、非 http(s) 拦下。
// 仓库 node --test 口径（store.test.ts 同款）：补 .ts 后缀 resolve 钩子 + 浏览器最小存根，backend 走演示回退。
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

const store = await import('./store.ts')
const { demo } = await import('./demo.ts')
const { openLink } = await import('./openLink.ts')

test('openLink 目的地分流：web 伪标签 / system 外开 / Shift 反转 / 非 http(s) 拦下', async () => {
  await store.openVault(demo.root)
  // openVault 可能异步带开今日日志标签：断言一律只看 web: 伪标签子集
  const webPaths = () => store.getState().tabs.map(t => t.path).filter(p => p.startsWith('web:'))

  // browser 目的地：伪标签进标签条（演示回退无视图，仅会话态标签）
  await openLink('https://a.com/x', { open_links_in: 'browser' })
  assert.deepEqual(webPaths(), ['web:https://a.com/x'])

  // 同 URL 再点：聚焦已有标签，不新开
  await openLink('https://a.com/x', { open_links_in: 'browser' })
  assert.deepEqual(webPaths(), ['web:https://a.com/x'])

  // system 目的地：应用内零动作（node 下 openExternal 为 no-op）
  await openLink('https://b.com/y', { open_links_in: 'system' })
  assert.deepEqual(webPaths(), ['web:https://a.com/x'])

  // Shift 反转：browser → system（不出伪标签）
  await openLink('https://b.com/y', { open_links_in: 'browser' }, true)
  assert.deepEqual(webPaths(), ['web:https://a.com/x'])

  // Shift 反转：system → browser（b.com 新标签；网页导航走视图内 BrowserBar，不写标签级 history）
  await openLink('https://b.com/y', { open_links_in: 'system' }, true)
  assert.deepEqual(webPaths(), ['web:https://a.com/x', 'web:https://b.com/y'])
  const tab = store.getState().tabs.find(t => t.path === 'web:https://b.com/y')!
  assert.deepEqual(tab.history, ['web:https://b.com/y'], '网页标签 history 只含初始 URL')

  // 非 http(s)：任何设置下都拦下
  await openLink('javascript:alert(1)', { open_links_in: 'browser' })
  assert.deepEqual(webPaths(), ['web:https://a.com/x', 'web:https://b.com/y'])
})
