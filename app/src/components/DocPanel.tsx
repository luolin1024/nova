import { useEffect, useId, useState, type ReactNode } from 'react'
import { backend, type NoteInfo, type NoteRef, type TagCount } from '../lib/backend'
import { cls } from '../lib/store'
import { LocalGraph } from './LocalGraph'

/** 右槽头部五组件钮（PRD §11.3 + 修订七）：图谱/标签/反链/属性/日期；大纲不占槽（正文左缘悬浮） */
export type PanelComponent = 'graph' | 'tags' | 'backlinks' | 'props' | 'date'

interface DocPanelProps {
  root: string | null
  path: string | null
  info: NoteInfo | null
  tagCounts: TagCount[]
  /** 浏览器演示模式下的「标签 → 笔记」映射；有值时不再请求后端 */
  demoTagNotes: Record<string, { path: string; title: string }[]>
  /** 打开一篇笔记；带 tag 时编辑器会滚动到该标签所在行（用户裁定 2026-11-27） */
  onOpen: (path: string, tag?: string) => void
  /** 日期组件点日期：打开/创建该日日志（修订七） */
  onOpenJournal: (date: string) => void
  onTagFilter: (tag: string) => void
  /** 悬空链接一键重建（F4） */
  onRecreate: (target: string) => void
  /** 属性面板写回 frontmatter（ADR-047 决策 3）；false = 没写进去（面板保留现场） */
  onSetProps: (props: [string, string][]) => Promise<boolean>
  /** 当前激活组件（右槽头部钮驱动） */
  active: PanelComponent
  /** 槽内容宽：常驻槽内填满即 '100%'（PRD §11.3 右槽常驻） */
  width: number | string
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="py-2 text-small leading-5 text-faint">{children}</p>
}

/** 分段：标题 + 计数 + 收起按钮；收起等价于再点一次芯片 */
function Section({
  title,
  count,
  children,
}: {
  title: string
  count?: number
  children: ReactNode
}) {
  return (
    <section className="mb-4">
      <header className="flex h-7 items-center gap-2">
        <h3 className="text-label font-medium text-muted">{title}</h3>
        {count !== undefined && <span className="text-caption text-faint tabular-nums">{count}</span>}
      </header>
      {children}
    </section>
  )
}

function NoteButton({ path, title, onClick }: { path: string; title: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title={path}
      className="block w-full rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-hover"
    >
      <span className="block truncate text-body text-ink">{title}</span>
      <span className="mt-0.5 block truncate text-caption text-faint">{path}</span>
    </button>
  )
}

/** 某标签下的笔记：演示模式直接用传入映射，否则问后端 */
function TagNotes({
  root,
  tag,
  demoNotes,
  onOpen,
}: {
  root: string | null
  tag: string
  demoNotes?: { path: string; title: string }[]
  onOpen: (path: string, tag?: string) => void
}) {
  const [notes, setNotes] = useState<NoteRef[] | null>(demoNotes ?? null)
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    if (demoNotes) {
      setNotes(demoNotes)
      return
    }
    let alive = true
    setNotes(null)
    backend
      .getTagNotes(root ?? '', tag)
      .then(r => alive && setNotes(r.notes))
      .catch(e => alive && setError(String(e)))
    return () => {
      alive = false
    }
  }, [root, tag, demoNotes])

  if (error) return <p className="px-2 py-1 text-small text-danger">{error}</p>
  if (notes === null) return <Hint>加载中…</Hint>
  if (notes.length === 0) return <Hint>该标签下暂无笔记</Hint>
  return notes.map(n => <NoteButton key={n.path} path={n.path} title={n.title} onClick={() => onOpen(n.path, tag)} />)
}

/** 标签分段（文档面板芯片展开的分段） */
function TagsSection({
  root,
  info,
  tagCounts,
  demoTagNotes,
  onOpen,
  onTagFilter,
}: {
  root: string | null
  info: NoteInfo
  tagCounts: TagCount[]
  demoTagNotes: Record<string, { path: string; title: string }[]>
  onOpen: (path: string, tag?: string) => void
  onTagFilter: (tag: string) => void
}) {
  const [openTag, setOpenTag] = useState<string | null>(null)
  return (
    <Section title="标签">
      {info.tags.length === 0 ? (
        <Hint>本篇还没有标签，正文里写 #标签 即可。</Hint>
      ) : (
        <div className="flex flex-wrap gap-1.5 px-1">
          {info.tags.map(t => (
            <button
              key={t}
              onClick={() => onTagFilter(t)}
              title="按此标签筛选全库"
              className="rounded-full border border-line bg-panel px-2 py-0.5 text-small text-accent-ink hover:border-accent"
            >
              #{t}
            </button>
          ))}
        </div>
      )}
      <div className="mt-3 px-2 text-caption text-faint">全库标签 · 点击展开，双击筛选</div>
      {tagCounts.length === 0 ? (
        <Hint>知识库里还没有标签</Hint>
      ) : (
        tagCounts.map(tc => (
          <div key={tc.tag}>
            <button
              onClick={() => setOpenTag(openTag === tc.tag ? null : tc.tag)}
              onDoubleClick={() => onTagFilter(tc.tag)}
              aria-expanded={openTag === tc.tag}
              className="flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-body hover:bg-hover"
            >
              <span className="truncate text-accent-ink">#{tc.tag}</span>
              <span className="ml-auto text-caption text-faint tabular-nums">{tc.count}</span>
            </button>
            {openTag === tc.tag && (
              <div className="mb-1 ml-3 border-l border-line pl-2">
                <TagNotes root={root} tag={tc.tag} demoNotes={demoTagNotes[tc.tag]} onOpen={onOpen} />
              </div>
            )}
          </div>
        ))
      )}
    </Section>
  )
}

/** 常见字段的内置提示（B10）：只是输入辅助，不是 schema——值一律自由文本可改，无持久化（ADR-047 口径不变） */
const STATUS_SUGGESTIONS = ['草稿', '进行中', '已完成']
const DATE_KEY = /^(date|日期|due|deadline|created|updated|created_at|updated_at)$/i

function valueHint(key: string, vaultTags: string[]): { list?: string[]; date?: boolean; placeholder?: string } {
  const k = key.trim().toLowerCase()
  if (k === 'title' || k === '标题') return { placeholder: '标题' }
  if (k === 'status' || k === '状态') return { list: STATUS_SUGGESTIONS }
  if (k === 'tags' || k === '标签') return { list: vaultTags, placeholder: '逗号分隔，如 甲,乙' }
  if (DATE_KEY.test(k)) return { date: true }
  return {}
}

/** 属性表格（ADR-047）：Markdown 是事实来源，面板只是投影；应用后从盘重载 */
function PropsSection({
  props,
  vaultTags,
  onSetProps,
}: {
  props: [string, string][]
  /** 全库标签：tags 字段的候选提示（不校验、不限制输入） */
  vaultTags: string[]
  onSetProps: (props: [string, string][]) => Promise<boolean>
}) {
  const listId = useId()
  const [rows, setRows] = useState<{ key: string; value: string }[]>(props.map(([key, value]) => ({ key, value })))
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => setRows(props.map(([key, value]) => ({ key, value }))), [props])

  // 非标准 YAML 的降级属性只有这一条哨兵行：只读提示，不提供改写（改写会破坏原文）
  if (props.length === 1 && props[0][0] === 'frontmatter') {
    return (
      <Section title="属性">
        <Hint>frontmatter 不是标准 YAML，属性面板不可用；请直接在正文中编辑，检索不受影响。</Hint>
      </Section>
    )
  }

  const apply = async () => {
    setBusy(true)
    setMsg('')
    const ok = await onSetProps(rows.filter(r => r.key.trim()).map(r => [r.key.trim(), r.value] as [string, string]))
    if (!ok) setMsg('没有写入，请检查后重试')
    setBusy(false)
  }

  return (
    <Section title="属性">
      {rows.length === 0 && <Hint>本篇还没有属性。添加后写入 frontmatter，全文搜索能找到属性值。</Hint>}
      <div className="flex flex-col gap-1">
        {rows.map((r, i) => {
          const hint = valueHint(r.key, vaultTags)
          // 日期字段：值为空或已是 yyyy-mm-dd 才用日期选择器；其他格式保持自由文本（不吞用户的写法）
          const useDate = !!hint.date && (r.value === '' || /^\d{4}-\d{2}-\d{2}/.test(r.value))
          return (
            <div key={i} className="flex items-center gap-1">
              <input
                value={r.key}
                placeholder="名称"
                aria-label={`属性 ${i + 1} 名称`}
                spellCheck={false}
                onChange={e => setRows(rs => rs.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
                className="h-7 w-24 flex-none rounded-sm border border-line bg-panel px-1.5 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint"
              />
              <input
                type={useDate ? 'date' : 'text'}
                value={r.value}
                placeholder={hint.placeholder ?? '值'}
                aria-label={`属性 ${i + 1} 值`}
                spellCheck={false}
                list={hint.list ? `${listId}-prop-${i}` : undefined}
                onChange={e => setRows(rs => rs.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void apply()
                  }
                }}
                className="h-7 min-w-0 flex-1 rounded-sm border border-line bg-panel px-1.5 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint"
              />
              {hint.list && (
                <datalist id={`${listId}-prop-${i}`}>
                  {hint.list.map(v => (
                    <option key={v} value={v} />
                  ))}
                </datalist>
              )}
              <button
                type="button"
                aria-label={`删除属性 ${r.key || i + 1}`}
                onClick={() => setRows(rs => rs.filter((_, j) => j !== i))}
                className="flex h-6 w-6 flex-none items-center justify-center rounded-sm text-faint hover:bg-hover hover:text-ink"
              >
                <svg viewBox="0 0 16 16" className="nova-icon" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            </div>
          )
        })}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => setRows(rs => [...rs, { key: '', value: '' }])}
          className="rounded-sm border border-line px-2 py-1 text-small text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
        >
          ＋ 添加属性
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void apply()}
          className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45"
        >
          应用
        </button>
        {msg && (
          <p role="status" className="min-w-0 flex-1 truncate text-right text-caption text-danger">
            {msg}
          </p>
        )}
      </div>
      <p className="mt-2 px-1 text-caption leading-4 text-faint">
        常见字段有输入提示：status 提供常用状态、date 用日期选择、tags 提示全库标签；其他字段自由填写。
        属性写入 frontmatter，YAML 注释会在写入时丢失。
      </p>
    </Section>
  )
}

/** 日期分段（修订七）：本月月历（周一始，‹›切月）——有日志的日期高亮、今日描边；无「今天/昨天」相对文字（负责人裁定）。
 *  点日期 = 打开该日日志，不存在则按该日新建（journal_date）。 */
function DateSection({ root, onOpen }: { root: string | null; onOpen(date: string): void }) {
  const [cursor, setCursor] = useState(() => {
    const n = new Date()
    return { y: n.getFullYear(), m: n.getMonth() + 1 }
  })
  const [days, setDays] = useState<string[]>([])
  useEffect(() => {
    let live = true
    if (!root) {
      setDays([])
      return
    }
    backend
      .journalDates(root, cursor.y, cursor.m)
      .then(l => {
        if (live) setDays(l)
      })
      .catch(() => {
        if (live) setDays([])
      })
    return () => {
      live = false
    }
  }, [root, cursor.y, cursor.m])

  const pad = (n: number) => String(n).padStart(2, '0')
  const now = new Date()
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const journaled = new Set(days)
  const offset = (new Date(cursor.y, cursor.m - 1, 1).getDay() + 6) % 7 // 周一始：周一=0
  const total = new Date(cursor.y, cursor.m, 0).getDate()
  const cells: (number | null)[] = [...Array<null>(offset).fill(null), ...Array.from({ length: total }, (_, i) => i + 1)]

  return (
    <Section title="日期">
      {!root ? (
        <Hint>打开一个知识库后，这里显示日志日历。</Hint>
      ) : (
        <div aria-label="日志日历">
          <div className="mb-1 flex items-center justify-between">
            <button
              type="button"
              aria-label="上一月"
              onClick={() => setCursor(c => (c.m === 1 ? { y: c.y - 1, m: 12 } : { ...c, m: c.m - 1 }))}
              className="rounded-sm px-1.5 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
            >
              ‹
            </button>
            <span aria-label="日历月份" className="text-small tabular-nums text-muted">
              {cursor.y} 年 {cursor.m} 月
            </span>
            <button
              type="button"
              aria-label="下一月"
              onClick={() => setCursor(c => (c.m === 12 ? { y: c.y + 1, m: 1 } : { ...c, m: c.m + 1 }))}
              className="rounded-sm px-1.5 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover hover:text-ink"
            >
              ›
            </button>
          </div>
          <div aria-hidden="true" className="grid grid-cols-7 text-center text-caption text-faint">
            {['一', '二', '三', '四', '五', '六', '日'].map(w => (
              <span key={w} className="py-0.5">
                {w}
              </span>
            ))}
          </div>
          <div className="mt-0.5 grid grid-cols-7 gap-0.5">
            {cells.map((d, i) =>
              d === null ? (
                <span key={`b${i}`} />
              ) : (
                (() => {
                  const date = `${cursor.y}-${pad(cursor.m)}-${pad(d)}`
                  const mark = journaled.has(date)
                  return (
                    <button
                      key={date}
                      type="button"
                      aria-label={date}
                      title={date}
                      data-journal={mark || undefined}
                      data-today={date === today || undefined}
                      onClick={() => onOpen(date)}
                      className={cls(
                        'aspect-square rounded-sm text-caption tabular-nums transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover',
                        mark ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted',
                        date === today && 'ring-1 ring-inset ring-accent',
                      )}
                    >
                      {d}
                    </button>
                  )
                })()
              ),
            )}
          </div>
        </div>
      )}
    </Section>
  )
}

/**
 * 右侧文档面板（PRD §9.2 纯内容面板 + 修订七）：内容 = 当前激活组件（局部图谱/标签/反链/属性/日期），
 * 无内嵌选择器行——组件切换由右槽头部钮驱动（PRD §11.3）。大纲不占槽（正文左缘悬浮大纲）。
 */
export function DocPanel({ root, path, info, tagCounts, demoTagNotes, onOpen, onOpenJournal, onTagFilter, onRecreate, onSetProps, active, width }: DocPanelProps) {
  const body = (() => {
    if (active === 'date') return <DateSection root={root} onOpen={onOpenJournal} />
    if (!path || !info) return <Hint>打开一篇笔记后，这里显示图谱、标签、反链与属性；日期组件无需先开笔记。</Hint>
    switch (active) {
      case 'graph':
        return (
          <Section title="局部图谱">
            <LocalGraph root={root} path={path} onOpen={onOpen} onRecreate={onRecreate} />
          </Section>
        )
      case 'tags':
        return (
          <TagsSection
            root={root}
            info={info}
            tagCounts={tagCounts}
            demoTagNotes={demoTagNotes}
            onOpen={onOpen}
            onTagFilter={onTagFilter}
          />
        )
      case 'backlinks':
        return (
          <Section title="反向链接">
            {info.backlinks.length === 0 ? (
              <Hint>还没有别的笔记链接到本篇。</Hint>
            ) : (
              info.backlinks.map(b => (
                <button
                  key={b.path}
                  onClick={() => onOpen(b.path)}
                  title={b.path}
                  className="block w-full truncate rounded-sm px-2 py-1.5 text-left text-body text-ink transition-colors hover:bg-hover"
                >
                  {b.title}
                  {b.dangling && <span className="ml-1 text-caption text-warning">悬空</span>}
                </button>
              ))
            )}
          </Section>
        )
      case 'props':
        // 「在文档顶部显示属性」只加正文顶部的只读字段条投影（PropsBar）；
        // 这里始终是可编辑的属性面板（Q5 修复：开关开启时不再把编辑面换成无操作提示）
        return <PropsSection props={info.props} vaultTags={tagCounts.map(t => t.tag)} onSetProps={onSetProps} />
    }
  })()

  return (
    <aside
      style={{ width }}
      aria-label="文档面板"
      className="flex h-full min-w-0 flex-none flex-col border-l border-line bg-paper"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">{body}</div>
    </aside>
  )
}
