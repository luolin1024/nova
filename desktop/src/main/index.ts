import { app, BrowserWindow, ipcMain, Menu, net, Notification, protocol } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventHub } from './events'
import { handleNative, isNativeCommand } from './native'
import { WebTabs } from './browser'
import { Sidecar } from './sidecar'
import { initCrashReporter, recordExit } from './crash'
import { startLoopback } from './loopback'
import { startAutomationWebhook } from './automationWebhook'
import { applyUpdateSource } from './updater'
import { readSourceFrom } from './updateSource'
import { resolveDistFile } from './appDist'

// 窗口规格与 app/src-tauri/tauri.conf.json 一致（1280×800 / min 960×600 / decorations:false 自绘 chrome）
const WINDOW = { width: 1280, height: 800, minWidth: 960, minHeight: 600 }

// 数据层零迁移（REBUILD-PLAN §0）：NOVA_HOME 沿 %APPDATA%\com.jasperluo.app，keyring service 不变
const novaHome = process.env.NOVA_HOME ?? path.join(app.getPath('appData'), 'com.jasperluo.app')

// dev：scripts/dev.mjs 注入 app/ vite dev server；prod：nova:// 协议以 app/dist 为根
// （app dist 用绝对 / 路径引资源，loadFile 会断；与 Tauri 自有协议同模型，app/ 零改动）
const devUrl = process.env.ELECTRON_RENDERER_URL
const appDist = path.normalize(path.join(__dirname, '../../../app/dist'))

let win: BrowserWindow | null = null
const hub = new EventHub()
const webTabs = new WebTabs(hub)
// 原生关窗守卫状态（createWindow 挂接；随窗重置）
let closeApproved = false
let closeRequested = false
// 退出流程中的 close 不拦（quit 链无法等 renderer 落盘回环；未落盘量以自动保存间隔为上界）
let quitting = false

// 协议须在 app ready 前注册特权（standard = 支持绝对根路径解析）
protocol.registerSchemesAsPrivileged([
  { scheme: 'nova', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

// 崩溃捕获全链（阶段 3 段二）：crashReporter 与 crash 日志目录在 ready 前就位（crash.ts 契约）
initCrashReporter(novaHome)

/** 随包资源根：打包 = extraResources 的 resources/（official-plugins/skills/sample-library）；
 * dev = 仓库 app/src-tauri/resources（打包链 ④ 的 extraResources 布局以它为源） */
function resourcesRoot(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'resources')
  return path.normalize(path.join(__dirname, '../../../app/src-tauri/resources'))
}

const sidecar = new Sidecar({
  // 打包默认 = resourcesPath/nova-core.exe（extraResources 根；NOVA_CORE_CMD 可覆盖）
  cmd: process.env.NOVA_CORE_CMD ?? (app.isPackaged ? path.join(process.resourcesPath, 'nova-core.exe') : undefined),
  args: process.env.NOVA_CORE_ARGS?.split(' ').filter(Boolean) ?? [],
  env: { ...process.env, NOVA_HOME: novaHome },
  timeoutMs: Number(process.env.NOVA_CORE_TIMEOUT_MS ?? 120_000),
  // T-58：workflow 运行收尾 → 系统通知（completed / failed 才打扰；用户取消与清扫不打扰）
  onEvent: (event, payload) => {
    hub.broadcast(event, payload)
    notifyAutomationRun(event, payload)
  },
  onStatus: (status, detail) => {
    console.log(`[nova-core] ${status}${detail ? ` ${detail}` : ''}`)
    hub.broadcast('nova-core-status', { status, detail: detail ?? null })
  },
  channelTarget: () => (win && !win.isDestroyed() ? win.webContents : undefined),
})

// nova-asset / nova-plugin → 127.0.0.1:<port> MAP（loopback.ts：字节经 sidecar Rust 安全面回源）
const loopback = startLoopback(sidecar, novaHome)

// T-58 Webhook 外部事件源：127.0.0.1 随机端口 loopback（automationWebhook.ts，token 比对在 Rust）
const automationWebhook = startAutomationWebhook(sidecar, novaHome)

function createWindow(): void {
  win = new BrowserWindow({
    ...WINDOW,
    title: 'Nova',
    // 窗口控件两平台各归原始逻辑：macOS = titleBarStyle hidden 保留系统红绿灯（electron#5697：
    // mac 上 titleBarStyle 压过 frame:false 使灯组可见，正中需求）；Windows = frame:false 全
    // 无边框（titleBarStyle 不生效），沿用前端自绘三键（PRD §11.7）。
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#ffffff', // tokens.css 默认浅色画布（首帧前 applyThemeMirror 会按上次主题上色）
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  // 原生关窗守卫（macOS 红绿灯/Cmd+W/app.quit 的防丢稿对偶）：close 一律先拦，广播
  // nova://close-requested；renderer 走 requestWindowClose 同链（flush → closeSplit）后
  // approve_close 放行，失败 cancel_close 复位待命（窗留在原地）。
  closeApproved = false
  closeRequested = false
  win.on('close', (e) => {
    if (closeApproved || quitting) return
    e.preventDefault()
    if (closeRequested) return // renderer 落盘链回环的 close：等 approve_close，不再重复请求
    closeRequested = true
    hub.broadcast('nova://close-requested', null)
  })
  win.once('ready-to-show', () => void win?.show())
  // WindowChrome 的 onResized（tauri://resize，payload = inner size 物理像素）；浏览器视图随视口重排
  win.on('resize', () => {
    if (!win || win.isDestroyed()) return
    const [width, height] = win.getContentSize()
    hub.broadcast('tauri://resize', { width, height })
    webTabs.relayout()
  })
  // 分区处置只配一次（权限默认拒 / 下载系统目录）；网页视图随窗口重排
  // 主窗零外导航（安全基线，与 Tauri 壳语义对齐）：SPA 是 hash 路由，renderer 发起的
  // 顶层导航（外链 anchor 默认行为等）一律拦下——网页只进 WebContentsView，不进主窗
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webTabs.attach(win)
  win.on('closed', () => {
    if (win) hub.dropWebContents(win.webContents)
    win = null
  })
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadURL('nova://app/index.html')
}

// Tauri 兼容 invoke 入口：preload JSON 序列化进来，这里按 browser / 原生命令表 / sidecar 分流。
// 返回 {ok,value}|{ok,error} 信封，error 原值回填（Tauri 语义：invoke reject 收到的是
// 序列化错误值本身，通常是字符串），由 preload 在隔离世界转 reject 保真传递。
ipcMain.handle('nova:invoke', async (_event, cmd: string, paramsJson: string) => {
  let params: unknown
  try {
    params = paramsJson ? JSON.parse(paramsJson) : {}
  } catch (e) {
    return { ok: false, error: `invoke 参数不是合法 JSON：${e instanceof Error ? e.message : String(e)}` }
  }
  const args = asRecord(params)
  try {
    if (cmd.startsWith('plugin:browser|')) {
      if (!win || win.isDestroyed()) throw new Error('窗口未就绪')
      return { ok: true, value: await webTabs.handle(win, cmd.slice('plugin:browser|'.length), args) }
    }
    if (isNativeCommand(cmd)) {
      if (!win || win.isDestroyed()) throw new Error('窗口未就绪')
      return { ok: true, value: await handleNative(cmd, args, win, hub, { sidecar, resourcesRoot: resourcesRoot(), novaHome, webhookPort: () => automationWebhook.port, closeGuard: { approve: () => { closeApproved = true; closeRequested = false; void win?.close() }, cancel: () => { closeRequested = false } } }) }
    }
    // B4 信任边界：`__` 前缀是壳内部命令（__grant_open 凭据/__asset_serve/__bootstrap…），
    // renderer 永不直达——否则可自授权任意 root 后 open_vault（终验 CR-1）
    if (cmd.startsWith('__')) throw new Error('forbidden: 壳内部命令不可由 renderer 调用')
    return { ok: true, value: await sidecar.invoke(cmd, params) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : e }
  }
})

app.whenReady().then(async () => {
  protocol.handle('nova', (request) => {
    // renderer 传入的 URL 是信任边界：归一后必须仍落在 app/dist 内，防目录穿越（纯函数在 appDist.ts，越界单测直测）
    const file = resolveDistFile(appDist, request.url)
    if (file === null) return new Response('forbidden', { status: 403 })
    return net.fetch(pathToFileURL(file).toString())
  })
  Menu.setApplicationMenu(null)
  createWindow()
  // 更新源随 settings.json 启动应用（github 默认 / gitee 镜像动态 feed；此后每次 check_update 前重放）
  void applyUpdateSource(readSourceFrom(novaHome))
  // sidecar 一次性装配：官方插件 / 内置技能补齐 + MCP autostart + 运行时 DLL 登记
  // （资源不存在时 sidecar 各自安全降级；sidecar 不在 = 显式错误面，invoke 时不炸壳）
  const resources = resourcesRoot()
  void sidecar.invoke('__bootstrap', { resources: existsSync(resources) ? resources : '' }).catch(() => {})
})

app.on('before-quit', () => {
  quitting = true
})
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => {
  webTabs.destroyAll()
  sidecar.shutdown()
  loopback.close()
  automationWebhook.close()
  // 退出形态落 crash 日志（Tauri RunEvent::ExitRequested 的 user_exit 对等）
  recordExit()
})

/** invoke 参数由本壳 preload JSON 序列化而来（自有边界）：形如对象的归一为键值面 */
function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/** T-58 通知推送（Electron Notification 通道）：运行 completed / failed 才打扰；点击聚焦主窗 */
function notifyAutomationRun(event: string, payload: unknown): void {
  if (event !== 'automation-run-finished' || !Notification.isSupported()) return
  const p = payload as { workflow?: string; state?: string; error?: string }
  if (p.state !== 'completed' && p.state !== 'failed') return
  const note = new Notification({
    title: p.workflow ? `Nova 工作流：${p.workflow}` : 'Nova 工作流',
    body: p.state === 'completed' ? '运行完成' : `运行失败：${(p.error ?? '未知错误').slice(0, 120)}`,
  })
  note.on('click', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  note.show()
}
