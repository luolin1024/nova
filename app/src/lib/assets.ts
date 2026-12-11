/**
 * ADR-058 链接与图片资源工具：行内 md 链接目标的双向编解码、nova-asset 协议 URL 的组解。
 * 与 Rust 侧 index.rs（MD_LINK_RE / percent_decode）/ vault.rs（md_encode_target）同一语义：
 * 编码只覆盖会破坏 md 链接形状或归一化的字符（空格 ( ) # %），解析永远双格式兼容。
 */

/** nova-asset 协议的自定义来源（Windows/WebView2 形态；CSP img-src 同步放行） */
export const ASSET_ORIGIN = 'http://nova-asset.localhost'

/**
 * md 链接目标写入编码：空格/括号/井号/百分号转 %XX，其余（含中文）原样保留。
 * 与 Rust vault.rs::md_encode_target 同一最小集合。
 */
export function encodeMdTarget(path: string): string {
  return path.replace(/[ ()#%]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

/** decodeURIComponent 的容错版：非法序列原样返回，不抛异常 */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * 行内 md 链接 href 的库内判定（PRD 边界）：排除 http(s)、nova-asset、data:、mailto 等协议来源、
 * 绝对路径（`/`、盘符、反斜杠）与非 `.md` 扩展名；返回归一化目标（剥 `.md`，保留 `#锚点`）。
 */
export function mdHrefTarget(href: string): string | null {
  const decoded = safeDecode(href)
  const lower = decoded.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://') || /^[a-z][a-z0-9+.-]*:/.test(lower)) return null
  const path = decoded.split('#')[0] ?? ''
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes(':')) return null
  if (path.split('/').some(seg => seg === '' || seg.startsWith('.'))) return null
  return /\.md$/i.test(path) ? path.slice(0, -3) + decoded.slice(path.length) : null
}

/**
 * 编辑器内的相对图片 src 判定：`![](x.png)` / `![](attachments/a.png)` 这类库内相对路径
 * （data:/blob:/http(s)/nova-asset/绝对路径不走转换）。
 */
export function isRelativeImageSrc(src: string): boolean {
  const s = src.trim()
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') || s.startsWith('#')) return false
  const ext = s.split('#')[0]?.split('?')[0]?.split('.').pop() ?? ''
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'].includes(ext.toLowerCase())
}

/** 库内相对路径 → nova-asset URL（协议按段编码；`?v=` 是替换后的缓存戳，序列化前剥掉） */
export function toAssetUrl(rel: string, bust = false): string {
  const enc = rel
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
  return `${ASSET_ORIGIN}/${enc}${bust ? `?v=${Date.now()}` : ''}`
}

/** nova-asset URL → 库内相对路径（剥协议与 `?v=`、百分号解码）；非协议 URL 原样返回 */
export function decodeAssetUrl(url: string): string {
  const i = url.indexOf(ASSET_ORIGIN)
  if (i < 0) return url
  const raw = url.slice(i + ASSET_ORIGIN.length).split('#')[0] ?? ''
  const path = raw.split('?')[0] ?? ''
  return safeDecode(path).replace(/^\/+/, '')
}

/** URL 里的 nova-asset 引用（`](url)` 与 `src="url"` 两种形状共用一条正则） */
export const ASSET_URL_RE = /https?:\/\/nova-asset\.localhost\/[^"\s)<>]+/g

/** 序列化前的反向转换：文档里的 nova-asset URL 全部还原为库内相对路径（Markdown 仍是事实来源） */
export function stripAssetUrls(markdown: string): string {
  return markdown.replace(ASSET_URL_RE, u => decodeAssetUrl(u))
}
