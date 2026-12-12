// 运行：node --test src/lib/workflows.test.ts
// 技能编排工作流（T-61）前端纯逻辑：参数模板解析（与 Rust wf_resolve 同语义）、
// 名字收紧、向导校验（与 Rust wf_validate 同口径）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { emptyDef, resolveTemplate, sanitizeName, validateDef, WF_INJECT_CAP, type WorkflowDef } from './workflows.ts'

test('参数模板解析：{{prev.output}} 与命名输出替换，未知占位原样保留', () => {
  const vars = { 'prev.output': '上一步产出', digest: '摘要内容' }
  assert.equal(resolveTemplate('把 {{ prev.output }} 转成标题', vars), '把 上一步产出 转成标题')
  assert.equal(resolveTemplate('基于 {{digest}} 写三条要点', vars), '基于 摘要内容 写三条要点')
  assert.equal(resolveTemplate('未知 {{nope}} 不动，{{prev.output}} 替换', vars), '未知 {{nope}} 不动，上一步产出 替换')
  assert.equal(resolveTemplate('没有占位', vars), '没有占位')
})

test('参数模板解析：注入值超上限截断并附说明（与 Rust WF_INJECT_CAP 同口径）', () => {
  const out = resolveTemplate('{{prev.output}}', { 'prev.output': '字'.repeat(WF_INJECT_CAP + 10) })
  assert.equal([...out].length, WF_INJECT_CAP + [...'\n…（注入内容过长，已截断）'].length)
  assert.ok(out.endsWith('（注入内容过长，已截断）'))
})

test('名字收紧：非空、≤40 字符、禁 / \\ 与点开头（与 Rust bots::sanitize_name 同口径）', () => {
  assert.equal(sanitizeName('  晨报生成 '), '晨报生成')
  assert.equal(sanitizeName(''), null)
  assert.equal(sanitizeName('a/b'), null)
  assert.equal(sanitizeName('a\\b'), null)
  assert.equal(sanitizeName('.hidden'), null)
  assert.equal(sanitizeName('长'.repeat(41)), null)
  assert.equal(sanitizeName('长'.repeat(40)), '长'.repeat(40))
})

const goodDef = (): WorkflowDef => ({
  ...emptyDef(),
  name: '晨报生成',
  steps: [{ skill: 'digest', params: { material: 'x' }, as: 'digest' }],
})

test('向导校验：合法定义零错误', () => {
  assert.deepEqual(validateDef(goodDef()), [])
})

test('向导校验：空步 / 超步数 / 非法 runtime / 缺技能名报错', () => {
  assert.ok(validateDef({ ...goodDef(), steps: [] }).some(e => e.includes('至少需要一步')))
  const many = { ...goodDef(), steps: Array.from({ length: 21 }, () => ({ skill: 's', params: {} })) }
  assert.ok(validateDef(many).some(e => e.includes('步数超过上限')))
  assert.ok(validateDef({ ...goodDef(), runtime: 'pi' }).some(e => e.includes('claude / codex')))
  assert.ok(validateDef({ ...goodDef(), steps: [{ skill: ' ', params: {} }] }).some(e => e.includes('缺技能')))
})

test('向导校验：输出名（as）只允许字母数字与 -_，且不得重复', () => {
  assert.ok(validateDef({ ...goodDef(), steps: [{ skill: 's', params: {}, as: 'a.b' }] }).some(e => e.includes('输出名')))
  const dup = { ...goodDef(), steps: [{ skill: 's', params: {}, as: 'out' }, { skill: 's2', params: {}, as: 'out' }] }
  assert.ok(validateDef(dup).some(e => e.includes('重复')))
  const ok = { ...goodDef(), steps: [{ skill: 's', params: {}, as: 'out-1_2' }] }
  assert.deepEqual(validateDef(ok), [])
})

test('向导校验：坏名字与空白参数名报错', () => {
  assert.ok(validateDef({ ...goodDef(), name: 'a/b' }).some(e => e.includes('名字')))
  assert.ok(
    validateDef({ ...goodDef(), steps: [{ skill: 's', params: { ' ': 'v' } }] }).some(e => e.includes('空白参数名')),
  )
})
