// 运行：node --test src/lib/searchHistory.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { HISTORY_MAX, pushSearchHistory } from './searchHistory.ts'

test('搜索历史：置顶去重、截断到最近 N 条、空白词忽略', () => {
  let list: string[] = []
  for (const q of ['部署', '图谱', '部署', 'RAG']) list = pushSearchHistory(list, q)
  assert.deepEqual(list, ['RAG', '部署', '图谱'], '重复词提到最前，不重复记')
  for (let i = 0; i < HISTORY_MAX + 3; i++) list = pushSearchHistory(list, `词${i}`)
  assert.equal(list.length, HISTORY_MAX)
  assert.equal(list[0], `词${HISTORY_MAX + 2}`, '最新的在最前')
  assert.deepEqual(pushSearchHistory(list, '  '), list, '空白不记录')
})
