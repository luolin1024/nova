import { useCallback, useEffect, useRef, useState } from 'react'
import {
  backend,
  type LearningCandidate,
  type LearningChapterText,
  type LearningMastery,
  type LearningMaterial,
  type LearningQuizQuestion,
  type MasteryState,
  type ProjectView,
  type RunView,
  type TaskView,
} from '../../lib/backend'
import { MASTERY_DOT, MASTERY_LABELS, learningConversationTitle, pickTocTitles } from '../../lib/learning'
import { dayKey, learnedMaterialCount, quizAccuracy, scoreMc, streakDays, type McScore } from '../../lib/quiz'
import { cls, openLearningChat, toast } from '../../lib/store'

/**
 * 学习中心视图（PRD docs/prd/2026-12-07-LearningCenter-PRD.md）：资料列表（导入/目标/掌握度概览）+
 * 学习计划（生成 → 可编辑确认 → 落项目与里程碑任务）+ 当前章节（讲解入口）+ 章节测验与掌握度回环。
 * 状态机 / 目录识别 / 评定全在 Rust（learning.rs）；PDF 的文本与书签由前端 pdf.js 提取（PRD 裁定）。
 */

interface Props {
  root: string
}

const timeText = (secs: number) => (secs > 0 ? new Date(secs * 1000).toLocaleString() : '')

function bytesOf(base64: string): Uint8Array {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** PDF 逐页文本（pdf.js，FilePreview 同款懒加载） */
async function pdfPages(data: { data: string }): Promise<string[]> {
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  const doc = await pdfjs.getDocument({ data: bytesOf(data.data) }).promise
  const pages: string[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const items = await page.getTextContent()
    pages.push(items.items.map(it => ('str' in it ? it.str : '')).join('\n'))
  }
  return pages
}

/** PDF 书签（outline）→ 章节起点（1 起页码；解析不了的条目沿用前一章页码，保持顺序） */
async function pdfBookmarks(data: { data: string }): Promise<{ title: string; page: number }[]> {
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  const doc = await pdfjs.getDocument({ data: bytesOf(data.data) }).promise
  const out: { title: string; page: number }[] = []
  const walk = async (items: { title?: string; dest?: unknown; items?: unknown[] }[] | undefined) => {
    for (const it of items ?? []) {
      let page = out.length > 0 ? out[out.length - 1]!.page : 1
      try {
        const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest
        if (Array.isArray(dest) && dest[0]) page = (await doc.getPageIndex(dest[0] as never)) + 1
      } catch {
        // 解析不了的目标：沿用前一章页码
      }
      if (it.title?.trim()) out.push({ title: it.title.trim(), page })
      if (it.items?.length) await walk(it.items as never)
    }
  }
  await walk(await doc.getOutline())
  return out
}

/**
 * PDF 书签缺失时的标题启发式（PRD §1：字号 / 短行）：取字号明显大于正文、
 * 且行较短的条目，每页最多一条。识别不出（全同字号）返回空 → Rust 降级整篇单章。
 * ponytail: 居中判定省略（旋转/坐标抖动误判多），字号 + 短行已覆盖常规书籍排版；
 * 误识可在导入后手动编辑章节列表（toc_json 可编辑）。
 */
async function pdfTitleHeuristic(data: { data: string }): Promise<{ title: string; page: number }[]> {
  const pdfjs = await import('pdfjs-dist')
  pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
  const doc = await pdfjs.getDocument({ data: bytesOf(data.data) }).promise
  const pages: { page: number; items: { text: string; size: number }[] }[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const items = (await (await doc.getPage(n)).getTextContent()).items
    const shaped: { text: string; size: number }[] = []
    for (const it of items) {
      if (!('str' in it) || !it.str) continue
      shaped.push({ text: it.str.trim(), size: it.height ?? 0 })
    }
    pages.push({ page: n, items: shaped })
  }
  return pickTocTitles(pages)
}

function MasteryChip({ state }: { state: MasteryState }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-caption text-muted">
      <span className={cls('h-1.5 w-1.5 rounded-full', MASTERY_DOT[state] ?? 'bg-faint')} />
      {MASTERY_LABELS[state] ?? state}
    </span>
  )
}

/** 一份资料的展开面板：目标 / 计划 / 学习项目 / 章节 */
function MaterialPanel({
  root,
  material,
  mastery,
  onRefresh,
}: {
  root: string
  material: LearningMaterial
  mastery: LearningMastery[]
  onRefresh(): void
}) {
  const [goal, setGoal] = useState(material.goal)
  const [run, setRun] = useState<RunView | null>(null)
  const [project, setProject] = useState<ProjectView | null>(null)
  const [tasks, setTasks] = useState<TaskView[]>([])
  const [chapter, setChapter] = useState<LearningChapterText | null>(null)
  const [chapterIdx, setChapterIdx] = useState(0)
  const [busy, setBusy] = useState('')
  const [planDraft, setPlanDraft] = useState('')
  const [quiz, setQuiz] = useState<LearningQuizQuestion[] | null>(null)
  const [answers, setAnswers] = useState<number[]>([])
  const [result, setResult] = useState<McScore | null>(null)
  const [draft, setDraft] = useState<LearningQuizQuestion[] | null>(null)
  const [quizBusy, setQuizBusy] = useState(false)
  const quizRef = useRef<HTMLDivElement>(null)

  // 计划运行：context_refs 里 kind='material' 命中本资料的最近一条
  useEffect(() => {
    let alive = true
    backend
      .runList(root, null, null)
      .then(runs => {
        if (!alive) return
        setRun(runs.find(r => r.context_refs.some(ref => ref.kind === 'material' && ref.key === material.id)) ?? null)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [root, material.id, material.updated_at])

  // 学习项目卡 + 里程碑任务
  useEffect(() => {
    let alive = true
    if (!material.project_id) {
      setProject(null)
      setTasks([])
      return
    }
    backend.projectGet(root, material.project_id).then(p => alive && setProject(p)).catch(() => {})
    backend
      .taskList(root, { project_id: material.project_id })
      .then(ts => alive && setTasks(ts))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [root, material.project_id, material.updated_at])

  // 待确认时把计划原文填进编辑框（可编辑确认沿既有语义）
  useEffect(() => {
    if (run?.state === 'waiting_approval') setPlanDraft(run.plan_raw)
  }, [run?.state, run?.plan_raw])

  const act = (p: Promise<unknown>, label: string) => {
    setBusy(label)
    return p
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        setBusy('')
        onRefresh()
      })
  }

  const saveGoal = () =>
    act(backend.learningPatch(root, material.id, { goal }).then(() => toast('学习目标已保存')), 'goal')

  const openChapter = (idx: number) => {
    setChapterIdx(idx)
    setQuiz(null)
    backend
      .learningChapterText(root, material.id, idx)
      .then(setChapter)
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
  }

  const masteryOf = (idx: number): MasteryState => mastery.find(m => m.chapter_idx === idx)?.state ?? 'none'

  /** 检验掌握：已入库直接开测；没题走 AI 出题确认门（AI 写盘经确认，产品硬规则 3） */
  const startQuiz = (chapter: number) => {
    setQuizBusy(true)
    backend
      .learningQuizQuestions(root, material.id, chapter)
      .then(qs => {
        if (qs.length === 0) return backend.learningQuizGenerate(root, material.id, chapter).then(openDraft)
        setQuiz(qs)
        setAnswers(qs.map(() => -1))
        setResult(null)
        setTimeout(() => quizRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50)
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
      .finally(() => setQuizBusy(false))
  }

  const openDraft = (qs: LearningQuizQuestion[]) => {
    setDraft(qs)
    setTimeout(() => quizRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50)
  }

  const confirmDraft = () => {
    if (!draft) return
    setQuizBusy(true)
    backend
      .learningQuizSave(root, material.id, chapterIdx, draft)
      .then(saved => {
        setDraft(null)
        setQuiz(saved)
        setAnswers(saved.map(() => -1))
        setResult(null)
        toast('题目已入库，可随时重测')
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
      .finally(() => setQuizBusy(false))
  }

  const submitQuiz = () => {
    if (!quiz) return
    setQuizBusy(true)
    backend
      .learningQuizSubmit(root, material.id, chapterIdx, answers)
      .then(() => {
        setResult(scoreMc(quiz, answers))
        toast('掌握度已更新')
        onRefresh()
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
      .finally(() => setQuizBusy(false))
  }

  const generatePlan = () =>
    act(
      backend
        .learningPlanCreate(root, material.id)
        .then(r => backend.learningPlanGenerate(root, r.id))
        .then(r => setRun(r)),
      'plan',
    )

  const approvePlan = () =>
    act(
      backend.learningPlanApprove(root, run!.id, material.id, planDraft).then(({ run: r }) => {
        setRun(r)
        toast('学习计划已确认，项目与里程碑已建')
      }),
      'approve',
    )

  return (
    <div className="mt-2 flex flex-col gap-4 rounded-sm border border-line bg-paper p-3" aria-label="资料详情">
      {/* 学习目标 + 计划区 */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={goal}
          aria-label="学习目标"
          placeholder="学习目标（生成计划前必填）…"
          onChange={e => setGoal(e.target.value)}
          className="min-w-56 flex-1 rounded-sm border border-line bg-paper px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
        />
        <button type="button" onClick={saveGoal} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
          保存目标
        </button>
        {run === null || run.state === 'failed' || run.state === 'cancelled' || run.state === 'interrupted' ? (
          <button
            type="button"
            disabled={busy === 'plan'}
            onClick={generatePlan}
            className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50"
          >
            {busy === 'plan' ? '生成中…' : run ? '重新生成计划' : '生成学习计划'}
          </button>
        ) : run.state === 'waiting_approval' ? (
          <span className="text-caption text-warning">计划待确认</span>
        ) : run.state === 'completed' ? (
          <span className="text-caption text-ok">计划已完成</span>
        ) : (
          <span className="text-caption text-muted">{run.state === 'planning' ? '正在生成计划…' : '进行中'}</span>
        )}
        {(run?.state === 'created' || run?.state === 'waiting_approval') && (
          <button type="button" onClick={() => act(backend.runCancel(root, run.id).then(setRun), 'cancel')} className="rounded-sm border border-line px-2 py-0.5 text-caption text-muted hover:border-danger hover:text-danger">
            取消
          </button>
        )}
        {run?.error && <span className="w-full text-caption text-danger">{run.error}</span>}
      </div>

      {run?.state === 'waiting_approval' && (
        <div aria-label="计划确认" className="flex flex-col gap-2 rounded-sm border border-warning/40 bg-panel p-2.5">
          <p className="text-caption text-muted">检查或编辑计划（里程碑 JSON），确认后自动建「学习：{material.title}」项目与里程碑任务。</p>
          <textarea
            value={planDraft}
            aria-label="计划草稿"
            onChange={e => setPlanDraft(e.target.value)}
            rows={8}
            className="w-full rounded-sm border border-line bg-paper p-2 font-mono text-caption text-ink outline-none focus:border-accent"
          />
          <div className="flex gap-2">
            <button type="button" disabled={busy === 'approve'} onClick={approvePlan} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50">
              {busy === 'approve' ? '落库中…' : '确认计划'}
            </button>
            <button type="button" onClick={generatePlan} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink">
              重新生成
            </button>
          </div>
        </div>
      )}

      {/* 学习项目卡（里程碑） */}
      {project && (
        <div aria-label="学习项目" className="rounded-sm border border-line bg-panel p-2.5">
          <div className="flex items-baseline gap-2">
            <span className="text-small font-medium text-ink">{project.name}</span>
            <MasteryChip state={project.status === 'done' ? 'good' : project.status === 'archived' ? 'none' : 'partial'} />
            <span className="text-caption text-faint">计划完成于 {timeText(material.updated_at)}</span>
          </div>
          <ul className="mt-2 flex flex-col gap-1" aria-label="里程碑任务">
            {tasks.map(t => (
              <li key={t.id} className="flex items-center gap-2 text-small">
                <span className={cls('rounded-full border px-1.5 py-0.5 text-caption', t.status === 'done' ? 'border-ok/50 text-ok' : 'border-line text-muted')}>
                  {t.status === 'done' ? '完成' : t.status === 'doing' ? '进行中' : t.status === 'cancelled' ? '取消' : '待办'}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink" title={t.notes}>
                  {t.title}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!material.toc_ok && (
        <p className="mb-2 text-caption text-warning" aria-label="目录识别失败">目录识别失败：章节数据损坏，可手动编辑章节列表或重新导入资料。</p>
      )}
      {/* 章节列表 */}
      <ul className="flex flex-col gap-1" aria-label="章节列表">
        {material.toc.map(entry => {
          const state = masteryOf(entry.idx)
          return (
            <li key={entry.idx}>
              <button
                type="button"
                onClick={() => openChapter(entry.idx)}
                className={cls(
                  'flex w-full items-center gap-2 rounded-sm border px-2.5 py-1.5 text-left text-small transition-colors duration-(--nova-duration-fast) ease-standard',
                  chapterIdx === entry.idx && chapter ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line-soft bg-panel text-ink hover:border-accent',
                )}
              >
                <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                <span className="text-caption text-faint">
                  {entry.from_page}–{entry.to_page}
                </span>
                <MasteryChip state={state} />
              </button>
            </li>
          )
        })}
      </ul>
      {material.toc.length === 1 && material.toc[0]?.title.endsWith('·全文') && (
        <p className="text-caption text-faint">目录识别失败，已按整篇单章导入；可在上方手动编辑章节列表。</p>
      )}

      {/* 当前章节 + 讲解 / 测验 */}
      {chapter && (
        <div aria-label="当前章节" className="flex flex-col gap-2 rounded-sm border border-line bg-panel p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-small font-medium text-ink">{chapter.title}</span>
            {chapter.truncated && <span className="text-caption text-warning">章节过长，预览已截断</span>}
            <span className="flex-1" />
            <button
              type="button"
              onClick={() =>
                openLearningChat({
                  materialId: material.id,
                  materialTitle: material.title,
                  chapterIdx,
                  chapterTitle: chapter.title,
                  conversationTitle: learningConversationTitle(material.title, chapter.title),
                })
              }
              className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft"
            >
              讲解本章
            </button>
            <button type="button" disabled={quizBusy} onClick={() => startQuiz(chapterIdx)} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-50">
              {quizBusy ? '出题中…' : quiz ? '重开测验' : '检验掌握'}
            </button>
            {masteryOf(chapterIdx) !== 'none' && <MasteryChip state={masteryOf(chapterIdx)} />}
          </div>
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-small leading-relaxed text-muted">{chapter.text}</p>

          {draft && (
            <div ref={quizRef} aria-label="选择题确认门" className="flex flex-col gap-2 rounded-sm border border-warning/40 bg-paper p-2.5">
              <p className="text-caption text-muted">AI 出的选择题草稿，确认后存入该章题库（attachments/learning/&lt;资料id&gt;.quiz.json）：</p>
              {draft.map((q, i) => (
                <div key={i} className="text-small text-ink">
                  <span>
                    {i + 1}. {q.q}
                  </span>
                  <span className="text-caption text-ok">（正确答案：{['A', 'B', 'C', 'D'][q.answer]}. {q.options[q.answer]}）</span>
                </div>
              ))}
              <div className="flex gap-2">
                <button type="button" disabled={quizBusy} onClick={confirmDraft} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50">
                  {quizBusy ? '入库中…' : '确认入库'}
                </button>
                <button
                  type="button"
                  disabled={quizBusy}
                  onClick={() => backend.learningQuizGenerate(root, material.id, chapterIdx).then(openDraft).catch(e => toast(e instanceof Error ? e.message : String(e)))}
                  className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-50"
                >
                  重新生成
                </button>
                <button type="button" onClick={() => setDraft(null)} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-danger hover:text-danger">
                  取消
                </button>
              </div>
            </div>
          )}
          {quiz && !draft && (
            <div ref={quizRef} aria-label="章节测验" className="flex flex-col gap-3 rounded-sm border border-line-soft bg-paper p-2.5">
              {quiz.map((q, i) => (
                <fieldset key={i} className="flex flex-col gap-1 border-0 p-0 text-small text-ink">
                  <legend className="mb-1">
                    {i + 1}. {q.q}
                  </legend>
                  {q.options.map((opt, oi) => {
                    const chosen = answers[i] === oi
                    return (
                      <label
                        key={oi}
                        className={cls(
                          'flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1',
                          result && oi === q.answer && 'bg-ok/10 text-ok',
                          result && chosen && oi !== q.answer && 'bg-danger/10 text-danger',
                        )}
                      >
                        <input type="radio" name={`quiz-${chapterIdx}-${i}`} checked={chosen} onChange={() => setAnswers(a => a.map((x, j) => (j === i ? oi : x)))} />
                        <span>
                          {['A', 'B', 'C', 'D'][oi]}. {opt}
                          {result && oi === q.answer && '（正确答案）'}
                          {result && chosen && oi !== q.answer && '（你的选择）'}
                        </span>
                      </label>
                    )
                  })}
                  {result && <span className={cls('text-caption', result.verdicts[i]?.verdict === 'good' ? 'text-ok' : 'text-danger')}>{result.verdicts[i]?.comment}</span>}
                </fieldset>
              ))}
              <div className="flex gap-2">
                {result === null ? (
                  <>
                    <button type="button" disabled={quizBusy || answers.some(a => a < 0)} onClick={submitQuiz} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50">
                      {quizBusy ? '判分中…' : '提交答卷'}
                    </button>
                    <button type="button" onClick={() => setQuiz(null)} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-danger hover:text-danger">
                      放弃本次测验
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" onClick={() => startQuiz(chapterIdx)} className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft">
                      再测一次
                    </button>
                    <button
                      type="button"
                      disabled={quizBusy}
                      onClick={() => backend.learningQuizGenerate(root, material.id, chapterIdx).then(openDraft).catch(e => toast(e instanceof Error ? e.message : String(e)))}
                      className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-accent hover:text-accent-ink disabled:opacity-50"
                    >
                      重新出题
                    </button>
                    <button type="button" onClick={() => setQuiz(null)} className="rounded-sm border border-line px-2.5 py-1 text-small text-muted hover:border-danger hover:text-danger">
                      收起
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          {(masteryOf(chapterIdx) === 'weak' || masteryOf(chapterIdx) === 'partial') && !quiz && (
            <p className="text-caption text-warning">这一章掌握还不牢，点「讲解本章」回到讲解再练一次。</p>
          )}
        </div>
      )}
    </div>
  )
}

export function LearningView({ root }: Props) {
  const [materials, setMaterials] = useState<LearningMaterial[] | null>(null)
  const [mastery, setMastery] = useState<Record<string, LearningMastery[]>>({})
  const [selected, setSelected] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<LearningCandidate[] | null>(null)
  const [importing, setImporting] = useState('')
  const [tick, setTick] = useState(0)
  const [showStats, setShowStats] = useState(false)

  const refresh = useCallback(() => setTick(t => t + 1), [])
  useEffect(() => {
    let alive = true
    backend
      .learningList(root)
      .then(ms => alive && setMaterials(ms))
      .catch(e => alive && toast(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [root, tick])

  // 全部资料的掌握度（列表概览圆点 + 统计报表吃同一份数据；refresh 经 materials 新引用触发）
  useEffect(() => {
    if (!materials) return
    let alive = true
    Promise.all(materials.map(m => backend.learningMastery(root, m.id).catch(() => [] as LearningMastery[]))).then(rows => {
      if (!alive) return
      const map: Record<string, LearningMastery[]> = {}
      materials.forEach((m, i) => (map[m.id] = rows[i]))
      setMastery(map)
    })
    return () => {
      alive = false
    }
  }, [root, materials])

  const masteryOf = (id: string): LearningMastery[] => mastery[id] ?? []

  /** 导入：PDF 先提取文本与目录，txt/md 直接登记（目录识别在 Rust） */
  const doImport = (c: LearningCandidate) => {
    setImporting(c.path)
    const run = (async () => {
      if (c.kind === 'pdf') {
        const data = await backend.readVisibleFile(root, c.path)
        const [pages, bookmarks] = await Promise.all([pdfPages(data), pdfBookmarks(data)])
        const starts = bookmarks.length >= 2 ? bookmarks : await pdfTitleHeuristic(data)
        return backend.learningImport(root, c.path, c.title, pages, starts)
      }
      return backend.learningImport(root, c.path, c.title, null, null)
    })()
    run
      .then(m => {
        setSelected(m.id)
        setCandidates(null)
        refresh()
      })
      .catch(e => toast(e instanceof Error ? e.message : String(e)))
      .finally(() => setImporting(''))
  }

  // 统计报表（T-59，纯前端从既有学习记录派生）：学习日 = 历次测验作答日 + 资料导入日
  const activityDays = new Set<string>()
  materials?.forEach(m => activityDays.add(dayKey(m.created_at)))
  Object.values(mastery).forEach(rows => rows.forEach(m => m.quiz.forEach(e => activityDays.add(dayKey(e.at)))))
  const stats = materials && {
    total: materials.length,
    learned: learnedMaterialCount(materials, mastery),
    accuracy: quizAccuracy(Object.values(mastery).flatMap(rows => rows.flatMap(m => m.quiz))),
    streak: streakDays([...activityDays], dayKey(Date.now() / 1000)),
  }
  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="学习视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">学习</h2>
        {materials && <span className="text-small text-faint">{materials.length} 份资料</span>}
        <button
          type="button"
          onClick={() => setShowStats(s => !s)}
          className={cls(
            'rounded-sm border px-2.5 py-1 text-small font-medium transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink',
            showStats ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-panel text-ink',
          )}
        >
          学习统计
        </button>
        <button
          type="button"
          onClick={() => {
            if (candidates !== null) {
              setCandidates(null)
              return
            }
            backend
              .learningCandidates(root)
              .then(list => setCandidates(list.filter(c => c.kind === 'pdf' || c.kind === 'txt' || c.kind === 'md')))
              .catch(e => toast(e instanceof Error ? e.message : String(e)))
          }}
          className="ml-auto rounded-sm border border-line bg-panel px-2.5 py-1 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          {candidates !== null ? '收起候选' : '导入资料'}
        </button>
      </div>

      {showStats && stats && (
        <section aria-label="学习统计" className="mb-5 flex flex-wrap gap-x-10 gap-y-3 rounded-sm border border-line bg-panel px-3 py-2.5">
          <div>
            <p className="text-headline font-semibold text-ink">
              {stats.learned} <span className="text-small font-normal text-faint">/ {stats.total} 份</span>
            </p>
            <p className="text-caption text-faint">已学资料（任一章掌握度 ≠ 未学）</p>
          </div>
          <div>
            <p className="text-headline font-semibold text-ink">{Math.round(stats.accuracy.rate * 100)}%</p>
            <p className="text-caption text-faint">测验正确率（{stats.accuracy.correct}/{stats.accuracy.total} 题，历次累计）</p>
          </div>
          <div>
            <p className="text-headline font-semibold text-ink">
              {stats.streak} <span className="text-small font-normal text-faint">天</span>
            </p>
            <p className="text-caption text-faint">连续学习（测验或导入日，今天没学不断签）</p>
          </div>
        </section>
      )}

      {candidates !== null && (
        <section className="mb-5" aria-label="导入候选">
          <h3 className="mb-2 text-small font-medium text-muted">从知识库选择（仅支持 PDF / TXT / Markdown；导入会复制一份到 attachments/learning）</h3>
          {candidates.length === 0 ? (
            <p className="text-small text-faint">知识库里还没有可导入的文件。</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {candidates.map(c => (
                <li key={c.path} className="flex items-center gap-2 rounded-sm border border-line bg-panel px-3 py-2">
                  <span className="rounded-full border border-line px-1.5 py-0.5 text-caption uppercase text-faint">{c.kind}</span>
                  <span className="min-w-0 flex-1 truncate text-small text-ink" title={c.path}>
                    {c.title}
                  </span>
                  <button
                    type="button"
                    disabled={importing !== ''}
                    onClick={() => doImport(c)}
                    className="rounded-sm border border-accent px-2.5 py-0.5 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50"
                  >
                    {importing === c.path ? (c.kind === 'pdf' ? '解析 PDF…' : '导入中…') : '导入'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section aria-label="资料列表">
        {materials === null ? (
          <p className="text-small text-faint">加载中…</p>
        ) : materials.length === 0 ? (
          <p className="text-small text-faint">还没有学习资料。点「导入资料」，从知识库选一本 PDF / TXT / Markdown 开始学。</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {materials.map(m => (
              <li key={m.id} className="rounded-sm border border-line bg-panel px-3 py-2">
                <button
                  type="button"
                  onClick={() => setSelected(cur => (cur === m.id ? null : m.id))}
                  className="flex w-full flex-wrap items-center gap-2 text-left"
                  aria-expanded={selected === m.id}
                >
                  <span className="min-w-0 flex-1 truncate text-small font-medium text-ink">{m.title}</span>
                  <span className="text-caption text-faint">{m.toc.length} 章</span>
                  {m.project_id && <span className="rounded-full border border-accent/40 px-1.5 py-0.5 text-caption text-accent-ink">已建计划</span>}
                  {m.goal && (
                    <span className="w-full truncate text-caption text-faint" title={m.goal}>
                      目标：{m.goal}
                    </span>
                  )}
                  <span className="flex gap-1" aria-label={`掌握度概览：${m.toc.map((_, i) => MASTERY_LABELS[masteryOf(m.id).find(x => x.chapter_idx === i)?.state ?? 'none']).join('、')}`}>
                    {m.toc.map(entry => (
                      <span key={entry.idx} className={cls('h-1.5 w-1.5 rounded-full', MASTERY_DOT[masteryOf(m.id).find(x => x.chapter_idx === entry.idx)?.state ?? 'none'])} />
                    ))}
                  </span>
                </button>
                {selected === m.id && <MaterialPanel root={root} material={m} mastery={masteryOf(m.id)} onRefresh={refresh} />}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
