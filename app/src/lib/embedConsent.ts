/**
 * S18 / `18` §7：非本机向量端点「整库建索引」前的一次性确认。
 * 语义索引会把库内全部笔记的切片文本（含标题路径）送往向量服务：本机（回环）地址直接放行，
 * 非本机地址在首次建索引前弹一次确认，选择持久化（localStorage），之后不再问；
 * 拒绝 = 永不自动建索引（可以随时改配置或清 localStorage 重新选择）。
 * 只拦「整库向量化」；单条查询的向量（语义搜索时只发查询本身）不在此门内。
 */

const KEY = 'nova.embedRemoteConsent.v1'

export type RemoteIndexConsent = 'granted' | 'denied'

export function remoteIndexConsent(): RemoteIndexConsent | null {
  try {
    const v = localStorage.getItem(KEY)
    return v === 'granted' || v === 'denied' ? v : null
  } catch {
    return null
  }
}

export function setRemoteIndexConsent(v: RemoteIndexConsent): void {
  try {
    localStorage.setItem(KEY, v)
  } catch {
    // 写不进去（隐私模式等）：退化为每次会话都问一次，可接受
  }
}

/** 地址的主机名（`[::1]:8080` 取 `::1`），与 Rust `provider::host_of` 同语义 */
function hostOf(url: string): string {
  const authority = url.split('://')[1] ?? ''
  const hostPart = authority.split(/[/?#]/)[0] ?? ''
  return hostPart.startsWith('[') ? hostPart.slice(1, hostPart.indexOf(']')) : hostPart.replace(/:[^:]*$/, '')
}

/** 本机地址判定（localhost / 127.0.0.0/8 / ::1），与 Rust `is_loopback` 同语义：整个主机段必须是回环地址本身 */
export function isLoopbackUrl(url: string): boolean {
  const host = hostOf(url)
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** 要不要弹确认：配置了远端向量模型、端点非本机、且还没做过选择 */
export function needsRemoteIndexAsk(st: { base_url?: string; embed_model?: string }): boolean {
  if (!st.embed_model?.trim() || !st.base_url) return false
  if (isLoopbackUrl(st.base_url)) return false
  return remoteIndexConsent() === null
}

/** 整库建索引现在是否被允许：本机 / 内置模型永远允许；远端端点只在用户明确同意过（granted）后允许 */
export function remoteIndexAllowed(st: { base_url?: string; embed_model?: string }): boolean {
  if (!st.embed_model?.trim() || !st.base_url) return true
  if (isLoopbackUrl(st.base_url)) return true
  return remoteIndexConsent() === 'granted'
}
