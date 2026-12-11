// 运行：node --test src/main/annotations.test.ts
//
// 划线锚点存储（阶段 2）：URL 归一/hash 稳定、读写往返、损坏回落重建、注解增删改、形状校验。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  addAnnotation,
  annoFile,
  isAnnotation,
  loadDoc,
  normalizeUrl,
  removeAnnotation,
  saveDoc,
  setNote,
  urlKey,
  type WebAnnotation,
} from './annotations.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'nova-anno-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const anno = (id: string, quote: string): WebAnnotation => ({
  id,
  selectors: [
    { type: 'TextPositionSelector', start: 10, end: 10 + quote.length },
    { type: 'TextQuoteSelector', exact: quote, prefix: '前文', suffix: '后文' },
  ],
  quote,
  color: 'yellow',
  createdAt: '2026-12-10T00:00:00.000Z',
})

test('normalizeUrl/urlKey：去 hash 稳定、不同 URL 不同键', () => {
  assert.equal(normalizeUrl('http://a.b/p?x=1#frag'), 'http://a.b/p?x=1')
  assert.equal(urlKey('http://a.b/p#one'), urlKey('http://a.b/p#two'))
  assert.notEqual(urlKey('http://a.b/p'), urlKey('http://a.b/q'))
  assert.equal(urlKey('http://a.b/p'), urlKey('http://a.b/p'))
  // 非法 URL 原样回落，不抛
  assert.equal(normalizeUrl('not-a-url'), 'not-a-url')
})

test('saveDoc/loadDoc：往返一致（temp+rename 原子落盘后无 .tmp 残留）', () => {
  const doc = { url: 'http://a.b/p', title: '页面', annotations: [anno('a1', '第一处')] }
  saveDoc(dir, doc)
  assert.equal(readFileSync(annoFile(dir, doc.url), 'utf8').includes('.tmp'), false)
  const back = loadDoc(dir, doc.url, '导航标题')
  assert.equal(back.url, doc.url)
  assert.equal(back.title, '页面')
  assert.equal(back.annotations.length, 1)
  assert.equal(back.annotations[0].quote, '第一处')
})

test('loadDoc：缺失/损坏/半截文件 → 空文档回落不抛', () => {
  assert.deepEqual(loadDoc(dir, 'http://a.b/missing'), { url: 'http://a.b/missing', title: '', annotations: [] })
  const bad = annoFile(dir, 'http://a.b/corrupt')
  writeFileSync(bad, 'corrupt{{{ 不是 JSON')
  assert.deepEqual(loadDoc(dir, 'http://a.b/corrupt', 'T'), { url: 'http://a.b/corrupt', title: 'T', annotations: [] })
  // 损坏后写回即重建
  saveDoc(dir, { url: 'http://a.b/corrupt', title: '重建', annotations: [anno('a2', '重建条目')] })
  assert.equal(loadDoc(dir, 'http://a.b/corrupt').annotations.length, 1)
  // 半截 JSON（写中断形态）同样回落
  writeFileSync(annoFile(dir, 'http://a.b/half'), '{"url":"http://a.b/half","annotations":[{"id":"x"')
  assert.deepEqual(loadDoc(dir, 'http://a.b/half').annotations, [])
})

test('addAnnotation/removeAnnotation/setNote：按 id 去重与批注增删', () => {
  const doc = { url: 'http://a.b/ops', title: '', annotations: [anno('a1', '一')] }
  addAnnotation(doc, anno('a2', '二'))
  addAnnotation(doc, anno('a1', '一（重写）'))
  assert.equal(doc.annotations.length, 2)
  assert.equal(doc.annotations[1].quote, '一（重写）')
  assert.equal(removeAnnotation(doc, 'a2'), true)
  assert.equal(removeAnnotation(doc, 'nope'), false)
  assert.equal(setNote(doc, 'a1', '重点'), true)
  assert.equal(doc.annotations[0].note, '重点')
  assert.equal(setNote(doc, 'a1', ''), true)
  assert.equal('note' in doc.annotations[0], false)
  assert.equal(setNote(doc, 'gone', 'x'), false)
})

test('isAnnotation：形状校验拒垃圾与超限', () => {
  assert.equal(isAnnotation(anno('a1', 'ok')), true)
  for (const bad of [null, 42, {}, { id: '', quote: 'q', color: 'yellow', createdAt: 't', selectors: [{}] }, { id: 'a', quote: 'q', color: 'c', createdAt: 't', selectors: [] }, { id: 'a'.repeat(65), quote: 'q', color: 'c', createdAt: 't', selectors: [{}] }]) {
    assert.equal(isAnnotation(bad), false)
  }
})
