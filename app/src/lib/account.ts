/**
 * 账号域的纯逻辑（W3a / ADR-049 / PRD 第 7 项）：状态机、错误归类、401 重试封装。
 * 不 import backend / store（node --test 直跑；后端接线在 store.ts）。
 * PRD 字段表：account.state ∈ {logged_out, logged_in}，只影响云服务（ADR-042：本地永续免登录）。
 */

export type AccountStatus = 'logged_out' | 'logged_in'

export interface AccountState {
  state: AccountStatus
  email: string | null
  /** 注销 7 天冷静期中（PRD 状态流转：申请 → 7 天可撤销 → 到期删云端数据；本地库不受影响） */
  pending_deletion: boolean
  /** 冷静期到期时间（ISO 8601，服务端 purge_at） */
  purge_at: string | null
}

export const LOGGED_OUT: AccountState = { state: 'logged_out', email: null, pending_deletion: false, purge_at: null }

export type AccountEvent =
  | { type: 'login_success'; email: string }
  | { type: 'logged_out' }
  /** 令牌失效需重登（Rust 侧刷新失败后返回 NEED_RELOGIN） */
  | { type: 'session_expired' }
  | { type: 'deletion_pending'; purge_at: string }
  | { type: 'deletion_cancelled' }

/** 状态机：注销/撤销只在登录态生效；登录成功即全新会话（冷静期状态由服务端另行确认） */
export function reduceAccount(s: AccountState, e: AccountEvent): AccountState {
  switch (e.type) {
    case 'login_success':
      return { state: 'logged_in', email: e.email, pending_deletion: false, purge_at: null }
    case 'logged_out':
    case 'session_expired':
      return LOGGED_OUT
    case 'deletion_pending':
      return s.state === 'logged_in' ? { ...s, pending_deletion: true, purge_at: e.purge_at } : s
    case 'deletion_cancelled':
      return s.state === 'logged_in' ? { ...s, pending_deletion: false, purge_at: null } : s
  }
}

// ---------- 错误归类：IPC 错误可能是 Rust 序列化的 AccountError 对象，也可能是字符串 ----------

export interface AccountErrorShape {
  code: string
  message: string
  /** AUTH_DEVICE_LIMIT 时服务端带回的已绑定设备列表（引导解绑） */
  devices?: AccountDevice[]
}

export interface AccountDevice {
  id: string
  name: string
  platform: string
  last_active_at: string
  created_at: string
  current: boolean
}

export function classifyAccountError(e: unknown): AccountErrorShape {
  if (e && typeof e === 'object' && 'code' in e && 'message' in e) {
    const src = e as { code: unknown; message: unknown; devices?: unknown }
    const out: AccountErrorShape = { code: String(src.code), message: String(src.message) }
    if (Array.isArray(src.devices)) out.devices = src.devices as AccountDevice[]
    return out
  }
  return { code: 'UNKNOWN', message: e instanceof Error ? e.message : String(e) }
}

/** 会话已终止（Rust 侧刷新失败），前端据此置 logged_out 并提示重登 */
export const isAuthExpired = (e: unknown): boolean => classifyAccountError(e).code === 'NEED_RELOGIN'

/**
 * 设备超限（AUTH_DEVICE_LIMIT）时服务端带回的已绑定设备列表：
 * 登录被 409 拒时据此在登录表单下方渲染解绑引导面板（ADR-049：超出阻止新登录并提示解绑，不踢旧设备）。
 * 非超限错误或列表为空 → null（不渲染面板）。
 */
export function devicesFromLimit(e: unknown): AccountDevice[] | null {
  const err = classifyAccountError(e)
  if (err.code !== 'AUTH_DEVICE_LIMIT' || !err.devices?.length) return null
  return err.devices
}

// ---------- 401 自动 refresh 重试一次的封装 ----------
// 账号 HTTP 全在 Rust 侧执行，authed_call 对每次请求已内置「401 → 刷新一次 → 重试一次」；
// 这层封装兜住跨命令的会话过期（并预留给 W3b 分享等 WebView 直连场景），refresh 失败即放弃。

export async function authedCall<T>(op: () => Promise<T>, refresh: () => Promise<unknown>): Promise<T> {
  try {
    return await op()
  } catch (e) {
    if (!isAuthExpired(e)) throw e
    await refresh()
    return await op()
  }
}

// ---------- 权益感知（PRD 2026-12-05）：设置·账号组三只读行的展示模型 ----------
// 判定唯一来源 = GET /v1/entitlements 响应；这里是全客户端唯一允许的展示映射，
// 之外禁止散落付费判断（前端零付费逻辑：展示 = API 字段直译，缺失字段一律 `--`）。

/** GET /v1/entitlements 响应（字段名 = 服务端原样，前端不改） */
export interface Entitlements {
  plan: string
  subscription_status: string | null
  current_period_end: string | null
  hosted_ai: { enabled: boolean; reason: string | null }
  credits: { balance: number; period_key: string; granted: number; used: number }
}

export interface EntitlementRow {
  id: 'plan' | 'hosted_ai' | 'credits'
  label: string
  value: string
}

/**
 * API 响应 → 三行（套餐 / 托管云端 AI / 本期积分）。响应为 null（拉取中/任何失败）或字段缺失
 * → 该行 `--`。hosted_ai.reason 是服务端文案原样透传（禁前端改写）；enabled 为真时 reason 不展示。
 */
export function entitlementRows(e: Entitlements | null): EntitlementRow[] {
  const plan = e ? (e.plan === 'pro' ? 'Pro' : e.plan === 'free' ? 'Free' : '--') : '--'
  const ai =
    e && typeof e.hosted_ai?.enabled === 'boolean'
      ? e.hosted_ai.enabled
        ? '可用'
        : typeof e.hosted_ai.reason === 'string' && e.hosted_ai.reason !== ''
          ? e.hosted_ai.reason
          : '--'
      : '--'
  const credits =
    e && Number.isFinite(e.credits?.balance) && Number.isFinite(e.credits?.used)
      ? `余 ${e.credits.balance}（本期已用 ${e.credits.used}）`
      : '--'
  return [
    { id: 'plan', label: '套餐', value: plan },
    { id: 'hosted_ai', label: '托管云端 AI', value: ai },
    { id: 'credits', label: '本期积分', value: credits },
  ]
}

/**
 * 权益拉取封装：任何失败（离线/超时/5xx/401 终态/响应异常）→ null（三行静默 `--`），
 * 从不抛出、不产生任何提示（PRD §3：零弹窗零 accMsg）。onAuthExpired 供接线层在
 * NEED_RELOGIN 时同步账号镜像（既有「清会话停手」语义），本函数仍返回 null。
 */
export async function fetchEntitlements(
  op: () => Promise<Entitlements>,
  onAuthExpired?: (e: unknown) => void,
): Promise<Entitlements | null> {
  try {
    return await op()
  } catch (e) {
    if (onAuthExpired && isAuthExpired(e)) onAuthExpired(e)
    return null
  }
}
