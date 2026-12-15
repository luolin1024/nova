// 运行：node --test src/lib/noteMatch.test.ts
// 笔记模糊匹配（[[ 补全与 AI 面板 @ 引用共用）与 @ 引用 token 解析（N3b）的纯逻辑测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { isSubsequence, parseMentionToken, rankDirs, rankNotes, removeMention } from './noteMatch.ts'

const note = (title: string, path: string, mtime = 0) => ({ title, path, mtime })

const FIXTURES = [
  note('卡片笔记写作法', 'pages/卡片笔记写作法.md', 100),
  note('Mysql 库', 'pages/dev/Mysql 库.md', 300),
  note('周报 1130', 'journal/周报 1130.md', 200),
  note('api', 'pages/dev/api.md', 50),
]

test('排序：精确 > 标题前缀 > 标题包含 > 路径包含 > 跳字', () => {
  const ranked = rankNotes(FIXTURES, 'api', 10)
  assert.deepEqual(ranked.map(r => r.title), ['api'], '「api」精确命中，其余不匹配')
  assert.deepEqual(rankNotes(FIXTURES, 'mysql', 10).map(r => r.title), ['Mysql 库'], '大小写不敏感')
  assert.deepEqual(rankNotes(FIXTURES, '周报', 10).map(r => r.title), ['周报 1130'], '中文直接子串命中')
})

test('排序：空查询按最近编辑，同级按最近编辑，limit 截断', () => {
  assert.deepEqual(rankNotes(FIXTURES, '', 2).map(r => r.title), ['Mysql 库', '周报 1130'], '空查询 = 最近编辑优先')
  const same = [note('甲x', 'a.md', 100), note('甲前缀', 'c.md', 90)]
  assert.deepEqual(rankNotes(same, '甲', 10).map(r => r.title), ['甲x', '甲前缀'], '同级按最近编辑')
  assert.equal(rankNotes(FIXTURES, '', 2).length, 2, 'limit 生效')
  assert.deepEqual(rankNotes([], 'x', 5), [])
})

test('跳字匹配：按顺序出现的字算命中，目录用于消歧展示', () => {
  assert.ok(isSubsequence('卡法', '卡片笔记写作法'))
  assert.ok(!isSubsequence('法卡', '卡片笔记写作法'), '顺序反了不算')
  const ranked = rankNotes([note('日报', 'journal/日报.md'), note('周报', 'weekly/周报.md')], '报', 5)
  assert.equal(ranked.every(r => r.dir !== undefined), true, '候选带目录名')
})

test('rankDirs：目录五级排序，大小写不敏感、中文子串、路径段兜底', () => {
  const dirs = ['journal/2026', 'notes/dev', 'Notes/卡片', 'weekly']
  assert.deepEqual(rankDirs(dirs, '卡片', 8), ['Notes/卡片'], '末段目录名包含命中（中文子串）')
  assert.deepEqual(rankDirs(dirs, 'NOTES', 8).sort(), ['Notes/卡片', 'notes/dev'], '大小写不敏感（同级顺序不依赖 ICU 排序细节）')
  assert.deepEqual(rankDirs(dirs, 'journal', 8), ['journal/2026'], '前缀命中整条相对路径')
  assert.deepEqual(rankDirs(dirs, '2026', 8), ['journal/2026'], '末段不中时路径段兜底')
  assert.deepEqual(rankDirs(dirs, 'wkly', 8), ['weekly'], '跳字命中（按顺序出现即可）')
  assert.deepEqual(rankDirs(dirs, '没有', 8), [], '全部不命中 = 空清单')
  assert.deepEqual(rankDirs(['weekly', 'alpha', 'beta'], '', 2), ['alpha', 'beta'], '空查询 = 字典序浏览 + limit')
})

test('rankDirs：精确名 > 前缀名 > 路径段', () => {
  const dirs = ['a/周报', '周报/2026', '周报总结']
  assert.deepEqual(rankDirs(dirs, '周报', 8), ['a/周报', '周报/2026', '周报总结'], '末段精确 > 末段前缀；同级字典序')
})

test('@ 引用 token（N3b）：光标处正打 @词 才触发，@ 前必须行首或空白', () => {
  assert.deepEqual(parseMentionToken('看下 @卡', 5), { start: 3, caret: 5, query: '卡' })
  assert.deepEqual(parseMentionToken('@', 1), { start: 0, caret: 1, query: '' }, '只打了 @ 也触发')
  assert.equal(parseMentionToken('邮箱是 a@b.com', 9), null, '@ 前是字母 = 邮箱场景，不触发')
  assert.equal(parseMentionToken('普通提问', 4), null, '没有 @ 不触发')
  assert.equal(parseMentionToken('看下 @卡片 笔记', 11), null, 'token 中途断在空白 = 已不在打补全')
  assert.deepEqual(parseMentionToken('看下 @卡片 笔记', 6), { start: 3, caret: 6, query: '卡片' }, '空白之前的段落仍算正在打')
  assert.equal(parseMentionToken('', 0), null, '空文本不触发')
  assert.equal(parseMentionToken(`@${'长'.repeat(51)}`, 52), null, '查询词超长不再触发')
})

test('@ 引用 token（N3b）：选中候选删掉打了一半的 @词，光标落回 @ 处', () => {
  const token = parseMentionToken('对比 @mysql 和 @api', 9)!
  const { value, caret } = removeMention('对比 @mysql 和 @api', token)
  assert.equal(value, '对比  和 @api', '只有光标处的 token 被删，另一处 @ 不动')
  assert.equal(caret, 3, '光标回到删除点')
  // 行首 token
  const head = parseMentionToken('@周报 总结', 3)!
  assert.deepEqual(removeMention('@周报 总结', head), { value: ' 总结', caret: 0 })
})
