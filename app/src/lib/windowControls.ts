/**
 * 关窗守卫（打磨 4 B：Chrome 式标题栏的关闭键）。与切库同一套防丢稿路径：
 * 主编辑区 flush → 分屏逐窗格落盘收起，任何一步失败（冲突 / 保存出错）就不关窗，
 * 横幅与轻提示由 flush / closeSplit 自己给出。抽成纯依赖注入便于 mock 单测。
 */
export interface CloseDeps {
  /** 主编辑区落盘（store.flush）：false = 有未保存更改没保住 */
  flush(): Promise<boolean>
  /** 分屏收起（store.closeSplit）：false = 有窗格没保住 */
  closeSplit(): Promise<boolean>
  /** 真正执行关窗（getCurrentWindow().close()） */
  close(): Promise<void>
}

export async function requestWindowClose(deps: CloseDeps): Promise<boolean> {
  if (!(await deps.flush())) return false
  if (!(await deps.closeSplit())) return false
  await deps.close()
  return true
}
