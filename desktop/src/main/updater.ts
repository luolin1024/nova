import { app } from 'electron'
import { autoUpdater, type ProgressInfo } from 'electron-updater'
import { feedUrlFor, latestTag, type UpdateSource } from './updateSource'

/**
 * 自动更新（条 17/18 的 Electron 对等，electron-updater 承接 Tauri updater 插件语义）：
 * - check_update 命令面：检查可用更新，返回 {rid, currentVersion, version} | null（null = 已是最新）。
 *   rid 表 = Tauri resources_table 的壳内等价物（本模块内存持有，download_and_install 按它取回）。
 * - 更新源（2026-12-11）：boot 与每次 check_update 前按 settings.json 的 update_source 重放 feed——
 *   github（默认）/ gitee 镜像都以 generic provider 指向最新 release 的 latest.yml 同 tag 目录
 *   （release 流程保证同名上传；tag 经 releases/latest API 现解析，见 updateSource.ts）。
 *   NOVA_UPDATE_ENDPOINT dev 覆盖（E2E 容错验证用）仍最优先：Tauri 契约是 latest.(json|yml) 全 URL，
 *   electron-updater 的 generic provider 要目录 URL——剥掉文件名段。
 * - 下载安装进度按 Tauri 插件事件形状映射（Started{contentLength}/Progress{chunkLength}/Finished），
 *   经 renderer 的 Channel 回调上抛（native 层负责 __nova:callback 投递）；下载完成
 *   quitAndInstall(false, true)：不静默、装完自启（NSIS 契约）。
 * - 发布契约变更（阶段 3 裁定）：Tauri 产 latest.json + minisig 签名 → electron-updater 产
 *   latest.yml（SHA256 内联、无独立签名校验）。退役态文档随 ⑥ 写明。
 */

let ridSeq = 0
const known = new Map<number, string>()
let flagsSet = false
/** 当前源（null = 上次解析失败，允许重放重试） */
let source: UpdateSource | null = null
let applying: Promise<void> = Promise.resolve()

function ensureFlags(): void {
  if (flagsSet) return
  flagsSet = true
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
}

/** 应用更新源：dev 端点最优先，否则解析最新 tag 组装 generic feed。解析失败不设 feed（feed 维持
 *  旧值/缺省，检查按「已是最新」静默）并置空 source 允许下次重放重试；返回在途 promise 供
 *  check_update await——切源后的首次检查必须用新 feed。 */
export function applyUpdateSource(next: UpdateSource): Promise<void> {
  if (next === source) return applying
  source = next
  applying = (async () => {
    const endpoint = process.env.NOVA_UPDATE_ENDPOINT?.trim() || null
    const url = endpoint ?? (await latestTag(next).then(tag => (tag ? feedUrlFor(next, tag) : null)))
    if (source !== next) return
    if (url === null) {
      source = null
      return
    }
    ensureFlags()
    autoUpdater.setFeedURL({ provider: 'generic', url: url.replace(/\/latest\.(json|yml)(\?.*)?$/, '/') })
  })()
  return applying
}

/** 三段数值比较（Tauri updater 同口径的宽松 semver：只比 major/minor/patch） */
function isNewer(current: string, candidate: string): boolean {
  const parts = (v: string) =>
    v
      .split(/[.+-]/)
      .slice(0, 3)
      .map((n) => parseInt(n, 10) || 0)
  const [c, u] = [parts(current), parts(candidate)]
  return u[0] !== c[0] ? u[0] > c[0] : u[1] !== c[1] ? u[1] > c[1] : u[2] > c[2]
}

/** check_update 命令面（Tauri check_update 对等）：无更新 / 无法判定 → null，失败向上抛（调用方静默容错） */
export async function checkForUpdate(): Promise<{ rid: number; currentVersion: string; version: string } | null> {
  ensureFlags()
  if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true
  const result = await autoUpdater.checkForUpdates()
  const version = result?.updateInfo?.version ?? ''
  const currentVersion = autoUpdater.currentVersion?.format() ?? app.getVersion()
  if (!version || !isNewer(currentVersion, version)) return null
  const rid = ++ridSeq
  known.set(rid, version)
  return { rid, currentVersion, version }
}

/** plugin:updater|download_and_install 命令面：按 rid 取回在途更新，下载（事件经 onEvent 按
 * Tauri 形状上抛）后 quitAndInstall(false, true)。rid 表外 = 明确报错（Tauri resources_table 同语义） */
export async function downloadAndInstall(rid: number, onEvent?: (e: { event: string; data?: unknown }) => void): Promise<void> {
  if (!known.has(rid)) throw new Error(`无效的更新 rid：${rid}（先 check_update 拿有效 rid）`)
  let started = false
  let last = 0
  const progress = (info: ProgressInfo): void => {
    if (!onEvent) return
    const total = info.total ?? 0
    const transferred = info.transferred ?? 0
    if (!started) {
      started = true
      onEvent({ event: 'Started', data: { contentLength: total } })
    } else {
      onEvent({ event: 'Progress', data: { chunkLength: Math.max(0, Math.round(transferred - last)) } })
    }
    last = transferred
  }
  autoUpdater.on('download-progress', progress)
  try {
    await autoUpdater.downloadUpdate()
    onEvent?.({ event: 'Finished', data: null })
  } finally {
    autoUpdater.removeListener('download-progress', progress)
  }
  autoUpdater.quitAndInstall(false, true)
}
