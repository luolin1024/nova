import { memo, useEffect, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { backend, MIN_LIBRARY_NOTES, type TreeNode } from '../lib/backend'
import { addCitation, cls, createDirIn, getState, toast } from '../lib/store'
import { decodeBlockDrag, BLOCK_MIME } from '../lib/blockDnd'
import { DeleteDialog } from './DeleteDialog'
import { FloatCard } from './FloatCard'
import { SharePanel } from './SharePanel'
import { clampMenuPos, menuItemsFor, type FileMenuAction, type FileMenuItem } from '../lib/contextMenu'
import { rankDirs } from '../lib/noteMatch'
import { AiSuggestBody, useAiSuggest } from './LocationSuggest'
import { DIR_CHEVRON_PATH, dirArrowClass } from '../lib/treeArrow'
import { attachKids, ancestorDirs, collectDirs, countKind, flatten, moveTargets, reachableDirs, shiftRange, type LazyKids } from '../lib/lazyTree'

/** 目录树内移动拖拽的标记类型（T-120①）：编辑区分屏只认纯 x-nova-path（文件），目录拖拽据此在编辑区失效 */
export const NOVA_DIR_MIME = 'application/x-nova-dir'
const PATH_MIME = 'application/x-nova-path'

interface Props {
  root: string
  activePath: string | null
  /** 任意递增：保存 / 同步 / 增删改名后重新拉目录树 */
  tick: number
  /** 当前库的收藏清单（A1）：菜单据此显示「收藏 / 取消收藏」 */
  favorites: string[]
  onOpen(path: string, newTab: boolean, focusEditor?: boolean): void
  onCreateIn(dir: string): Promise<string | null>
  onRename(path: string, next: string): Promise<void>
  onTrash(path: string): Promise<void>
  /** 永久删除（六项打磨：删除方式=permanent 的弹窗确认走这里） */
  onPermanent(path: string): Promise<void>
  /** 「移动到…」（A1）：复用改名事务跨目录移动，重名自动加后缀 */
  onMove(path: string, targetDir: string): Promise<void>
  /** 收藏 / 取消收藏（A1） */
  onToggleFavorite(path: string): void
  /** 在系统资源管理器中显示（A1）：仅用户主动触发 */
  onReveal(path: string): void
  /** 打开历史版本（A1）：版本面板带目标路径打开 */
  onVersions(path: string): void
  /** 列1 五小图标「排序」：true = 纯名称混排；false = 默认目录优先 */
  sortByName?: boolean
  /** T-88：块拖到文件行释放 = 该文档末尾插入块（App 弹确认浮层后落盘）；只收 Markdown 文件 */
  onBlockDrop?(path: string, md: string): void
}


const fail = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)
const stem = (name: string) => name.replace(/\.[^.]+$/, '')
const extOf = (name: string) => /\.[^.]+$/.exec(name)?.[0].slice(1) ?? ''
const dirname = (path: string) => path.split('/').slice(0, -1).join('/')

// 目录树的组装/摊平/移动目标清单都在 lib/lazyTree（纯逻辑，node --test 直测）；
// 本组件只管拉层（树游标 {root, dir}，展开时再拉 children）与交互。

/**
 * 「移动到…」的输入选择卡（T-120②，替代 A1 树形卡）：文本框预填当前所在目录（批量 = 首个目标
 * 的父目录），输入 ≥1 字符即目录模糊匹配（rankDirs 五级，Top 8），↑↓/Enter 选择、Esc / 点卡片外
 * 取消（FloatCard 原语）。数据面 = 已载树 + 后台翻目录游标补全（collectDirs：铁律无全量端点）。
 */
function MoveDialog({
  root,
  tree,
  movingPaths,
  loadDir,
  onPick,
  onClose,
}: {
  /** 库根（W4Rec）：AI 推荐位置的检索键 */
  root: string
  tree: TreeNode[]
  /** 被移动对象（批量选区 = 多路径）：目标清单排除它们与它们的子树 */
  movingPaths: string[]
  /** 复用 FileTree 的拉层（缓存进主树，主树同步变富） */
  loadDir(dir: string): Promise<TreeNode[]>
  onPick(dir: string): void
  onClose(): void
}) {
  const [dirs, setDirs] = useState<string[]>(() => moveTargets(tree, movingPaths).map(d => d.path))
  const [q, setQ] = useState(() => dirname(movingPaths[0]))
  const [idx, setIdx] = useState(0)
  // AI 推荐位置（W4Rec）：点按钮才出建议卡，不自动改输入框；信号 = 被移动笔记标题
  const [aiOpen, setAiOpen] = useState(false)
  const movedTitle = movingPaths.length === 1 ? stem(movingPaths[0].split('/').pop() ?? '') : undefined
  const [ai, retryAi] = useAiSuggest(aiOpen, root, movedTitle)
  const canAi = getState().metas.length >= MIN_LIBRARY_NOTES
  const inputRef = useRef<HTMLInputElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])
  useEffect(() => {
    let alive = true
    void collectDirs(loadDir, moveTargets(tree, movingPaths), movingPaths).then(all => {
      if (alive) setDirs(all.map(d => d.path))
    })
    return () => {
      alive = false
    }
  }, [])
  /** 候选：空查询 = 库根 + 字典序浏览；有输入 = 五级模糊 Top 8（根不参与文本匹配，清空输入才选得到） */
  const cands = useMemo(
    () => (q.trim() === '' ? ['', ...dirs.sort((a, b) => a.localeCompare(b))].slice(0, 8) : rankDirs(dirs, q.trim(), 8)),
    [dirs, q],
  )
  useEffect(() => setIdx(0), [cands])
  const title = movingPaths.length > 1 ? `移动 ${movingPaths.length} 项到…` : `移动「${movingPaths[0].split('/').pop()}」到…`
  return (
    <FloatCard labelledBy="nova-move-title" onClose={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-label="移动到"
        tabIndex={-1}
        onKeyDown={e => {
          e.stopPropagation()
          // 中文输入法合成期的 Enter / ↑↓ 属于输入法，不当作选择
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setIdx(i => Math.min(i + 1, cands.length - 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setIdx(i => Math.max(i - 1, 0))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            if (cands[idx] !== undefined) onPick(cands[idx])
          }
        }}
        className="flex max-h-full w-full max-w-90 flex-col rounded-lg border border-line bg-panel shadow-overlay"
      >
        <div className="flex flex-none items-center justify-between border-b border-line-soft px-5 py-3">
          <h2 id="nova-move-title" className="text-title font-semibold text-ink">{title}</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
          >
            <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
          <input
            ref={inputRef}
            value={q}
            aria-label="目标目录"
            placeholder="输入目录名筛选；清空 = 移到库根"
            spellCheck={false}
            onChange={e => setQ(e.target.value)}
            className="mb-1.5 h-8 w-full rounded-xs border border-line bg-paper px-2 text-body text-ink outline-none placeholder:text-faint focus:border-accent"
          />
          {canAi &&
            (aiOpen ? (
              <div className="mb-1.5">
                <AiSuggestBody
                  st={ai}
                  onPick={d => {
                    setAiOpen(false)
                    setQ(d)
                  }}
                  onRetry={retryAi}
                />
              </div>
            ) : (
              <button type="button" onClick={() => setAiOpen(true)} className="mb-1.5 text-caption text-faint hover:text-ink">
                AI 推荐位置
              </button>
            ))}
          {cands.map((d, i) => (
            <button
              key={d || '(root)'}
              type="button"
              role="option"
              aria-selected={i === idx}
              onMouseEnter={() => setIdx(i)}
              onClick={() => onPick(d)}
              className={cls('flex w-full items-center rounded-md px-2 py-1.5 text-left text-body text-ink', i === idx ? 'bg-accent-soft' : 'hover:bg-line-soft')}
            >
              <svg className="nova-icon nova-icon-sm mr-1.5 flex-none text-faint" viewBox="0 0 16 16" aria-hidden="true">
                {d === '' ? <path d="M2.5 13.5v-9l1.5-2h5l1.5 2h5v9z" transform="scale(0.9)" /> : <path d="M1.5 12.5v-8a1 1 0 0 1 1-1h3.2l1.5 1.8h6.3a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1z" />}
              </svg>
              <span className="truncate">{d === '' ? '知识库根目录' : d}</span>
            </button>
          ))}
          {cands.length === 0 && <p className="px-2 py-2 text-small text-faint">没有匹配的目录。</p>}
        </div>
        <div className="flex flex-none justify-end gap-2 border-t border-line-soft px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-sm border border-line px-3 py-1 text-small text-muted hover:text-ink">
            取消
          </button>
          <button
            type="button"
            disabled={cands.length === 0}
            onClick={() => cands[idx] !== undefined && onPick(cands[idx])}
            className="rounded-sm bg-accent-solid px-3 py-1 text-small font-medium text-inverse disabled:opacity-45"
          >
            移动
          </button>
        </div>
      </div>
    </FloatCard>
  )
}

/**
 * 右键菜单（N1）：条目按对象类型由 menuItemsFor 生成。点外部 / Esc 关闭；
 * 打开即落焦到首项，↑↓ 移动、Enter 确认（键盘可达）；Esc 收起时焦点还给所在行。
 */
function RowMenu({
  x,
  y,
  items,
  onPick,
  onClose,
}: {
  x: number
  y: number
  items: FileMenuItem[]
  onPick(action: FileMenuAction): void
  onClose(refocus: boolean): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [])
  return (
    <>
      <div
        className="fixed inset-0 z-95"
        onClick={() => onClose(false)}
        onContextMenu={e => {
          e.preventDefault()
          onClose(false)
        }}
      />
      <div
        ref={ref}
        role="menu"
        aria-label="文件操作"
        style={{ left: x, top: y }}
        className="nova-fade-in fixed z-95 w-45 rounded-lg border border-line bg-panel p-1 shadow-card"
        onKeyDown={e => {
          // 只消费菜单内的按键：不让 Esc 再冒泡进树的快捷键与全局 Esc 收起链
          e.stopPropagation()
          if (e.key === 'Escape' || e.key === 'Tab') {
            e.preventDefault()
            onClose(true)
            return
          }
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          e.preventDefault()
          const all = [...ref.current!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
          const i = all.indexOf(document.activeElement as HTMLButtonElement)
          all[e.key === 'ArrowDown' ? Math.min(i + 1, all.length - 1) : Math.max(i - 1, 0)]?.focus()
        }}
      >
        {items.map(it => (
          <button
            key={it.action}
            type="button"
            role="menuitem"
            onClick={() => {
              onClose(false)
              onPick(it.action)
            }}
            className="block w-full truncate rounded-md px-2.5 py-1.5 text-left text-body text-ink hover:bg-line-soft focus:bg-accent-soft focus:text-accent-ink focus:outline-none"
          >
            {it.label}
          </button>
        ))}
      </div>
    </>
  )
}

/** 行内改名：Enter 提交（不合法就留在输入框里提示）、Esc 取消、失焦时提交一次后收起 */
function RenameInput({
  initial,
  onSubmit,
  onDone,
}: {
  initial: string
  /** 返回 null = 成功；否则是显示在输入框下方的错误 */
  onSubmit(value: string): Promise<string | null>
  onDone(): void
}) {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = useRef(false)
  const closed = useRef(false)
  const errorId = useId()

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  const close = () => {
    if (closed.current) return
    closed.current = true
    onDone()
  }

  const submit = async (): Promise<void> => {
    if (busy.current || closed.current) return
    busy.current = true
    const err = await onSubmit(value)
    busy.current = false
    if (err) setError(err)
    else close()
  }

  return (
    <div className="min-w-0 flex-1">
      <input
        ref={inputRef}
        value={value}
        aria-label="新名称"
        aria-invalid={!!error}
        aria-describedby={error ? errorId : undefined}
        spellCheck={false}
        onChange={e => {
          setValue(e.target.value)
          setError(null)
        }}
        onKeyDown={e => {
          // 中文输入法合成期的 Enter / Esc 属于输入法，不提交
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            void submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            close()
          }
        }}
        onBlur={() => {
          void (async () => {
            await submit()
            close()
          })()
        }}
        className="h-6 w-full rounded-xs border border-line bg-panel px-1.5 text-label text-ink outline-none"
      />
      {error && (
        <p id={errorId} role="alert" className="py-0.5 text-caption text-danger">
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * 知识库模式的目录树：目录可折叠，文件点击打开标签；行上右键出操作菜单（N1 + A1 扩展，
 * 文件 = 打开 / 重命名 / 移动到… / 删除 / 复制双链 / 收藏 / 历史版本 / 资源管理器 / 加入引用；
 * 文件夹 = 新建文档 / 新建子文件夹 / 重命名 / 移动到… / 删除 / 资源管理器 / 加入引用）。
 * ← → 折叠展开，↑ ↓ 移动，文件行按 → 在行上打开菜单（键盘可达）。
 */
export const FileTree = memo(function FileTree({
  root,
  activePath,
  tick,
  favorites,
  sortByName,
  onOpen,
  onCreateIn,
  onRename,
  onTrash,
  onPermanent,
  onMove,
  onToggleFavorite,
  onReveal,
  onVersions,
  onBlockDrop,
}: Props) {
  // 懒加载树：库根层即取（首层即取）；目录层在展开时拉（铁律无全量端点）
  const [tree, setTree] = useState<TreeNode[]>([])
  const [kids, setKids] = useState<LazyKids>({})
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const [renaming, setRenaming] = useState<string | null>(null)
  /** 删除确认目标：批量选区（或多条=1）+ force（Shift+Del 直接永久，仍尊重确认开关） */
  const [deleting, setDeleting] = useState<{ paths: string[]; force?: boolean } | null>(null)
  /** 「移动到…」对话框（A1）的目标行（批量选区 = 多路径） */
  const [moving, setMoving] = useState<string[] | null>(null)
  /** Shift+点选批量选区（Windows 多选，视图态不入盘）：selAnchor = 区间起点行 */
  const [selAnchor, setSelAnchor] = useState<string | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  /** 删除确认里显示的「有 N 篇笔记链接到它」（F4）；null = 还没查到 */
  const [delLinks, setDelLinks] = useState<{ path: string; count: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 右键菜单（N1）：定位 + 目标行 */
  const [menu, setMenu] = useState<{ x: number; y: number; node: TreeNode } | null>(null)
  /** 「定位当前文件」（Ctrl+Shift+R）：高亮闪烁的活动行 */
  const [revealed, setRevealed] = useState<string | null>(null)
  /** T-88：块拖动悬停的释放目标行（高亮） */
  const [blockTarget, setBlockTarget] = useState<string | null>(null)
  /** T-120①：树内移动拖拽悬停的目标目录（'' = 库根容器；null = 不在拖拽悬停中） */
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** 分享面板（T-84）：目标路径（右键「分享…」进入；仅登录态见入口，未同步软提示在面板内） */
  const [sharing, setSharing] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const kidsRef = useRef(kids)
  kidsRef.current = kids
  const openRef = useRef(open)
  openRef.current = open
  /** 拉层器经 ref 供给 [] 依赖的定位监听：切库后 reveal 仍用新 root 的游标（root 在闭包里） */
  const loadDirRef = useRef<(dir: string) => Promise<TreeNode[]>>(async () => [])
  const view = useMemo(() => attachKids(tree, kids, sortByName), [tree, kids, sortByName])
  const paths = useMemo(() => {
    const into = new Set<string>()
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        into.add(n.path)
        walk(n.children ?? [])
      }
    }
    walk(view)
    return into
  }, [view])
  const rows = flatten(view, open)
  const pathsRef = useRef(paths)
  pathsRef.current = paths

  /** 拉一层目录 children（树游标）；已载/在途即短路（并发去重），失败按空层落地并提示 */
  const loadDir = (dir: string): Promise<TreeNode[]> => {
    const cached = kidsRef.current[dir]
    if (cached !== undefined && cached !== 'loading') return Promise.resolve(cached)
    if (cached === undefined) setKids(prev => ({ ...prev, [dir]: 'loading' }))
    return backend
      .getTree(root, dir)
      .then(nodes => {
        setKids(prev => ({ ...prev, [dir]: nodes }))
        return nodes
      })
      .catch(() => {
        setKids(prev => ({ ...prev, [dir]: [] }))
        // 已不在树里的目录（删除后残留的展开键等）静默跳过：报错只留给用户可见的层
        if (pathsRef.current.has(dir)) setError('目录读取失败')
        return []
      })
  }
  loadDirRef.current = loadDir

  // 「全部折叠」（列1 五小图标工具条）：收起所有已展开目录
  useEffect(() => {
    const collapse = () => setOpen(new Set())
    window.addEventListener('nova:tree-collapse-all', collapse)
    return () => window.removeEventListener('nova:tree-collapse-all', collapse)
  }, [])

  // 库根层 + 已展开目录层的装载（tick：保存/同步/增删改名后重拉已展开层；切库同键覆盖重拉）。
  // 落子用合并不用整表替换（T-82）：tick 在途窗口里自动展开/手动展开刚拉到的层不在 opened 快照里，
  // 整表替换会把它们抹掉 → 展开态 0 子行（复现：打开子目录笔记→reload→活动笔记祖先展开后无子行）。
  useEffect(() => {
    let alive = true
    const opened = [...openRef.current]
    Promise.all([backend.getTree(root), ...opened.map(d => backend.getTree(root, d).catch(() => null))])
      .then(([rootLayer, ...layers]) => {
        if (!alive) return
        setTree(rootLayer)
        const next: LazyKids = {}
        opened.forEach((d, i) => {
          if (layers[i] !== null) next[d] = layers[i]
        })
        // 判死只看树可达性，且把在途窗口里已载的旧层并入后判（T-82 同族收口）：
        // 层拉取瞬态失败/存盘竞态 ≠ 目录已删——按拉取失败判死会把展开键误收缩塌成 0 子行；
        // 真删除时父层新数据必然不再含该目录，可达性照样排除，残留键收缩语义不变。
        const reach = reachableDirs(rootLayer, { ...kidsRef.current, ...next })
        const dead = opened.filter(d => !reach.has(d))
        if (dead.length) {
          setOpen(prev => {
            const n = new Set(prev)
            for (const d of dead) n.delete(d)
            return n
          })
        }
        // 合并落子：保留 tick 在途窗口里新载的层，仅覆盖已展开层的最新数据、删除失效键
        setKids(prev => {
          const merged: LazyKids = { ...prev, ...next }
          for (const d of dead) delete merged[d]
          return merged
        })
        setError(null)
      })
      .catch(() => {
        if (alive) setError('目录读取失败')
      })
    return () => {
      alive = false
    }
  }, [root, tick])

  // 定位（nova:reveal-path）：detail.path = 指定路径（图片菜单「定位当前位置」），否则当前活动笔记。
  // 展开并拉齐祖先目录层（懒加载）→ 滚动到行 → 高亮闪烁；无路径可定位时无操作
  useEffect(() => {
    const reveal = (ev: Event) => {
      const path = (ev as CustomEvent<{ path?: string }>).detail?.path ?? getState().tabs.find(t => t.id === getState().activeId)?.path
      if (!path) return
      const chain = ancestorDirs(path)
      setOpen(prev => new Set([...prev, ...chain]))
      void Promise.all(chain.map(d => loadDirRef.current(d))).then(() => {
        requestAnimationFrame(() => {
          const row = document.querySelector<HTMLElement>(`[data-row][data-path="${CSS.escape(path)}"]`)
          row?.scrollIntoView({ block: 'nearest' })
          if (row) {
            setRevealed(path)
            window.setTimeout(() => setRevealed(cur => (cur === path ? null : cur)), 2000)
          }
        })
      })
    }
    window.addEventListener('nova:reveal-path', reveal)
    return () => window.removeEventListener('nova:reveal-path', reveal)
  }, [])

  // 活动笔记的祖先目录自动展开（懒树默认折叠的收口，终验 CR1）：定位/搜索命中/重启恢复的行
  // 随 activePath 直达可见，不再要求手动展开祖先；层未载的沿线补拉（loadDir 幂等去重）。
  // 用户手动折叠不回弹：依赖只有 activePath/root，折叠后保存/同步（tick）不重新展开
  useEffect(() => {
    if (!activePath) return
    const chain = ancestorDirs(activePath)
    if (!chain.length) return
    const missing = chain.filter(d => !openRef.current.has(d) || kidsRef.current[d] === undefined)
    if (!missing.length) return
    setOpen(prev => {
      const next = new Set(prev)
      for (const d of chain) next.add(d)
      return next
    })
    void Promise.all(missing.map(d => loadDirRef.current(d)))
  }, [activePath, root])

  // 点删除时查一次反链数（批量=多项，不查单篇反链）：确认弹窗里如实显示「有 N 篇笔记链接到它」（N=0 不提示）
  useEffect(() => {
    const one = deleting && deleting.paths.length === 1 ? deleting.paths[0] : null
    if (!one) {
      setDelLinks(null)
      return
    }
    let alive = true
    backend
      .getNoteInfo(root, one)
      .then(i => alive && setDelLinks({ path: one, count: i.backlinks.length }))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [deleting, root])

  const toggle = (path: string) => {
    setOpen(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
    void loadDir(path)
  }

  // ---------- Shift+点选批量选区（Windows 多选，视图态） ----------

  /** 普通单击：选区重置为该行（文件行随后照常打开 / 目录行照常折叠展开） */
  const startSel = (node: TreeNode) => {
    setSelAnchor(node.path)
    setSelected(new Set([node.path]))
  }

  /** Shift+点选：锚点到该行的同父连续区间；锚点已不在可见行里 = 以点击行为新锚 */
  const shiftSelect = (node: TreeNode) => {
    const anchor = selAnchor !== null && rows.some(r => r.node.path === selAnchor) ? selAnchor : node.path
    setSelAnchor(anchor)
    setSelected(new Set(shiftRange(rows, anchor, node.path)))
  }

  /** 批量目标集：所在行在多选集里 = 整个选区（右键删除/移动、Del 键共用）；否则单行 */
  const targetsFor = (node: TreeNode): string[] => (selected.has(node.path) && selected.size > 1 ? [...selected] : [node.path])

  const clearSel = () => {
    setSelAnchor(null)
    setSelected(new Set())
  }

  const create = async (dir: string) => {
    try {
      await onCreateIn(dir)
    } catch (e) {
      setError(fail(e, '新建失败'))
    }
  }

  // ---------- 右键菜单（N1） ----------

  const openMenuAt = (x: number, y: number, node: TreeNode) => {
    const p = clampMenuPos(x, y, window.innerWidth, window.innerHeight)
    setMenu({ x: p.x, y: p.y, node })
  }

  /** Esc 收起时焦点还给所在行；走动作关闭时不用（改名框会自取焦点，动作按钮就地生效） */
  const closeMenu = (refocus: boolean) => {
    const m = menu
    setMenu(null)
    if (refocus && m) {
      document
        .querySelector<HTMLElement>(`[data-row][data-path="${CSS.escape(m.node.path)}"] [role="treeitem"]`)
        ?.focus()
    }
  }

  const runMenuAction = (node: TreeNode, action: FileMenuAction) => {
    switch (action) {
      case 'open':
        onOpen(node.path, false, true)
        break
      case 'rename':
        setRenaming(node.path)
        break
      case 'move':
        setMoving(targetsFor(node))
        break
      case 'trash': {
        // 配置矩阵（负责人 2026-12-11 裁定）：二次确认=关 → 任何删除方式直接执行（无弹窗，
        // 永久删除是常规操作）；=开 → 弹确认卡（FloatCard，无遮罩）。批量选区 = 整个选区一次走同一矩阵。
        const targets = targetsFor(node)
        const { delete_confirm: confirm } = getState().settings
        if (!confirm) void confirmDelete(targets)
        else setDeleting({ paths: targets })
        break
      }
      case 'copylink':
        void navigator.clipboard.writeText(`[[${stem(node.name)}]]`).then(
          () => toast('已复制双链'),
          () => toast('复制失败，请重试'),
        )
        break
      case 'favorite':
      case 'unfavorite':
        onToggleFavorite(node.path)
        break
      case 'reveal':
        onReveal(node.path)
        break
      case 'versions':
        onVersions(node.path)
        break
      case 'cite':
        addCitation(node.path)
        break
      case 'share':
        setSharing(node.path)
        break
      case 'createDoc':
        void create(node.kind === 'dir' ? node.path : dirname(node.path))
        break
      case 'createDir':
        void createDirIn(node.path).catch(e => setError(fail(e, '新建文件夹失败')))
        break
    }
  }

  // ---------- 树内移动拖拽（T-120①）：源 = 文件/目录行（x-nova-path），落点 = 目录行或树容器（库根） ----------

  /** 树容器 dragover：落点 = 目录行或容器空白（库根）；文件行不接（拖到文件行弹回，块拖有自己的分支） */
  const onTreeDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(PATH_MIME)) return
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-row]')
    if (row && row.dataset.kind !== 'dir') return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDropTarget(row?.dataset.path ?? '')
  }

  /** 树容器 drop：源 → 所悬停目录（无行 = 库根）；自身/子目录/重名守卫在 store.movePath */
  const onTreeDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(PATH_MIME)) return
    e.preventDefault()
    const src = e.dataTransfer.getData(PATH_MIME)
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-row]')
    setDropTarget(null)
    if (!src || (row && row.dataset.kind !== 'dir')) return
    void onMove(src, row ? row.dataset.path ?? '' : '').catch(err => setError(fail(err, '移动失败')))
  }

  /** 「移动到…」确认：落点目录树里已被占用时由 store.movePath 自动加后缀；批量 = 逐个移动（后缀按落点现况续排） */
  const confirmMove = async (paths: string[], targetDir: string) => {
    setMoving(null)
    clearSel()
    try {
      for (const p of paths) await onMove(p, targetDir)
    } catch (e) {
      setError(fail(e, '移动失败'))
    }
  }

  /** 返回 null = 改名成功；否则是给行内输入框看的错误 */
  const submitRename = async (path: string, raw: string, kind: 'dir' | 'file'): Promise<string | null> => {
    const name = raw.trim()
    if (!name) return '名称不能为空'
    if (/[\\/]/.test(name) || name === '.' || name === '..') return '名称不能包含 / 或 ..'
    const file = kind === 'dir' || /\.md$/i.test(name) ? name : `${name}.md`
    const next = dirname(path) ? `${dirname(path)}/${file}` : file
    if (next !== path && paths.has(next)) return '同一目录下已有同名项'
    try {
      await onRename(path, next)
    } catch (e) {
      return fail(e, '改名失败')
    }
    return null
  }

  /** force=true = 无视删除方式直接永久（Shift+Del 快捷键语义）；仍尊重二次确认开关。批量 = 逐个走同一矩阵 */
  const confirmDelete = async (paths: string[], force = false) => {
    setDeleting(null)
    clearSel()
    try {
      const permanent = force || getState().settings.delete_mode === 'permanent'
      for (const p of paths) await (permanent ? onPermanent(p) : onTrash(p))
    } catch (e) {
      setError(fail(e, '删除失败'))
    }
  }

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = listRef.current
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-row]')
    if (!list || !row) return
    const item = row.querySelector<HTMLElement>('[role="treeitem"]')
    const go = (el: Element | null | undefined) => {
      if (!(el instanceof HTMLElement)) return
      e.preventDefault()
      el.focus()
    }
    // 行内操作按钮：← / Esc 回到这一行
    if (e.target !== item) {
      if (e.key === 'ArrowLeft' || e.key === 'Escape') go(item)
      return
    }
    const rowEls = [...list.querySelectorAll<HTMLElement>('[data-row]')]
    const i = rowEls.indexOf(row)
    const depth = Number(row.dataset.depth)
    const isDir = row.dataset.kind === 'dir'
    switch (e.key) {
      case 'ArrowDown':
        go(rowEls[i + 1]?.querySelector('[role="treeitem"]'))
        break
      case 'ArrowUp':
        go(rowEls[i - 1]?.querySelector('[role="treeitem"]'))
        break
      case 'ArrowRight':
        if (isDir && row.dataset.open !== '1') toggle(row.dataset.path ?? '')
        else if (rowEls[i + 1] && Number(rowEls[i + 1].dataset.depth) > depth) {
          go(rowEls[i + 1].querySelector('[role="treeitem"]'))
        } else if (!isDir) {
          // 行尾悬停操作条已并入右键菜单（N1）：文件行 → 在行上打开菜单，菜单内 ↑↓ 移动、Enter 确认
          const hit = rows.find(r => r.node.path === row.dataset.path)
          if (hit) {
            const r = row.getBoundingClientRect()
            openMenuAt(r.right - 190, r.bottom + 2, hit.node)
          }
        }
        break
      case 'ArrowLeft':
        if (isDir && row.dataset.open === '1') toggle(row.dataset.path ?? '')
        else {
          for (let j = i - 1; j >= 0; j--) {
            if (Number(rowEls[j].dataset.depth) === depth - 1) {
              go(rowEls[j].querySelector('[role="treeitem"]'))
              break
            }
          }
        }
        break
      case 'Home':
        go(rowEls[0]?.querySelector('[role="treeitem"]'))
        break
      case 'End':
        go(rowEls[rowEls.length - 1]?.querySelector('[role="treeitem"]'))
        break
      case 'Delete': {
        // 删除快捷键（负责人 2026-12-11）：Del = 按配置矩阵（确认开则弹卡）；Shift+Del = 直接永久
        //（明确意图；确认开时弹永久卡，关则立即执行）。节点从 rows 取，与右键菜单同一执行通道；
        // 焦点行在批量选区里 = 整个选区一起删（Windows 多选语义）。
        const p = row.dataset.path ?? ''
        const hit = rows.find(r => r.node.path === p)
        if (p && hit) {
          e.preventDefault()
          const targets = targetsFor(hit.node)
          if (e.shiftKey) {
            const { delete_confirm: confirm } = getState().settings
            if (!confirm) void confirmDelete(targets, true)
            else setDeleting({ paths: targets, force: true })
          } else {
            runMenuAction(hit.node, 'trash')
          }
        }
        break
      }
    }
  }

  return (
    <div className="nova-fade-in pb-6">
      {error && (
        <div role="alert" className="mx-2 mb-1 mt-1 flex items-start gap-2 rounded-xs bg-warning-soft px-2 py-1.5 text-caption text-warning">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setError(null)}
            className="flex h-4 w-4 flex-none items-center justify-center rounded-xs hover:bg-line"
          >
            <svg className="nova-icon nova-icon-sm" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
      )}
      {tree.length > 0 && (
        <div className="flex justify-between px-3.5 py-1.5 text-caption text-faint tabular-nums">
          <span>{countKind(view, 'file')} 个文件</span>
          <span>{countKind(view, 'dir')} 个目录</span>
        </div>
      )}
      <div
        ref={listRef}
        role="tree"
        aria-label="知识库目录"
        onKeyDown={onKey}
        onDragOver={onTreeDragOver}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropTarget(null)
        }}
        onDrop={onTreeDrop}
      >
        {rows.map((row, i) => {
          const { node, depth } = row
          const on = node.path === activePath
          const sel = selected.has(node.path)
          const pad = 12 + depth * 14
          return (
            <div
              key={node.path}
              data-row
              data-depth={depth}
              data-kind={node.kind}
              data-path={node.path}
              data-open={node.kind === 'dir' && open.has(node.path) ? '1' : '0'}
              draggable
              onContextMenu={e => {
                e.preventDefault()
                // 右键点在选区外 = 选区重置为该行；点在选区里 = 保留选区（删除/移动批量生效）
                if (!sel) startSel(node)
                openMenuAt(e.clientX, e.clientY, node)
              }}
              onDragStart={e => {
                // 分屏入口（C6）：文件拖到编辑区右半屏；树内移动（T-120①）：文件/目录都可拖，
                // 目录加 NOVA_DIR_MIME 标记让编辑区不接（分屏只收文件）。effectAllowed 允许
                // copy/move：树内落点取 move、分屏落点取 copy
                e.dataTransfer.setData(PATH_MIME, node.path)
                if (node.kind === 'dir') e.dataTransfer.setData(NOVA_DIR_MIME, '1')
                e.dataTransfer.effectAllowed = 'copyMove'
              }}
              {...(onBlockDrop
                ? {
                    onDragOver: (e: DragEvent<HTMLDivElement>) => {
                      // T-88：块只落 Markdown 文件行（其他拖拽照旧不接）
                      if (node.kind !== 'file' || !/\.md$/i.test(node.path) || !e.dataTransfer.types.includes(BLOCK_MIME)) return
                      e.preventDefault()
                      e.stopPropagation()
                      e.dataTransfer.dropEffect = 'copy'
                    },
                    onDragEnter: () => {
                      if (node.kind === 'file' && /\.md$/i.test(node.path)) setBlockTarget(node.path)
                    },
                    onDragLeave: () => {
                      if (blockTarget === node.path) setBlockTarget(null)
                    },
                    onDrop: (e: DragEvent<HTMLDivElement>) => {
                      const payload = decodeBlockDrag(e.dataTransfer.getData(BLOCK_MIME))
                      setBlockTarget(null)
                      if (node.kind !== 'file' || !payload) return
                      e.preventDefault()
                      e.stopPropagation()
                      if (/\.md$/i.test(node.path)) onBlockDrop(node.path, payload.md)
                    },
                  }
                : {})}
              className={cls(
                'group relative flex min-h-7 items-center border-l-2 transition-colors duration-(--nova-duration-fast) ease-standard',
                on ? 'border-accent bg-accent-soft' : 'border-transparent hover:bg-line-soft',
                !on && (sel || revealed === node.path) && 'bg-accent-soft',
                blockTarget === node.path && 'ring-1 ring-accent ring-inset',
                dropTarget === node.path && 'ring-1 ring-accent ring-inset bg-accent-soft',
              )}
            >
              {renaming === node.path ? (
                <div className="min-w-0 flex-1 py-0.5 pr-1" style={{ paddingLeft: pad + 20 }}>
                  <RenameInput
                    initial={stem(node.name)}
                    onSubmit={value => submitRename(node.path, value, node.kind)}
                    onDone={() => setRenaming(null)}
                  />
                </div>
              ) : node.kind === 'dir' ? (
                <>
                  <button
                    type="button"
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-expanded={open.has(node.path)}
                    tabIndex={i === 0 ? 0 : -1}
                    title={node.name}
                    onClick={e => {
                      // Shift+点选 = 只选区间不折叠展开；普通点击照常 toggle 并重置选区
                      if (e.shiftKey) {
                        e.preventDefault()
                        shiftSelect(node)
                        return
                      }
                      startSel(node)
                      toggle(node.path)
                    }}
                    className="flex h-7 min-w-0 flex-1 items-center gap-1.5 pr-1 text-left text-label text-muted"
                    style={{ paddingLeft: pad }}
                  >
                    {/* 展开箭头（⑤）：向下 ▾，收起时 -90° 转向右 ▸；命中区域不变 */}
                    <svg
                      className={cls(
                        'nova-icon nova-icon-sm transition-transform duration-(--nova-duration-fast) ease-standard',
                        dirArrowClass(!open.has(node.path)),
                      )}
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                    >
                      <path d={DIR_CHEVRON_PATH} />
                    </svg>
                    <span className="min-w-0 flex-1 truncate">{node.name}</span>
                    {row.count > 0 && <span className="text-caption text-faint tabular-nums">{row.count}</span>}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    role="treeitem"
                    aria-level={depth + 1}
                    aria-selected={on || sel}
                    tabIndex={i === 0 ? 0 : -1}
                    title={node.name}
                    // 鼠标打开：焦点交给正文；键盘（Enter / 空格，click.detail 为 0）打开：焦点留在树里，↑↓ 接着走。
                    // Shift+点选 = 只选区间不打开（Windows 多选语义）；普通/Ctrl 点击照常打开并重置选区
                    onClick={e => {
                      if (e.shiftKey) {
                        e.preventDefault()
                        shiftSelect(node)
                        return
                      }
                      startSel(node)
                      onOpen(node.path, e.ctrlKey || e.metaKey, e.detail > 0)
                    }}
                    onMouseDown={e => {
                      if (e.button === 1) {
                        e.preventDefault() // 否则触发浏览器自动滚动
                        onOpen(node.path, true)
                      }
                    }}
                    className={cls('flex h-7 min-w-0 flex-1 items-center gap-1.5 pr-1 text-left text-body', on ? 'font-medium text-accent-ink' : 'text-ink')}
                    style={{ paddingLeft: pad }}
                  >
                    <svg className={cls('nova-icon nova-icon-sm', on ? 'text-accent' : 'text-faint')} viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 1.8h5.2L13 5.6V14a.8.8 0 0 1-.8.8H4a.8.8 0 0 1-.8-.8V2.6a.8.8 0 0 1 .8-.8z" />
                      <path d="M9 1.8v4h4" />
                    </svg>
                    <span className="min-w-0 flex-1 truncate">{stem(node.name)}</span>
                    <span className="text-caption text-muted">{extOf(node.name)}</span>
                  </button>
                </>
              )}
            </div>
          )
        })}
      </div>
      {tree.length === 0 && <p className="px-3.5 py-2 text-caption text-faint">知识库里还没有笔记，点上方「新建笔记」开始。</p>}
      {menu && (
        <RowMenu
          x={menu.x}
          y={menu.y}
          items={menuItemsFor(menu.node.kind, { favorited: favorites.includes(menu.node.path), shareable: getState().account.state === 'logged_in' })}
          onPick={action => runMenuAction(menu.node, action)}
          onClose={closeMenu}
        />
      )}
      {moving !== null && (
        <MoveDialog
          root={root}
          tree={view}
          movingPaths={moving}
          loadDir={loadDir}
          onPick={dir => void confirmMove(moving, dir)}
          onClose={() => setMoving(null)}
        />
      )}
      {deleting !== null && (
        <DeleteDialog
          names={deleting.paths.map(p => p.split('/').pop() ?? p)}
          backlinks={deleting.paths.length === 1 && delLinks?.path === deleting.paths[0] ? delLinks.count : null}
          permanent={deleting.force || getState().settings.delete_mode === 'permanent'}
          onCancel={() => setDeleting(null)}
          onConfirm={() => void confirmDelete(deleting.paths, deleting.force)}
        />
      )}
      {sharing && <SharePanel root={root} path={sharing} onClose={() => setSharing(null)} />}
    </div>
  )
})
