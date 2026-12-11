// 运行：node --test src/lib/searchQuery.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { filterByConditions, hasConditions, parseQuery, queryTokens, tokenSpans } from './searchQuery.ts'

test('查询解析：tag:/path: 条件可叠加、可与文字组合；既有 > [[ # ? 前缀不受影响', () => {
  assert.deepEqual(parseQuery('tag:项目 path:journal 部署 计划'), {
    prefix: '',
    cond: { tags: ['项目'], paths: ['journal'], text: '部署 计划' },
  })
  assert.deepEqual(parseQuery('[[tag:x'), { prefix: '[[', cond: { tags: ['x'], paths: [], text: '' } }, '类型前缀优先，条件对笔记搜索同样生效')
  assert.deepEqual(parseQuery('>格式'), { prefix: '>', cond: { tags: [], paths: [], text: '格式' } })
  assert.deepEqual(parseQuery('纯文字'), { prefix: '', cond: { tags: [], paths: [], text: '纯文字' } })
})

test('过滤：标签集合取交集、路径子串匹配大小写不敏感；未加载的标签按空集', () => {
  const hits = [
    { path: 'journal/a.md' },
    { path: 'journal/b.md' },
    { path: 'pages/A.md' },
  ]
  const tagSets = { 项目: new Set(['journal/a.md', 'pages/A.md']) }
  assert.deepEqual(filterByConditions(hits, parseQuery('tag:项目').cond, tagSets).map(h => h.path), ['journal/a.md', 'pages/A.md'])
  assert.deepEqual(filterByConditions(hits, parseQuery('path:JOURNAL').cond, tagSets).map(h => h.path), hits.slice(0, 2).map(h => h.path))
  assert.deepEqual(filterByConditions(hits, parseQuery('tag:项目 path:pages').cond, tagSets).map(h => h.path), ['pages/A.md'], '多条件 AND')
  assert.equal(filterByConditions(hits, parseQuery('tag:不存在的标签').cond, tagSets).length, 0)
  assert.equal(filterByConditions(hits, parseQuery('纯文字').cond, tagSets).length, 3, '无条件原样通过')
})

test('只有条件没有文字也是有效查询', () => {
  assert.equal(hasConditions(parseQuery('tag:x').cond), true)
  assert.equal(hasConditions(parseQuery('path:x 文字').cond), true)
  assert.equal(hasConditions(parseQuery('纯文字').cond), false)
})

test('逐词高亮：分词命中不连续也能全部标出；大小写不敏感、跳过空词', () => {
  assert.deepEqual(tokenSpans('部署计划与部署文档', ['部署']), [[0, 2], [5, 7]])
  assert.deepEqual(tokenSpans('Nova Deploy Guide', ['deploy', 'guide']), [[5, 11], [12, 17]])
  assert.deepEqual(tokenSpans('abc', []), [])
  assert.deepEqual(tokenSpans('abc', ['']), [])
  assert.deepEqual(tokenSpans('abab', ['ab', 'ba']), [[0, 2], [2, 4]], '重叠命中跳过')
})

test('高亮查询词：英文按空白拆，连续中文拆成二字滑窗（后端按短词命中）', () => {
  assert.deepEqual(queryTokens('deploy guide'), ['deploy', 'guide'])
  assert.deepEqual(queryTokens('部署计划'), ['部署', '署计', '计划'])
  assert.deepEqual(queryTokens('部署 计划'), ['部署', '计划'])
  assert.deepEqual(queryTokens('ab'), ['ab'], '短词不拆')
  assert.deepEqual(queryTokens('  '), [])
  // 串起来：中文整串在摘要里找不到，二字词能找到
  const spans = tokenSpans('今天的部署计划', queryTokens('部署计划'))
  assert.deepEqual(spans, [[3, 5], [5, 7]])
})
