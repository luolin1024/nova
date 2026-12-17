// 运行：node --test src/main/updateSource.test.ts
//
// 更新源（github/gitee）动态 feed：枚举归一、feed URL 组装、settings.json 读取回退。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { feedUrlFor, normalizeSource, readSourceFrom, readUpdateFlags } from './updateSource.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'nova-updsrc-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))

test('normalizeSource：gitee 保留，其余（含缺失/乱值）回落 github', () => {
  assert.equal(normalizeSource('gitee'), 'gitee')
  assert.equal(normalizeSource('github'), 'github')
  assert.equal(normalizeSource('gitee.com'), 'github')
  assert.equal(normalizeSource(undefined), 'github')
})

test('feedUrlFor：latest.yml 与安装包同 tag 目录，收尾斜杠', () => {
  assert.equal(feedUrlFor('gitee', 'v0.2.0'), 'https://gitee.com/mumuzero/nova/releases/download/v0.2.0/')
  assert.equal(feedUrlFor('github', 'v1.2.3'), 'https://github.com/luolin1024/nova/releases/download/v1.2.3/')
})

test('readSourceFrom：读 settings.json 的 update_source；坏 JSON/缺文件回落 github', () => {
  const home = path.join(dir, 'home')
  mkdirSync(home)
  writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ update_source: 'gitee' }))
  assert.equal(readSourceFrom(home), 'gitee')
  writeFileSync(path.join(home, 'settings.json'), '{oops')
  assert.equal(readSourceFrom(home), 'github')
  assert.equal(readSourceFrom(path.join(dir, 'nope')), 'github')
})

test('readUpdateFlags（T-169）：缺字段/坏 JSON/缺文件 = 两档全开；显式 false 只关对应档', () => {
  const home = path.join(dir, 'home-flags')
  mkdirSync(home)
  const write = (s: string): void => writeFileSync(path.join(home, 'settings.json'), s)
  assert.deepEqual(readUpdateFlags(path.join(dir, 'nope-flags')), { check: true, install: true })
  write('{oops')
  assert.deepEqual(readUpdateFlags(home), { check: true, install: true })
  write(JSON.stringify({}))
  assert.deepEqual(readUpdateFlags(home), { check: true, install: true })
  write(JSON.stringify({ auto_update: false }))
  assert.deepEqual(readUpdateFlags(home), { check: false, install: true })
  write(JSON.stringify({ auto_update_install: false }))
  assert.deepEqual(readUpdateFlags(home), { check: true, install: false })
  write(JSON.stringify({ auto_update: false, auto_update_install: false }))
  assert.deepEqual(readUpdateFlags(home), { check: false, install: false })
})
