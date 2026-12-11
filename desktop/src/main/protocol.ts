/**
 * nova-core sidecar stdio 行协议 —— 纯函数，无 Electron 依赖（protocol.test.ts 直测）。
 * 合同 = app/src-tauri/src/nova-core/dispatch.rs 头注（RustNovaCore 切片交付，联调以它为准）：
 * - 请求（壳→sidecar，每行一个 JSON）：{"id":N,"method":"<命令名>","params":{...}|null}
 *   参数键 = Tauri 命令参数名（snake_case）：前端 invoke 用 camelCase，壳在这里做
 *   顶层键 camel→snake 转换（Tauri invoke 层原有行为，嵌套载荷保持原样）。
 *   前端 Channel 流式参数以 "__CHANNEL__:<回调id>" 字符串出现（sidecar 忽略，壳用它路由流事件）。
 * - 响应（sidecar→壳）：{"id":N,"ok":true,"result":<值>} / {"id":N,"ok":false,"err":{code,message}}
 *   错误码：-32000 = Tauri Err(String) 业务透传（reject err.message）；
 *   -32001 = 壳依赖（pick_folder/check_update/load_sample_library/ai_local_model_download），
 *   壳映射为「需桌面壳支持」语义（Main 裁定：本切片不实现壳功能）。
 * - 事件（sidecar→壳）：{"event":"<名>","payload":<值>}。ai_stream/ai_relay 的流式增量走
 *   `ai-stream`/`ai-relay` 通知行，payload 顶层带 `stream_key`（请求参数原样回带，dispatch.rs
 *   合同③）——壳按「同方法 + 同键」路由到在途请求的 Channel 回调，并发双流互不串行；
 *   无匹配在途请求的事件丢弃（流不该出现在无请求时）。
 * - 协议铁律（REBUILD-PLAN §2）：无全量端点——列表/树/图谱一律分页+游标（sidecar 侧已实现）。
 */

export const CHANNEL_PREFIX = '__CHANNEL__:'

export type SidecarErr = { code: number; message: string; data?: unknown }

export type SidecarInbound =
  | { kind: 'response'; id: number; ok: boolean; result?: unknown; err?: SidecarErr }
  | { kind: 'event'; event: string; payload?: unknown }
  | { kind: 'unknown'; raw: string }

/** 解析 sidecar 一行 stdout；空行返回 null，无法归类的行原样带回（日志面） */
export function parseSidecarLine(line: string): SidecarInbound | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let msg: unknown
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return { kind: 'unknown', raw: trimmed }
  }
  if (msg && typeof msg === 'object') {
    const m = msg as Record<string, unknown>
    if (typeof m.id === 'number' && typeof m.ok === 'boolean') {
      const rawErr = m.err && typeof m.err === 'object' ? (m.err as SidecarErr) : undefined
      const base = rawErr && typeof rawErr.code === 'number' ? { code: rawErr.code, message: String(rawErr.message ?? '') } : undefined
      // data 仅在 sidecar 真的带回时出现在形状里（无 data 的 err 保持原两键形状，不掺 data:undefined）
      const err = base && rawErr && rawErr.data !== undefined ? { ...base, data: rawErr.data } : base
      return { kind: 'response', id: m.id, ok: m.ok, result: m.result, err }
    }
    if (typeof m.event === 'string') {
      return { kind: 'event', event: m.event, payload: m.payload }
    }
  }
  return { kind: 'unknown', raw: trimmed }
}

/** camelCase → snake_case（顶层参数键；Tauri invoke 层的同名转换） */
export function snakeKey(key: string): string {
  return key.replace(/([A-Z]+)/g, (_, up: string) => `_${up.toLowerCase()}`)
}

/**
 * 前端命令名 → sidecar 方法名。dispatch 以 Tauri 命令原名注册（含 *_authed 与
 * ai_search_notes_authed/ai_create_todo_authed 别名，2026-12-09 集成切片下沉），壳零翻译。
 */
export function resolveMethod(cmd: string): string {
  return cmd
}

/**
 * 流事件名 → 承载它的 sidecar 方法名集合。别名下沉后前端 invoke 的是原名（ai_stream_authed）
 * 或基名（ai_relay）都可能出现在途请求，路由两侧都认。
 */
export const STREAM_EVENT_METHODS: Record<string, string[]> = {
  'ai-stream': ['ai_stream', 'ai_stream_authed'],
  'ai-relay': ['ai_relay'],
}

/** 在途请求的路由身份：sidecar 方法名 + 流键（payload.stream_key 原样回带） */
export interface StreamRoutee {
  method: string
  streamKey: number
}

/** invoke 参数里的流键（顶层 streamKey/streamKey 均收；缺省 0 = 单流语义不变） */
export function streamKeyOfParams(params: unknown): number {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    const p = params as Record<string, unknown>
    const v = typeof p.streamKey === 'number' ? p.streamKey : p.stream_key
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return 0
}

/** 流事件 payload 里的路由键；不带键（非对象/缺失）返回 undefined = 不可路由，丢弃 */
export function streamKeyOfPayload(payload: unknown): number | undefined {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const v = (payload as Record<string, unknown>).stream_key
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return undefined
}

/**
 * 流事件 → 在途请求（并发双流互不串行，缺口①）：同方法（基名或别名）+ payload.stream_key
 * 同键才算命中；不带键或无匹配 = undefined（调用方丢弃该事件，无 FIFO 兜底——兜底正是串扰的来源）。
 */
export function pickStreamTarget<T extends StreamRoutee>(
  pending: Iterable<T>,
  event: string,
  payload: unknown,
): T | undefined {
  const names = STREAM_EVENT_METHODS[event]
  if (!names) return undefined
  const key = streamKeyOfPayload(payload)
  if (key === undefined) return undefined
  for (const p of pending) {
    if (names.includes(p.method) && p.streamKey === key) return p
  }
  return undefined
}

/** 序列化一次请求（invoke 的线格式；params 顶层键转 snake_case） */
export function serializeRequest(id: number, method: string, params: unknown): string {
  let converted = params ?? null
  if (converted && typeof converted === 'object' && !Array.isArray(converted)) {
    converted = Object.fromEntries(
      Object.entries(converted as Record<string, unknown>).map(([k, v]) => [snakeKey(k), v]),
    )
  }
  return JSON.stringify({ id, method, params: converted })
}

/** 深度收集 params 里的 channel 标记（__CHANNEL__:<cbid>），登记流式投递目标用 */
export function collectChannelIds(value: unknown, out: number[] = []): number[] {
  if (typeof value === 'string') {
    if (value.startsWith(CHANNEL_PREFIX)) {
      const n = Number(value.slice(CHANNEL_PREFIX.length))
      if (Number.isInteger(n) && n >= 0 && !out.includes(n)) out.push(n)
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const v of value) collectChannelIds(v, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectChannelIds(v, out)
  }
  return out
}
