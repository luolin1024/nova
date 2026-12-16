// 运行：node --test src/lib/searchQuery.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { dayEnd, dayStart, filterByConditions, hasConditions, inMtimeRange, parseQuery, queryTokens, tokenSpans } from './searchQuery.ts'

test('查询解析：tag:/path: 条件可叠加、可与文字组合；既有 > [[ # ? 前缀不受影响', () => {
  assert.deepEqual(parseQuery('tag:项目 path:journal 部署 计划'), {
    prefix: '',
    cond: { tags: ['项目'], paths: ['journal'], excl: [], since: '', until: '', text: '部署 计划' },
  })
  assert.deepEqual(parseQuery('[[tag:x'), { prefix: '[[', cond: { tags: ['x'], paths: [], excl: [], since: '', until: '', text: '' } }, '类型前缀优先，条件对笔记搜索同样生效')
  assert.deepEqual(parseQuery('>格式'), { prefix: '>', cond: { tags: [], paths: [], excl: [], since: '', until: '', text: '格式' } })
  assert.deepEqual(parseQuery('纯文字'), { prefix: '', cond: { tags: [], paths: [], excl: [], since: '', until: '', text: '纯文字' } })
})

test('查询解析：since:/until: 只收合法日期，其余当普通词；与前缀/其他条件共存', () => {
  assert.deepEqual(parseQuery('部署 since:2026-01-01 until:2026-06-30'), {
    prefix: '',
    cond: { tags: [], paths: [], excl: [], since: '2026-01-01', until: '2026-06-30', text: '部署' },
  })
  assert.equal(parseQuery('since:bad').cond.since, '', '非法日期不进条件')
  assert.equal(parseQuery('since:bad').cond.text, 'since:bad', '非法日期按普通词搜索')
  assert.equal(parseQuery('[[since:2026-01-01').cond.since, '2026-01-01', '类型前缀下 mtime 条件同样生效')
})

test('mtime 区间：闭区间含端日，缺省侧不设限，mtime 缺失按最旧', () => {
  const day = (h: number) => dayStart('2026-03-10') + h * 3600
  const cond = parseQuery('since:2026-03-10 until:2026-03-10').cond
  assert.equal(inMtimeRange(day(12), cond), true, '当日之内命中')
  assert.equal(inMtimeRange(dayStart('2026-03-10'), cond), true, '当日零点含（闭区间）')
  assert.equal(inMtimeRange(dayEnd('2026-03-10'), cond), true, '当日末秒含（闭区间）')
  assert.equal(inMtimeRange(dayStart('2026-03-09'), cond), false, '早于区间剔除')
  assert.equal(inMtimeRange(dayStart('2026-03-11'), cond), false, '晚于区间剔除')
  assert.equal(inMtimeRange(undefined, cond), false, 'mtime 缺失按最旧：区间内不命中')
  assert.equal(inMtimeRange(undefined, parseQuery('部署').cond), true, '无 mtime 条件时不设限')
  assert.equal(inMtimeRange(day(12), parseQuery('since:2026-03-10').cond), true, '只有下界')
  assert.equal(inMtimeRange(day(12), parseQuery('until:2026-03-10').cond), true, '只有上界')
})

test('查询解析：-排除词从搜索词里剥离；孤立的 - 与词中的 - 不算', () => {
  assert.deepEqual(parseQuery('部署 -迁移 -上线'), {
    prefix: '',
    cond: { tags: [], paths: [], excl: ['迁移', '上线'], since: '', until: '', text: '部署' },
  })
  assert.deepEqual(parseQuery('-排除'), { prefix: '', cond: { tags: [], paths: [], excl: ['排除'], since: '', until: '', text: '' } }, '只有排除词没有搜索词也是有效条件')
  assert.deepEqual(parseQuery('- 单独破折号'), { prefix: '', cond: { tags: [], paths: [], excl: [], since: '', until: '', text: '- 单独破折号' } }, '孤立的 - 是普通词')
  assert.deepEqual(parseQuery('部署-计划'), { prefix: '', cond: { tags: [], paths: [], excl: [], since: '', until: '', text: '部署-计划' } }, '词中的 - 不拆')
  assert.deepEqual(parseQuery('部署 -"短语"'), { prefix: '', cond: { tags: [], paths: [], excl: ['"短语"'], since: '', until: '', text: '部署' } }, '排除词引号原样带出，后端剥')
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

test('过滤：-排除词按标题/路径剔除（正文级排除在后端 FTS，这里只是清单兜底）', () => {
  const hits = [
    { path: 'a.md', title: '部署计划' },
    { path: 'b.md', title: '迁移笔记' },
    { path: '迁移/c.md' },
    { path: 'd.md' },
  ]
  assert.deepEqual(filterByConditions(hits, parseQuery('计划 -迁移').cond, {}).map(h => h.path), ['a.md', 'd.md'], '标题/路径含排除词的剔除；不相干的保留')
  assert.deepEqual(filterByConditions(hits, parseQuery('-迁移').cond, {}).map(h => h.path), ['a.md', 'd.md'], '路径含排除词的剔除；无 title 的条目只看路径')
})

test('只有条件没有文字也是有效查询', () => {
  assert.equal(hasConditions(parseQuery('tag:x').cond), true)
  assert.equal(hasConditions(parseQuery('path:x 文字').cond), true)
  assert.equal(hasConditions(parseQuery('-x').cond), true, '排除词也算条件')
  assert.equal(hasConditions(parseQuery('since:2026-01-01').cond), true, 'mtime 区间也算条件')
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

test('串起来：tag/path/-与文字混合解析后，条件过滤出正确子集', () => {
  const hits = [
    { path: 'journal/a.md', title: '部署周报' },
    { path: 'journal/b.md', title: '部署回顾' },
    { path: 'pages/c.md', title: '部署计划' },
  ]
  const tagSets = { 项目: new Set(['journal/a.md', 'pages/c.md']) }
  const cond = parseQuery('部署 tag:项目 -回顾').cond
  assert.equal(hasConditions(cond), true)
  assert.deepEqual(filterByConditions(hits, cond, tagSets).map(h => h.path), ['journal/a.md', 'pages/c.md'])
})
