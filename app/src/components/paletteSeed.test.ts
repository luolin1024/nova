// 运行：node --test src/components/paletteSeed.test.ts
// T-157 命令面板重复触发：面板已开再触发热键必须重播种（输入重置到该模式前缀、面板保持开启）
import test from 'node:test'
import assert from 'node:assert/strict'
import { seedDue } from './paletteSeed.ts'

test('T-157：面板已开再触发热键（nonce 变）= 要重播种；普通重渲染（nonce 不变）不得重置输入', () => {
  assert.equal(seedDue(true, false, 1, 0), true, '首次打开：播种')
  assert.equal(seedDue(true, true, 2, 1), true, '已开再触发 Ctrl+Shift+P / Ctrl+K：重播种')
  assert.equal(seedDue(true, true, 5, 5), false, '打字等普通重渲染：不重置输入')
  assert.equal(seedDue(false, true, 5, 5), false, '面板关着：不播种')
})
