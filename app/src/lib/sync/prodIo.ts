/**
 * WebDAV 同步的生产入口：配置/密码前置检查 + backend 适配（SyncIo）→ 引擎主循环。
 * 与 engine.ts 分开是为了引擎保持纯模块（node 单测可直接加载，不需要打包器）。
 */

import { backend } from '../backend'
import { runSync, type SyncIo, type SyncSummary } from './engine.ts'
import type { Journal } from './planner.ts'

export interface SyncOptions {
  pluginId: string
  root: string
  onProgress?(p: { done: number; total: number; message?: string }): void
}

/** 一次整库双向同步。抛错 = 前置条件不满足或整体失败；单项失败记入 summary.errors 不中断 */
export async function webdavSync({ pluginId, root, onProgress }: SyncOptions): Promise<SyncSummary> {
  const base_url = String((await backend.pluginStorageGet(pluginId, 'base_url')) ?? '')
  const username = String((await backend.pluginStorageGet(pluginId, 'username')) ?? '')
  if (!base_url.trim() || !username.trim()) throw new Error('尚未配置服务器地址与账号，请先在面板里保存配置')
  const config = { base_url: base_url.trim(), username: username.trim() }
  const pw = await backend.webdavExec(config, { op: 'password_status' })
  if (pw.kind !== 'password_status' || !pw.set) throw new Error('尚未配置应用密码，请先在面板里保存')
  const i: SyncIo = {
    listNotes: () => backend.listNotesAll(root),
    readNote: p => backend.readNote(root, p).catch(() => null),
    saveNote: (p, c, h) => backend.saveNote(root, p, c, h ?? ''),
    trashPath: p => backend.trashPath(root, p),
    davExec: op => backend.webdavExec(config, op),
    dataGet: () => backend.pluginDataGet(pluginId),
    dataSet: (j: Journal) => backend.pluginDataSet(pluginId, j),
  }
  return runSync(i, { onProgress })
}
