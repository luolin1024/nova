// 运行：node --test src/lib/editorInput.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { findFullwidthDouble, wikiInsertRange } from './editorInput.ts'

test('双链补全选区（N2）：删 [[query 后插入，光标落在插入文本末尾之后', () => {
  // 「[[测试」7 个字符 + 光标 → 插入「[[测试笔记]]」（8 字符）：from 覆盖 [[测试，光标在插入串末尾
  assert.deepEqual(wikiInsertRange(7, 7, '[[测试笔记]]'), { from: 0, to: 7, cursorAfter: 8 })
  // 别名写法同理：query.length+2 删除，cursorAfter = from + 文本长度
  assert.deepEqual(wikiInsertRange(10, 7, '[[标题|别名]]'), { from: 3, to: 10, cursorAfter: 12 })
  // 光标在 0（边界防御）：不越界，from 夹回 0
  assert.deepEqual(wikiInsertRange(2, 2, '[[]]'), { from: 0, to: 2, cursorAfter: 4 })
  // 不变量：cursorAfter 永远 ≥ from（插入非空）且指向文本末尾
  const r = wikiInsertRange(20, 5, '[[x]]')
  assert.equal(r.cursorAfter, r.from + 5)
})

test('全角括号识别（N3）：连续【【 全部命中，区间不重叠', () => {
  assert.deepEqual(findFullwidthDouble('【【'), [[0, 2]])
  assert.deepEqual(findFullwidthDouble('前言【【后记'), [[2, 4]])
  // 多处命中
  assert.deepEqual(findFullwidthDouble('【【a【【b'), [
    [0, 2],
    [3, 5],
  ])
  // 三个【【：按 2 步推进，命中 [0,2]，剩单个【不转
  assert.deepEqual(findFullwidthDouble('【【【'), [[0, 2]])
})

test('全角括号识别（N3）：单个【、【标题】、【【标题】】的尾部不误伤', () => {
  assert.deepEqual(findFullwidthDouble('【'), [])
  assert.deepEqual(findFullwidthDouble('【标题】'), [], '单个全角括号是正常中文标点')
  assert.deepEqual(findFullwidthDouble('【【标题】】'), [[0, 2]], '只转开头的【【，标题与】】原样保留')
  assert.deepEqual(findFullwidthDouble('无全角括号'), [])
  assert.deepEqual(findFullwidthDouble(''), [])
})
