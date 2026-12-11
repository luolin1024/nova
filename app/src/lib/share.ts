/**
 * 分享链接纯逻辑（W4 / ADR-051 / PRD 第 9 项）：URL 拼接与状态流转。
 * 不 import backend / store（node --test 直跑）；生产接线在 backend.ts + SharePanel.tsx。
 *
 * SHARE_BASE 占位常量（PRD server.api_base 同规：配置常量注入，负责人后续填真实域名）。
 * CSP 不放开（tauri.conf.json 默认值不动）：分享页是给访客浏览器打开的，客户端 WebView
 * 本期无打开外链的需求；日后确需在 WebView 内打开分享页，再按 ADR-051 决策 3 放开白名单。
 */

/** 分享域名占位常量（ADR-051 决策 3）：负责人填真实分享域名后无需改代码路径 */
export const SHARE_BASE = 'https://share.navo.example.invalid'

/** share id：服务端签发的 128bit hex（32 位，不可猜测不可枚举） */
export function shareIdOk(id: string): boolean {
  return /^[0-9a-f]{32}$/i.test(id)
}

/** 只读分享页 URL：{SHARE_BASE}/s/{id} */
export function shareUrl(id: string): string {
  return `${SHARE_BASE}/s/${id}`
}

/** GET /v1/shares?path=… 的响应形状（与 server routes/share.rs 对应） */
export interface ShareStatusResp {
  id: string | null
}

/**
 * 面板可见状态（PRD 状态流转 active →（撤销）→ revoked 终态）：
 * - none：该笔记当前没有 active 分享 →「创建分享链接」
 * - active：有链接 → 只读 URL + 复制 + 撤销
 * - revoked：刚撤销完的提示态（PRD 文案「该分享链接已撤销。」；再创建即回 active 新链接）
 */
export type ShareView =
  | { phase: 'none' }
  | { phase: 'active'; id: string; url: string }
  | { phase: 'revoked' }

export type ShareEvent =
  /** 打开面板/重查：服务端返回当前 active id（null = 无） */
  | { type: 'query'; id: string | null }
  | { type: 'created'; id: string }
  | { type: 'revoked' }

/** 状态流转纯函数：revoked 是终态展示，仅被新创建覆盖 */
export function reduceShare(prev: ShareView, e: ShareEvent): ShareView {
  switch (e.type) {
    case 'query':
      return e.id && shareIdOk(e.id) ? { phase: 'active', id: e.id, url: shareUrl(e.id) } : { phase: 'none' }
    case 'created':
      return shareIdOk(e.id) ? { phase: 'active', id: e.id, url: shareUrl(e.id) } : prev
    case 'revoked':
      return { phase: 'revoked' }
  }
}

/** 云同步账本形状（仅取软提示要的字段；完整形状在 sync/cloud.ts，类型经 normalizeLedger 保证） */
type LedgerLite = { enabled?: boolean; entries?: Record<string, unknown> } | null

/**
 * 打开面板时的本地软提示（T-86/§4#5）：服务端 NOTE_NOT_SYNCED(404) 是硬门槛，这里只做
 * 开面板前的引导——云同步没开、或该笔记还没同步过（账本无 revision 行）时提前说清。
 * ledger 未知（null = 从未开过同步）时不猜，交由服务端错误文案兜底。返回 null = 无提示。
 */
export function shareGateHint(ledger: LedgerLite, path: string): string | null {
  if (!ledger || typeof ledger !== 'object') return null
  if (!ledger.enabled) return '云同步未开启：先在设置·云同步开启并完成同步，再回来分享。'
  if (!ledger.entries?.[path]) return '该笔记尚未同步到云端：保存并等待自动同步（或手动「立即同步」）后即可分享。'
  return null
}
