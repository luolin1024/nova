// 运行：node --test src/main/hubGuard.test.ts
// hub_fetch 目标校验（信任边界）：https 限定 + 内网/保留主机拒
import test from 'node:test'
import assert from 'node:assert/strict'
import { hubFetchTarget, isBlockedHost } from './hubGuard.ts'

test('isBlockedHost：IPv4 私网段、IPv6 字面量、本地后缀全拒', () => {
  for (const bad of [
    'localhost',
    'api.localhost',
    'nas.local',
    'svc.internal',
    '127.0.0.1',
    '10.1.2.3',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '172.16.0.1',
    '172.31.255.255',
    '::1',
    'fe80::1',
    '',
  ]) {
    assert.ok(isBlockedHost(bad), `${bad} 应被拒`)
  }
  for (const ok of ['api.github.com', 'rsshub.example.com', '172.32.0.1', '9.9.9.9']) {
    assert.ok(!isBlockedHost(ok), `${ok} 应放行`)
  }
})

test('hubFetchTarget：非 https 拒、坏 URL 拒、合法公网 https 返回 URL', () => {
  assert.throws(() => hubFetchTarget('http://api.github.com/x'), /仅允许 https/)
  assert.throws(() => hubFetchTarget('file://c/x'), /仅允许 https/)
  assert.throws(() => hubFetchTarget('https://127.0.0.1/x'), /拒绝内网/)
  assert.throws(() => hubFetchTarget('not a url'), /URL 不合法/)
  assert.equal(hubFetchTarget('https://api.github.com/repos/a/b/releases').hostname, 'api.github.com')
})
