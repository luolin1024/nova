/**
 * PicGo 图床上传内核（T-48，official.picgo 插件的纯逻辑层，无组件/无 store 依赖）：
 * 只对本机 PicGo HTTP API（PicGo 应用内建服务 / `picgo server`，缺省 127.0.0.1:36677）说话，
 * 床端与上传参数在 PicGo 侧配置，nova 只投递图片字节并取回链接。fetch 可注入（单测替身）。
 */

/** 官方插件 id（official.<slug> 命名空间，settings.official_plugins 启停键） */
export const PICGO_PLUGIN_ID = 'official.picgo'

/** 缺省服务地址（PicGo 应用内建服务的出厂端口） */
export const PICGO_DEFAULT_SERVER = 'http://127.0.0.1:36677'

/** 单次上传超时（PicGo 大图回源可能慢，取宽值） */
export const UPLOAD_TIMEOUT_MS = 30_000

/** 图床服务配置（存 plugin_storage `config` 键；床端本身在 PicGo 侧配置） */
export interface PicgoConfig {
  server: string
}

/**
 * 配置清洗：空值回落缺省；补 http:// 前缀（用户常裸写 host:port）；去尾斜杠。
 * 存储坏值不抛错——图床服务不可达在上传时报，配置层永远给出可用形状。
 */
export function normalizePicgoConfig(raw: unknown): PicgoConfig {
  const rawServer: unknown = raw !== null && typeof raw === 'object' && 'server' in raw ? raw.server : undefined
  let server = typeof rawServer === 'string' ? rawServer.trim() : ''
  if (server && !/^https?:\/\//i.test(server)) server = `http://${server}`
  server = server.replace(/\/+$/, '')
  return { server: server || PICGO_DEFAULT_SERVER }
}

/** 剪贴板图片文件转 data URL（粘贴管线的统一入口，编辑器与插件共用） */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error ?? new Error('读取剪贴板图片失败'))
    r.readAsDataURL(file)
  })
}

/**
 * 解析 PicGo 服务响应里的图片链接（picgo-core：`{success:true, result:[url]}`；
 * 旧版 PicGo 应用：`{success:true, result:url}`）。取第一个非空字符串，异常形状一律中文报错。
 */
export function parseUploadResult(payload: unknown): string {
  if (payload !== null && typeof payload === 'object') {
    if ('success' in payload && payload.success === false) {
      const msg = 'message' in payload && typeof payload.message === 'string' && payload.message ? payload.message : '服务返回失败'
      throw new Error(`PicGo 上传失败：${msg}`)
    }
    const result: unknown = 'result' in payload ? payload.result : undefined
    const first = typeof result === 'string' ? result : Array.isArray(result) ? result.find(u => typeof u === 'string' && u.trim()) : undefined
    const link = typeof first === 'string' ? first.trim() : ''
    if (link) return link
  }
  throw new Error('PicGo 上传失败：服务未返回图片链接。')
}

/** 投递一次上传并取回链接（POST `{list:[dataUrl]}`；超时/不可达/失败形状各自中文报错） */
export async function uploadToPicgo(cfg: PicgoConfig, dataUrl: string, doFetch: typeof fetch = fetch, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res: Response
  try {
    res = await doFetch(`${cfg.server}/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ list: [dataUrl] }),
      signal: ctrl.signal,
    })
  } catch {
    if (ctrl.signal.aborted) throw new Error(`PicGo 上传超时（${Math.round(timeoutMs / 1000)}s）：请确认 PicGo 服务正在运行。`)
    throw new Error(`无法连接 PicGo 服务（${cfg.server}）：请确认本机 PicGo（应用或 picgo server）正在运行。`)
  } finally {
    clearTimeout(timer)
  }
  let payload: unknown = null
  try {
    payload = await res.json()
  } catch {
    // 非 JSON 响应体：按 HTTP 状态报，不遮真因
  }
  if (!res.ok) {
    const detail = payload !== null && typeof payload === 'object' && 'message' in payload && typeof payload.message === 'string'
      ? payload.message
      : `HTTP ${res.status}`
    throw new Error(`PicGo 上传失败：${detail}`)
  }
  return parseUploadResult(payload)
}

/** 服务探活（GET /heartbeat，picgo-core 出厂路由）；3 秒不回 = 未运行 */
export async function picgoHeartbeat(cfg: PicgoConfig, doFetch: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await doFetch(`${cfg.server}/heartbeat`, { signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

/** 粘贴路由（T-48 禁用位口径）：策略不是 picgo = 走本地目录；picgo 但插件未启用 = 提示（不落盘不上传，行为与历史一致）；就绪 = 上传 */
export type PicgoState = 'off' | 'ready'
export type PasteRoute = { kind: 'local' } | { kind: 'picgo' } | { kind: 'notice'; message: string }
export function pasteImageRoute(policy: 'local' | 'picgo', picgo: PicgoState): PasteRoute {
  if (policy !== 'picgo') return { kind: 'local' }
  if (picgo === 'ready') return { kind: 'picgo' }
  return { kind: 'notice', message: 'PicGo 图床由官方插件提供，当前未启用：在 设置 → 插件 打开 PicGo 后可上传图床。' }
}

/** 回链 markdown：URL 含空格/圆括号时用 `![](<url>)` 角括号形（CommonMark），防止链接被截断 */
export function imageUrlMarkdown(url: string): string {
  return /[\s()]/.test(url) ? `![](<${url}>)` : `![](${url})`
}

// ---------- 粘贴上传器注册槽（宿主不反向依赖插件目录）：official.picgo 装配时注册，编辑器只认本槽 ----------

export type PicgoPasteUploader = (file: File) => Promise<string>

let uploader: PicgoPasteUploader | null = null

/** 插件装配层调用（重复注册以最后一次为准） */
export function registerPicgoUploader(fn: PicgoPasteUploader): void {
  uploader = fn
}

/** 编辑器粘贴管线取当前上传器；未装配（插件目录未进装配层）返回 null */
export function picgoUploader(): PicgoPasteUploader | null {
  return uploader
}
