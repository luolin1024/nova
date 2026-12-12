/**
 * 选择题测验判分与学习统计纯函数（T-59）。判分与 Rust learning::score_mc 同口径
 * （Rust 为落库权威，TS 供前端即时反馈与统计）：选对 good、选错/未答 weak；
 * 全对 good、全错 weak、其余 partial。统计从既有学习记录派生：
 * learning_mastery.quiz 历次（verdict 计正确率、at 计学习日）+ 资料 created_at。
 */

/** 一道四选一选择题（对齐 backend.ts 的 LearningQuizQuestion） */
export interface McQuestion {
  chapter_idx: number
  q: string
  options: string[]
  answer: number
}

export interface QuizVerdict {
  index: number
  verdict: 'good' | 'weak'
  comment: string
}

export interface McScore {
  state: 'good' | 'partial' | 'weak'
  verdicts: QuizVerdict[]
}

/** MC 判分（与 Rust score_mc 逐条同口径）：越界下标与缺答都按错算 */
export function scoreMc(questions: McQuestion[], answers: number[]): McScore {
  const verdicts: QuizVerdict[] = questions.map((q, i) =>
    answers[i] === q.answer
      ? { index: i, verdict: 'good', comment: '答对了' }
      : { index: i, verdict: 'weak', comment: `正确答案：${q.options[q.answer] ?? '（缺失）'}` },
  )
  const good = verdicts.filter(v => v.verdict === 'good').length
  const state = good === verdicts.length ? 'good' : good === 0 ? 'weak' : 'partial'
  return { state, verdicts }
}

/** quiz_json 的一条历次记录（新旧题型通用：问答题 answers 为原文，选择题为下标） */
export interface QuizEntry {
  questions?: string[]
  answers?: (string | number)[]
  verdict?: { index: number; verdict: string; comment?: string }[]
  at?: number
}

/** 测验正确率：历次 quiz_json 里 good 占比；没测过 = rate 0 */
export function quizAccuracy(entries: QuizEntry[]): { correct: number; total: number; rate: number } {
  let correct = 0
  let total = 0
  for (const e of entries)
    for (const v of e.verdict ?? []) {
      total += 1
      if (v.verdict === 'good') correct += 1
    }
  return { correct, total, rate: total === 0 ? 0 : correct / total }
}

/** 秒级时间戳 → 本地日期键 yyyy-mm-dd */
export function dayKey(secs: number): string {
  const d = new Date(secs * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 连续学习天数：days 为日期键集合，从 todayKey 往回数；今天没学不断签（从昨天起算），断档即停 */
export function streakDays(days: string[], todayKey: string): number {
  const set = new Set(days)
  const step = (key: string): string => {
    const [y, m, d] = key.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d) - 86_400_000).toISOString().slice(0, 10)
  }
  let key = set.has(todayKey) ? todayKey : step(todayKey)
  let n = 0
  while (set.has(key)) {
    n += 1
    key = step(key)
  }
  return n
}

/** 已学材料数：至少一章掌握度 ≠ 未学 */
export function learnedMaterialCount(materials: { id: string }[], mastery: Record<string, { state: string }[]>): number {
  return materials.filter(m => (mastery[m.id] ?? []).some(row => row.state !== 'none')).length
}
