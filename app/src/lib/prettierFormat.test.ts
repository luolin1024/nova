// 运行：node --test src/lib/prettierFormat.test.ts
// ADR-047：prettier 封装——格式化生效、幂等、frontmatter 保留、失败原样返回
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatMarkdown } from './prettierFormat.ts'

test('formatMarkdown 整理结构且幂等，proseWrap 不重排正文', async () => {
  const messy = '#   标题\n\n\n\n段落一。这是一句很长很长很长很长很长很长很长很长很长很长的句子不希望被重排。\n\n-   甲\n-   乙\n'
  const once = await formatMarkdown(messy)
  assert.notEqual(once, messy, '散乱的空白与列表标记被整理')
  assert.equal(await formatMarkdown(once), once, '再格式化一次不再变化（幂等）')
  assert.ok(once.includes('很长很长很长很长很长很长很长很长很长很长的句子不希望被重排'), '正文不被重排行宽')
})

test('formatMarkdown 保留 frontmatter', async () => {
  const doc = '---\ntitle:  笔记\ntags: [甲, 乙]\n---\n\n正文\n'
  const out = await formatMarkdown(doc)
  assert.ok(out.startsWith('---\n'), 'frontmatter 开栏保留')
  assert.ok(out.includes('title:'), 'frontmatter 键保留')
  assert.ok(out.includes('tags:'), 'frontmatter tags 保留')
  assert.match(out, /正文/)
})

test('无法格式化的输入原样返回（不阻断保存路径）', async () => {
  assert.equal(await formatMarkdown(null as unknown as string), null)
})
