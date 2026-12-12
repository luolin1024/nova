// 运行：node --test src/lib/recentOpens.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { pushRecentOpen } from './recentOpens.ts'

test('最近打开：新路径置顶去重、超限截尾、空路径忽略', () => {
  assert.deepEqual(pushRecentOpen([], 'a.md'), ['a.md'])
  assert.deepEqual(pushRecentOpen(['a.md', 'b.md'], 'b.md'), ['b.md', 'a.md'], '重复打开置顶去重')
  assert.deepEqual(pushRecentOpen(['1', '2', '3'], '4', 3), ['4', '1', '2'], '超出上限截掉尾部')
  assert.deepEqual(pushRecentOpen(['a.md'], ''), ['a.md'], '空路径原样返回')
})
