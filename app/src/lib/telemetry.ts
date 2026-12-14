import { invoke } from '@tauri-apps/api/core'
import { parseDemo } from './links.ts'

/**
 * M1a 埋点（docs/埋点规范(已迁私).md §3/§4/§7 冻结口径；红线 = product-architecture/18 §12）。
 * 信封 `{schema_ver, install_id, ts, app_ver, os}`，ts 取分钟精度。schema_ver / app_ver / os
 * 由 Rust 编译期常量给出（SCHEMA_VER / CARGO_PKG_VERSION / 编译平台），不经 IPC 传入——
 * JS 侧只组装 install_id / ts / 事件名 / 事件字段（UUID、定长时间戳、表内枚举与分桶，无自由文本）。
 * 共十个事件（M1a 五个 + M1b 的 AI 五个，03 §4 V2/V3 冻结口径）：
 * - `consent_outcome {outcome: granted|denied}` —— 一次性（D-5），拒绝后不再发任何事件
 * - `app_started {library_size_bucket, cold_start_ms_bucket}`
 * - `first_library_setup {origin, library_size_bucket}` —— 每安装一次
 * - `first_index {first_index_done: 0|1, first_index_ms_bucket?}` —— 每安装至多一条（03 §4）：
 *   done=1 附 ms 桶（同 cold_start 口径），done=0 = 索引/open 失败；被杀或中途放弃不发任何事件，
 *   服务端按「有 app_started 无 first_index」识别放弃安装。
 *   同意未决时观察到首索引起点/结果照记照攒（持久化），decide(true) 后补发——
 *   首启顺序是先索引后弹同意框，二次启动的增量索引不得顶替首索引。
 * - `weekly_rollup {week_iso, days_active, closed_loop_days, wako, edits_bucket, link_creates_bucket,
 *    ai_active_days, ai_jumps_bucket, ai_diff_applied_bucket, library_size_bucket, origin_cohort?, ai_mode, sync_active}`
 * - `ai_request {kind: chat|write, outcome: ok|err, provider?, model_family?, duration_bucket}` ——
 *   问答与划线改写各一次；只有 ok 计入活跃天。provider / 模型族由调用方给的 base_url 与模型名
 *   在本地归成冻结枚举，原文不出网（03 §4 的 provider ∈ {local, byok}）
 * - `ai_first_answer {provider?}` —— 每安装至多一条：第一次成功的回答（V2 漏斗的「会话开始」）
 * - `ai_citation_jump {jumps_bucket, open_ms_bucket}` —— 引用回跳（点击→打开耗时）
 * - `ai_diff_decision {decision: applied_all|applied_partial|rejected, blocks_bucket}` —— DiffView 确认结果；
 *   applied 时开 D-3 的 30 分钟后编辑窗口，窗口内保存发 `ai_post_edit {value: 1}`
 * - `weekly_rollup` 的 AI 分支（ai_active_days / ai_jumps_bucket / ai_diff_applied_bucket / ai_mode）
 *   自本版起按真实计数填充（此前恒为 0 / 'none'）
 *
 * 分桶定义（03 §3 已冻结，实现与之一致）：
 * - library_size_bucket：0:<50 1:50–199 2:200–499 3:500–999 4:1000–4999 5:≥5000
 * - cold_start_ms_bucket：0:<1s 1:1–2s 2:2–5s 3:5–15s 4:15–60s 5:>60s（前端入口→设置+库装载完成）
 * - *_count_bucket（编辑/建链/跳转）：0:0 1:1–2 2:3–9 3:10–29 4:30–99 5:≥100（D-4「7 日编辑 ≥3 篇」落在桶 2 下界）
 * - edits_bucket 口径 = 本周编辑过的不同文档数（对齐 D-4 的「篇」），不是保存次数
 *
 * 发送通道：WebView 只计数与组装事件，发送经 Tauri IPC 到 Rust（telemetry_send，src-tauri/src/telemetry.rs）：
 * Rust 按事件表校验事件名与字段（表外直接丢）、独立检查同意状态、端点编译期写死为空即整体 no-op；
 * IPC 不经 CSP，不为此放开 connect-src（B4 底线）。失败丢弃、不重试、无本地队列。
 *
 * 红线自查：默认开、可关（负责人 2026-12-14 修订硬规则 9④；显式拒绝过的用户保持关闭）；
 * 数值只出分桶/0–7 小整数；查询词、文件名、正文、路径零采集
 * （本地状态里路径与链接目标只存 fnv 摘要，用于「新增链接」判定，永不离开设备）。
 */

const MAX_BACKFILL_WEEKS = 26
const PRUNE_DAYS = 14
/** 闭环动作时间窗（D-2 冻结 30 分钟） */
const LOOP_WINDOW_MS = 30 * 60 * 1000
const STORAGE_KEY = 'nova.telemetry.v1'
const PREV_LINKS_CAP = 500

/** 上报端点在 Rust 侧编译期写死（src-tauri/src/telemetry.rs），为空时整体 no-op；WebView 不感知端点 */

// ---------- 分桶与日期（纯函数，node --test 直接覆盖） ----------

export function bucketLib(n: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (n < 50) return 0
  if (n < 200) return 1
  if (n < 500) return 2
  if (n < 1000) return 3
  if (n < 5000) return 4
  return 5
}

export function bucketMs(ms: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (ms < 1000) return 0
  if (ms < 2000) return 1
  if (ms < 5000) return 2
  if (ms < 15000) return 3
  if (ms < 60000) return 4
  return 5
}

/** 计数分桶：0 / 1–2 / 3–9 / 10–29 / 30–99 / ≥100。3 是 D-4 激活阈值（7 日编辑 ≥3 篇）的下界 */
export function bucketCount(n: number): 0 | 1 | 2 | 3 | 4 | 5 {
  if (n <= 0) return 0
  if (n <= 2) return 1
  if (n <= 9) return 2
  if (n <= 29) return 3
  if (n <= 99) return 4
  return 5
}

// ---------- AI 事件的本地归一（M1b，03 §4 V2/V3；原文只在本机用，出网的只有冻结枚举） ----------

export type AiMode = 'none' | 'local' | 'byok' | 'hosted'
export type AiProvider = 'local' | 'byok'
/** ai_config_test 的 result（V2 漏斗）：ok 或 err_code 冻结枚举（与 Rust AiError::code 一致，超时归 conn） */
export type AiTestResult = 'ok' | 'conn' | 'auth' | 'model' | 'server' | 'blocked'

/** 与 Rust `provider::is_loopback` 同语义：localhost / 127.0.0.0/8 / [::1]；整个主机段必须是回环地址本身 */
export function isLoopbackUrl(url: string): boolean {
  const authority = url.split('://')[1] ?? ''
  const hostPart = authority.split(/[/?#]/)[0] ?? ''
  const host = hostPart.startsWith('[') ? hostPart.slice(1, hostPart.indexOf(']')) : hostPart.replace(/:[^:]*$/, '')
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** provider ∈ {local, byok}（03 §4 V2）：本机（回环）地址 = local，否则 BYOK；未知给 null */
export function aiProviderOf(baseUrl: string | undefined | null): AiProvider | null {
  if (!baseUrl) return null
  return isLoopbackUrl(baseUrl) ? 'local' : 'byok'
}

/** 模型族冻结枚举（与 Rust AI_FAMILY_VALUES 逐字一致） */
const AI_FAMILIES = ['qwen', 'deepseek', 'llama', 'gpt', 'claude', 'other'] as const

/** 模型族：模型名本地归成冻结枚举，模型名原文不出网（Rust 侧按同名枚举校验） */
export function aiModelFamilyOf(model: string | undefined | null): (typeof AI_FAMILIES)[number] | null {
  const name = (model ?? '').toLowerCase()
  if (!name) return null
  if (name.includes('qwen')) return 'qwen'
  if (name.includes('deepseek')) return 'deepseek'
  if (name.includes('llama')) return 'llama'
  if (/(^|[^a-z])(gpt|o[134])/.test(name)) return 'gpt'
  if (name.includes('claude')) return 'claude'
  return 'other'
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** UTC 日，'YYYY-MM-DD' */
export function isoDay(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** ISO 周（周一起算），'YYYY-Wnn' */
export function isoWeekKey(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7))
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((t.getTime() - start.getTime()) / 86400000 + 1) / 7)
  return `${t.getUTCFullYear()}-W${pad2(week)}`
}

/** 该 ISO 周的 7 个 UTC 日（周一在前） */
export function weekDates(week: string): string[] {
  const m = /^(\d{4})-W(\d{2})$/.exec(week)
  if (!m) return []
  const jan4 = new Date(Date.UTC(Number(m[1]), 0, 4))
  const monday = new Date(jan4)
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() || 7) - 1) + (Number(m[2]) - 1) * 7)
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday)
    d.setUTCDate(monday.getUTCDate() + i)
    return isoDay(d)
  })
}

export function prevWeekKey(week: string): string {
  const dates = weekDates(week)
  if (!dates.length) return ''
  const d = new Date(dates[0] + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() - 1)
  return isoWeekKey(d)
}

const weekKeyOf = (day: string) => isoWeekKey(new Date(day + 'T00:00:00Z'))

/** 信封 ts：分钟精度（降低时序侧信道，03 §2） */
function toIsoMinute(d: Date): string {
  return `${isoDay(d)}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00Z`
}

/** fnv-1a 32 位：本地摘要用（路径/链接目标不入库不出网），哈希碰撞只会漏计一次计数，无害 */
function fnv(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

// ---------- 状态 ----------

export type TelemetryOrigin = 'opened_existing' | 'created_new' | 'sample_library'

/** 单日计数（UTC）。e=保存次数 l=新增双链 se=搜索/图谱打开后编辑 aj=AI 跳转后编辑；
 * M1b 起：aa=AI 活跃（有成功的 ai_request） jp=引用回跳 da=diff 采纳次数 */
interface DayCount {
  e: number
  l: number
  se: number
  aj: number
  /** M1b 新增；旧存量状态里可能缺，读取处一律 `?? 0` */
  aa: number
  jp: number
  da: number
  /** 当日编辑过的文档摘要（去重），供周口径「不同文档数」 */
  docs: string[]
}

/** localStorage 持久层。文件名/链接目标只以 fnv 摘要存在本地，从不出网（18 §12 禁采清单） */
export interface TlmState {
  v: 1
  install_id: string
  /** 首次初始化日期（UTC），周回填的下界 */
  since: string
  consent: 'granted' | 'denied' | null
  consent_sent: boolean
  setup_sent: boolean
  origin: TelemetryOrigin | null
  /** 首启全量索引已上报（每安装至多一条） */
  first_index_sent: boolean
  /** 首索引结果已观察到但同意未决：攒着，decide(true) 后补发（持久化防「二次启动把增量索引当首索引」） */
  first_index_pend: { ok: boolean; ms: number | null } | null
  /** 最近一次已知的库规模，只进分桶 */
  lib_size: number
  /** 当前 AI 配置模式（M1b）：只进 weekly 的 ai_mode 字段 */
  ai_mode: AiMode
  /** 首次成功回答已上报（ai_first_answer 每安装至多一条，V2 漏斗） */
  first_answer_sent: boolean
  days: Record<string, DayCount>
  sent_weeks: string[]
  prev_links: Record<string, string[]>
}

export interface TelemetryEvent {
  install_id: string
  ts: string
  event: string
  [field: string]: unknown
}

export interface TelemetryIO {
  load(): Partial<TlmState> | null
  save(s: TlmState): void
  /** fire-and-forget：实现必须自带 catch，失败即丢弃（03 §2 失败丢弃不重试） */
  send(e: TelemetryEvent): void
  /** 同意开关同步到 Rust 侧独立门（telemetry_set_enabled），install_id 一并同步
   *  （Rust 侧自发 crash 事件组信封要用）；可选，测试桩不需要 */
  announce?(enabled: boolean, installId: string): void
  now(): Date
  uuid(): string
}

/** 桌面（Tauri）运行时判定；Node 单测无 window，走不进 IPC 分支（invoke 仅在桌面被调） */
const isDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

const defaultIO: TelemetryIO = {
  load() {
    if (typeof localStorage === 'undefined') return null
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '') as Partial<TlmState>
    } catch {
      return null
    }
  },
  save(s) {
    if (typeof localStorage === 'undefined') return
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s))
    } catch {
      // 隐私模式下写不进去：计数退化为会话内存态，可接受
    }
  },
  send(e) {
    if (!isDesktop) return // 浏览器预览 / Node：不进 IPC
    // WebView 只组装 install_id / ts / 事件名 / 事件字段（UUID、定长时间戳、表内枚举与分桶——无自由文本）；
    // 信封的 schema_ver/app_ver/os 由 Rust 编译期常量给出，不经 IPC。
    // IPC 不受 CSP connect-src 约束（B4 不动）；失败丢弃，不重试：本地积压队列会成为侧信道（03 §2）。
    // 注意：IPC 参数名与 Rust 端 telemetry_send 形参逐字一致（camelCase↔snake_case 自动转换），
    // 不一致时 Tauri 报缺参数且被这里的 catch 静默吞掉——改名字段必须两端同改。
    const { install_id, ts, event, ...payload } = e
    void invoke('telemetry_send', {
      installId: install_id,
      ts,
      event,
      payload,
    }).catch(() => {})
  },
  announce(enabled, installId) {
    if (!isDesktop) return
    void invoke('telemetry_set_enabled', { enabled, installId }).catch(() => {})
  },
  now() {
    return new Date()
  },
  uuid() {
    return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)
  },
}

export interface Telemetry {
  /** 首启尚未做出遥测选择（App 启动点据此应用「默认开」：为真即 decide(true)，T-116） */
  needsConsent(): boolean
  /** 应用一次选择（App 启动点对未决者调 decide(true) = 默认开）；granted 时补发积压的 app_started（保持 consent_outcome → app_started 顺序，02 §F1） */
  decide(granted: boolean): void
  enabled(): boolean
  /** 设置里的开关：关闭立即生效并清掉本地计数（保留 consent 记录与 install_id） */
  setEnabled(on: boolean): void
  /** boot 完成时调用；consent 未决时先积压（耗时在调用时刻取样，同意后补发用取样值），granted 后即发 */
  appStarted(librarySize: number): void
  /** 库装载完成时调用；每安装只发一次 first_library_setup。origin 由调用方显式给定（新建库=created_new，示例库=sample_library） */
  libraryOpened(librarySize: number, origin: TelemetryOrigin): void
  /** 首启全量索引开始计时（openVault 成功即调；每安装只在未上报过时生效） */
  indexStarted(): void
  /** vault-index-done：首索引完成，发 first_index_done=1 + 耗时桶 */
  indexDone(): void
  /** 索引/open 失败分支：发 first_index_done=0（不带耗时桶） */
  indexFailed(): void
  /** 保存成功后调用：edit_saved 日计数 + 双链新增判定 + 闭环窗口判定。路径与正文只在本函数内存里用，不出网不落盘 */
  trackSave(path: string, markdown: string): void
  /** 从搜索/图谱打开一篇笔记：记 30 分钟闭环窗口起点（D-2） */
  noteOpen(): void
  /** AI 引用回跳后编辑（M1b 接线，计数器先就位） */
  aiJumpThenEdit(): void
  /** 记录当前 AI 配置模式（M1b）：只影响 weekly 的 ai_mode，不发事件 */
  setAiMode(mode: AiMode): void
  /**
   * 一次 AI 请求（M1b，03 §4 V3）：chat=面板问答，write=划线改写。outcome=ok 才计入活跃天，
   * 且每安装第一条成功回答补发 ai_first_answer。ctx 给了 base_url / 模型名时本地归出
   * provider 与模型族枚举（原文不出网）；没给时 provider 沿用最近 setAiMode 的取值。
   */
  aiRequest(kind: 'chat' | 'write', outcome: 'ok' | 'err', ms: number, ctx?: { base_url?: string; chat_model?: string }): void
  /** 引用回跳：jumps_bucket 为当日累计（含本次），open_ms_bucket 是点击→打开耗时 */
  aiCitationJump(ms: number): void
  /** DiffView 确认结果（M1b，采纳率分子）；applied 时开 D-3 的 30 分钟后编辑窗口 */
  aiDiffDecision(decision: 'applied_all' | 'applied_partial' | 'rejected', blocks: number): void
  /** V2 漏斗：进入设置的 AI 对接分组（每次进入计一次） */
  aiConfigOpened(): void
  /** V2 漏斗：AI 配置保存成功（provider 按保存后的地址归出） */
  aiConfigSaved(baseUrl: string): void
  /** V2 漏斗：测试连接的结果（ok 或 err_code 枚举，不含 URL / Key / 错误原文） */
  aiConfigTest(result: AiTestResult): void
  /** boot 时调用：把已结束的 ISO 周各补一条 weekly_rollup（空白周也发，留存分母需要零周） */
  maybeRollup(): void
}

export function createTelemetry(io: TelemetryIO): Telemetry {
  // 冷启动原点 = 本遥测实例创建时刻（生产 = 模块加载即应用入口；测试 = 可拨动的假时钟）
  const t0 = io.now().getTime()
  let state: TlmState = { v: 1, install_id: io.uuid(), since: '', consent: null, consent_sent: false, setup_sent: false, origin: null, first_index_sent: false, first_index_pend: null, lib_size: 0, ai_mode: 'none', first_answer_sent: false, days: {}, sent_weeks: [], prev_links: {} }
  /** consent 未决时积压 app_started（size + 调用时刻取样的耗时）；denied 则丢弃 */
  let pendingStart: { size: number; coldMs: number } | null = null
  /** 库在本安装里装载过（consent 晚于开库时，decide(true) 要补发 first_library_setup） */
  let libSeen = false
  /** 首索引计时起点（内存态；重启后重新计时，first_index_sent 持久化保证至多一条） */
  let indexStartTs: number | null = null
  /** 闭环窗口起点（内存态，重启丢失只少计不多计） */
  let openWindow: number | null = null
  /** AI 引用回跳窗口（M1b） */
  let aiWindow: number | null = null
  /** AI 应用后的 30 分钟后编辑窗口（D-3，内存态） */
  let diffWindow: number | null = null

  const loaded = io.load()
  if (loaded && loaded.v === 1 && loaded.install_id) state = { ...state, ...loaded } as TlmState
  if (!state.since) {
    state.since = isoDay(io.now())
    io.save(state)
  }

  const granted = () => state.consent === 'granted'
  const dayOf = (day: string): DayCount => (state.days[day] ??= { e: 0, l: 0, se: 0, aj: 0, aa: 0, jp: 0, da: 0, docs: [] })
  const flush = () => io.save(state)

  // 开机即把同意状态同步给 Rust 独立门（后续事件在 Rust 侧也会被校验一次）
  if (state.consent !== null) io.announce?.(granted(), state.install_id)

  const emitStarted = (size: number, coldMs: number) =>
    emit('app_started', {
      library_size_bucket: bucketLib(size),
      cold_start_ms_bucket: bucketMs(coldMs),
    })

  const emitSetup = (size: number, origin: TelemetryOrigin) => {
    state.origin = origin
    state.setup_sent = true
    emit('first_library_setup', {
      origin: state.origin,
      library_size_bucket: bucketLib(size),
    })
  }

  /**
   * 首索引至多一条：done=1 带耗时桶，done=0 不带（03 §4 冻结的独立事件 first_index）。
   * 发送即置 first_index_sent 并清掉攒着的结果。
   */
  const emitFirstIndex = (ok: boolean, ms: number | null) => {
    if (state.first_index_sent) return
    state.first_index_sent = true
    state.first_index_pend = null
    emit('first_index', {
      first_index_done: ok ? 1 : 0,
      ...(ms !== null ? { first_index_ms_bucket: bucketMs(ms) } : {}),
    })
    flush()
  }

  function envelope(event: string, payload: Record<string, unknown>): TelemetryEvent {
    return {
      install_id: state.install_id,
      ts: toIsoMinute(io.now()),
      event,
      ...payload,
    }
  }

  /** consent_outcome 是唯一在 denied 时也发送的事件（D-5：拒绝也记录一次），且整个生命周期只发一条 */
  function sendConsentOutcome(outcome: 'granted' | 'denied'): void {
    if (state.consent_sent) return
    state.consent_sent = true
    try {
      io.send(envelope('consent_outcome', { outcome }))
    } catch {
      // 失败丢弃：一次性事件也不重试、不排队（18 §12 / 03 §2）
    }
    flush()
  }

  function emit(event: string, payload: Record<string, unknown>): void {
    if (!granted()) return
    try {
      io.send(envelope(event, payload))
    } catch {
      // 失败丢弃，不重试：本地积压队列会成为侧信道
    }
  }

  function originCohort(): string | null {
    return state.origin === 'opened_existing' ? 'existing_new' : state.origin === 'created_new' ? 'created_new' : state.origin === 'sample_library' ? 'sample' : null
  }

  function rollupFor(week: string): Record<string, unknown> {
    let active = 0
    let links = 0
    let jumps = 0
    let aiDays = 0
    let applied = 0
    const docs = new Set<string>()
    for (const day of weekDates(week)) {
      const c = state.days[day]
      if (!c) continue
      if (c.e + c.l + c.se + c.aj > 0) active++
      links += c.l
      jumps += c.aj
      // M1b 的 AI 分支：旧存量状态缺字段时按 0 计
      if ((c.aa ?? 0) > 0) aiDays++
      jumps += c.jp ?? 0
      applied += c.da ?? 0
      for (const d of c.docs) docs.add(d)
    }
    const cohort = originCohort()
    return {
      event: 'weekly_rollup',
      week_iso: week,
      days_active: active,
      // M1a 可追踪的动作全是闭环动作，两口径相等；字段按冻结 schema 保留
      closed_loop_days: active,
      wako: active >= 3 ? 1 : 0, // WAKO：一周 ≥3 天每天 ≥1 次闭环动作（01 §7.2）
      edits_bucket: bucketCount(docs.size),
      link_creates_bucket: bucketCount(links),
      ai_active_days: aiDays, // M1b 起按真实计数
      ai_jumps_bucket: bucketCount(jumps),
      ai_diff_applied_bucket: bucketCount(applied),
      library_size_bucket: bucketLib(state.lib_size),
      ...(cohort ? { origin_cohort: cohort } : {}),
      ai_mode: state.ai_mode ?? 'none', // M1b：local / byok 由 AIPanel 按配置归出
      sync_active: 0, // M3 起
    }
  }

  function prune(now: Date): void {
    const cutoff = new Date(now)
    cutoff.setUTCDate(cutoff.getUTCDate() - PRUNE_DAYS)
    const limit = isoDay(cutoff)
    for (const day of Object.keys(state.days)) if (day < limit) delete state.days[day]
    // ponytail: prev_links 整表 FIFO 截断到 500 篇；超长库的「新增链接」判定会漏旧文档，量级可忽略
    const keys = Object.keys(state.prev_links)
    for (const k of keys.slice(0, Math.max(0, keys.length - PREV_LINKS_CAP))) delete state.prev_links[k]
  }

  return {
    needsConsent() {
      return state.consent === null
    },

    decide(gr) {
      state.consent = gr ? 'granted' : 'denied'
      io.announce?.(gr, state.install_id) // 先同步 Rust 门；consent_outcome 本身是同意记录，Rust 对它放行
      sendConsentOutcome(gr ? 'granted' : 'denied')
      if (gr) {
        // 补发沿用 appStarted() 调用时刻取样的耗时，弹窗停留不污染冷启动桶
        if (pendingStart) {
          emitStarted(pendingStart.size, pendingStart.coldMs)
          pendingStart = null
        }
        // consent 晚于开库（首装先开库后被询问）：补发 setup，保持 02 §F1 的事件顺序
        if (libSeen && !state.setup_sent && state.origin) emitSetup(state.lib_size, state.origin)
        // 首索引结果在同意前观察到：此刻补发（与 app_started / first_library_setup 同模式）
        if (state.first_index_pend) {
          emitFirstIndex(state.first_index_pend.ok, state.first_index_pend.ms)
        }
      }
      flush()
    },

    enabled() {
      return granted()
    },

    setEnabled(on) {
      state.consent = on ? 'granted' : 'denied'
      io.announce?.(on, state.install_id)
      if (!on) {
        // 关闭即停发并清理本地计数（03 §1）；consent 记录与 install_id 保留
        state.days = {}
        state.sent_weeks = []
        state.prev_links = {}
      }
      flush()
    },

    appStarted(size) {
      state.lib_size = size
      // 耗时在调用时刻取样：同意弹窗停留多久都不影响这个值
      const coldMs = io.now().getTime() - t0
      if (!granted()) {
        if (state.consent === null) pendingStart = { size, coldMs }
        return
      }
      emitStarted(size, coldMs)
    },

    libraryOpened(size, origin) {
      state.lib_size = size
      state.origin = origin // 记住口径：consent 晚到时 decide(true) 补发用
      libSeen = true
      if (state.setup_sent || !granted()) return
      emitSetup(size, origin)
    },

    indexStarted() {
      // 无论同意与否都记首次索引起点（首启顺序是先索引后弹同意框）；已上报或已攒着结果就不再计
      if (state.first_index_sent || state.first_index_pend) return
      indexStartTs = io.now().getTime()
    },

    indexDone() {
      if (indexStartTs === null || state.first_index_sent || state.first_index_pend) return
      const ms = io.now().getTime() - indexStartTs
      indexStartTs = null
      if (granted()) emitFirstIndex(true, ms)
      else if (state.consent === null) {
        state.first_index_pend = { ok: true, ms } // 同意未决：攒着，decide(true) 后补发
        flush()
      } // denied：丢弃，不发任何事件
    },

    indexFailed() {
      if (state.first_index_sent || state.first_index_pend) return
      indexStartTs = null
      if (granted()) emitFirstIndex(false, null)
      else if (state.consent === null) {
        state.first_index_pend = { ok: false, ms: null }
        flush()
      }
    },

    trackSave(path, markdown) {
      if (!granted()) return
      const now = io.now()
      const c = dayOf(isoDay(now))
      c.e++
      const docDigest = fnv(path)
      if (!c.docs.includes(docDigest)) c.docs.push(docDigest)
      // 闭环：搜索/图谱打开后 30 分钟内的这次保存（D-2）
      if (openWindow !== null && now.getTime() - openWindow <= LOOP_WINDOW_MS) {
        c.se++
        openWindow = null
      }
      if (aiWindow !== null && now.getTime() - aiWindow <= LOOP_WINDOW_MS) {
        c.aj++
        aiWindow = null
      }
      // AI 写入被采纳后的 30 分钟内编辑（D-3）：发一次 ai_post_edit（布尔判定只报「发生了」；
      // 分母由 ai_diff_decision 的 applied 计数给出）
      if (diffWindow !== null && now.getTime() - diffWindow <= LOOP_WINDOW_MS) {
        diffWindow = null
        emit('ai_post_edit', { value: 1 })
      }
      // 双链新增：与该文档上次保存的链接目标摘要集对比，只数新出现的
      const targets = [...new Set(parseDemo(path, markdown).links.map(fnv))].sort()
      const prev = new Set(state.prev_links[docDigest] ?? [])
      let fresh = 0
      for (const t of targets) if (!prev.has(t)) fresh++
      if (fresh) c.l += fresh
      if (targets.length) state.prev_links[docDigest] = targets
      else delete state.prev_links[docDigest]
      prune(now)
      flush()
    },

    noteOpen() {
      if (!granted()) return
      openWindow = io.now().getTime()
    },

    aiJumpThenEdit() {
      if (!granted()) return
      aiWindow = io.now().getTime()
    },

    setAiMode(mode) {
      state.ai_mode = mode
      flush()
    },

    aiRequest(kind, outcome, ms, ctx) {
      if (!granted()) return
      const provider = aiProviderOf(ctx?.base_url) ?? (state.ai_mode === 'local' || state.ai_mode === 'byok' ? state.ai_mode : null)
      const family = aiModelFamilyOf(ctx?.chat_model)
      emit('ai_request', {
        kind,
        outcome,
        ...(provider ? { provider } : {}),
        ...(family ? { model_family: family } : {}),
        duration_bucket: bucketMs(ms),
      })
      const c = dayOf(isoDay(io.now()))
      if (outcome === 'ok') {
        c.aa = (c.aa ?? 0) + 1
        // V2 漏斗的「会话开始」：每安装第一条成功回答，至多一条
        if (!state.first_answer_sent) {
          state.first_answer_sent = true
          emit('ai_first_answer', provider ? { provider } : {})
        }
      }
      flush()
    },

    aiCitationJump(ms) {
      if (!granted()) return
      const c = dayOf(isoDay(io.now()))
      c.jp = (c.jp ?? 0) + 1
      emit('ai_citation_jump', { jumps_bucket: bucketCount(c.jp), open_ms_bucket: bucketMs(ms) })
      flush()
    },

    aiDiffDecision(decision, blocks) {
      if (!granted()) return
      emit('ai_diff_decision', { decision, blocks_bucket: bucketCount(blocks) })
      if (decision !== 'rejected') {
        const c = dayOf(isoDay(io.now()))
        c.da = (c.da ?? 0) + 1
        diffWindow = io.now().getTime() // D-3：apply 后 30 分钟内的保存 → ai_post_edit
      }
      flush()
    },

    aiConfigOpened() {
      emit('ai_config_opened', {})
    },

    aiConfigSaved(baseUrl) {
      const provider = aiProviderOf(baseUrl)
      emit('ai_config_saved', provider ? { provider } : {})
      flush()
    },

    aiConfigTest(result) {
      emit('ai_config_test', { result })
      flush()
    },

    maybeRollup() {
      if (!granted()) return
      const now = io.now()
      const floor = weekKeyOf(state.since)
      let week = prevWeekKey(isoWeekKey(now))
      const pending: string[] = []
      for (let i = 0; i < MAX_BACKFILL_WEEKS && week; i++) {
        if (week < floor) break
        if (!state.sent_weeks.includes(week)) pending.push(week)
        week = prevWeekKey(week)
      }
      for (const w of pending.reverse()) {
        emit('weekly_rollup', rollupFor(w))
        state.sent_weeks.push(w)
      }
      prune(now)
      flush()
    },
  }
}

/** 应用内单例；测试用 createTelemetry 注入假 IO */
export const telemetry = createTelemetry(defaultIO)
