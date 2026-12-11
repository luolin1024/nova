// 运行：node --test src/lib/railWide.test.ts
// railWide.ts 是纯模块（localStorage 经 try/catch 兜底）：Node 静态 import 可跑，
// 写路径用例装内存 localStorage（同 embedConsent.test.ts 的装法）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { midTruncate, readRailWide, writeRailWide } from './railWide.ts'

const g = globalThis as { localStorage?: unknown } // Node 裸环境无全局 localStorage：装内存版供写路径用例
const mem = new Map<string, string>()
g.localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
}

test('midTruncate：短名原样；超限中缀省略号保留头尾', () => {
  assert.equal(midTruncate('我的库', 7), '我的库', '未超限原样')
  assert.equal(midTruncate('演示库（浏览器预览）', 7), '演示库…预览）', '中缀截断：头3+…+尾3')
  assert.equal(midTruncate('abcdefgh', 7), 'abc…fgh')
  assert.equal(midTruncate('', 7), '')
})

test('readRailWide：无 localStorage（Node 裸环境）默认展开', () => {
  const saved = g.localStorage
  delete g.localStorage
  try {
    assert.equal(readRailWide(), true, '缺省 = 默认展开')
  } finally {
    g.localStorage = saved
  }
})

test('writeRailWide/readRailWide：写入记忆开合', () => {
  assert.equal(readRailWide(), true, '内存 localStorage 空 = 默认展开')
  writeRailWide(false)
  assert.equal(readRailWide(), false, '收起选择被记住')
  writeRailWide(true)
  assert.equal(readRailWide(), true, '展开选择被记住')
})
