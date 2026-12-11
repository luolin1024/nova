// 运行：node --test src/lib/feedback.test.ts
//
// 快速反馈出口纯函数：GitHub Issue 预填（title 截 20 字 / body 分隔线+环境信息 / encodeURIComponent）
// 与飞书表单占位链接（占位=原样跳常量；真实链接=类型+描述拼进 attempt）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { FEEDBACK_FORM_URL, feishuFormUrl, githubIssueBody, githubIssueTitle, githubIssueUrl } from './feedback.ts'

const env = { version: '0.1.0', platform: 'Win32', time: '2026/12/11 10:00:00' }

test('GitHub Issue 标题：[类型] + 描述前 20 字', () => {
  assert.equal(githubIssueTitle('缺陷', '复制粘贴丢失格式'), '[缺陷] 复制粘贴丢失格式')
  assert.equal(githubIssueTitle('建议', 'a'.repeat(30)), `[建议] ${'a'.repeat(20)}`)
})

test('GitHub Issue 正文：描述 + 分隔线 + 环境信息（版本/平台/时间）', () => {
  assert.equal(
    githubIssueBody('描述正文', env),
    '描述正文\n\n---\n\n- 版本：v0.1.0\n- 平台：Win32\n- 时间：2026/12/11 10:00:00',
  )
})

test('GitHub issues/new 链接：title/body encodeURIComponent 预填', () => {
  const url = githubIssueUrl('缺陷', '标题带空格 与&符号', env)
  assert.ok(url.startsWith('https://github.com/luolin1024/nova/issues/new?'), url)
  assert.ok(url.includes(encodeURIComponent('[缺陷] 标题带空格 与&符号')), 'title 走 encodeURIComponent')
  const q = new URL(url).searchParams
  assert.equal(q.get('title'), '[缺陷] 标题带空格 与&符号')
  assert.equal(q.get('body'), githubIssueBody('标题带空格 与&符号', env))
})

test('飞书表单：占位常量原样返回；真实表单把「类型 描述」拼进 attempt', () => {
  assert.equal(feishuFormUrl('缺陷', '任意描述'), FEEDBACK_FORM_URL)
  const real = 'https://example.feishu.cn/share/form'
  assert.equal(new URL(feishuFormUrl('建议', '加个导出', real)).searchParams.get('attempt'), '建议 加个导出')
})
