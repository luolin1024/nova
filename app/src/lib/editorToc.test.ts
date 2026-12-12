// 运行：node --test src/lib/editorToc.test.ts
// T-49 TOC 纯函数：`[toc]` 标记识别（大小写 / 空白宽容、非标记不误伤）与目录条目收集
// （文档序、级别、trim 口径与 jumpHeading 的跳转匹配一致、无标题不出条目）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema, type Node as PmNode } from '@milkdown/kit/prose/model'
import { collectTocEntries, isTocLine } from './editorToc.ts'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 } } },
    text: { group: 'inline' },
  },
})

/** parts：字符串 = 段落，[文本, 级别] = 标题 */
const doc = (parts: Array<string | [string, number]>): PmNode =>
  schema.nodes.doc.create(
    null,
    parts.map(p =>
      typeof p === 'string'
        ? schema.nodes.paragraph.create(null, p ? schema.text(p) : null)
        : schema.nodes.heading.create({ level: p[1] }, schema.text(p[0])),
    ),
  )

test('isTocLine 认 [toc]：大小写与首尾空白宽容', () => {
  assert.equal(isTocLine('[toc]'), true)
  assert.equal(isTocLine('[TOC]'), true)
  assert.equal(isTocLine('  [Toc]  '), true)
})

test('isTocLine 不误伤：非标记行一律 false', () => {
  assert.equal(isTocLine('[toc] 后面还有字'), false)
  assert.equal(isTocLine('[ t o c ]'), false)
  assert.equal(isTocLine('目录'), false)
  assert.equal(isTocLine(''), false)
})

test('collectTocEntries 按文档序收集级别与文本', () => {
  const d = doc(['开头', ['一', 1], ['1.1', 2], ['1.1.1', 3], ['二', 1]])
  assert.deepEqual(collectTocEntries(d), [
    { level: 1, text: '一' },
    { level: 2, text: '1.1' },
    { level: 3, text: '1.1.1' },
    { level: 1, text: '二' },
  ])
})

test('collectTocEntries 标题文本按 trim 口径（与跳转匹配一致）', () => {
  const d = doc([['  带空白的标题  ', 2]])
  assert.deepEqual(collectTocEntries(d), [{ level: 2, text: '带空白的标题' }])
})

test('无标题文档（含 [toc] 段自身）不出条目', () => {
  const d = doc(['[toc]', '普通段落'])
  assert.deepEqual(collectTocEntries(d), [])
})
