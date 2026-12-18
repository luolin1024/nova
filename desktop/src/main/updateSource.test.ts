// 运行：node --test src/main/updateSource.test.ts
//
// 更新源（github/gitee）动态 feed：枚举归一、feed URL 组装、settings.json 读取回退。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { feedUrlFor, latestTag, normalizeSource, readSourceFrom, readUpdateFlags } from './updateSource.ts'

// latestTag 兜底解析：以注入 fetch 替身模拟「API 被拦 → redirect 页 302」与全败两态
const realFetch = globalThis.fetch
after(() => { globalThis.fetch = realFetch })

function fakeFetch(routes: (url: string) => { status: number; body?: unknown; finalUrl?: string } | null): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    const r = routes(url)
    if (!r) throw new TypeError('network blocked')
    const res = new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
    if (r.finalUrl) Object.defineProperty(res, 'url', { value: r.finalUrl })
    return res
  }) as typeof fetch
}

test('latestTag：API 正常返回 tag_name', async () => {
  fakeFetch(url => (url.includes('api.github.com') ? { status: 200, body: { tag_name: 'v0.1.6' } } : null))
  assert.equal(await latestTag('github'), 'v0.1.6')
})

test('latestTag：API 非_ok/被拦 → redirect 302 终点 /tag/<tag> 兜底（T-176 负责人报障场景）', async () => {
  fakeFetch(url => {
    if (url.includes('api.github.com')) return { status: 403 }
    if (url === 'https://github.com/luolin1024/nova/releases/latest')
      return { status: 200, finalUrl: 'https://github.com/luolin1024/nova/releases/tag/v0.1.6' }
    return null
  })
  assert.equal(await latestTag('github'), 'v0.1.6')
})

test('latestTag：API 与 redirect 全败 → null（按已是最新静默）；gitee 无 redirect 同样 null', async () => {
  fakeFetch(() => null)
  assert.equal(await latestTag('github'), null)
  assert.equal(await latestTag('gitee'), null)
})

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
