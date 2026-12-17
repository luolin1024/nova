import { app, BrowserWindow, ipcMain, Menu, net, Notification, protocol } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventHub } from './events'
import { handleNative, isNativeCommand } from './native'
import { WebTabs } from './browser'
import { Sidecar } from './sidecar'
import { initCrashReporter, recordExit } from './crash'
import { startLoopback } from './loopback'
import { startAutomationWebhook } from './automationWebhook'
import { handleSidecarEvent } from './workflow-sandbox'
import { applyUpdateSource, installOnQuit, startAutoUpdate } from './updater'
import { readSourceFrom } from './updateSource'
import { isPathUnder, isNewWindowArgv, normalizeOsPath, openPathsFromArgv, parentDirOf, type OpenPaths } from './openPaths'
import { resolveDistFile } from './appDist'

// 窗口规格与 app/src-tauri/tauri.conf.json 一致（1280×800 / min 960×600 / decorations:false 自绘 chrome）
const WINDOW = { width: 1280, height: 800, minWidth: 960, minHeight: 600 }

// 数据层零迁移（REBUILD-PLAN §0）：NOVA_HOME 沿 %APPDATA%\com.jasperluo.app，keyring service 不变
const novaHome = process.env.NOVA_HOME ?? path.join(app.getPath('appData'), 'com.jasperluo.app')

// dev：scripts/dev.mjs 注入 app/ vite dev server；prod：nova:// 协议以 app/dist 为根
// （app dist 用绝对 / 路径引资源，loadFile 会断；与 Tauri 自有协议同模型，app/ 零改动）
const devUrl = process.env.ELECTRON_RENDERER_URL
const appDist = path.normalize(path.join(__dirname, '../../../app/dist'))

/** T-115 单进程多窗口（负责人 2026-12-14 语义修正）：windowId → 窗口态。
 * root = renderer 上报的当前库根（nova:vault-root）；files = 待开文档（载入完成后发） */
interface WinEntry {
  win: BrowserWindow
  root: string | null
  files: string[]
  loaded: boolean
  /** T-99 原生关窗守卫（每窗独立；quit 链不拦） */
  approved: boolean
}
const wins = new Map<number, WinEntry>()
let lastFocused: BrowserWindow | null = null
// 退出流程中的 close 不拦（quit 链无法等 renderer 落盘回环；未落盘量以自动保存间隔为上界）
let quitting = false
const hub = new EventHub((wc) => {
  const w = BrowserWindow.fromWebContents(wc)
  return (w && wins.get(w.id)?.root) ?? null
})
const webTabsByWin = new Map<number, WebTabs>()
// T-115 OS 右键/文件关联单实例：第二实例取锁失败即退，路径全部交给 routeOpenPaths
// （首启 argv 与 second-instance 同一入口；macOS open-file 同路）
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()
else {
  // macOS Finder 双击/「打开方式」/拖 Dock 走 open-file（首启先于 ready 到达；运行中直达
  // 首实例——LaunchServices 不会为已运行实例再开第二个进程，这里就是唯一收口）
  app.on('open-file', (e, p) => void routeOpenPaths(openPathsFromArgv([p], process.execPath)))
  app.on('second-instance', (_e, argv) => {
    // T-125 任务栏「新建窗口」：带旗标 = 新开选库窗（不聚焦旧窗、不路由路径）；其余照旧
    if (isNewWindowArgv(argv)) {
      createWindow({ pick: true })
      return
    }
    void routeOpenPaths(openPathsFromArgv(argv, process.execPath, __filename))
    const e = focusedEntry()
    if (e) focusWin(e.win)
  })
}
/** 冷启动 argv 路径：窗口未就绪时先积压，首个窗口载入完成即路由。
 * 入口脚本过滤要 app.getAppPath()（ready 后才有），故积压表懒建在首排空时 */
const pendingOpenPaths: OpenPaths[] = []
let drained = false
function drainPending(): void {
  if (pendingOpenPaths.length === 0 && !drained) {
    drained = true
    pendingOpenPaths.push(openPathsFromArgv(process.argv.slice(1), process.execPath, __filename))
  }
  if (pendingOpenPaths.length === 0) return
  const merged: OpenPaths = { dirs: [], files: [] }
  for (const p of pendingOpenPaths.splice(0)) {
    merged.dirs.push(...p.dirs)
    merged.files.push(...p.files)
  }
  void routeOpenPaths(merged)
}
function focusedEntry(): WinEntry | undefined {
  if (lastFocused && !lastFocused.isDestroyed() && wins.has(lastFocused.id)) return wins.get(lastFocused.id)
  return [...wins.values()][0]
}
function focusWin(w: BrowserWindow): void {
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
}
/** OS 路径隐含的库根：目录本身 + 文件所在目录（去重） */
function osRootsOf(paths: OpenPaths): string[] {
  return [...new Set([...paths.dirs, ...paths.files.map(parentDirOf)])]
}
/** OS 右键/文件关联的路径 = 用户在资源管理器里的显式动作，与原生对话框选库同级信任
 * （native.ts 同款 __grant_open 一次性凭据；renderer 不可自授权的 B4 边界不变——main 只
 * 放行自己从 argv 分类的路径）。凭据单槽位：一次事件里出现多个不同库根时只有最后一个
 * 有效（多选跨目录是病态用法；单文件/单目录/同目录多文件全部覆盖）。 */
async function grantOsRoots(paths: OpenPaths): Promise<void> {
  await Promise.all(
    osRootsOf(paths).map(root => sidecar.invoke('__grant_open', { root }).catch(() => {})),
  )
}
/** 窗口初始指令（建窗带库根/文件，或 rootless 首窗领养）：载入完成后发 nova:open-path。
 * preload 从零点缓冲、App 在 boot 完成后接线排空——早于监听的 send 不丢 */
function sendInitial(entry: WinEntry): void {
  const dirs = entry.root ? [entry.root] : []
  const files = entry.files.splice(0)
  if (dirs.length === 0 && files.length === 0) return
  void (async () => {
    await grantOsRoots({ dirs, files })
    if (!entry.win.isDestroyed()) entry.win.webContents.send('nova:open-path', { dirs, files })
  })()
}
/** 路由总入口（负责人语义：目录=命中库根聚焦否则新窗；文件=最后聚焦窗开，库外=父目录作库） */
function routeOpenPaths(paths: OpenPaths): void {
  if (paths.dirs.length === 0 && paths.files.length === 0) return
  for (const d of paths.dirs) routeDir(d)
  for (const f of paths.files) routeFile(f)
}
function routeDir(dir: string): void {
  const key = normalizeOsPath(dir)
  const hit = [...wins.values()].find(e => e.root && normalizeOsPath(e.root) === key)
  if (hit) {
    focusWin(hit.win)
    return
  }
  // 无命中：rootless 首窗领养该库，否则新开窗口（载入完成由 sendInitial 发切库指令）
  const adopt = focusedEntry()
  if (adopt && !adopt.root) {
    adopt.root = dir
    sendInitial(adopt)
    focusWin(adopt.win)
    return
  }
  createWindow({ root: dir })
}
function routeFile(file: string): void {
  const parent = parentDirOf(file)
  const target = focusedEntry()
  if (target?.root && isPathUnder(file, target.root)) {
    // 库内：最后聚焦窗口直接开文档（已授权名单里有该库，无需凭据）
    target.win.webContents.send('nova:open-path', { dirs: [], files: [file] })
    focusWin(target.win)
    return
  }
  // 库外：父目录=库（与目录语义一致）——已开窗口命中父目录则去那开
  const hit = [...wins.values()].find(e => e.root && normalizeOsPath(e.root) === normalizeOsPath(parent))
  if (hit) {
    void (async () => {
      await grantOsRoots({ dirs: [], files: [file] })
      if (!hit.win.isDestroyed()) hit.win.webContents.send('nova:open-path', { dirs: [], files: [file] })
    })()
    focusWin(hit.win)
    return
  }
  // rootless 首窗领养（父目录作库再开文件），否则新开窗口
  if (target && !target.root) {
    target.root = parent
    target.files.push(file)
    sendInitial(target)
    focusWin(target.win)
    return
  }
  createWindow({ root: parent, files: [file] })
}

// 协议须在 app ready 前注册特权（standard = 支持绝对根路径解析）
protocol.registerSchemesAsPrivileged([
  { scheme: 'nova', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

// 崩溃捕获全链（阶段 3 段二）：crashReporter 与 crash 日志目录在 ready 前就位（crash.ts 契约）
initCrashReporter(novaHome)

/** 随包资源根：打包 = Electron 的 process.resourcesPath——它本身就是 extraResources 装载位
 * （official-plugins/skills/sample-library/nova-core.exe 都在里面，nova-ort-link 在其父级=安装根）。
 * 1214 修复 #6：旧代码再拼一层 'resources' 得到不存在的 resources/resources，__bootstrap 收到
 * 空串 → ort DLL/官方插件/技能装配全哑。dev = 仓库 app/src-tauri/resources（布局以它为源） */
function resourcesRoot(): string {
  if (app.isPackaged) return process.resourcesPath
  return path.normalize(path.join(__dirname, '../../../app/src-tauri/resources'))
}

// 飞书反馈凭据（T-106/T-117）：本地文件注入 env（仓库零密钥）——优先级 env 显式设置 > 本地文件 > 内置空常量。
// 打包 = resources/feishu.local.json（extraResources filter，构建机有才进包）；dev = desktop/build/feishu.local.json
function feishuLocalConfig(): string | undefined {
  const p = app.isPackaged ? path.join(process.resourcesPath, 'feishu.local.json') : path.join(__dirname, '../build/feishu.local.json')
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, string>
    return Object.values(raw).some(v => typeof v === 'string' && v.trim()) ? JSON.stringify(raw) : undefined
  } catch {
    return undefined
  }
}

const sidecar = new Sidecar({
  // 打包默认 = resourcesPath/nova-core.exe（extraResources 根；NOVA_CORE_CMD 可覆盖）
  cmd: process.env.NOVA_CORE_CMD ?? (app.isPackaged ? path.join(process.resourcesPath, 'nova-core.exe') : undefined),
  args: process.env.NOVA_CORE_ARGS?.split(' ').filter(Boolean) ?? [],
  env: { ...process.env, NOVA_HOME: novaHome, ...(process.env.NOVA_FEEDBACK_CONFIG_JSON ? {} : { NOVA_FEEDBACK_CONFIG_JSON: feishuLocalConfig() ?? '' }) },
  timeoutMs: Number(process.env.NOVA_CORE_TIMEOUT_MS ?? 120_000),
  // T-58：workflow 运行收尾 → 系统通知（completed / failed 才打扰；用户取消与清扫不打扰）
  // T-111：script 节点 → utilityProcess 沙箱（workflow-sandbox.ts，结果带运行 id 经 __ 命令回传）
  onEvent: (event, payload) => {
    hub.broadcast(event, payload)
    notifyAutomationRun(event, payload)
    handleSidecarEvent(event, payload, (cmd, params) => sidecar.invoke(cmd, params))
  },
  onStatus: (status, detail) => {
    console.log(`[nova-core] ${status}${detail ? ` ${detail}` : ''}`)
    hub.broadcast('nova-core-status', { status, detail: detail ?? null })
  },
  // sidecar 流式回包落最后聚焦窗口（多窗口面：编辑动作跟着焦点走）
  channelTarget: () => focusedEntry()?.win.webContents ?? undefined,
})

// nova-asset / nova-plugin → 127.0.0.1:<port> MAP（loopback.ts：字节经 sidecar Rust 安全面回源）
const loopback = startLoopback(sidecar, novaHome)

// T-58 Webhook 外部事件源：127.0.0.1 随机端口 loopback（automationWebhook.ts，token 比对在 Rust）
const automationWebhook = startAutomationWebhook(sidecar, novaHome)

function createWindow(opts: { root?: string; files?: string[]; pick?: boolean } = {}): BrowserWindow {
  const win = new BrowserWindow({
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
  // closed 触发时窗口已销毁，原生成员（id/webContents 等）一律抛「Object has been destroyed」
  //（electron.d.ts webContents 注记；0.1.0 装包关窗弹错即 closed 首行解引用 win.webContents）
  // ——存活期捕获引用，closed 清理只碰捕获值与身份比较，不解引用死窗。
  const winId = win.id
  const winWc = win.webContents
  const entry: WinEntry = { win, root: opts.root ?? null, files: opts.files ? [...opts.files] : [], loaded: false, approved: false }
  wins.set(win.id, entry)
  if (!lastFocused || lastFocused.isDestroyed()) lastFocused = win
  win.once('ready-to-show', () => void win.show())
  win.on('focus', () => {
    lastFocused = win
  })
  // 原生关窗守卫（macOS 红绿灯/Cmd+W/app.quit 的防丢稿对偶）：close 一律先拦，只向本窗
  // 广播 nova://close-requested；renderer 走 requestWindowClose 同链（flush → closeSplit）后
  // approve_close 放行，失败 cancel_close 待命（窗留在原地）。
  // 不锁存「已请求」（T-128⑦）：锁存在「close 早于渲染器监听器挂载」时把广播发进空处且永不
  // 复位，此后每次 close 都被吞掉——X 钮失效卡死的根因。renderer 侧的落盘链幂等
  //（flush 排队、approve/cancel 各自收口），重复广播无害。
  win.on('close', (e) => {
    const e2 = wins.get(win.id)
    if (!e2 || e2.approved || quitting) return
    e.preventDefault()
    hub.broadcastTo(win.webContents, 'nova://close-requested', null)
  })
  // 渲染器进程崩溃（T-133①）：V8 堆已死无稿可保，close 守卫的 approve/cancel 回音不会再
  // 来——不 destroy 就是僵尸窗（连关窗都关不掉，只能杀进程）。destroy 不走 close 守卫，
  // 'closed' 照常清 web 视图与订阅。不加守卫超时：活渲染器的 flush 排队串行通常 <1s，
  // 定时误杀会把好窗未保存的稿一起炸掉（真挂死由用户任务管理器兜底，2026-12-15 定案口径）
  win.webContents.on('render-process-gone', () => {
    win.destroy()
  })
  // 窗口就绪即发初始指令（建窗带库根/文件）并路由冷启动积压路径
  win.webContents.on('did-finish-load', () => {
    const e = wins.get(win.id)
    if (!e) return
    e.loaded = true
    sendInitial(e)
    drainPending()
  })
  // WindowChrome 的 onResized（tauri://resize，payload = inner size 物理像素）；浏览器视图随视口重排
  win.on('resize', () => {
    if (win.isDestroyed()) return
    const [width, height] = win.getContentSize()
    hub.broadcastTo(win.webContents, 'tauri://resize', { width, height })
    webTabsByWin.get(win.id)?.relayout()
  })
  // 分区处置只配一次（权限默认拒 / 下载系统目录）；网页视图随窗口重排
  // 主窗零外导航（安全基线，与 Tauri 壳语义对齐）：SPA 是 hash 路由，renderer 发起的
  // 顶层导航（外链 anchor 默认行为等）一律拦下——网页只进 WebContentsView，不进主窗
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const tabs = new WebTabs(hub)
  tabs.attach(win)
  webTabsByWin.set(win.id, tabs)
  win.on('closed', () => {
    hub.dropWebContents(winWc)
    tabs.destroyAll()
    webTabsByWin.delete(winId)
    wins.delete(winId)
    if (lastFocused === win) lastFocused = null
  })
  // T-125「新建窗口」窗带 ?pick=1：renderer boot 见旗标跳过自动恢复上库（store.boot 分流）
  const q = opts.pick ? '?pick=1' : ''
  if (devUrl) void win.loadURL(devUrl + q)
  else void win.loadURL('nova://app/index.html' + q)
  return win
}

// Tauri 兼容 invoke 入口：preload JSON 序列化进来，这里按 browser / 原生命令表 / sidecar 分流。
// 返回 {ok,value}|{ok,error} 信封，error 原值回填（Tauri 语义：invoke reject 收到的是
// 序列化错误值本身，通常是字符串），由 preload 在隔离世界转 reject 保真传递。
ipcMain.handle('nova:invoke', async (event, cmd: string, paramsJson: string) => {
  let params: unknown
  try {
    params = paramsJson ? JSON.parse(paramsJson) : {}
  } catch (e) {
    return { ok: false, error: `invoke 参数不是合法 JSON：${e instanceof Error ? e.message : String(e)}` }
  }
  const args = asRecord(params)
  try {
    // 版本唯一事实源（负责人 2026-12-17 裁定）：UI 显示的版本 = 实际运行的 exe 版本
    // （app.getVersion()，源自 desktop/package.json），不再经 sidecar——renderer 读自己的
    // package.json 就是「装 0.1.4 显示 v0.1.0」那个 bug 的根
    if (cmd === 'app_version') return { ok: true, value: app.getVersion() }
    const senderWin = BrowserWindow.fromWebContents(event.sender)

    if (cmd.startsWith('plugin:browser|')) {
      const tabs = senderWin ? webTabsByWin.get(senderWin.id) : undefined
      if (!senderWin || !tabs) throw new Error('窗口未就绪')
      return { ok: true, value: await tabs.handle(senderWin, cmd.slice('plugin:browser|'.length), args) }
    }
    if (isNativeCommand(cmd)) {
      if (!senderWin) throw new Error('窗口未就绪')
      const ge = wins.get(senderWin.id)
      return {
        ok: true,
        value: await handleNative(cmd, args, senderWin, hub, {
          sidecar,
          resourcesRoot: resourcesRoot(),
          novaHome,
          webhookPort: () => automationWebhook.port,
          closeGuard: {
            approve: () => {
              if (!ge || ge.win.isDestroyed()) return
              ge.approved = true
              void ge.win.close()
            },
            cancel: () => {
              // 无锁存后无需复位（renderer 失败回落通道，窗原地待命）
            },
          },
        }),
      }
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
  // T-125 冷启动直接带 --new-window（任务栏任务首启 / 命令行）：首窗即选库态
  createWindow(isNewWindowArgv(process.argv) ? { pick: true } : {})
  // T-125 Windows 任务栏右键「任务」区：点「新建窗口」= 二次启动 exe 带 --new-window，
  // 首实例 second-instance 里新开选库窗（单实例锁语义不变）
  if (process.platform === 'win32') {
    app.setUserTasks([
      {
        title: '新建窗口',
        description: '新开一个空窗口，选择要打开的知识库',
        program: process.execPath,
        arguments: '--new-window',
        iconPath: process.execPath,
        iconIndex: 0,
      },
    ])
  }
  // 更新源随 settings.json 启动应用（github 默认 / gitee 镜像动态 feed；此后每次 check_update 前重放）
  void applyUpdateSource(readSourceFrom(novaHome))
  // T-169 每日 08:00 自动检查（开机即查一次补跑）+ 自动下载；完成后退出时静默安装拉起新版
  startAutoUpdate(novaHome, (e) => hub.broadcast('nova:update-auto', e))
  // sidecar 一次性装配：官方插件 / 内置技能补齐 + MCP autostart + 运行时 DLL 登记
  // （资源不存在时 sidecar 各自安全降级；sidecar 不在 = 显式错误面，invoke 时不炸壳）
  const resources = resourcesRoot()
  void sidecar.invoke('__bootstrap', { resources: existsSync(resources) ? resources : '' }).catch(() => {})
})

// T-115 多窗口：renderer 载入完成/切库时上报当前库根（窗口路由与 vault 事件过滤据此）
ipcMain.on('nova:vault-root', (event, root: unknown) => {
  const w = BrowserWindow.fromWebContents(event.sender)
  const entry = w ? wins.get(w.id) : undefined
  if (!entry) return
  entry.root = typeof root === 'string' && root ? root : null
})

app.on('before-quit', () => {
  quitting = true
  installOnQuit()
})
app.on('window-all-closed', () => {
  // macOS 惯例进程常驻（右键/文件关联随时唤起新窗口）；其余平台全窗关闭即退出
  if (process.platform !== 'darwin') app.quit()
})
app.on('activate', () => {
  if (process.platform === 'darwin' && wins.size === 0) createWindow()
})
app.on('will-quit', () => {
  for (const tabs of webTabsByWin.values()) tabs.destroyAll()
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
    title: p.workflow ? `Nova 自动化：${p.workflow}` : 'Nova 自动化',
    body: p.state === 'completed' ? '运行完成' : `运行失败：${(p.error ?? '未知错误').slice(0, 120)}`,
  })
  note.on('click', () => {
    const e = focusedEntry()
    if (e) focusWin(e.win)
  })
  note.show()
}
