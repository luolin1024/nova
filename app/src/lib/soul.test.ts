// 运行：node --test src/lib/soul.test.ts
// Bots 最小版（T-52）SOUL.md 纯逻辑：路径口径、唤醒提示词、回答里 memory 围栏的提取、
// 记忆点追加进 SOUL.md 的记忆节（前端 Diff 预览与 Rust 模板同一节名口径）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendMemory, extractMemory, soulPath, wakePrompt } from './soul.ts'

test('soulPath 是库内相对路径口径', () => {
  assert.equal(soulPath('小灵'), 'bots/小灵/SOUL.md')
})

test('extractMemory 抽出 memory 围栏里的行，剥列表符、去空行与去重', () => {
  const answer = ['自省：一切正常。', '```memory', '- 用户偏好简洁', '', '- 项目已定稿', '用户偏好简洁', '```', '以上。'].join('\n')
  assert.deepEqual(extractMemory(answer), ['用户偏好简洁', '项目已定稿'])
})

test('extractMemory 没有围栏或空围栏都是空数组', () => {
  assert.deepEqual(extractMemory('普通回答，没有围栏'), [])
  assert.deepEqual(extractMemory('```memory\n```\n'), [])
  assert.deepEqual(extractMemory(''), [])
})

test('extractMemory 忽略其他语言的围栏', () => {
  assert.deepEqual(extractMemory('```python\n- 不是记忆\n```'), [])
})

test('extractMemory 上限 10 条（防一轮灌爆记忆节）', () => {
  const answer = '```memory\n' + Array.from({ length: 15 }, (_, i) => `- 点${i}`).join('\n') + '\n```'
  assert.equal(extractMemory(answer).length, 10)
})

test('appendMemory 追加进已有记忆节的末尾（下一个标题之前）', () => {
  const soul = '# 秘书\n\n人设。\n\n## 指令\n\n守时。\n\n## 记忆\n\n- 旧点\n\n## 其他\n\n内容'
  const out = appendMemory(soul, ['新点'])
  assert.equal(out, '# 秘书\n\n人设。\n\n## 指令\n\n守时。\n\n## 记忆\n\n- 旧点\n- 新点\n\n## 其他\n\n内容')
})

test('appendMemory 记忆节缺失时在文末补节', () => {
  const out = appendMemory('# 甲\n\n人设。\n', ['点一'])
  assert.equal(out, '# 甲\n\n人设。\n\n## 记忆\n\n- 点一\n')
})

test('appendMemory 跳过已在 SOUL.md 里的点，全跳过时原样返回', () => {
  const soul = '# 甲\n\n## 记忆\n\n- 已有\n'
  assert.equal(appendMemory(soul, ['已有', '新点']), '# 甲\n\n## 记忆\n\n- 已有\n- 新点\n')
  assert.equal(appendMemory(soul, ['已有']), soul)
})

test('appendMemory 空点列表原样返回', () => {
  const soul = '# 甲\n'
  assert.equal(appendMemory(soul, []), soul)
})

test('wakePrompt 带上 Bot 名与围栏约定', () => {
  const p = wakePrompt('秘书')
  assert.ok(p.includes('秘书'))
  assert.ok(p.includes('```memory'))
})
