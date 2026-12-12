// T-59 选择题判分与学习统计纯函数契约测试（与 Rust learning::score_mc 同口径，缺失或漂移即红）。
// 运行：node --test src/lib/quiz.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dayKey, learnedMaterialCount, quizAccuracy, scoreMc, streakDays, type McQuestion } from './quiz.ts'

const mc = (q: string, answer: number): McQuestion => ({ chapter_idx: 0, q, options: ['甲', '乙', '丙', '丁'], answer })

test('scoreMc 全对 good / 全错 weak / 有对有错 partial，与 Rust score_mc 同口径', () => {
  const qs = [mc('问一', 1), mc('问二', 2)]
  assert.equal(scoreMc(qs, [1, 2]).state, 'good')
  const wrong = scoreMc(qs, [0, 3])
  assert.equal(wrong.state, 'weak')
  assert.equal(wrong.verdicts[0].verdict, 'weak')
  assert.equal(wrong.verdicts[0].comment, '正确答案：乙', '错题点评带正确答案')
  const mixed = scoreMc(qs, [1, 99])
  assert.equal(mixed.state, 'partial')
  assert.equal(mixed.verdicts[1].verdict, 'weak', '越界下标按错算')
  assert.equal(scoreMc(qs, []).state, 'weak', '整卷未作答 = 全错')
})

test('quizAccuracy 统计历次 verdict 的 good 占比，没测过 = 0', () => {
  assert.deepEqual(quizAccuracy([]), { correct: 0, total: 0, rate: 0 })
  const entries = [
    { verdict: [{ index: 0, verdict: 'good' }, { index: 1, verdict: 'weak' }] },
    { verdict: [{ index: 0, verdict: 'good' }] },
    { questions: ['无评定记录的旧数据'] },
  ]
  assert.deepEqual(quizAccuracy(entries), { correct: 2, total: 3, rate: 2 / 3 })
})

test('streakDays 从今天往回连续计数，今天没学不断签，断档即停', () => {
  const today = '2026-12-12'
  const d = (offset: number) => {
    const t = new Date(Date.UTC(2026, 11, 12) - offset * 86_400_000)
    return t.toISOString().slice(0, 10)
  }
  assert.equal(streakDays([today, d(1), d(2)], today), 3, '今天+昨天+前天 = 3 天')
  assert.equal(streakDays([d(1), d(2)], today), 2, '今天还没学：从昨天起算不打断')
  assert.equal(streakDays([d(2), d(3)], today), 0, '最近一次在两天前 = 已断签')
  assert.equal(streakDays([d(1), d(3)], today), 1, '断档只数到断点')
  assert.equal(streakDays([], today), 0)
})

test('dayKey 按本地时区取日期键', () => {
  // 用本地分量构造时间戳，抽取结果与构造日期一致（不受运行环境时区影响）
  const d = new Date(2026, 11, 12, 5, 30)
  assert.equal(dayKey(d.getTime() / 1000), '2026-12-12')
})

test('learnedMaterialCount 数「任一章掌握度 ≠ 未学」的材料', () => {
  const materials = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const mastery = {
    a: [{ state: 'good' }, { state: 'none' }],
    b: [],
  }
  assert.equal(learnedMaterialCount(materials, mastery), 1)
})
