// 运行：node --test src/lib/escapeChain.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { escapeLayer, type EscapeFlags } from './escapeChain.ts'

const flags = (over: Partial<EscapeFlags> = {}): EscapeFlags => ({
  paletteOpen: false,
  settingsOpen: false,
  searchOpen: false,
  aiOpen: false,
  splitPath: null,
  tagFilterOpen: false,
  focus: false,
  ...over,
})

test('自上而下收起链：浮层按顶层优先逐层让位', () => {
  assert.equal(escapeLayer(flags({ paletteOpen: true }), false), 'palette')
  assert.equal(escapeLayer(flags({ paletteOpen: true, splitPath: 'b.md' }), false), 'palette', '面板开着时先收面板，不直接收分屏')
  assert.equal(escapeLayer(flags({ settingsOpen: true }), false), 'settings')
  assert.equal(escapeLayer(flags({ searchOpen: true }), false), 'search', '搜索弹窗排在设置之下、切库弹层之上')
  assert.equal(escapeLayer(flags({ aiOpen: true }), false), 'ai')
  assert.equal(escapeLayer(flags(), true), 'diff', 'Diff 层返回但 App 不处理（DiffView 在 window 自收）')
})

test('分屏：上层浮层全关时 Esc 收分屏；焦点丢失（拖拽后）也能收（狗粮 P2 主诉）', () => {
  assert.equal(escapeLayer(flags({ splitPath: 'b.md' }), false), 'split')
  assert.equal(escapeLayer(flags({ splitPath: 'b.md', tagFilterOpen: true, focus: true }), false), 'split', '筛选/专注都排在分屏之后')
  assert.equal(escapeLayer(flags({ splitPath: 'b.md', paletteOpen: true }), false), 'palette', '面板仍开着（残留）时第一次 Esc 收面板，再一次才轮到分屏')
})

test('分屏之下：标签筛选 → 专注 → 空', () => {
  assert.equal(escapeLayer(flags({ tagFilterOpen: true }), false), 'tag')
  assert.equal(escapeLayer(flags({ focus: true }), false), 'focus')
  assert.equal(escapeLayer(flags()), null, '没有可收的层')
})
