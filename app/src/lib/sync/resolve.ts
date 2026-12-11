/**
 * 同步冲突三选（B1 / `23` §9 同步级冲突：打开对比 → 保留本地 / 保留远端 / 保留双份）。
 * 纯计划函数 + 可注入 IO（node 单测直跑）；UI 在 CloudSyncSection，对比视图复用 DiffView。
 * 落盘全部走既有协议：覆盖走 saveNote（expectedHash 冲突检测），删除走 trashPath（进 .trash 不裸删），
 * 重命名走 renamePath——三条路都不开新写通道。
 */

export type ConflictChoice = 'local' | 'remote' | 'both'

export interface ResolveIo {
  readNote(path: string): Promise<{ content: string; hash: string } | null>
  saveNote(path: string, content: string, expectedHash: string | null): Promise<{ conflict: boolean }>
  trashPath(path: string): Promise<void>
  renamePath(path: string, newPath: string): Promise<void>
}

export type ResolvePlan =
  /** 保留本地：只删冲突副本（远端版本随下次同步自然被本地版盖过） */
  | { op: 'trashCopy' }
  /** 保留远端：冲突副本内容覆盖原路径（带读取时哈希，期间又被改过则拒绝），再删副本 */
  | { op: 'overwriteThenTrash'; content: string; expectedHash: string }
  /** 保留双份：冲突副本改成可共存的名字，与本地版并存 */
  | { op: 'renameCopy'; newPath: string }

/** 双份共存的副本名：`<名>（冲突副本）.md`，重名追加「 2」「 3」（与后端 unique_path 同规则） */
export function coexistName(path: string, taken: (name: string) => boolean): string {
  const dot = path.lastIndexOf('.')
  const stem = dot > 0 ? path.slice(0, dot) : path
  const ext = dot > 0 ? path.slice(dot) : ''
  let name = `${stem}（冲突副本）${ext}`
  for (let n = 2; taken(name); n++) name = `${stem}（冲突副本 ${n}）${ext}`
  return name
}

/**
 * 选择 → 落盘计划。`path` = 原路径（「双份」的名字从它派生）；
 * 原文读不到（localHash 缺失）时「保留远端」无法安全覆盖 → null（调用方报错重试）；
 * 副本读不到（copy 缺失）→ null。`taken` 判断目标名是否已被库内其他路径占用。
 */
export function planResolve(
  choice: ConflictChoice,
  path: string,
  localHash: string | null,
  copy: { content: string } | null,
  taken: (name: string) => boolean,
): ResolvePlan | null {
  if (!copy) return null
  if (choice === 'local') return { op: 'trashCopy' }
  if (choice === 'remote') return localHash ? { op: 'overwriteThenTrash', content: copy.content, expectedHash: localHash } : null
  return { op: 'renameCopy', newPath: coexistName(path, taken) }
}

/** 执行计划；覆盖被拒（期间又被外部改过）时抛错，调用方展示、账本不动 */
export async function applyResolve(io: ResolveIo, path: string, conflictPath: string, plan: ResolvePlan): Promise<void> {
  if (plan.op === 'trashCopy') {
    await io.trashPath(conflictPath)
    return
  }
  if (plan.op === 'overwriteThenTrash') {
    const r = await io.saveNote(path, plan.content, plan.expectedHash)
    if (r.conflict) throw new Error('文件在取舍期间又被修改，未写入；请重新对比后再选')
    await io.trashPath(conflictPath)
    return
  }
  await io.renamePath(conflictPath, plan.newPath)
}
