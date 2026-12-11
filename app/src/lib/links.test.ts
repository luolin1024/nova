// 运行：node --test src/lib/links.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatLinkInsert, parseDemo } from './links.ts'

// 与 Rust index.rs 的 parser_is_obsidian_strict_about_tags_and_code 同一批用例（ADR-045 及 2026-11-27 修订）
test('demo parser is obsidian-strict about tags and code', () => {
  assert.deepEqual(parseDemo('a.md', '#标签 正文\n```rust\n#代码内标签\nlet x = 1;\n```\n').tags, ['标签'])
  assert.deepEqual(parseDemo('a.md', '第一行\n#行首标签\n').tags, ['行首标签'], '换行后的行首也算')
  assert.deepEqual(parseDemo('a.md', '行内 `#行内不算` 之后 #算\n').tags, ['算'])
  assert.deepEqual(parseDemo('a.md', '#123 不算标签\n').tags, [])
  assert.deepEqual(parseDemo('a.md', '#12a 算标签\n').tags, ['12a'])
  assert.deepEqual(parseDemo('a.md', '今天记下#想法。\n').tags, [], '紧贴正文不算（修订后）')
  assert.deepEqual(parseDemo('a.md', '（#括号紧跟）也不算\n').tags, [])
  assert.deepEqual(parseDemo('a.md', '**#加粗紧贴**不算\n').tags, [])
  assert.deepEqual(parseDemo('a.md', '空格后 #算\t制表符后 #也算　全角空格后 #还算\n').tags, ['算', '也算', '还算'])
  assert.deepEqual(parseDemo('a.md', '# 空格后是标题\n##二级标题也不算\n').tags, [])
  assert.deepEqual(parseDemo('a.md', '---\ntags: 前置元数据\n---\n\n正文 #正文标签\n').tags, ['正文标签', '前置元数据'], 'ADR-047：frontmatter tags 计入标签')
  assert.deepEqual(parseDemo('a.md', '~~~\n#波浪围栏\n~~~\n\n#围栏外\n').tags, ['围栏外'])
  assert.deepEqual(parseDemo('a.md', '[[链接里的#锚点]] #真标签\n').tags, ['真标签'])
})

test('demo parser ignores links inside code', () => {
  assert.deepEqual(parseDemo('a.md', '正文 [[甲]]\n```\n[[代码里的链接]]\n```\n').links, ['甲'])
  assert.deepEqual(parseDemo('a.md', '`[[行内代码链接]]` 与 [[乙]]\n').links, ['乙'])
})

test('demo title is the filename stem', () => {
  assert.equal(parseDemo('dir/常用核心SQL.md', '## Mysql 库\n\n正文').title, '常用核心SQL')
})

// ADR-058：行内 md 链接与 [[ ]] 同形入库（demo 与 Rust parse_note 同一批边界）
test('demo parser treats internal md links like wikilinks with PRD boundaries', () => {
  assert.deepEqual(parseDemo('a.md', '[文字](甲.md)\n').links, ['甲'])
  assert.deepEqual(parseDemo('a.md', '[文字](a/b/乙.md#标题)\n').links, ['a/b/乙#标题'])
  assert.deepEqual(parseDemo('a.md', '[[甲]] [文字](甲.md)\n').links, ['甲'], '同目标双写法去重')
  assert.deepEqual(parseDemo('a.md', '[文](a%20b/%E4%B8%99.md)\n').links, ['a b/丙'], '百分号解码')
  assert.deepEqual(parseDemo('a.md', '![图](img.png)\n[外部](https://example.com/x.md)\n[盘符](C:/x.md)\n[绝对](/etc/x.md)\n[pdf](doc.pdf)\n[越界](../x.md)\n').links, [])
  assert.deepEqual(parseDemo('a.md', '正文\n```\n[x](y.md)\n```\n`[a](b.md)` 之后 [c](d.md)\n').links, ['d'], '代码屏蔽同语义')
  const tagged = parseDemo('a.md', '[文字](己.md#锚点) #真标签\n')
  assert.deepEqual(tagged.links, ['己#锚点'])
  assert.deepEqual(tagged.tags, ['真标签'], 'md 链接锚点里的 # 不算标签')
})

// ADR-058 验收 4：补全插入产出按 link_format 切换；两格式互相都能解析
test('formatLinkInsert switches between wiki and md output shapes', () => {
  assert.equal(formatLinkInsert('目标', '', 'wiki'), '[[目标]]')
  assert.equal(formatLinkInsert('目标', '别名', 'wiki'), '[[目标|别名]]')
  assert.equal(formatLinkInsert('目标', '', 'md'), '[目标](目标.md)')
  assert.equal(formatLinkInsert('目标', '别名', 'md'), '[别名](目标.md)')
  assert.equal(formatLinkInsert('a b/目 (1)', '', 'md'), '[a b/目 (1)](a%20b/目%20%281%29.md)', '空格与括号编码，中文原样')
  // 往返：md 产出经 demo 解析回到同形目标
  assert.deepEqual(parseDemo('a.md', `${formatLinkInsert('带 空格', '', 'md')}\n`).links, ['带 空格'])
})
