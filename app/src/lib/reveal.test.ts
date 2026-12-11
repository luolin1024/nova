// 运行：node --test src/lib/reveal.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { revealTarget } from './reveal.ts'

test('reveal 路径：库根 + 相对路径按根的分隔符拼装', () => {
  assert.equal(revealTarget('D:\\lib', 'a/b.md'), 'D:\\lib\\a\\b.md')
  assert.equal(revealTarget('D:\\lib\\', 'a.md'), 'D:\\lib\\a.md', '根尾随分隔符去掉')
  assert.equal(revealTarget('/home/lib', 'a/b.md'), '/home/lib/a/b.md')
  assert.equal(revealTarget('D:\\lib', '子\\甲.md'), 'D:\\lib\\子\\甲.md', 'Windows 反斜杠形态同样合法')
})

test('reveal 路径：越界与非法形态一律拒绝（信任边界）', () => {
  assert.equal(revealTarget('D:\\lib', '../outside.md'), null)
  assert.equal(revealTarget('D:\\lib', 'a/../../b.md'), null)
  assert.equal(revealTarget('D:\\lib', 'a\\..\\..\\b.md'), null, '反斜杠穿越（复核打回②）')
  assert.equal(revealTarget('D:\\lib', 'a\\b\\..\\c.md'), null, '反斜杠夹 .. 同拒')
  assert.equal(revealTarget('D:\\lib', 'C:/win.md'), null, 'rel 自带盘符')
  assert.equal(revealTarget('D:\\lib', '/abs.md'), null)
  assert.equal(revealTarget('D:\\lib', 'a//b.md'), null, '空段')
  assert.equal(revealTarget('', 'a.md'), null)
  assert.equal(revealTarget('D:\\lib', ''), null)
})
