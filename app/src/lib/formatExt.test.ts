// 运行：node --test src/lib/formatExt.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeSpans, colorOf, alignOf, COLOR_PRESETS, HIGHLIGHT_PRESETS } from './formatExt.ts'

const h = (s: string) => ({ type: 'html', value: s })
const t = (s: string) => ({ type: 'text', value: s })

test('mergeSpans 合并字色与高亮为嵌套结构（落盘格式不变）', () => {
  const out = mergeSpans([h('<span data-nova-color="#e03e3e">'), t('嵌套文字'), h('</span>')])
  assert.equal(out.length, 1)
  assert.equal(out[0].type, 'novaColor')
  assert.deepEqual(out[0].data, { color: '#e03e3e' })
  assert.deepEqual(out[0].children, [t('嵌套文字')])
})

test('mergeSpans 递归合并：字色里的高亮不再是字面标签（S22）', () => {
  const out = mergeSpans([
    h('<span data-nova-color="#e03e3e">'),
    h('<mark data-nova-highlight="#fff3a3">'),
    t('嵌套文字'),
    h('</mark>'),
    h('</span>'),
  ])
  assert.equal(out.length, 1)
  assert.equal(out[0].type, 'novaColor')
  const inner = out[0].children ?? []
  assert.equal(inner.length, 1, '内层应合并成单个高亮节点，而不是残留 html token')
  assert.equal(inner[0].type, 'novaHighlight')
  assert.deepEqual(inner[0].data, { color: '#fff3a3' })
  assert.deepEqual(inner[0].children, [t('嵌套文字')])
})

test('mergeSpans 三层嵌套（对齐内字色>高亮>字色）', () => {
  const out = mergeSpans([
    h('<span data-nova-color="#2f80ed">'),
    h('<mark data-nova-highlight="#fff3a3">'),
    h('<span data-nova-color="#e03e3e">'),
    t('深'),
    h('</span>'),
    h('</mark>'),
    h('</span>'),
  ])
  assert.equal(out[0].type, 'novaColor')
  const hi = (out[0].children ?? [])[0]
  assert.equal(hi?.type, 'novaHighlight')
  const deep = (hi?.children ?? [])[0]
  assert.equal(deep?.type, 'novaColor')
  assert.deepEqual(deep?.children, [t('深')])
})

test('mergeSpans：无闭标签或纯标签内层不合并，保持原样', () => {
  const noClose = mergeSpans([h('<span data-nova-color="#e03e3e">'), t('没有闭标签')])
  assert.deepEqual(noClose, [h('<span data-nova-color="#e03e3e">'), t('没有闭标签')])
  const tagsOnly = mergeSpans([h('<span data-nova-color="#e03e3e">'), h('<br>'), h('</span>')])
  assert.deepEqual(tagsOnly, [h('<span data-nova-color="#e03e3e">'), h('<br>'), h('</span>')])
})

test('mergeSpans 白名单：预设外颜色落回默认（B4 第 4 条）', () => {
  const evil = mergeSpans([
    h('<span data-nova-color="red;position:fixed;inset:0">'),
    t('注入'),
    h('</span>'),
  ])
  assert.deepEqual(evil[0].data, { color: '#e03e3e' }, '白名单外颜色应落回默认色')
  const evilHi = mergeSpans([h('<mark data-nova-highlight="#12345">'), t('x'), h('</mark>')])
  assert.deepEqual(evilHi[0].data, { color: '#fff3a3' }, '非法高亮色应落回默认色')
})

test('colorOf / alignOf 白名单', () => {
  for (const c of COLOR_PRESETS) assert.equal(colorOf(c, '#000000'), c, '预设颜色应原样通过')
  for (const c of HIGHLIGHT_PRESETS) assert.equal(colorOf(c, '#000000'), c)
  assert.equal(colorOf(undefined, '#dflt'), '#dflt')
  assert.equal(colorOf('#abcdef', '#dflt'), '#dflt', '合法 hex 但非预设 → 拒绝')
  assert.equal(colorOf('red;position:fixed', '#dflt'), '#dflt')
  assert.equal(colorOf('#e03e3e">', '#dflt'), '#dflt', '属性注入形状 → 拒绝')
  assert.equal(alignOf('left'), 'left')
  assert.equal(alignOf('center'), 'center')
  assert.equal(alignOf('right'), 'right')
  assert.equal(alignOf(undefined), 'center')
  assert.equal(alignOf('center;position:fixed'), 'center', 'style 注入 → 拒绝')
  assert.equal(alignOf('justify'), 'center')
})
