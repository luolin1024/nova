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

test('顶栏视图贡献（T-122）：合法声明原样通过、icon 可缺省；形状非法拒绝；旧清单无字段 = 不贡献', () => {
  const m = ok({ contributions: { views: [{ id: 'hub', title: '信息中心', icon: 'projects' }] } })
  assert.deepEqual(m.contributions, { views: [{ id: 'hub', title: '信息中心', icon: 'projects' }] })
  assert.deepEqual(ok({ contributions: { views: [{ id: 'hub', title: '信息中心' }] } }).contributions?.views, [{ id: 'hub', title: '信息中心' }], 'icon 可缺省')
  assert.equal(ok().contributions, undefined, '无声明字段 = 不贡献')
  assert.throws(() => ok({ contributions: 'nope' }), /contributions 必须是对象/)
  assert.throws(() => ok({ contributions: { views: 'nope' } }), /contributions\.views 必须是数组/)
  assert.throws(() => ok({ contributions: { views: [{ id: 'hub' }] } }), /需要 id 与 title/)
  assert.throws(() => ok({ contributions: { views: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] } }), /id 重复/)
})

test('权限文案可读，未知权限原样回显', () => {
  assert.equal(permissionLabel('sync.webdav'), 'WebDAV 同步（宿主代执行网络请求）')
  assert.equal(permissionLabel('mystery'), 'mystery')
})
