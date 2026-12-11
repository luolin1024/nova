// 运行：node --test src/lib/findMatch.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { findMatches } from './findMatch.ts'

test('全文查找命中多处并带文档坐标', () => {
  const text = '增量索引与向量索引。索引怎么增量更新？'
  assert.deepEqual(findMatches(text, '索引', 10), [
    { from: 12, to: 14 },
    { from: 17, to: 19 },
    { from: 20, to: 22 },
  ], 'base 给出文档内偏移')
})

test('大小写不敏感', () => {
  assert.deepEqual(findMatches('RAG 与 rag 与 RaG', 'rag'), [
    { from: 0, to: 3 },
    { from: 6, to: 9 },
    { from: 12, to: 15 },
  ])
})

test('中文整词与相邻命中不重叠', () => {
  assert.deepEqual(findMatches('好好好好学习', '好好'), [
    { from: 0, to: 2 },
    { from: 2, to: 4 },
  ], '上一个命中结束处可以开始下一个，但不回退重叠')
})

test('空查询与无命中都返回空', () => {
  assert.deepEqual(findMatches('任何文字', ''), [])
  assert.deepEqual(findMatches('任何文字', '不存在'), [])
  assert.deepEqual(findMatches('', 'x'), [])
})

test('查询比文本长时不崩溃', () => {
  assert.deepEqual(findMatches('ab', 'abcdefg'), [])
})
