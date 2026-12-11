import { useEffect, useMemo, useState } from 'react'
import { backend, type NoteMeta, type TodoItem } from '../lib/backend'
import { flipCheckline } from '../lib/todos'
import { cls, setTodosFilter, toast, useStore, type TodosFilter } from '../lib/store'

interface Props {
  root: string
  metas: NoteMeta[]
  /** 来源胶囊跳转：打开来源笔记（上层负责切回知识库模式 + 当前标签页打开） */
  onJump(path: string): void
}

const FILTERS: { key: TodosFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'open', label: '未完成' },
  { key: 'done', label: '已完成' },
]

function titleOf(metas: NoteMeta[], path: string): string {
  return metas.find(m => m.path === path)?.title ?? path
}

/**
 * 任务清单模式（工作模式重构 PRD §0.6 / §3）：聚合当前知识库全部待办。
 * 来源两路：笔记勾选（`- [ ]`，索引器提取进 index.db）与 AI 会话创建（create_todo 工具 / 手动新建）。
 * 勾选完成回写来源：笔记项读盘现取 → 翻转勾选行 → saveNote 哈希链（保存落点每次现取，0h F1 教训；
 * 冲突沿既有「文件被外部修改」提示），AI 项走 todo_set_state 落库。
 */
export function TodosView({ root, metas, onJump }: Props) {
  const [items, setItems] = useState<TodoItem[] | null>(null)
  // 筛选进 store 会话态（s23.1：原先 useState 随模式切换重挂载重置为「全部」）
  const filter = useStore().todosFilter
  const [draft, setDraft] = useState('')
  const [due, setDue] = useState('')

  const reload = (r: string) =>
    backend
      .todoList(r)
      .then(setItems)
      .catch(() => setItems([]))
  useEffect(() => {
    setItems(null)
    void reload(root)
  }, [root])

  const shown = useMemo(() => (items ?? []).filter(t => (filter === 'all' ? true : filter === 'open' ? !t.done : t.done)), [items, filter])

  /** 勾选回写：按来源类型分流（PRD §2 状态流转） */
  const setDone = async (item: TodoItem, done: boolean) => {
    if (item.source === 'ai') {
      try {
        await backend.todoSetState(root, item.id, done)
        await reload(root)
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e))
      }
      return
    }
    // 笔记勾选项：读盘现取（每次现取，不用缓存内容）→ 翻转目标行 → saveNote 哈希链写回；
    // 哈希不符 = 外部已改 → 沿既有冲突口径提示，不盲写
    try {
      const r = await backend.readNote(root, item.note_path)
      const next = flipCheckline(r.content, item.line)
      if (next === null) {
        toast('这篇笔记的勾选行已被改动，请在笔记里直接勾选')
        await reload(root)
        return
      }
      const saved = await backend.saveNote(root, item.note_path, next, r.hash)
      if (saved.conflict) {
        toast('这篇笔记被外部修改过，勾选没有写回；请先处理冲突')
        await reload(root)
        return
      }
      await reload(root)
    } catch (e) {
      toast(`回写失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const create = async () => {
    const text = draft.trim()
    if (!text) return
    try {
      await backend.todoCreate(root, text, due.trim(), 'manual')
      setDraft('')
      setDue('')
      await reload(root)
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e))
    }
  }

  const openCount = (items ?? []).filter(t => !t.done).length

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-8.5 pb-8 pt-6.5" aria-label="任务清单">
      <div className="mb-4 flex items-center gap-3.5">
        <h1 className="text-headline font-semibold text-ink">任务清单</h1>
        <span className="text-small text-faint">当前知识库的全部待办 · 未完成 {openCount} / 共 {(items ?? []).length}</span>
        <div role="group" aria-label="筛选" className="ml-auto flex gap-1.5">
          {FILTERS.map(f => (
            <button
              key={f.key}
              type="button"
              aria-pressed={filter === f.key}
              onClick={() => setTodosFilter(f.key)}
              className={cls(
                'rounded-lg border px-3 py-1 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
                filter === f.key ? 'bg-hover font-medium text-ink' : 'border-line text-muted hover:text-ink',
              )}
            >
              {f.label}
            </button>
          ))}
        </div>

      </div>
      <div className="mb-4 flex items-center gap-2" aria-label="新建任务">
        <input
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder="新建任务…"
          aria-label="任务内容"
          onKeyDown={e => {
            if (e.key === 'Enter') void create()
          }}
          className="h-8.5 min-w-0 flex-1 rounded-md border border-line bg-panel px-2.5 text-small text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint focus:border-accent"
        />
        <input
          type="date"
          value={due}
          onChange={e => setDue(e.target.value)}
          aria-label="截止日"
          className="h-8.5 flex-none rounded-md border border-line bg-panel px-2 text-small text-muted outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => void create()}
          className="flex-none rounded-md bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
        >
          新建任务
        </button>
      </div>

      {items === null ? (
        <p className="py-6 text-small text-faint">加载中…</p>
      ) : items.length === 0 ? (
        <div className="py-10 text-center">
          <p className="text-body text-muted">当前知识库还没有待办任务</p>
          <p className="mt-1.5 text-small text-faint">在笔记里用 - [ ] 记任务，或让 AI 创建</p>
        </div>
      ) : shown.length === 0 ? (
        <p className="py-6 text-small text-faint">这个筛选下没有任务。</p>
      ) : (
        <ul>
          {shown.map(t => (
            <li key={`${t.source}-${t.id}`} className={cls('mb-2.5 flex items-start gap-2.5 rounded-xl border border-line bg-panel px-4 py-3', t.done && 'opacity-70')}>
              <input
                type="checkbox"
                checked={t.done}
                onChange={e => void setDone(t, e.target.checked)}
                aria-label={t.done ? '标记未完成' : '标记完成'}
                className="mt-1 h-4 w-4 flex-none accent-(--nova-color-accent-default)"
              />
              <div className="min-w-0 flex-1">
                <p className={cls('text-body leading-relaxed', t.done && 'text-muted line-through')}>{t.text}</p>
                <div className="mt-1 flex items-center gap-2 text-caption text-faint">
                  {t.source === 'note' ? (
                    <button
                      type="button"
                      title={`打开「${t.note_path}」`}
                      onClick={() => onJump(t.note_path)}
                      className="max-w-50 truncate rounded-full border border-line bg-paper px-2 py-0.5 text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                    >
                      {titleOf(metas, t.note_path)}
                    </button>
                  ) : t.source === 'manual' ? (
                    <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-muted">手动新建</span>
                  ) : (
                    <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-muted">AI 会话创建</span>
                  )}
                  {t.due && <span className="rounded-sm border border-line px-1.5 py-0.5 text-muted">截止 {t.due.slice(5)}</span>}
                  {t.done && <span>已完成</span>}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
