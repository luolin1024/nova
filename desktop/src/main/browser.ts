import { app, session, WebContentsView, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { addAnnotation, isAnnotation, loadDoc, removeAnnotation, saveDoc, setNote, urlKey, type WebAnnotation } from './annotations'
import { annoRuntime, type AnnoPageEvent, type AnnoRestoreSummary } from './annoScript'
import type { EventHub } from './events'

/**
 * 嵌入式浏览器标签管理器（REBUILD-PLAN v2 阶段 1，R2 裁定）：
 * · 每个 browser 标签一个 WebContentsView，单一 `persist:web` 持久分区（Cookie/登录态跨会话）；
 *   webPreferences 零 preload + sandbox + contextIsolation——外部站点零 node 暴露（安全基线）。
 * · window.open / target=_blank → 新 browser 标签（同分区），不逃逸主窗；
 *   权限请求默认拒；will-download → 系统下载目录 + web://toast。
 * · 布局：前端占位块 bounds（CSS px = DIP）驱动 setBounds——窗口与分栏变化由 ResizeObserver 上推，
 *   主进程只做内容区裁剪与显隐；标签切换 / 模式整屏切换 = bounds 全零即整组隐藏。
 * · 「存入知识库」提取：活页 DOM 注入 Readability+Turndown（POC4 已实证的管线）→ {title, md}。
 */

interface Bounds {
  x: number
  y: number
  w: number
  h: number
}

// 打包 = out/main/vendor/（electron-builder 契约，scripts/vendor.mjs 复制，布局同 node_modules）；
// dev 回落 node_modules。页内注入的是这两份脚本本体：缺文件 → 注入抛错回显，不炸壳
const VENDOR_DIR = path.join(__dirname, 'vendor')
const READABILITY_SRC = existsSync(path.join(VENDOR_DIR, '@mozilla/readability/Readability.js'))
  ? path.join(VENDOR_DIR, '@mozilla/readability/Readability.js')
  : path.join(__dirname, '../../node_modules/@mozilla/readability/Readability.js')
const TURNDOWN_SRC = existsSync(path.join(VENDOR_DIR, 'turndown/dist/turndown.js'))
  ? path.join(VENDOR_DIR, 'turndown/dist/turndown.js')
  : path.join(__dirname, '../../node_modules/turndown/dist/turndown.js')

/** 命令面（plugin:browser|<action>）：前端 backend.web* 与 store.webAction 消费 */
export type WebAction =
  | 'open'
  | 'activate'
  | 'close'
  | 'action'
  | 'navigate'
  | 'bounds'
  | 'extract'
  | 'overlay'
  | 'annot-mode'
  | 'annot-list'
  | 'annot-del'
  | 'annot-note'
  | 'annot-jump'

/** 划线运行时的隔离世界 id（任意非 0；与页面主世界隔离，外部站点零 node/零通道暴露） */
const ANNO_WORLD = 9021
export class WebTabs {
  private views = new Map<string, WebContentsView>()
  private activeKey: string | null = null
  private seq = 0
  private win: BrowserWindow | null = null
  private last: Bounds = { x: 0, y: 0, w: 0, h: 0 }
  private extractScripts: string | null = null
  // 阶段 2 划线（REBUILD-PLAN §2 / R2Q2 裁定）：库根随 open/annot 命令下发（main 不自持 vault 状态），
  // 划线模式与还原摘要按标签会话态保存；gen 作废导航前页的捕获循环
  private roots = new Map<string, string>()
  private annoMode = new Map<string, boolean>()
  private annoGen = new Map<string, number>()
  private annoInfo = new Map<string, AnnoRestoreSummary>()
  private overlayOpen = false
  private deps: { hub: EventHub }

  constructor(hub: EventHub) {
    this.deps = { hub }
  }

  /** 窗口就绪后挂接：分区处置（权限默认拒 / 下载系统目录+toast）只配一次 */
  attach(win: BrowserWindow): void {
    this.win = win
    const sess = session.fromPartition('persist:web')
    // 权限请求默认拒（REBUILD-PLAN §2），同步检查口同样拒绝
    sess.setPermissionRequestHandler((_wc, permission, callback) => {
      console.log(`[web] 权限请求（默认拒）：${permission}`)
      callback(false)
    })
    sess.setPermissionCheckHandler(() => false)
    // 下载 → 系统下载目录 + toast（NOVA_DOWNLOAD_DIR 供隔离测试重定向）
    sess.on('will-download', (_event, item) => {
      const dir = process.env.NOVA_DOWNLOAD_DIR ?? app.getPath('downloads')
      mkdirSync(dir, { recursive: true })
      const save = uniquePath(path.join(dir, item.getFilename()))
      item.setSavePath(save)
      item.once('done', (_e, state) => {
        this.emit('web://toast', {
          text: state === 'completed' ? `下载完成 → ${save}` : `下载未完成（${state}）：${item.getFilename()}`,
        })
      })
    })
  }

  async handle(win: BrowserWindow, action: string, args: Record<string, unknown>): Promise<unknown> {
    this.win = win
    switch (action) {
      case 'open':
        return this.open(String(args.url ?? ''), typeof args.root === 'string' ? args.root : undefined)
      case 'overlay':
        this.overlayOpen = Boolean(args.on)
        this.applyBounds()
        return true
      case 'annot-mode':
        return this.annotMode(String(args.key ?? ''), Boolean(args.on), typeof args.root === 'string' ? args.root : '')
      case 'annot-list':
        return this.annotList(String(args.key ?? ''))
      case 'annot-del':
        return this.annotDel(String(args.key ?? ''), String(args.id ?? ''), typeof args.root === 'string' ? args.root : '')
      case 'annot-note':
        return this.annotNote(String(args.key ?? ''), String(args.id ?? ''), String(args.note ?? ''), typeof args.root === 'string' ? args.root : '')
      case 'annot-jump':
        return this.annotJump(String(args.key ?? ''), String(args.id ?? ''))
      case 'activate':
        this.activate(String(args.key ?? ''))
        return true
      case 'close':
        this.close(String(args.key ?? ''))
        return true
      case 'action':
        return this.action(String(args.key ?? ''), String(args.action ?? ''))
      case 'navigate':
        return this.navigate(String(args.key ?? ''), String(args.url ?? ''))
      case 'bounds':
        this.bounds(Number(args.x ?? 0), Number(args.y ?? 0), Number(args.width ?? 0), Number(args.height ?? 0))
        return true
      case 'extract':
        return this.extract(String(args.key ?? ''))
      default:
        throw new Error(`未知的浏览器命令 plugin:browser|${action}`)
    }
  }

  /** 窗口 resize：按最后已知 bounds 重排（占位块的 ResizeObserver 会紧随其后再校准） */
  relayout(): void {
    if (this.views.size > 0) this.applyBounds()
  }

  destroyAll(): void {
    for (const key of [...this.views.keys()]) this.close(key)
  }

  private open(url: string, root?: string): { key: string } {
    const key = `w${++this.seq}`
    this.activeKey = key
    const view = new WebContentsView({
      webPreferences: {
        session: session.fromPartition('persist:web'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    this.views.set(key, view)
    if (root) this.roots.set(key, root)
    this.win?.contentView.addChildView(view)
    view.setVisible(false)
    this.wire(key, view)
    // target=_blank / window.open → 新 browser 标签（同分区），不逃逸主窗（R2 处置裁定）
    view.webContents.setWindowOpenHandler(({ url: target }) => {
      void this.openChild(target, key)
      return { action: 'deny' }
    })
    void view.webContents.loadURL(url)
    return { key }
  }

  /** 主进程自开的标签（_blank）：显式采纳通道（web://adopt 建签）+ 状态只推宿主窗（分窗口径） */
  private async openChild(url: string, parentKey?: string): Promise<void> {
    const { key } = this.open(url, parentKey ? this.roots.get(parentKey) : undefined)
    await onceSettled(this.views.get(key)?.webContents ?? null)
    this.emit('web://adopt', { key, url })
    this.pushState(key)
  }

  private wire(key: string, view: WebContentsView): void {
    const push = () => this.pushState(key)
    // 每次导航（含 SPA in-page）重灌划线运行时：还原 + 模式种子；旧页捕获循环随之作废
    const nav = () => {
      push()
      void this.onPageLoad(key)
    }
    view.webContents.on('did-start-loading', push)
    view.webContents.on('did-stop-loading', push)
    view.webContents.on('did-navigate', nav)
    view.webContents.on('did-navigate-in-page', nav)
    view.webContents.on('page-title-updated', push)
  }

  /** 宿主窗定向投递（T-136①分窗口径）：web 视图是窗私有的，state/toast 只进宿主窗——
   *  全窗广播会让别的窗把不认识的 key 采纳成幻影死标签 */
  private emit(event: string, payload: unknown): void {
    if (!this.win || this.win.isDestroyed()) return
    this.deps.hub.broadcastTo(this.win.webContents, event, payload)
  }

  private pushState(key: string): void {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) return
    this.emit('web://state', {
      key,
      url: wc.getURL(),
      loading: wc.isLoading(),
      title: wc.getTitle(),
      canBack: wc.navigationHistory.canGoBack(),
      canForward: wc.navigationHistory.canGoForward(),
      annotOn: this.annoMode.get(key) ?? false,
    })
  }


  private activate(key: string): void {
    if (!this.views.has(key)) return
    this.activeKey = key
    this.applyBounds()
    this.views.get(key)?.webContents.focus()
  }

  private close(key: string): void {
    const view = this.views.get(key)
    if (!view) return
    this.views.delete(key)
    this.roots.delete(key)
    this.annoMode.delete(key)
    this.annoGen.set(key, (this.annoGen.get(key) ?? 0) + 1)
    this.annoInfo.delete(key)
    if (this.activeKey === key) this.activeKey = null
    // 父窗已销毁时 content view 树随窗同亡，removeChildView 无处可施（closed/will-quit 链
    // 在窗死后清理）；标签 webContents 独立存活，照常 close，不挂空引用
    if (this.win && !this.win.isDestroyed()) this.win.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close()
  }

  private async action(key: string, act: string): Promise<void> {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) return
    switch (act) {
      case 'back':
        wc.navigationHistory.goBack()
        break
      case 'forward':
        wc.navigationHistory.goForward()
        break
      case 'reload':
        wc.reload()
        break
      case 'stop':
        wc.stop()
        break
      default:
        throw new Error(`未知浏览器动作：${act}`)
    }
  }

  private async navigate(key: string, url: string): Promise<void> {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) return
    await wc.loadURL(url).catch(() => {}) // 加载失败由 error 页呈现，不炸命令通道
    this.pushState(key)
  }

  /** 占位块 bounds：内容区裁剪（越界部分截掉）；全零或无激活 = 整组隐藏 */
  private bounds(x: number, y: number, w: number, h: number): void {
    this.last = { x, y, w, h }
    this.applyBounds()
  }

  private applyBounds(): void {
    if (!this.win) return
    const { width, height } = this.win.getContentBounds()
    const clipW = Math.min(this.last.w, Math.max(0, width - this.last.x))
    const clipH = Math.min(this.last.h, Math.max(0, height - this.last.y))
    for (const [key, view] of this.views) {
      // 划线清单 popover 打开期间让位（原生视图盖在 renderer DOM 之上，浮层会被吞）
      const on = key === this.activeKey && !this.overlayOpen && clipW > 0 && clipH > 0
      view.setVisible(on)
      if (on) view.setBounds({ x: this.last.x, y: this.last.y, width: clipW, height: clipH })
    }
  }

  /** 可划线页面：http(s)/file（chrome-error 等内部页跳过） */
  private static annotatable(url: string): boolean {
    return url.startsWith('http://') || url.startsWith('https://') || url.startsWith('file://')
  }

  /**
   * 导航收尾：灌运行时（隔离世界）→ 种子 = 当前模式 + 库内锚点 → 还原高亮 → arm 捕获循环。
   * 无库根（root 未下发）时跳过持久化，仅会话内还原空集。
   */
  private async onPageLoad(key: string): Promise<void> {
    const view = this.views.get(key)
    const wc = view?.webContents
    if (!wc || wc.isDestroyed()) return
    this.annoGen.set(key, (this.annoGen.get(key) ?? 0) + 1)
    const url = wc.getURL()
    if (!WebTabs.annotatable(url)) return
    const root = this.roots.get(key)
    const seed = {
      mode: this.annoMode.get(key) ?? false,
      annotations: root ? loadDoc(root, url, wc.getTitle()).annotations : [],
    }
    let info: AnnoRestoreSummary | undefined
    try {
      info = (await wc.executeJavaScriptInIsolatedWorld(ANNO_WORLD, [{ code: annoRuntime(seed) }], false)) as
        | AnnoRestoreSummary
        | undefined
    } catch {
      return // 页面随导航销毁：本轮作废
    }
    if (info && typeof info.rendered === 'number') this.annoInfo.set(key, info)
    this.armCapture(key, view)
  }

  /** 划线/删除事件捕获循环：一个导航代 gen 一个循环，导航作废旧代（悬挂 Promise 无资源面） */
  private armCapture(key: string, view: WebContentsView): void {
    void this.captureLoop(key, view, this.annoGen.get(key) ?? 0)
  }

  private async captureLoop(key: string, view: WebContentsView, gen: number): Promise<void> {
    const wc = view.webContents
    while (this.annoGen.get(key) === gen && !wc.isDestroyed()) {
      let ev: AnnoPageEvent | null
      try {
        ev = (await wc.executeJavaScriptInIsolatedWorld(ANNO_WORLD, [{ code: 'window.__novaAnno ? window.__novaAnno.take() : null' }], false)) as
          | AnnoPageEvent
          | null
      } catch {
        return // 上下文随导航死亡：onPageLoad 已起新代
      }
      if (this.annoGen.get(key) !== gen || wc.isDestroyed()) return
      if (!ev) return // 运行时未装上：等下次 onPageLoad 再 arm
      await this.onAnnoEvent(key, wc, ev)
    }
  }

  private async onAnnoEvent(key: string, wc: Electron.WebContents, ev: AnnoPageEvent): Promise<void> {
    const root = this.roots.get(key)
    const url = wc.getURL()
    const info = this.annoInfo.get(key)
    if (ev.kind === 'create' && ev.annotation && isAnnotation(ev.annotation)) {
      if (info) info.rendered++
      if (!root) return // 无库：仅会话内高亮
      const doc = loadDoc(root, url, wc.getTitle())
      addAnnotation(doc, ev.annotation)
      doc.title = wc.getTitle()
      saveDoc(root, doc)
    } else if (ev.kind === 'delete' && typeof ev.id === 'string') {
      if (info) info.rendered = Math.max(0, info.rendered - 1)
      if (!root) return
      const doc = loadDoc(root, url, wc.getTitle())
      if (removeAnnotation(doc, ev.id)) saveDoc(root, doc)
    }
  }

  /** 划线模式开关：主进程为事实源，web://state 回推 annotOn 纠正前端镜像 */
  private async annotMode(key: string, on: boolean, root: string): Promise<boolean> {
    this.annoMode.set(key, on)
    if (root) this.roots.set(key, root)
    const wc = this.views.get(key)?.webContents
    if (wc && !wc.isDestroyed() && WebTabs.annotatable(wc.getURL())) {
      try {
        await wc.executeJavaScriptInIsolatedWorld(ANNO_WORLD, [{ code: `window.__novaAnno && window.__novaAnno.setMode(${on})` }], false)
      } catch {
        // 页面未就绪：下次导航按种子带上
      }
    }
    this.pushState(key)
    return true
  }

  /** 本页划线清单（popover 数据面）：存储文档 + 最近一次还原摘要（rendered/missed） */
  private annotList(key: string): {
    url: string
    title: string
    anchor: string
    annotations: WebAnnotation[]
    rendered: number
    missed: number
  } {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) throw new Error('网页视图不存在')
    const url = wc.getURL()
    const root = this.roots.get(key)
    const doc = root ? loadDoc(root, url, wc.getTitle()) : { url, title: wc.getTitle(), annotations: [] as WebAnnotation[] }
    const info = this.annoInfo.get(key) ?? { rendered: 0, missed: 0 }
    return { url, title: doc.title, anchor: urlKey(url), annotations: doc.annotations, rendered: info.rendered, missed: info.missed }
  }

  /** popover 删除：页内 overlay 摘除 + 存储移除（无 root 时只摘页内） */
  private async annotDel(key: string, id: string, root: string): Promise<boolean> {
    if (root) this.roots.set(key, root)
    const wc = this.views.get(key)?.webContents
    if (wc && !wc.isDestroyed()) {
      try {
        await wc.executeJavaScriptInIsolatedWorld(ANNO_WORLD, [{ code: `window.__novaAnno && window.__novaAnno.remove(${JSON.stringify(id)})` }], false)
      } catch {
        // 页面已销毁：仅清存储
      }
    }
    if (!root) return true
    const url = wc?.getURL() ?? ''
    if (!WebTabs.annotatable(url)) return true
    const doc = loadDoc(root, url)
    if (removeAnnotation(doc, id)) saveDoc(root, doc)
    return true
  }

  /** 批注（可选）：popover 输入框失焦落盘 */
  private async annotNote(key: string, id: string, note: string, root: string): Promise<boolean> {
    if (root) this.roots.set(key, root)
    const wc = this.views.get(key)?.webContents
    if (!root || !wc || wc.isDestroyed() || !WebTabs.annotatable(wc.getURL())) return true
    const doc = loadDoc(root, wc.getURL(), wc.getTitle())
    if (setNote(doc, id, note)) saveDoc(root, doc)
    return true
  }

  /** 清单跳转：滚动到首个高亮矩形 */
  private async annotJump(key: string, id: string): Promise<boolean> {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) return false
    try {
      await wc.executeJavaScriptInIsolatedWorld(ANNO_WORLD, [{ code: `window.__novaAnno ? window.__novaAnno.jump(${JSON.stringify(id)}) : false` }], false)
    } catch {
      // 页面已销毁
    }
    return true
  }

  /**
   * 「存入知识库」提取（POC4 管线生产化）：三段合一注入（Readability CJS 包装 + Turndown UMD + 提取），
   * 页内 try/catch 回显错误而非悬挂；脚本缓存只读一次。
   */
  private async extract(key: string): Promise<{ title: string; md: string }> {
    const wc = this.views.get(key)?.webContents
    if (!wc || wc.isDestroyed()) throw new Error('网页视图不存在')
    if (this.extractScripts === null) {
      this.extractScripts =
        `var module = { exports: {} };\n${readFileSync(READABILITY_SRC, 'utf8')}\nwindow.__Readability = module.exports;\n` +
        `${readFileSync(TURNDOWN_SRC, 'utf8')}\n` +
        `(() => {
          try {
            const doc = document.cloneNode(true)
            const article = new window.__Readability(doc).parse()
            const md = new window.TurndownService().turndown(article.content || doc.body.textContent || '')
            return { ok: true, title: article.title, md }
          } catch (e) { return { ok: false, error: String(e) } }
        })()`
    }
    const out = (await wc.executeJavaScript(this.extractScripts, false)) as
      | { ok: true; title: string; md: string }
      | { ok: false; error: string }
    if (!out.ok) throw new Error(`页内提取失败：${out.error}`)
    return { title: out.title, md: out.md }
  }
}

/** 首个导航事件（did-navigate 或超时兜底）后返回，供 _blank 采纳时首推状态有真值 */
function onceSettled(wc: Electron.WebContents | null): Promise<void> {
  if (!wc) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, 3000)
  wc.once('did-navigate', () => {
    clearTimeout(timer)
    resolve()
  })
  wc.once('did-navigate-in-page', () => {
    clearTimeout(timer)
    resolve()
  })
  return promise
}

/** 下载落盘不覆盖同名文件：存在即追加序号（浏览器下载惯例） */
function uniquePath(file: string): string {
  if (!existsSync(file)) return file
  const dir = path.dirname(file)
  const ext = path.extname(file)
  const base = path.basename(file, ext)
  for (let n = 2; ; n++) {
    const next = path.join(dir, `${base} (${n})${ext}`)
    if (!existsSync(next)) return next
  }
}
