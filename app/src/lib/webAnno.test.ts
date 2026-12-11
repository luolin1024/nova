// 运行：node --test src/lib/webAnno.test.ts
//
// 「划线入库」Markdown 组装（阶段 2）：引用块逐条 + 批注 + frontmatter source/锚点引用 + 来源行。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annotationsMarkdown } from './web.ts'

test('annotationsMarkdown：逐条引用块 + 批注 + frontmatter 锚点引用', () => {
  const md = annotationsMarkdown(
    '划线验证页',
    'http://127.0.0.1:18637/annotate',
    [
      { id: 'a1', quote: '第一处目标短语A', color: 'yellow', createdAt: '2026-12-10T00:00:00.000Z' },
      { id: 'a2', quote: '跨行\n第二处', color: 'yellow', createdAt: '2026-12-10T00:00:01.000Z', note: '重点批注' },
    ],
    '.nova/web-annotations/abc123.json',
    '2026-12-10T08:00:00.000Z',
  )
  assert.ok(md.startsWith('---\n'), 'frontmatter 收口')
  assert.ok(md.includes('source: http://127.0.0.1:18637/annotate'))
  assert.ok(md.includes('fetched: 2026-12-10T08:00:00.000Z'))
  assert.ok(md.includes('anchors: .nova/web-annotations/abc123.json'), '锚点文件引用入 frontmatter')
  assert.ok(md.includes('# 划线验证页'))
  assert.ok(md.includes('> 第一处目标短语A'), '引用块逐条')
  assert.ok(md.includes('> 跨行\n> 第二处'), '多行引文接 > 前缀')
  assert.ok(md.includes('> 批注：重点批注'), '可选批注')
  assert.ok(md.includes('来源：[划线验证页](http://127.0.0.1:18637/annotate)'), '来源 URL 行')
  // 无批注条目不产出「批注：」行
  const solo = md.split('\n\n').find(b => b.includes('第一处'))
  assert.ok(solo && !solo.includes('批注：'))
})
