/**
 * hub_fetch 的目标校验（信任边界：renderer 传来的 URL 不可直取内网）。
 * 独立成无 electron 依赖的模块：node --test 可直测（native.ts 引 electron 进不来 node）。
 * ponytail: 只拒 https 协议外与私网字面量/保留主机名——DNS 重绑定窗口与跳转回落内网未堵
 * （与 nova-core webfetch T-34 已登记口径同级，公网源场景够了；要堵需自定义解析器客户端）。
 */

/** 校验通过返回 URL 对象，失败抛中文错误（信息中心面板直接 toast） */
export function hubFetchTarget(url: string): URL {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error('hub_fetch：URL 不合法')
  }
  if (u.protocol !== 'https:') throw new Error('hub_fetch：仅允许 https')
  if (isBlockedHost(u.hostname)) throw new Error('hub_fetch：拒绝内网/保留地址')
  return u
}

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^169\.254\./, /^0\./, /^172\.(1[6-9]|2\d|3[01])\./]

/** 主机名是否内网/保留（IPv4 字面量按私网段拒；IPv6 字面量与本地后缀一律拒——公网订阅源都是域名） */
export function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  if (!h) return true
  if (h.includes(':')) return true // IPv6 字面量（::1、fc00::/7 等）
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  return PRIVATE_V4.some(re => re.test(h))
}
