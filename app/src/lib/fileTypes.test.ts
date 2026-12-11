// 运行：node --test src/lib/fileTypes.test.ts
// 六项打磨 2026-12-06：非 md 可见类型的纯逻辑（预览类别判定 / markdown 相对链接）
import test from 'node:test'
import assert from 'node:assert/strict'
import { previewKind, previewTitle, relativeMarkdownLink, VISIBLE_TYPE_KEYS } from './fileTypes.ts'

test('previewKind：默认档图片/pdf/txt，勾选扩展 docx/xlsx，md 与未启用类型返回 null', () => {
  const defaults = ['image', 'pdf', 'txt']
  assert.equal(previewKind('pics/照片.PNG', defaults), 'image', '扩展名不分大小写')
  assert.equal(previewKind('pics/照 片.jpeg', defaults), 'image')
  assert.equal(previewKind('docs/手册.pdf', defaults), 'pdf')
  assert.equal(previewKind('docs/日志.txt', defaults), 'txt')
  assert.equal(previewKind('docs/报告.docx', defaults), null, '未勾选不预览')
  assert.equal(previewKind('表.xlsx', defaults), null)
  assert.equal(previewKind('页.md', defaults), null, 'md 走编辑器')
  assert.equal(previewKind('页.markdown', defaults), null, '长扩展名不算 md')
  assert.equal(previewKind('幻灯.pptx', defaults), null, 'pptx 不在枚举')
  assert.equal(previewKind('无扩展名', defaults), null)
  assert.equal(previewKind('a.webp', ['image']), 'image')
  assert.equal(previewKind('a.svg', ['image']), 'image')
  assert.equal(previewKind('a.avif', ['image']), 'image')
  // 缺省（设置尚未带回）时按默认档兜底
  assert.equal(previewKind('a.png', undefined), 'image')
  assert.equal(previewKind('a.pdf', []), 'pdf')
})

test('visibleType 枚举与 PRD 一致（pptx 不在枚举）', () => {
  assert.deepEqual([...VISIBLE_TYPE_KEYS], ['image', 'pdf', 'txt', 'docx', 'xlsx'])
})

test('previewTitle：文件名去扩展名', () => {
  assert.equal(previewTitle('pics/架构图.png'), '架构图')
  assert.equal(previewTitle('a/b.tar.gz'), 'b.tar')
  assert.equal(previewTitle('点名称'), '点名称')
})

test('relativeMarkdownLink：相对当前笔记目录的 markdown 链接，同级不绕路', () => {
  assert.equal(relativeMarkdownLink('pages', 'assets/架构图.png'), '[架构图](../assets/架构图.png)')
  assert.equal(relativeMarkdownLink('pages', 'pages/图.png'), '[图](图.png)', '同目录直接用文件名')
  assert.equal(relativeMarkdownLink('', '图.png'), '[图](图.png)', '库根笔记 → 库根文件')
  assert.equal(relativeMarkdownLink('', 'assets/a.png'), '[a](assets/a.png)', '库根 → 子目录')
  assert.equal(relativeMarkdownLink('a/b', 'a/b/c/d.png'), '[d](c/d.png)', '深层同枝')
  assert.equal(relativeMarkdownLink('a/b', 'x/y.png'), '[y](../../x/y.png)', '跨枝回溯')
})
