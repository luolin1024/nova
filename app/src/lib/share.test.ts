// 运行：node --test src/lib/share.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { SHARE_BASE, shareIdOk, shareUrl, reduceShare, type ShareView } from './share.ts'

// ---------- URL 拼接（SHARE_BASE 占位常量 + /s/{id}，ADR-051） ----------

test('shareUrl 拼接 {SHARE_BASE}/s/{id}', () => {
  const id = '0123456789abcdef0123456789abcdef'
  assert.equal(shareUrl(id), `${SHARE_BASE}/s/${id}`)
  assert.equal(shareUrl(id), 'https://share.navo.example.invalid/s/0123456789abcdef0123456789abcdef')
})

test('shareIdOk 只认 128bit hex（不可猜测 id 的形状闸口）', () => {
  assert.equal(shareIdOk('0123456789abcdef0123456789abcdef'), true)
  assert.equal(shareIdOk('ABCDEF0123456789ABCDEF0123456789'), true, '大小写不限')
  assert.equal(shareIdOk('short'), false)
  assert.equal(shareIdOk('0123456789abcdef0123456789abcdeg'), false, '非 hex 拒')
  assert.equal(shareIdOk('0123456789abcdef0123456789abcde'), false, '31 位拒')
  assert.equal(shareIdOk('../0123456789abcdef0123456789abcdef'), false, '路径注入拒')
})

// ---------- 状态流转（PRD：active →（撤销）→ revoked 终态；再创建回 active 新链接） ----------

const active = (id = '0123456789abcdef0123456789abcdef'): ShareView => ({
  phase: 'active',
  id,
  url: shareUrl(id),
})

test('query：有 active id → active 态并带 URL；null/非法 → 未分享态', () => {
  assert.deepEqual(reduceShare({ phase: 'none' }, { type: 'query', id: '0123456789abcdef0123456789abcdef' }), active())
  assert.deepEqual(reduceShare(active(), { type: 'query', id: null }), { phase: 'none' })
  assert.deepEqual(reduceShare(active(), { type: 'query', id: 'garbage' }), { phase: 'none' }, '非法 id 不进 active 态')
})

test('created：进入 active 态（首次创建或撤销后新建）', () => {
  assert.deepEqual(reduceShare({ phase: 'none' }, { type: 'created', id: '0123456789abcdef0123456789abcdef' }), active())
  assert.deepEqual(reduceShare({ phase: 'revoked' }, { type: 'created', id: 'fedcba9876543210fedcba9876543210' }), {
    phase: 'active',
    id: 'fedcba9876543210fedcba9876543210',
    url: shareUrl('fedcba9876543210fedcba9876543210'),
  })
})

test('created：非法 id 保持原状态（服务端响应异常不假亮链接）', () => {
  const prev = active()
  assert.equal(reduceShare(prev, { type: 'created', id: 'nope' }), prev)
})

test('revoked：终态提示态；可再创建新链接', () => {
  assert.deepEqual(reduceShare(active(), { type: 'revoked' }), { phase: 'revoked' })
  assert.deepEqual(reduceShare({ phase: 'revoked' }, { type: 'query', id: null }), { phase: 'none' }, '重开面板回到真实状态')
})
