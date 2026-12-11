/**
 * 左右两列标签栏（`24` §7.2 SplitPane 简化版，负责人裁定否决四宫格）的纯逻辑层：
 * - 口径：两列不同时显示同一篇文档（规格 SplitPane「不同时打开同一文档」）；
 *   右列 = 活动文档之外的另一些文档，因此主编辑区（store 单保存通道）与右列
 *   （本模块自己的保存门）各自 flush，写盘路径不相交，不存在双实例写竞争。
 * - 保存门 createSplitSaver：把「编辑器 flush → saveNote(hash 冲突检测)」串成单队列，
 *   保存期间的新输入排队在下一次，绝不拿旧 hash 误判冲突，也不丢内容。
 */

/** 打开右列前的守卫：返回拒绝原因，null = 允许 */
export function splitGuard(activePath: string | null, splitPath: string | null, path: string): string | null {
  if (path === activePath) return '这一篇已在主编辑区打开'
  if (path === splitPath) return '已在分屏中打开'
  return null
}

/**
 * 右列关掉一个标签后的下一个活动文档（两列语义）：优先被关标签的后一位，
 * 没有后一位退前一位；右列就此空了返回 null（右列收起，回到单列）。
 */
export function nextActiveAfterRemove(paths: readonly string[], removed: string): string | null {
  const i = paths.indexOf(removed)
  if (i < 0) return null
  return paths[i + 1] ?? paths[i - 1] ?? null
}

/**
 * 同列内拖拽换位（统一标签条 2026-12-04）：把 item 挪到 target 前/后。
 * item 或 target 不在列里、或两者重合 → 返回 null（调用方照原样保留，不触发渲染）；
 * 换位只改顺序，不换两列各自的显示文档。
 */
export function reordered<T>(list: readonly T[], item: T, target: T, after: boolean): T[] | null {
  const from = list.indexOf(item)
  if (from < 0 || list.indexOf(target) < 0 || item === target) return null
  const next = [...list]
  next.splice(from, 1)
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, item)
  return next
}

export interface SplitSaveResult {
  /** true = 文件在读取之后被外部改过，本次未写盘 */
  conflict: boolean
  /** 冲突时磁盘现状 */
  current: string | null
  /** 保存成功后的新基线 hash；冲突时为磁盘 hash（覆盖磁盘时作基线） */
  hash: string
}

/** 保存门的落点（root + 当前列显示的 path）：每次落盘现取，不钉死创建时的值（F1） */
export interface SplitTarget {
  root: string
  path: string
}

export interface SplitSaver {
  /** 装载完成时设置落盘基线 */
  setBaseline(hash: string): void
  /** 编辑器上报新正文 */
  edit(markdown: string): void
  /** 立即落盘（切库 / 关闭右列 / Esc 前调用）。false = 有更改没能落盘（冲突），内容仍保留 */
  flush(): Promise<boolean>
  /** 冲突后选「覆盖磁盘」：以磁盘 hash 为基线把当前内容强写一次 */
  overwriteWithDisk(diskHash: string): Promise<boolean>
  /**
   * 冲突后选「重新加载」：等在途保存结束（队尾执行），改基线为磁盘 hash。
   * resolve 后调用方再重建编辑器装磁盘内容——此后属于新的保存周期。
   */
  reloadWithDisk(diskHash: string): Promise<void>
}

export function createSplitSaver(io: {
  /** 落点访问器：每次 save 现取「此刻激活的 root/path」（组件传 () => targetRef.current，换显示文档即跟新） */
  target(): SplitTarget
  save(content: string, expectedHash: string, target: SplitTarget): Promise<SplitSaveResult>
  /** 保存撞上外部修改：带上磁盘现状与磁盘 hash（覆盖时作基线） */
  onConflict(current: string | null, diskHash: string): void
}): SplitSaver {
  let hash = ''
  let content = ''
  let dirty = false
  let queue: Promise<boolean> = Promise.resolve(true)

  const enqueue = (): Promise<boolean> => {
    const run = queue.then(async () => {
      if (!dirty) return true
      dirty = false
      const c = content
      const r = await io.save(c, hash, io.target())
      if (r.conflict) {
        dirty = true // 编辑器里的输入不算丢：保留，等用户选重新加载 / 覆盖
        io.onConflict(r.current, r.hash)
        return false
      }
      hash = r.hash
      return true
    })
    queue = run.catch(() => false)
    return run
  }

  return {
    setBaseline(h) {
      hash = h
    },
    edit(md) {
      content = md
      dirty = true
    },
    flush: enqueue,
    overwriteWithDisk(diskHash) {
      const run = queue.then(async () => {
        dirty = false
        const r = await io.save(content, diskHash, io.target())
        if (r.conflict) {
          io.onConflict(r.current, r.hash)
          return false
        }
        hash = r.hash
        return true
      })
      queue = run.catch(() => false)
      return run
    },
    reloadWithDisk(diskHash) {
      // 在队尾执行：等在途保存结束再改基线，避免旧保存随后把旧基线写回来
      const done = queue.then(() => {
        dirty = false
        hash = diskHash
      })
      queue = done.then(() => true)
      return done
    },
  }
}
