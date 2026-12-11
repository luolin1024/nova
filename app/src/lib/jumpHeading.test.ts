// 运行：node --test src/lib/jumpHeading.test.ts
// 大纲跳转的定位链路（打磨六波 2）：点击大纲项的标题文本 → 找到文档里对应标题的位置。
// 滚动本身走显式 DOM scrollIntoView（不依赖编辑器焦点），在真机 ui9 冒烟覆盖；这里锁匹配语义。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Schema, type Node as PmNode } from '@milkdown/kit/prose/model'
import { findHeadingPos } from './jumpHeading.ts'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 2 } } },
    text: { group: 'inline' },
  },
})

const build = (...blocks: PmNode[]): PmNode => schema.topNodeType.create(null, blocks)
const heading = (text: string) => schema.node('heading', null, text ? [schema.text(text)] : [])
const para = (text: string) => schema.node('paragraph', null, [schema.text(text)])

test('点击大纲项：标题文本定位到对应标题（trim 口径，正文段落不冒认）', () => {
  const doc = build(para('开头'), heading('双链入门'), para('正文'), heading('图谱'))
  const pos = findHeadingPos(doc, '双链入门', 0)
  assert.ok(pos !== null, '命中')
  assert.equal(doc.resolve(pos).parent.type.name, 'heading', '落点是标题节点内部（TextSelection 可用）')
  assert.equal(doc.resolve(pos).parent.textContent, '双链入门')
  assert.equal(findHeadingPos(doc, '图谱', 0) !== null, true)
})

test('定位语义：标题带尾随空格也能命中（Markdown 标题行常见）', () => {
  const doc = build(heading('混合检索原理  '))
  assert.ok(findHeadingPos(doc, '混合检索原理', 0) !== null, '文本 trim 后相等')
  assert.ok(findHeadingPos(doc, '  混合检索原理 ', 0) !== null, '查询侧带空白同样 trim')
})

test('同名标题：取光标之后的第一个，到末尾回绕到第一个（与旧 gotoHeading 同口径）', () => {
  const doc = build(para('开头'), heading('日志'), para('一'), heading('日志'), para('二'))
  const first = findHeadingPos(doc, '日志', 0)!
  const second = findHeadingPos(doc, '日志', first)!
  assert.ok(second > first, '光标在第一个之后 → 定位第二个')
  assert.equal(findHeadingPos(doc, '日志', second), first, '光标越过最后一个 → 回绕到第一个')
})

test('没有匹配的标题返回 null（上层不动光标也不滚动），普通段落文本不算标题', () => {
  const doc = build(para('普通段落文本'), heading('真实标题'))
  assert.equal(findHeadingPos(doc, '不存在的标题', 0), null)
  assert.equal(findHeadingPos(doc, '普通段落文本', 0), null, '段落文本不冒认标题')
})
