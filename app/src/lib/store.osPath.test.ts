// 运行：node --test src/lib/store.osPath.test.ts
// T-115 openPathFromOs 的路径判定面：库内绝对路径 → 相对路径，越界 → null（read_note 的
// safe_join 只收库内相对路径，判定错一格就是「非法路径」报错）。
// store.ts 是浏览器模块：与 store.test.ts 同一套 Node 存根 + 补 .ts 后缀的 resolve 钩子。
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

const { relInside } = await import('./store.ts')

test('relInside: 库内文件给出 / 分隔相对路径；深层嵌套同源', () => {
  assert.equal(relInside('D:\\lib', 'D:\\lib\\a.md'), 'a.md')
  assert.equal(relInside('D:\\lib', 'D:\\lib\\sub\\b.md'), 'sub/b.md')
})

test('relInside: 库根尾斜杠、大小写不敏感、正反斜杠混用照常归一', () => {
  assert.equal(relInside('D:\\lib\\', 'd:\\LIB\\a.md'), 'a.md')
  assert.equal(relInside('D:\\lib', 'D:/lib/sub/c.md'), 'sub/c.md')
})

test('relInside: 前缀同名字目录是越界（D:\\lib-sub ≠ D:\\lib）', () => {
  assert.equal(relInside('D:\\lib', 'D:\\lib-sub\\a.md'), null)
})

test('relInside: 完全无关路径与库根本身返回 null', () => {
  assert.equal(relInside('D:\\lib', 'E:\\other\\a.md'), null)
  assert.equal(relInside('D:\\lib', 'D:\\lib'), null)
})
