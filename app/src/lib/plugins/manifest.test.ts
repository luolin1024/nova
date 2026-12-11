// 运行：node --test src/lib/plugins/manifest.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PERMISSIONS, validateManifest, permissionLabel } from './manifest.ts'

const ok = (over = {}) => validateManifest({ name: '测试插件', version: '1.0.0', permissions: ['commands'], entry: 'entry.js', ...over })

test('合法清单原样通过', () => {
  const m = ok({ permissions: PERMISSIONS })
  assert.equal(m.name, '测试插件')
  assert.deepEqual(m.permissions, PERMISSIONS)
})

test('缺失字段拒绝', () => {
  for (const [over, why] of [
    [{ name: ' ' }, '空名称'],
    [{ version: '' }, '空版本'],
    [{ entry: '' }, '空入口'],
    [{ name: undefined }, '没有名称'],
    [{ permissions: undefined }, '没有权限数组'],
  ] as const) {
    assert.throws(() => ok(over), undefined, why)
  }
})

test('未知权限拒绝安装（PRD/ADR-052）', () => {
  assert.throws(() => ok({ permissions: ['commands', 'fs.root'] }), /未知权限「fs\.root」/)
  assert.throws(() => ok({ permissions: 'commands' }), /permissions 必须是字符串数组/)
})

test('入口必须是目录内相对路径', () => {
  for (const entry of ['../outside.js', '/abs.js', 'a\\b.js', './here.js', 'sub/../e.js']) {
    assert.throws(() => ok({ entry }), entry)
  }
  assert.doesNotThrow(() => ok({ entry: 'lib/entry.js' }))
})

test('权限文案可读，未知权限原样回显', () => {
  assert.equal(permissionLabel('sync.webdav'), 'WebDAV 同步（宿主代执行网络请求）')
  assert.equal(permissionLabel('mystery'), 'mystery')
})
