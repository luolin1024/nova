// 运行：node --test src/lib/annotations.test.ts
//
// T-53 批注架纯逻辑：per-note 内存态增删读 + 订阅 + 发 AI 消息组装。
import assert from 'node:assert/strict'
import test from 'node:test'

import { addAnnotation, annotationMessage, annotationsOf, removeAnnotation, stashAiSend, subscribeAnnotations, takeAiSend } from './annotations.ts'

test('新增与读取：按路径隔离，插入序返回', () => {
  const a = addAnnotation('p1.md', '摘录一', '批注一')
  const b = addAnnotation('p1.md', '摘录二', '批注二')
  addAnnotation('p2.md', '另一篇', '不受影响')
  assert.deepEqual(annotationsOf('p1.md'), [a, b])
  assert.equal(annotationsOf('p1.md')[0].note, '批注一')
  assert.equal(annotationsOf('p2.md').length, 1)
  assert.ok(a.id !== b.id, 'id 单调不重复')
  removeAnnotation('p2.md', annotationsOf('p2.md')[0].id)
})

test('无批注路径返回共享空数组（引用稳定，订阅不空转）', () => {
  assert.equal(annotationsOf('none.md'), annotationsOf('another-none.md'))
  assert.equal(annotationsOf('none.md').length, 0)
})

test('删除：单条移除，删空清壳', () => {
  const a = addAnnotation('del.md', 'q', 'n1')
  const b = addAnnotation('del.md', 'q2', 'n2')
  removeAnnotation('del.md', a.id)
  assert.deepEqual(annotationsOf('del.md'), [b])
  removeAnnotation('del.md', b.id)
  assert.equal(annotationsOf('del.md').length, 0)
  // 再增：id 仍不与旧值冲突
  const c = addAnnotation('del.md', 'q3', 'n3')
  assert.ok(c.id > b.id)
  removeAnnotation('del.md', c.id)
})

test('订阅：增删各触发一次，读值即最新', () => {
  let calls = 0
  const unsub = subscribeAnnotations(() => {
    calls++
  })
  const a = addAnnotation('sub.md', 'q', 'n')
  assert.equal(calls, 1)
  removeAnnotation('sub.md', a.id)
  assert.equal(calls, 2)
  unsub()
  addAnnotation('sub.md', 'q', 'n')
  assert.equal(calls, 2, '退订后不再触发')
  removeAnnotation('sub.md', annotationsOf('sub.md')[0].id)
})

test('annotationMessage：头部 + 逐条「摘录→批注」', () => {
  const a = addAnnotation('msg.md', '第一段原文', '这里要改')
  const b = addAnnotation('msg.md', '第二段原文', '这里要解释')
  const list = annotationsOf('msg.md')
  assert.equal(annotationMessage('我的笔记', list), '关于《我的笔记》的批注：\n第一段原文→这里要改\n第二段原文→这里要解释')
  removeAnnotation('msg.md', a.id)
  removeAnnotation('msg.md', b.id)
})

test('annotationMessage：多行摘录 / 批注压成单行', () => {
  const a = addAnnotation('msg2.md', '跨段\n\n  摘录  ', '第一行\n第二行')
  assert.equal(annotationMessage('T', annotationsOf('msg2.md')), '关于《T》的批注：\n跨段 摘录→第一行 第二行')
  removeAnnotation('msg2.md', a.id)
})

test('外发信箱：存入取走一次清空，未存入取到 null', () => {
  assert.equal(takeAiSend(), null)
  stashAiSend('关于《X》的批注：\nq→n')
  assert.equal(takeAiSend(), '关于《X》的批注：\nq→n')
  assert.equal(takeAiSend(), null, '取走即清空，双表面同取只消费一次')
  stashAiSend('m1')
  stashAiSend('m2')
  assert.equal(takeAiSend(), 'm2', '重复存入 = 覆盖（架上「发给 AI」以最后一次为准）')
})
