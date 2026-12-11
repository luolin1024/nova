/**
 * 云同步的状态角标（B12 / `23` §9「同步中 / 已同步 / 同步失败」）：独立微型 store。
 * 不并入 lib/store——store.ts 已 import cloudIo，反向依赖会成环；这里谁都能订，谁都能写。
 * `idle` = 云同步未启用或本轮无事可做，状态栏不占位。
 */

export type CloudPhase = 'idle' | 'syncing' | 'ok' | 'error'

export interface CloudStatus {
  phase: CloudPhase
  /** 最近一次成功同步的完成时刻（秒）；null = 从未同步成功过 */
  at: number | null
  /** 最近一次同步留下的未处理冲突数（>0 时角标加警点，点击进设置冲突区） */
  conflicts: number
}

let status: CloudStatus = { phase: 'idle', at: null, conflicts: 0 }
const listeners = new Set<() => void>()

function set(next: CloudStatus): void {
  status = next
  for (const l of listeners) l()
}

export function subscribeCloudStatus(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function getCloudStatus(): CloudStatus {
  return status
}

/** useSyncExternalStore 直用的钩子（React 侧） */
export function cloudStatusStore(): { subscribe: (cb: () => void) => () => void; get: () => CloudStatus } {
  return { subscribe: subscribeCloudStatus, get: getCloudStatus }
}

/** 同步开始（手动或保存后自动） */
export function cloudSyncStarted(): void {
  if (status.phase === 'syncing') return
  set({ ...status, phase: 'syncing' })
}

/** 本轮无事可做（未启用 / 未登录 / 断网静默放弃）：回到不占位的 idle */
export function cloudSyncIdle(): void {
  set({ ...status, phase: 'idle' })
}

/** 同步成功：记完成时刻与未处理冲突数 */
export function cloudSyncDone(at: number, conflicts: number): void {
  set({ phase: 'ok', at, conflicts })
}

/** 同步失败（配置 / 服务端异常等非静默错误） */
export function cloudSyncFailed(): void {
  set({ ...status, phase: 'error' })
}
