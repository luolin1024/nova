// 运行：node --test src/lib/editorFootnote.test.ts
// T-49 脚注纯函数：gfm 预设把 `[^label]` 解析为 footnote_reference、`[^label]: 内容` 解析为
// footnote_definition（attrs.label），这里验证 label → 定义/引用位置的定位（点击跳转的坐标来源）：
// 定义坐标必须是定义节点内的合法选区落点；引用定位支持光标后取下一个、到尾回绕。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema, type Node as PmNode } from '@milkdown/kit/prose/model'
import { findFootnoteDefPos, findFootnoteRefPos } from './editorFootnote.ts'

// 与 @milkdown/preset-gfm 同名同形状（attrs.label / 内联原子 / 块级 block+）的最小 schema
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    text: { group: 'inline' },
    footnote_reference: { group: 'inline', inline: true, atom: true, attrs: { label: { default: '' } } },
    footnote_definition: { group: 'block', content: 'block+', attrs: { label: { default: '' } } },
  },
})

/** 正文段落（混排角标）与脚注定义（label + 内容段落）组装成最小文档 */
const doc = (): PmNode => {
  const ref = (label: string) => schema.nodes.footnote_reference.create({ label })
  const def = (label: string, body: string) =>
    schema.nodes.footnote_definition.create({ label }, schema.nodes.paragraph.create(null, schema.text(body)))
  const para = (...inline: PmNode[]) => schema.nodes.paragraph.create(null, inline)
  const t = (s: string) => schema.text(s)
  // 结构与手工坐标：para@0（text@1[2]、ref1@3、text@5[2]）、def1@7（内容@8）、def2@15（内容@16）、para2@22（text@23[2]、ref1@25）
  return schema.nodes.doc.create(null, [
    para(t('正文'), ref('1'), t('继续')),
    def('1', '脚注内容'),
    def('2', '内容2'),
    para(t('再看'), ref('1')),
  ])
}

test('findFootnoteDefPos 取第一个匹配 label 的定义内容起点', () => {
  assert.equal(findFootnoteDefPos(doc(), '1'), 8)
  assert.equal(findFootnoteDefPos(doc(), '2'), 16)
})

test('findFootnoteDefPos：无匹配 label 返回 null', () => {
  assert.equal(findFootnoteDefPos(doc(), '9'), null)
  assert.equal(findFootnoteDefPos(doc(), ''), null)
})

test('定义坐标是定义节点内的合法选区落点（TextSelection.near 可用）', () => {
  const d = doc()
  const pos = findFootnoteDefPos(d, '1')!
  assert.equal(d.resolve(pos).node(1).type.name, 'footnote_definition')
})

test('findFootnoteRefPos：默认取第一个角标', () => {
  assert.equal(findFootnoteRefPos(doc(), '1', 0), 3)
})

test('findFootnoteRefPos：光标之后取下一个（跳过之前的）', () => {
  assert.equal(findFootnoteRefPos(doc(), '1', 4), 25)
})

test('findFootnoteRefPos：到尾回绕到第一个（与标题跳转同一口径）', () => {
  assert.equal(findFootnoteRefPos(doc(), '1', 30), 3)
})

test('findFootnoteRefPos：无匹配引用返回 null', () => {
  assert.equal(findFootnoteRefPos(doc(), '9', 0), null)
})
