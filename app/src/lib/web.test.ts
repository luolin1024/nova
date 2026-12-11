// 运行：node --test src/lib/web.test.ts
//
// web 伪标签纯逻辑（REBUILD-PLAN v2 阶段 1）：路径工具、显示名、存库 Markdown/frontmatter。
import assert from 'node:assert/strict'
import test from 'node:test'
import { WEB_PREFIX, isWebPath, pageFileName, pageMarkdown, webLabel, webUrl } from './web.ts'

test('web 伪标签路径与显示名', () => {
  assert.ok(isWebPath('web:https://a.com/x'))
  assert.ok(!isWebPath('pages/a.md'))
  assert.equal(webUrl('web:https://a.com/x'), 'https://a.com/x')
  assert.equal(webLabel('https://a.com/x?y=1'), 'a.com/x?y=1')
  assert.equal(webLabel('http://127.0.0.1:9440/spa'), '127.0.0.1:9440/spa')
  assert.equal(`${WEB_PREFIX}https://a.com`, 'web:https://a.com')
})

test('存库 Markdown：frontmatter source/fetched + H1 + 正文', () => {
  const md = pageMarkdown('标题 甲', 'https://a.com/x', '正文**加粗**。', '2026-12-10T00:00:00.000Z')
  assert.ok(md.startsWith('---\n'), 'frontmatter 收口')
  assert.ok(md.includes('source: https://a.com/x'))
  assert.ok(md.includes('fetched: 2026-12-10T00:00:00.000Z'))
  assert.ok(md.includes('# 标题 甲'))
  assert.ok(md.endsWith('正文**加粗**。\n'))
})

test('存库文件名：非法字符转空格、80 字截断、空标题回退', () => {
  assert.equal(pageFileName('a/b:c*d?"e<f>g|h'), 'a b c d e f g h')
  assert.equal(pageFileName('x'.repeat(100)).length, 80)
  assert.equal(pageFileName('   '), '未命名网页')
})
