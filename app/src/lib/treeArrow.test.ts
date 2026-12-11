// 运行：node --test src/lib/treeArrow.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { DIR_CHEVRON_PATH, dirArrowClass } from './treeArrow.ts'

test('目录箭头（⑤）：展开 = 向下（不旋转），收起 = 向右（-90°）', () => {
  assert.equal(dirArrowClass(false), '', '展开态不旋转：基础图形向下 ▾')
  assert.equal(dirArrowClass(true), '-rotate-90', '收起态 -90°：向下转成向右 ▸')
})

test('目录箭头：基础图形是向下箭头（路径 y 轴向下开口）', () => {
  // M4 6l4 4 4-4：从 (4,6) 下到 (8,10) 再回到 (12,6)，顶点朝下 = ▾
  assert.equal(DIR_CHEVRON_PATH, 'M4 6l4 4 4-4')
})
