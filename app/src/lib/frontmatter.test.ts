// 运行：node --test src/lib/frontmatter.test.ts
// ADR-047：frontmatter 纯函数（编辑器剥离 / 回挂、属性面板解析与写回）
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyFrontmatter, parseProps, splitFrontmatter } from './frontmatter.ts'

test('splitFrontmatter 只在文件头识别，收栏为第一个 --- / ...', () => {
  assert.deepEqual(splitFrontmatter('---\na: 1\n---\n正文'), { head: '---\na: 1\n---\n', yaml: 'a: 1', body: '正文' })
  assert.deepEqual(splitFrontmatter('---\ntags: [甲,乙]\n...\n正文'), { head: '---\ntags: [甲,乙]\n...\n', yaml: 'tags: [甲,乙]', body: '正文' })
  assert.deepEqual(splitFrontmatter('---\n---\n\n正文'), { head: '---\n---\n', yaml: '', body: '\n正文' })
  assert.equal(splitFrontmatter('正文\n---\nx: 1\n---\n').yaml, null, '不在文件开头不算')
  assert.equal(splitFrontmatter('---\n没有收栏\n').yaml, null, '没有收栏行不算')
  assert.deepEqual(splitFrontmatter(''), { head: '', yaml: null, body: '' })
})

test('parseProps 解析键值并跳过 tags', () => {
  assert.deepEqual(parseProps('status: draft\nowner: 甲'), [['status', 'draft'], ['owner', '甲']])
  assert.deepEqual(parseProps('tags: [甲, 乙]\nstatus: draft'), [['status', 'draft']], 'tags 不进属性')
  assert.deepEqual(parseProps('tags:\n  - 甲\nstatus: draft'), [['status', 'draft']], 'tags 的列表项跟着跳过')
  assert.deepEqual(parseProps('related:\n  - a\n  - b'), [['related', 'a b']], '列表拼成空格分隔')
  assert.deepEqual(parseProps('empty:'), [['empty', '']])
  assert.deepEqual(parseProps('quoted: "a: b"\nplain: c#d'), [['quoted', 'a: b'], ['plain', 'c#d']], '引号剥掉；# 不带空格不算注释')
  assert.deepEqual(parseProps('title: 旧标题 # 注释'), [['title', '旧标题']], '注释按 YAML 口径剥离（写回丢失已接受）')
  assert.equal(parseProps('裸行没有冒号\n'), null)
  assert.equal(parseProps('a: [1, 2]'), null, '行内集合交给 YAML，行级解析不猜')
  assert.equal(parseProps('a: |'), null, '块标记降级')
  assert.equal(parseProps('a: 1\n  - 深层列表'), null)
  assert.deepEqual(parseProps(''), [])
})

test('applyFrontmatter 原键保序替换、面板删掉的键移除、tags 与列表保留、新增追加', () => {
  const doc = '---\ntitle: 旧\nstatus: draft\ntags:\n  - 甲\n---\n\n# 正文\n'
  // 面板行覆盖全部非 tags 属性：没出现的 title = 用户删掉了
  const next = applyFrontmatter(doc, [['status', 'done'], ['owner', '乙']])
  assert.equal(next, '---\nstatus: done\ntags:\n  - 甲\nowner: 乙\n---\n\n# 正文\n')
})

test('applyFrontmatter 从无到有与空值、引号转义', () => {
  assert.equal(applyFrontmatter('# 正文\n', [['k', 'v']]), '---\nk: v\n---\n# 正文\n')
  assert.equal(applyFrontmatter('', []), '', '没有任何属性且原本没有 frontmatter：不产生空块')
  assert.equal(applyFrontmatter('---\nk: v\n---\n正文', []), '正文', '清空全部属性时移除整块')
  assert.equal(applyFrontmatter('正文', [['a', '']]), '---\na:\n---\n正文', '空值写成裸键，不带尾随空格')
  assert.equal(applyFrontmatter('正文', [['a', '带: 冒号']]), '---\na: "带: 冒号"\n---\n正文')
  assert.equal(applyFrontmatter('正文', [['a', '- 开头']]), '---\na: "- 开头"\n---\n正文')
})

test('applyFrontmatter 拒绝改写非标准 frontmatter', () => {
  assert.equal(applyFrontmatter('---\n坏行 ][\n---\n正文', [['k', 'v']]), null)
  // 非标准原键之外：tags 原样保留时含列表
  const doc = '---\ntags: [甲,乙]\nk: v\n---\n正文\n'
  assert.equal(applyFrontmatter(doc, [['k', 'v2']]), '---\ntags: [甲,乙]\nk: v2\n---\n正文\n')
})

test('解析与写回构成往返（不丢未编辑的键）', () => {
  const doc = '---\nstatus: draft\nweight: 3\ntags: [甲]\n---\n正文\n'
  const { yaml } = splitFrontmatter(doc)
  const props = parseProps(yaml!)
  assert.deepEqual(props, [['status', 'draft'], ['weight', '3']])
  const next = applyFrontmatter(doc, [...props!, ['added', 'x']])
  assert.deepEqual(parseProps(splitFrontmatter(next).yaml!), [...props!, ['added', 'x']])
})

test('tags 面板输入按标签语义拆成行内列表（真机狗粮 P2：中英文逗号都拆、去空白）', () => {
  // 裸标量 `tags: 甲,乙` 会被索引侧记成一个标签；面板写回必须是行内列表
  assert.equal(applyFrontmatter('正文\n', [['tags', '甲,乙']]), '---\ntags: [甲, 乙]\n---\n正文\n')
  assert.equal(applyFrontmatter('正文\n', [['tags', '甲, 乙']]), '---\ntags: [甲, 乙]\n---\n正文\n')
  assert.equal(applyFrontmatter('正文\n', [['tags', '甲，乙']]), '---\ntags: [甲, 乙]\n---\n正文\n', '中文逗号同样拆分')
  assert.equal(applyFrontmatter('正文\n', [['tags', ' 甲 , 乙 ,甲 ']]), '---\ntags: [甲, 乙]\n---\n正文\n', '去空白并去重')
  assert.equal(applyFrontmatter('正文\n', [['tags', '甲/乙,_下-划']]), '---\ntags: [甲/乙, _下-划]\n---\n正文\n', '嵌套与标签字符集原样写')
  assert.equal(applyFrontmatter('正文\n', [['tags', '[甲, 乙]']]), '---\ntags: [甲, 乙]\n---\n正文\n', '已是列表形态的输入剥括号后照拆')
  assert.equal(applyFrontmatter('正文\n', [['tags', 'a]b,c']]), '---\ntags: ["a]b", c]\n---\n正文\n', '字符集外的项加引号，保持合法 YAML')
  assert.equal(applyFrontmatter('正文\n', [['tags', ', ,,']]), '---\ntags: []\n---\n正文\n', '没有有效标签时写空列表')
  // 原有 tags（列表形态）在面板未提供 tags 行时仍原样保留；提供了则整块替换
  const doc = '---\ntags: [甲,乙]\nstatus: draft\n---\n正文\n'
  assert.equal(applyFrontmatter(doc, [['status', 'done']]), '---\ntags: [甲,乙]\nstatus: done\n---\n正文\n')
  assert.equal(applyFrontmatter(doc, [['status', 'done'], ['tags', '丙，丁']]), '---\ntags: [丙, 丁]\nstatus: done\n---\n正文\n', '替换按原键顺序原位进行')
  // 写回后的 tags 行不进入属性面板的解析（tags 归索引器），其余键照常往返
  const next = applyFrontmatter('正文\n', [['status', 'draft'], ['tags', '甲, 乙']])
  assert.deepEqual(parseProps(splitFrontmatter(next).yaml!), [['status', 'draft']])
})
