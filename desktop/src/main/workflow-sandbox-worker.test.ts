import assert from 'node:assert/strict'
import { test } from 'node:test'
import { domainAllowed, hostOf, parseArticle } from './workflow-sandbox-worker.ts'

// T-111 回归（2026-12-14 Wave C 功能测试实证）：linkedom 0.18 的 parseHTML 返回 window 形态
// （Readability 抛「should be a document object」）、turndown dist 无 module 出口（loadCjs 拿到
// 空对象）——readArticle 曾两处同断；此测试锁住「HTML → readability 正文 → Markdown」全链
test('parseArticle turns html into readability markdown', () => {
  const html = '<!doctype html><html><head><title>量子纠缠实验观察</title></head><body><nav>站点导航</nav><article><h1>量子纠缠实验观察</h1><p>波函数坍缩现场记录：纠缠对自旋反相关。</p></article><footer>页脚</footer></body></html>'
  const out = parseArticle(html)
  assert.equal(out.title, '量子纠缠实验观察')
  assert.match(String(out.markdown), /波函数坍缩现场记录/, 'readability 正文进 markdown')
  assert.match(String(out.excerpt ?? ''), /纠缠对/, '摘要在位')
})

// T-111：脚本沙箱的域名白名单门（安全面）：精确 / 子域通配 / 大小写 / 协议拒绝
test('hostOf rejects non-http protocols and garbage', () => {
  assert.equal(hostOf('https://example.com/a'), 'example.com')
  assert.equal(hostOf('http://Example.com:8080/x'), 'example.com')
  assert.equal(hostOf('ftp://example.com'), null, '非 http(s) 协议拒绝')
  assert.equal(hostOf('file:///etc/passwd'), null)
  assert.equal(hostOf('not a url'), null)
})

test('domainAllowed matches exact host and wildcard subdomain only', () => {
  const allow = ['example.com', '*.corp.cn', 'API.IO']
  assert.equal(domainAllowed('example.com', allow), true)
  assert.equal(domainAllowed('api.io', allow), true, '白名单条目大小写折叠')
  assert.equal(domainAllowed('evil.io', allow), false)
  assert.equal(domainAllowed('corp.cn', allow), false, '裸域不在 *.corp.cn 里')
  assert.equal(domainAllowed('a.corp.cn', allow), true)
  assert.equal(domainAllowed('deep.a.corp.cn', allow), true)
  assert.equal(domainAllowed('example.com.evil.io', allow), false, '后缀伪装拒绝')
  assert.equal(domainAllowed('example.com', []), false, '默认全禁')
})
