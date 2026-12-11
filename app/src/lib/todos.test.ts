// 运行：node --test src/lib/todos.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { flipCheckline } from './todos.ts'

test('勾选回写翻转目标行（PRD s23.4 前置）：未完成 ↔ 完成，其余字节不动', () => {
  const md = '# 甲\n\n- [ ] 给报告补数据\n- [x] 已完成的事\n* [ ] 星号列表同形\n'
  assert.equal(flipCheckline(md, 2), '# 甲\n\n- [x] 给报告补数据\n- [x] 已完成的事\n* [ ] 星号列表同形\n')
  assert.equal(flipCheckline(md, 3), '# 甲\n\n- [ ] 给报告补数据\n- [ ] 已完成的事\n* [ ] 星号列表同形\n')
  assert.equal(flipCheckline(md, 4), '# 甲\n\n- [ ] 给报告补数据\n- [x] 已完成的事\n* [x] 星号列表同形\n')
})

test('目标行不是勾选行 / 越界：返回 null（外部已改动，不盲写）', () => {
  const md = '# 甲\n\n普通行\n'
  assert.equal(flipCheckline(md, 1), null, '空行不是勾选行')
  assert.equal(flipCheckline(md, 2), null, '普通文本行不是勾选行')
  assert.equal(flipCheckline(md, 99), null, '越界')
  assert.equal(flipCheckline('- [无] 非勾选形状\n', 0), null)
})
