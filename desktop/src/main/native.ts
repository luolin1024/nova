import { BrowserWindow, dialog, net, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { logCrash } from './crash'
import type { EventHub } from './events'
import { applyUpdateSource, checkForUpdate, downloadAndInstall } from './updater'
import { readSourceFrom } from './updateSource'
import { hubFetchTarget } from './hubGuard'

/**
 * 壳内原生命令表：@tauri-apps/api 的 window/event/opener 插件 + 阶段 3 收编的原生对话框 /
 * 更新器 / crash 落盘 / 示例库资源命令在 Electron 侧原生实现，其余命令一律转发 nova-core sidecar。
 * 单窗壳：label 固定 'main'（与 preload metadata 一致）。
 *
 * 对话框类命令的 B4 契约（同 Tauri vault::pick_folder）：选中的文件夹登记一次性 open 凭据
 * （sidecar __grant_open，与原生对话框同级信任，open_vault 用后即焚）——WebView 不能凭空拿到它。
 */

/** Tauri 命令面里的壳原生命令（其余 invoke 一律走 sidecar） */
const SHELL_COMMANDS: string[] = ['pick_folder', 'check_update', 'log_crash', 'load_sample_library', 'skills_pick_folder', 'plugin_pick_folder', 'plugin_pick_zip', 'hub_fetch', 'automation_webhook_info']


export function isNativeCommand(cmd: string): boolean {
  return cmd.startsWith('plugin:') || SHELL_COMMANDS.includes(cmd)
}
/** handleNative 的壳依赖（sidecar 回源 + 资源根定位） */
export interface NativeDeps {
  sidecar: { invoke(cmd: string, params: unknown): Promise<unknown> }
  /** 随包资源根（official-plugins/ skills/ sample-library/ 的父目录） */
  resourcesRoot: string
  /** $NOVA_HOME（crash 日志 / 示例库落位基准） */
  novaHome: string
  /** T-58 Webhook loopback 端口（automationWebhook.ts；未就绪为 0） */
  webhookPort: () => number
  /** 关窗守卫状态面（index.ts 持有）：approve = 放行下一次 close；cancel = 复位待命 */
  closeGuard: { approve(): void; cancel(): void }
}

const CHANNEL_PREFIX = '__CHANNEL__:'

/** renderer Channel 序列化标记 → 回调 id（preload transformCallback 的 main 侧对偶） */
function channelOf(v: unknown): number | undefined {
  if (typeof v === 'string' && v.startsWith(CHANNEL_PREFIX)) {
    const n = Number(v.slice(CHANNEL_PREFIX.length))
    if (Number.isInteger(n) && n >= 0) return n
  }
  return undefined
}

export async function handleNative(cmd: string, args: Record<string, unknown>, win: BrowserWindow, hub: EventHub, deps: NativeDeps): Promise<unknown> {
  switch (cmd) {
    case 'pick_folder':
      return pickFolder(typeof args.title === 'string' ? args.title : undefined, deps, win)
    case 'skills_pick_folder':
      return pickFolder('选择技能文件夹（内含 SKILL.md 与 manifest.json）', deps, win)
    case 'plugin_pick_folder':
      return pickFolder('选择插件文件夹（内含 manifest.json）', deps, win)
    case 'plugin_pick_zip': {
      const r = await dialog.showOpenDialog({ title: '选择插件 zip 包', properties: ['openFile'], filters: [{ name: '插件包', extensions: ['zip'] }] })
      return r.canceled || !r.filePaths.length ? null : r.filePaths[0]
    }
    case 'check_update':
      // 每次检查前重放更新源（boot 已应用一次；设置落盘变更在此生效，切源后首次检查即用新 feed）
      await applyUpdateSource(readSourceFrom(deps.novaHome))
      return checkForUpdate()
    case 'log_crash':
      // crash.rs log_crash 对等（crash.ts 同一 fail-closed 校验；无 root，不入 B4）
      logCrash(String(args.kind ?? ''), String(args.code ?? ''), String(args.message ?? ''), String(args.stack ?? ''))
      return null
    case 'load_sample_library':
      return loadSampleLibrary(deps)
    case 'hub_fetch': {
      // T-27 Information Hub：受控网络取数（main 进程 net.fetch 无 CORS；https+内网拒见 hubGuard.ts）
      const u = hubFetchTarget(typeof args.url === 'string' ? args.url : '')
      const res = await net.fetch(u.toString(), { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Nova/0.1 InformationHub' } })
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length > 10 * 1024 * 1024) throw new Error('hub_fetch：响应超过 10MB 上限')
      return { status: res.status, body: buf.toString('utf8') }
    }
    case 'automation_webhook_info': {
      // T-58 Webhook 调用面：端口由壳进程的 loopback 服务器持有（token 在工作流定义里，随定义下发）
      const port = deps.webhookPort()
      return { port, url: port > 0 ? `http://127.0.0.1:${port}/automation/webhook` : '' }
    }
    default: {
      const [, plugin, action] = cmd.split(/[:|]/) // 'plugin:event|listen' → event / listen
      switch (plugin) {
        case 'window':
          switch (action) {
            case 'minimize':
              return win.minimize()
            case 'toggle_maximize':
              return win.isMaximized() ? win.unmaximize() : win.maximize()
            case 'close':
              return win.close()
            case 'is_maximized':
              return win.isMaximized()
            case 'approve_close':
              return deps.closeGuard.approve()
            case 'cancel_close':
              return deps.closeGuard.cancel()
            default:
              throw new Error(`Electron 壳未实现窗口命令 plugin:window|${action}（联调缺口清单已登记，前端用到再补）`)
          }
        case 'event':
          switch (action) {
            case 'listen':
              return hub.listen(String(args.event), eventTargetOf(args.target), Number(args.handler), win.webContents)
            case 'unlisten':
              return hub.unlisten(String(args.event), Number(args.eventId))
            case 'emit':
            case 'emit_to':
              // 单窗壳：emit/emit_to 退化为全窗广播（前端当前无调用点，保底不炸）
              return hub.broadcast(String(args.event), args.payload)
            default:
              throw new Error(`Electron 壳未实现事件命令 plugin:event|${action}`)
          }
        case 'opener':
          switch (action) {
            case 'reveal_item_in_dir': {
              const paths = typeof args.paths === 'string' ? [args.paths] : toArray(args.paths)
              if (!paths.length) throw new Error('opener reveal 需要 paths 数组')
              shell.showItemInFolder(paths[0])
              return
            }
            case 'open_url': {
              const url = String(args.url ?? '')
              if (!/^https?:\/\//.test(url)) throw new Error(`opener 只允许 http/https 链接：${url}`)
              await shell.openExternal(url)
              return
            }
            default:
              throw new Error(`Electron 壳未实现 opener 命令 plugin:opener|${action}`)
          }
        case 'updater':
          switch (action) {
            case 'download_and_install': {
              // 进度事件按 Tauri 插件形状（Started/Progress/Finished）经 Channel 上抛
              const cbid = channelOf(args.onEvent)
              const onEvent = (e: { event: string; data?: unknown }): void => {
                if (cbid !== undefined && !win.isDestroyed()) win.webContents.send('__nova:callback', cbid, e)
              }
              return downloadAndInstall(Number(args.rid), onEvent)
            }
            default:
              throw new Error(`Electron 壳未实现 updater 命令 plugin:updater|${action}`)
          }
        default:
          throw new Error(`Electron 壳未实现命令 ${cmd}`)
      }
    }
  }
}

/** 文件夹选择（Tauri vault::pick_folder 对等）：选中即登记一次性 open 凭据 */
async function pickFolder(title: string | undefined, deps: NativeDeps, win: BrowserWindow): Promise<string | null> {
  const r = await dialog.showOpenDialog(win, { title: title || undefined, properties: ['openDirectory'] })
  const picked = r.canceled || !r.filePaths.length ? null : r.filePaths[0]
  if (picked) await deps.sidecar.invoke('__grant_open', { root: picked })
  return picked
}

/** 示例库载入（Tauri vault::load_sample 对等）：整目录复制到 $NOVA_HOME/sample-library，
 * 永不带运行态 .nova，自造路径登记一次性 open 凭据，返回目标路径 */
async function loadSampleLibrary(deps: NativeDeps): Promise<string> {
  const src = path.join(deps.resourcesRoot, 'sample-library')
  if (!fs.existsSync(src)) throw new Error('示例库资源不存在（未随包分发，或开发构建缺 resources/sample-library）')
  const dst = path.join(deps.novaHome, 'sample-library')
  fs.rmSync(dst, { recursive: true, force: true })
  fs.cpSync(src, dst, { recursive: true })
  // 载入副本永不带 .nova（索引/扫描快照随拷会骗过增量扫描——「每次都是干净的 38 篇」契约）
  fs.rmSync(path.join(dst, '.nova'), { recursive: true, force: true })
  await deps.sidecar.invoke('__grant_open', { root: dst })
  return dst
}

/** listen 的 target 形参按字段收窄（renderer 传 {kind,label}，缺失字段按未指定处理） */
function eventTargetOf(v: unknown): { kind?: string; label?: string } | undefined {
  if (!v || typeof v !== 'object') return undefined
  const kind = 'kind' in v && typeof v.kind === 'string' ? v.kind : undefined
  const label = 'label' in v && typeof v.label === 'string' ? v.label : undefined
  return { kind, label }
}

function toArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}
