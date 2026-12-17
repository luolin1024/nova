/**
 * WebDAV 自动同步（T-121 ①）：触发面对齐官方云（cloudIo.ts 的落盘 10s 防抖 + 面板/命令手动立即同步，
 * 不做轮询）。开关存 plugin_storage（`webdav`:`auto_sync`，缺省开）；webdav 未配置/未配密码时静默跳过
 * （webdavSync 前置检查抛错即未配置，自动路径不弹错不打断，只留一行可见日志——S14 口径）。
 */

import { backend, isDesktop } from '../backend'
import { webdavSync } from './prodIo.ts'

const PLUGIN_ID = 'webdav'
/** 编辑保存后延迟触发自动同步的防抖窗口（与官方云一致） */
const DEBOUNCE_MS = 10_000

/** 自动同步开关（plugin_storage 持久化；键缺失/读失败 = 默认开） */
export async function webdavAutoEnabled(): Promise<boolean> {
  try {
    return (await backend.pluginStorageGet(PLUGIN_ID, 'auto_sync')) !== false
  } catch {
    return true
  }
}

let timer = 0
let running = false

/** 编辑保存后调用（由 cloudIo 的落盘触发表带动）：防抖后自动同步一次 */
export function scheduleWebdavAutoSync(root: string): void {
  if (!isDesktop) return
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    timer = 0
    void runWebdavAutoSync(root)
  }, DEBOUNCE_MS)
}

async function runWebdavAutoSync(root: string): Promise<void> {
  if (running) return
  if (!(await webdavAutoEnabled())) return
  running = true
  try {
    await webdavSync({ pluginId: PLUGIN_ID, root })
  } catch (e) {
    console.warn('[nova] WebDAV 自动同步未执行（不影响本地编辑）', e instanceof Error ? e.message : e)
  } finally {
    running = false
  }
}
