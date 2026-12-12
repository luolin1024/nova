import { useEffect, useRef, useState } from 'react'
import { backend, type NoteMeta } from '../lib/backend'
import { createSplitSaver, type SplitSaver } from '../lib/splitPane'
import { cls, setPaneDirty, setPaneEditor, toast } from '../lib/store'
import { MarkdownEditor, type MarkdownEditorHandle } from './MarkdownEditor'

interface Props {
  root: string
  /** 右列当前显示的文档：保存门、关闭、双链跳转的「源」都按它定位 */
  path: string
  titleOf(path: string): string
  metas: NoteMeta[]
  /** 焦点请求序号：store 换了右列显示文档时 +1，装载完成后把焦点交给这一列的编辑器（双链跳转 / 拖拽打开） */
  focusSeq: number
  /** 双链书写格式（ADR-058）与图片管线设置：与主编辑区同一份设置 */
  linkFormat?: 'wiki' | 'md'
  pastePolicy?: 'local' | 'picgo'
  /** 删除方式（工具条删除按它落盘：trash / permanent） */
  deleteMode?: 'trash' | 'permanent'
  dialogPreview?: boolean
  /** 关右列一个标签（统一标签条关闭钮 / 中键 / 文档已不在库里）：先走这里落盘未保存输入 */
  onCloseTab(path: string): void
  /** 右列里的双链、[[ 补全新建都在主编辑区打开 */
  onOpenNote(path: string): void
  /** 双链跳转 = 在右列打开目标 */
  onOpenByTitle(title: string): void
}

const AUTOSAVE_IDLE_MS = 500

/**
 * 右列窗格（`24` §7.2 SplitPane 两列简化版）。第二个 MarkdownEditor 实例，自己的保存门
 * （lib/splitPane）：与主编辑区（store 单保存通道）各自 flush、写盘路径不相交
 * （不同时显示同一篇文档，store.openSplit 守卫保证）。外部改动照走 saveNote 的 hash 冲突检测，
 * 横幅给「重新加载 / 覆盖磁盘」。右列没有自己的标题栏与标签条——所有标签统一住在顶部标题栏
 * （统一标签条 2026-12-04），未保存标记经 setPaneDirty 画在标题栏的右列活动标签上。
 */
export function SplitPane({ root, path, titleOf, metas, focusSeq, linkFormat, pastePolicy, deleteMode, dialogPreview, onCloseTab, onOpenNote, onOpenByTitle }: Props) {
  const [markdown, setMarkdown] = useState<string | null>(null) // null = 还在装载
  const [loadFailed, setLoadFailed] = useState(false)
  const [conflict, setConflict] = useState<{ current: string | null; hash: string } | null>(null)
  const [rebuildSeq, setRebuildSeq] = useState(0)
  const editorRef = useRef<MarkdownEditorHandle>(null)
  const saverRef = useRef<SplitSaver | null>(null)
  const timerRef = useRef(0)
  // 落点保最新（F1 回归）：saver 只建一次，save 一律以「此刻激活的 root/path」为准——
  // 闭包钉死首渲染 path 的话，右列换显示文档后会拿新文档的基线写旧路径（先假冲突，覆盖磁盘即覆盖旧文档）
  const targetRef = useRef({ root, path })
  targetRef.current = { root, path }

  // ---------- 保存门与装载 ----------
  if (saverRef.current === null) {
    saverRef.current = createSplitSaver({
      target: () => targetRef.current,
      save: (content, expectedHash, t) => backend.saveNote(t.root, t.path, content, expectedHash),
      onConflict: (current, diskHash) => setConflict({ current, hash: diskHash }),
    })
  }

  useEffect(() => {
    let alive = true
    setMarkdown(null)
    setLoadFailed(false)
    setConflict(null)
    setPaneDirty(false)
    backend
      .readNote(root, path)
      .then(r => {
        if (!alive) return
        saverRef.current!.setBaseline(r.hash)
        setMarkdown(r.content)
      })
      .catch(() => alive && setLoadFailed(true))
    return () => {
      alive = false
      window.clearTimeout(timerRef.current)
    }
  }, [root, path])

  const flushNow = async (): Promise<boolean> => {
    window.clearTimeout(timerRef.current)
    try {
      // 编辑器的 flush 自己判断「真的变了才上报」；上报会同步走 onChange → saver.edit
      await editorRef.current?.flush()
    } catch {
      // 编辑器尚未就绪：没有可落盘的新内容
    }
    const ok = await saverRef.current!.flush()
    if (ok) setPaneDirty(false)
    return ok
  }

  // 给 store.closeRightTab / closeSplit 的句柄：先落盘这一篇，失败（冲突）时 store 不收起
  useEffect(() => {
    setPaneEditor({ flush: flushNow, appendBlock: md => editorRef.current?.appendBlock(md) ?? false })
    return () => {
      setPaneEditor(null)
      setPaneDirty(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 焦点流转（双链点击 / 拖拽打开）：伴随新的焦点请求（splitFocusSeq 前进）的装载 → 把焦点交给
  // 这一列的编辑器；只换路径不换请求（改名跟随）→ 撤销请求，不抢焦点。同一请求不再撤销
  // （StrictMode 的双跑 effect 会把请求误取消）；请求已显示中的文档（无重建）时直接给现有编辑器对焦
  const seen = useRef<{ path: string; seq: number } | null>(null)
  const [autoFocus, setAutoFocus] = useState(false)
  useEffect(() => {
    const prev = seen.current
    seen.current = { path, seq: focusSeq }
    if (!prev || focusSeq !== prev.seq) setAutoFocus(true)
    else if (path !== prev.path) setAutoFocus(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, focusSeq])
  useEffect(() => {
    if (autoFocus) editorRef.current?.focusNow()
  }, [autoFocus])

  const onEdit = (md: string): void => {
    saverRef.current!.edit(md)
    setPaneDirty(true)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => void flushNow(), AUTOSAVE_IDLE_MS)
  }

  const reloadFromDisk = async (): Promise<void> => {
    if (!conflict) return
    await saverRef.current!.reloadWithDisk(conflict.hash)
    setMarkdown(conflict.current ?? '') // 磁盘上已不存在时按空文档重开，用户可自行关闭标签
    setRebuildSeq(n => n + 1)
    setConflict(null)
    setPaneDirty(false)
  }

  const overwriteDisk = async (): Promise<void> => {
    if (!conflict) return
    await flushNow() // 把此刻编辑器里的输入收进来
    if (await saverRef.current!.overwriteWithDisk(conflict.hash)) setConflict(null)
  }

  // 文件被改名 / 删除（同步后清单里没有它了）：关掉这个标签，避免对着不存在的东西继续编辑
  useEffect(() => {
    if (metas.length > 0 && !metas.some(m => m.path === path)) {
      toast(`「${titleOf(path)}」已不在知识库里，分屏标签已关闭`)
      onCloseTab(path)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metas, path])

  return (
    <aside aria-label={`分屏：${titleOf(path)}`} className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-paper">
      {conflict && (
        <div role="alert" className="flex flex-none items-center gap-2.5 border-b border-line bg-warning-soft px-4 py-2 text-small">
          <span className="min-w-0 flex-1 text-warning">
            {conflict.current === null ? '这篇笔记在磁盘上已不存在，分屏里的内容还没有保存。' : '这篇笔记在磁盘上被外部修改，分屏里的内容还没有保存。'}
          </span>
          <button type="button" onClick={() => void reloadFromDisk()} className="flex-none rounded-sm border border-line bg-panel px-2 py-0.5 font-medium text-ink hover:border-accent">
            重新加载
          </button>
          <button type="button" onClick={() => void overwriteDisk()} className="flex-none rounded-sm border border-line bg-panel px-2 py-0.5 font-medium text-ink hover:border-accent">
            覆盖磁盘
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loadFailed ? (
          <p className="px-4 py-6 text-small text-faint">无法读取这篇笔记，它可能已被移动或删除。</p>
        ) : markdown === null ? (
          <p className="px-4 py-6 text-small text-faint">正在打开…</p>
        ) : (
          <div className={cls('mx-auto max-w-measure px-7.5 pb-16 pt-6')}>
            <MarkdownEditor
              ref={editorRef}
              path={path}
              rebuildKey={`split-${rebuildSeq}`}
              markdown={markdown}
              autoFocus={autoFocus}
              notes={metas}
              root={root}
              linkFormat={linkFormat}
              pastePolicy={pastePolicy}
              deleteMode={deleteMode}
              dialogPreview={dialogPreview}
              onChange={onEdit}
              onOpenNote={onOpenNote}
              onOpenByTitle={onOpenByTitle}
            />
          </div>
        )}
      </div>
    </aside>
  )
}
