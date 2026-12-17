import { app } from 'electron'
import { autoUpdater, type ProgressInfo } from 'electron-updater'
import { feedUrlFor, latestTag, readSourceFrom, readUpdateFlags, type UpdateSource } from './updateSource'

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

/** check_update 的发现结果（rid 供 download_and_install 取回；currentVersion 供 UI 对照） */
export interface UpdateFound {
  rid: number
  currentVersion: string
  version: string
}

/** check_update 命令面（Tauri check_update 对等）：无更新 / 无法判定 → null，失败向上抛（调用方静默容错） */
export async function checkForUpdate(): Promise<UpdateFound | null> {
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
    // electron-updater 对并发 downloadUpdate 内建去重（同 promise）：手动与自动下载不双拉
    await autoUpdater.downloadUpdate()
    onEvent?.({ event: 'Finished', data: null })
  } finally {
    autoUpdater.removeListener('download-progress', progress)
  }
  autoUpdater.quitAndInstall(false, true)
}

// ---------- T-169 每日 08:00 自动检查 + 自动下载 + 退出静默安装 ----------

/** 自动更新事件（hub 广播 nova:update-auto，renderer 设置页更新行/启动提示消费） */
export interface AutoUpdateEvent {
  phase: 'found' | 'downloading' | 'progress' | 'downloaded' | 'failed'
  /** found/downloaded/failed 时的版本 */
  version?: string
  /** found 时随发的检查 rid（renderer updateReady 与手动流程共用资源表） */
  rid?: number
  /** progress 的 0-100 百分比 */
  percent?: number
}

let autoNovaHome = ''
let autoTimer: NodeJS.Timeout | null = null
/** 已检查到的新版（供 renderer 挂载时拉取补错过的事件） */
let foundUpdate: { rid: number; version: string } | null = null
/** 已下载完成等待退出安装的版本；null = 无待装 */
let pendingInstall: string | null = null
/** 自动下载在途版本（定时器重查到同版时不重入：避免重复 toast 与重复挂进度监听） */
let downloadingVersion: string | null = null
let onAutoEvent: ((e: AutoUpdateEvent) => void) | null = null

/** 启动每日自动检查：开机即查一次（= 错过 8 点的补跑），常驻时每天 08:00 定时触发。
 * 应用未运行时段无法检查（本地产品边界，不引入系统级计划任务）；检查/下载各开关每次触发现读
 * settings.json，改动即时生效不重启 */
export function startAutoUpdate(novaHome: string, notify: (e: AutoUpdateEvent) => void): void {
  autoNovaHome = novaHome
  onAutoEvent = notify
  if (autoTimer) return
  void runAutoCheck()
  const schedule = (): void => {
    const now = new Date()
    const next = new Date(now)
    const { h, m, s } = autoUpdateWhen()
    next.setHours(h, m, s, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    autoTimer = setTimeout(() => {
      void runAutoCheck()
      schedule()
    }, next.getTime() - now.getTime())
    autoTimer.unref?.()
  }
  schedule()
}

/** 每日触发时刻（默认 08:00:00；NOVA_UPDATE_DAILY_HOUR="H" / "H:MM" / "H:MM:SS" 覆盖，E2E 注入近点触发用） */
function autoUpdateWhen(): { h: number; m: number; s: number } {
  const m = /^(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?$/.exec(process.env.NOVA_UPDATE_DAILY_HOUR?.trim() ?? '')
  if (m) {
    const h = Number(m[1])
    const mm = Number(m[2] ?? 0)
    const ss = Number(m[3] ?? 0)
    if (h <= 23 && mm <= 59 && ss <= 59) return { h, m: mm, s: ss }
  }
  return { h: 8, m: 0, s: 0 }
}

/** 单次自动检查：开关关 = 完全不检查；已是最新/检查失败（无产物 404、网络不通）静默零打扰，
 * 失败下个周期重试；发现新版广播 found（自动安装开 = 立即后台下载） */
async function runAutoCheck(): Promise<void> {
  const flags = readUpdateFlags(autoNovaHome)
  if (!flags.check) return
  await applyUpdateSource(readSourceFrom(autoNovaHome)) // 与 check_update 同口径：检查前重放更新源
  let found: UpdateFound | null
  try {
    found = await checkForUpdate()
  } catch {
    return
  }
  if (!found) return
  if (foundUpdate?.version === found.version && pendingInstall === null && flags.install) {
    void downloadUpdateAuto(found.version) // 同版已发现但未下成（下载失败过）：重试
  } else if (foundUpdate?.version !== found.version) {
    foundUpdate = { rid: found.rid, version: found.version }
    onAutoEvent?.({ phase: 'found', version: found.version, rid: found.rid })
    if (flags.install) void downloadUpdateAuto(found.version)
  }
}

/** 后台下载（失败广播 failed，下个周期重试；完成后广播 downloaded 并挂起待装） */
async function downloadUpdateAuto(version: string): Promise<void> {
  if (downloadingVersion === version) return
  downloadingVersion = version
  onAutoEvent?.({ phase: 'downloading', version })
  const progress = (info: ProgressInfo): void => {
    const total = info.total ?? 0
    if (total > 0) onAutoEvent?.({ phase: 'progress', version, percent: Math.min(100, Math.round(((info.transferred ?? 0) / total) * 100)) })
  }
  autoUpdater.on('download-progress', progress)
  try {
    await autoUpdater.downloadUpdate()
    pendingInstall = version
    onAutoEvent?.({ phase: 'downloaded', version })
  } catch {
    onAutoEvent?.({ phase: 'failed', version })
  } finally {
    autoUpdater.removeListener('download-progress', progress)
    downloadingVersion = null
  }
}

/** 渲染进程挂载查询（update_auto_state）：返回当前自动检查状态，补挂载前错过的广播事件 */
export function updateAutoState(): { found: { rid: number; version: string } | null; downloaded: string | null } {
  return { found: foundUpdate ? { ...foundUpdate } : null, downloaded: pendingInstall }
}

/** before-quit 钩子：有待装更新且自动安装开 → NSIS 静默安装并装完拉起新版。
 * electron-updater 内建 quitAndInstallCalled 防重入；开关现读 settings.json，关 = 不装只退出 */
export function installOnQuit(): void {
  if (!pendingInstall) return
  if (!readUpdateFlags(autoNovaHome).install) return
  autoUpdater.quitAndInstall(true, true)
}
