// 运行：node --test src/lib/mcp.test.ts
// MCP 客户端（N3a）前端纯逻辑：类型、状态机映射、地址校验（与 Rust HttpTransport 同规则）、确认弹窗摘要。
// Rust 权威实现在 app/src-tauri/src/mcp/；这里只做展示与输入校验，规则不一致时以后端为准。

export type McpGrant = '' | 'read' | 'write' | 'deny'

/** 每个外部 Server 的配置（与 Rust McpServerConfig 一一对应） */
export interface McpServerConfig {
  name: string
  /** `stdio` | `http` */
  transport: string
  /** stdio：可执行文件（argv 数组启动，后端禁 shell） */
  command: string
  args: string[]
  /** http：地址（仅 https 与本机回环 http） */
  url: string
  /** stdio 子进程环境变量；后端白名单传递。落盘 DPAPI 加密（T-20），界面编辑的始终是明文 */
  env: Record<string, string>
  enabled: boolean
  /** 每工具授权：`read` / `write` / `deny`；缺失 = 未授权（默认拒绝） */
  allowed_tools: Record<string, string>
}

export interface McpToolView {
  name: string
  description: string
  grant: McpGrant
  /** 工具描述/schema 与审批时不一致（T-19）：授权已作废，需重新授权 */
  schema_changed: boolean
}

/** 设置页的一条 Server 视图：配置 + 状态机 + 工具授权 */
export type McpServerView = McpServerConfig & {
  state: 'stopped' | 'starting' | 'discovering' | 'ready' | 'degraded' | 'failed'
  detail: string
  /** 协商版本：2026-07-28 / 2025-11-25（回退可见，14 号 §2.2） */
  version: string
  tools: McpToolView[]
}

/** 写确认弹窗的事件负载（`mcp-confirm`） */
export interface McpConfirmEvent {
  request_id: number
  server: string
  tool: string
  arguments: unknown
}

/** 状态机 → 界面文案（14 号 §4 状态机） */
export const STATE_LABEL: Record<McpServerView['state'], string> = {
  stopped: '未连接',
  starting: '启动中',
  discovering: '协商中',
  ready: '已连接',
  degraded: '不稳定',
  failed: '失败',
}

export function stateLabel(state: string): string {
  return STATE_LABEL[state as McpServerView['state']] ?? state
}

/** 状态徽章配色（24 号语义色）：ready 强调、degraded 警告、failed 危险、其余弱化 */
export function stateBadgeClass(state: string): string {
  switch (state) {
    case 'ready':
      return 'text-accent-ink'
    case 'degraded':
      return 'text-warning'
    case 'failed':
      return 'text-danger'
    default:
      return 'text-faint'
  }
}

/** 授权开关的三态文案 */
export function grantLabel(grant: McpGrant): string {
  switch (grant) {
    case 'read':
      return '允许（读）'
    case 'write':
      return '允许（写·每次确认）'
    case 'deny':
      return '拒绝'
    default:
      return '未授权'
  }
}

/** 地址校验：https 任意；http 仅本机回环（localhost / 127.0.0.0/8 / [::1]），与 Rust 同规则 */
export function urlError(url: string): string | null {
  const v = url.trim()
  if (!v) return '不能为空'
  if (v.startsWith('https://')) return null
  if (!v.startsWith('http://')) return '地址要以 http:// 或 https:// 开头'
  const authority = v.slice('http://'.length).split('/')[0] ?? ''
  const host = authority.startsWith('[') ? (authority.split(']')[0] ?? '').slice(1) : authority.split(':')[0] ?? ''
  const loopback = host === 'localhost' || /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.test(host) || host === '::1'
  return loopback ? null : 'http 地址只允许本机回环（127.0.0.1 / localhost）；公网请用 https'
}

export function commandError(command: string): string | null {
  return command.trim() ? null : '不能为空'
}

export function emptyServer(): McpServerConfig {
  return { name: '', transport: 'stdio', command: '', args: [], url: '', env: {}, enabled: true, allowed_tools: {} }
}

/** env 编辑框的多行文本（KEY=VALUE 每行一条）→ 记录；空行与没有 = 的行忽略 */
export function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    const key = line.slice(0, at).trim()
    const value = line.slice(at + 1).trim()
    if (key && value) env[key] = value
  }
  return env
}

export function envToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}

/** args 编辑框：按空白拆分（引号包起来的算一段） */
export function parseArgLines(text: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

export function argsToText(args: string[]): string {
  return args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')
}

/** 确认弹窗的参数摘要 JSON：截断到 600 字符 */
export function summarizeArgs(args: unknown): string {
  let text: string
  try {
    text = JSON.stringify(args, null, 2) ?? String(args)
  } catch {
    text = String(args)
  }
  return text.length > 600 ? `${text.slice(0, 600)}\n…（已截断）` : text
}
