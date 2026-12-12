import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { resolveDistFile } from './appDist.ts'

// 仓库只在 Windows 上跑壳与安装链（NSIS）：路径字面量 win 风格，期望值用 path.join 拼接
const dist = path.normalize('C:\\repo\\nova\\app\\dist')

test('resolveDistFile: 墙内资源照常解析，编码点段归一后仍在墙内（不误杀）', () => {
  assert.equal(resolveDistFile(dist, 'nova://app/assets/app-1.js'), path.join(dist, 'assets', 'app-1.js'))
  assert.equal(resolveDistFile(dist, 'nova://app/assets%2F..%2Fassets%2Fok.js'), path.join(dist, 'assets', 'ok.js'))
})

test('resolveDistFile: 根路径与目录尾斜杠回落 index.html', () => {
  assert.equal(resolveDistFile(dist, 'nova://app/'), path.join(dist, 'index.html'))
  assert.equal(resolveDistFile(dist, 'nova://app/assets/'), path.join(dist, 'assets', 'index.html'))
})

test('resolveDistFile: 编码目录穿越拒绝（URL 解析器折叠不掉，decode 后 normalize 越墙）', () => {
  assert.equal(resolveDistFile(dist, 'nova://app/..%2F..%2Fwin.ini'), null)
  assert.equal(resolveDistFile(dist, 'nova://app/..%2F'), null, '落到 appDist 父目录不放行')
})

test('resolveDistFile: 同前缀目录名绕过拒绝（T-38 本体）', () => {
  assert.equal(
    resolveDistFile(dist, 'nova://app/..%2Fapp%2Fdist-evil%2Fmain.js'),
    null,
    'dist-evil 规范化后以 dist 前缀开头：裸 startsWith(appDist) 会放行，sep 接界才算墙内',
  )
})

test('resolveDistFile: 非 URL 字符串拒绝', () => {
  assert.equal(resolveDistFile(dist, 'not a url'), null)
})
