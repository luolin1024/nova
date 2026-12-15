import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { collectChannelIds, parseSidecarLine, pickStreamTarget, resolveMethod, serializeRequest, streamKeyOfParams, type SidecarErr } from './protocol.ts'

/** NOVA_CORE_CMD 缺省时的显式错误面（页面壳照常渲染，invoke 一律收到这句） */
export const ABSENT_HINT =
  'nova-core sidecar 未配置：设 NOVA_CORE_CMD 指向 nova-core 可执行文件' +
  '（cargo 产物在 app/src-tauri/target/debug/nova-core[.exe]；回环验证可用 node verify/desktop-echo-stub.mjs）'

export type SidecarStatus = 'absent' | 'starting' | 'started' | 'restarting' | 'down' | 'exited'

export interface SidecarDeps {
  /** NOVA_CORE_CMD；缺省 = 显式错误面（不 spawn） */
  cmd: string | undefined
  /** NOVA_CORE_ARGS 空格拆分的启动参数 */
  args: string[]
  /** 传给 sidecar 的完整环境（含 NOVA_HOME / NOVA_CORE_ALLOW_ROOT） */
  env: NodeJS.ProcessEnv
  /** 请求总时长超时毫秒（响应收敛即止；流式事件命中即滚动续期，慢推理不被硬砍）；0 = 关闭 */
  timeoutMs: number
  /** sidecar 全局事件（vault-index-progress / doc.saved / automation-event 等）→ 事件总线 */
  onEvent(event: string, payload: unknown): void
  /** 生命周期状态（日志 + nova-core-status 事件广播） */
  onStatus(status: SidecarStatus, detail?: string): void
  /** 流式投递目标（单窗壳：主窗口 webContents） */
  channelTarget(): Electron.WebContents | undefined
}

interface Pending {
  /** 请求序号（流式滚动续期重设 timer 时定位自己） */
  id: number
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: NodeJS.Timeout | undefined
  /** sidecar 方法名（ai-stream / ai-relay 通知按它在途请求路由） */
  method: string
  /** 流键（请求参数 streamKey 原样回带在事件 payload.stream_key，并发双流按键路由） */
  streamKey: number
  /** 本次 invoke 携带的 Channel 回调 id（前端 onEvent 参数） */
  cbids: number[]
  /** 已投递流消息条数（api Channel 的 index 合同） */
  streamIndex: number
}

/** 30s 内崩溃重启的最大次数，超过则停（nova-core-status: down），下次 invoke 再拉起 */
const MAX_RAPID_RESTARTS = 5
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000]
const STABLE_MS = 30_000

/** -32001 壳依赖 → 「需桌面壳支持」文案；-32000 业务错误 → 结构化 err.data 原样 reject（Tauri invoke reject 同形状） */
export function mapError(err: SidecarErr): unknown {
  if (err.code === -32001) return `需要桌面壳支持（阶段 1 收编）：${err.message}`
  // 账号域 Result<_, AccountError> 经 to_acct 把 E 序列化进 err.data（{code,message,devices?}）：
  // 原样上抛供前端 classifyAccountError 按 code 分支（409 设备超限解绑面板等）；message 同在其中，
  // 纯文本展示路径取 e.message 即可。纯 Err(String) 无 data → message 字符串透传（行为不变）。
  const d = err.data
  if (d && typeof d === 'object' && 'code' in d && typeof d.code === 'string' && 'message' in d && typeof d.message === 'string') {
    return d
  }
  return err.message
}

/**
 * nova-core sidecar 生命周期 + stdio 行协议会话：
 * spawn（NOVA_CORE_CMD 可配）→ 行解析（protocol.ts，dispatch.rs 合同）→
 * 请求关联/总时长超时（流式滚动续期）→ 流事件路由（ai-stream/ai-relay → 在途请求的 Channel 回调）→
 * 崩溃重启（退避 + 连续崩溃熔断）。
 */
export class Sidecar {
  private child: ChildProcessWithoutNullStreams | null = null
  private seq = 0
  private pending = new Map<number, Pending>()
  private restarts = 0
  private startedAt = 0
  private quitting = false
  private restartTimer: NodeJS.Timeout | undefined
  private deps: SidecarDeps

  constructor(deps: SidecarDeps) {
    this.deps = deps
  }

  /** 发起一次 invoke；sidecar 未配置/熔断时会先尝试拉起，仍不可用则抛显式错误 */
  async invoke(cmd: string, params: unknown): Promise<unknown> {
    if (!this.deps.cmd) {
      this.deps.onStatus('absent')
      throw new Error(ABSENT_HINT)
    }
    if (!this.ensureAlive()) {
      throw new Error(`nova-core 连续崩溃 ${this.restarts} 次，已停止自动重启；重试将再次拉起（NOVA_CORE_CMD=${this.deps.cmd}）`)
    }
    const id = ++this.seq
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const p: Pending = {
      id,
      resolve,
      reject,
      timer: undefined,
      method: resolveMethod(cmd),
      streamKey: streamKeyOfParams(params),
      cbids: collectChannelIds(params),
      streamIndex: 0,
    }
    p.timer = this.deps.timeoutMs > 0 ? setTimeout(() => this.timeout(id), this.deps.timeoutMs) : undefined
    this.pending.set(id, p)
    this.write(serializeRequest(id, p.method, params))
    return promise
  }

  /** 退出前收尾（app will-quit） */
  shutdown(): void {
    this.quitting = true
    clearTimeout(this.restartTimer)
    if (this.child) {
      this.child.removeAllListeners('exit')
      this.child.kill()
      this.child = null
    }
  }

  private ensureAlive(): boolean {
    if (this.child) return true
    this.restarts = 0
    return this.spawn() !== null
  }

  private spawn(): ChildProcessWithoutNullStreams | null {
    this.deps.onStatus('starting')
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.deps.cmd!, this.deps.args, {
        env: this.deps.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      // spawn 同步失败（如路径不存在）；异步失败（ENOENT）走 error 事件
      this.deps.onStatus('down', `spawn 失败：${e instanceof Error ? e.message : String(e)}`)
      return null
    }
    child.on('error', (e) => {
      // 异步 spawn 失败（ENOENT 等）：配置面错误，不进崩溃重启循环
      if (!this.child) return
      this.child = null
      this.failPending(new Error(`NOVA_CORE_CMD=${this.deps.cmd} 不可执行：${e.message}`))
      this.deps.onStatus('down', e.message)
    })
    // 崩溃瞬间在途 invoke 的写/读收 EPIPE：pipe 流无 'error' 监听 = 未捕获异常击穿主进程
    // （全窗口齐灭）。spawn 只注册了 child.on('error')，三条 pipe 各挂兜底：记日志不抛。
    for (const name of ['stdin', 'stdout', 'stderr'] as const) {
      child[name].on('error', (e: Error) => process.stderr.write(`[nova-core:${name}] ${e.message}\n`))
    }
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => this.onLine(line))
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(`[nova-core:stderr] ${chunk}`))
    child.on('exit', (code, signal) => this.onExit(code, signal))
    this.child = child
    this.startedAt = Date.now()
    return child
  }

  private onLine(line: string): void {
    const msg = parseSidecarLine(line)
    if (!msg) return
    if (msg.kind === 'response') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      this.endStream(p)
      if (msg.ok) p.resolve(msg.result)
      else p.reject(mapError(msg.err ?? { code: -32000, message: 'nova-core 命令失败（无错误详情）' }))
      return
    }
    if (msg.kind === 'event') {
      // 流事件（ai-stream/ai-relay）按键路由到在途请求；未命中（含全局事件）走事件总线
      if (!this.routeStream(msg.event, msg.payload)) this.deps.onEvent(msg.event, msg.payload)
      return
    }
    process.stderr.write(`[nova-core] 未识别 stdout 行：${msg.raw}\n`)
  }

  /** 流事件 → 同方法同键的在途请求（并发双流互不串行，缺口①）。false = 非流事件或无匹配（走事件总线） */
  private routeStream(event: string, payload: unknown): boolean {
    const active = pickStreamTarget(this.pending.values(), event, payload)
    if (!active) return false
    this.renew(active) // 流式命中 = 请求在推进：总时长滚动续期（慢推理 > NOVA_CORE_TIMEOUT_MS 不再被硬砍）
    // 无 Channel 的流请求：续期照走；流增量不落全局总线（旧实现 false 会把它误投 onEvent）
    if (!active.cbids.length) return true
    const wc = this.deps.channelTarget()
    if (!wc) return true
    wc.send('__nova:callback', active.cbids[0], { index: active.streamIndex++, message: payload })
    return true
  }

  /** 总时长 timer 滚动续期；收敛路径（response / timeout / failPending）仍 clearTimeout */
  private renew(p: Pending): void {
    if (this.deps.timeoutMs <= 0) return
    clearTimeout(p.timer)
    p.timer = setTimeout(() => this.timeout(p.id), this.deps.timeoutMs)
  }

  /** 请求收敛时补发 Channel 收尾（{index,end}），renderer 侧 api Channel 不悬挂 */
  private endStream(p: Pending): void {
    const wc = this.deps.channelTarget()
    if (p.cbids.length && wc) wc.send('__nova:callback', p.cbids[0], { index: p.streamIndex, end: true })
  }

  private timeout(id: number): void {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    this.endStream(p)
    p.reject(new Error(`nova-core 请求超时：${this.deps.timeoutMs}ms 无响应或流式停滞（可用 NOVA_CORE_TIMEOUT_MS 调整，0 关闭）`))
  }

  private failPending(error: unknown): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(error)
      this.endStream(p)
      this.pending.delete(id)
    }
  }

  private onExit(code: number | null, signal: string | null): void {
    this.child = null
    this.failPending(new Error(`nova-core 进程退出（code=${code ?? '-'} signal=${signal ?? '-'}）`))
    if (this.quitting) {
      this.deps.onStatus('exited')
      return
    }
    if (Date.now() - this.startedAt > STABLE_MS) this.restarts = 0
    this.restarts++
    if (this.restarts > MAX_RAPID_RESTARTS) {
      this.deps.onStatus('down', `连续崩溃 ${this.restarts} 次，停止自动重启`)
      return
    }
    const delay = BACKOFF_MS[Math.min(this.restarts - 1, BACKOFF_MS.length - 1)]
    this.deps.onStatus('restarting', `第 ${this.restarts} 次，${delay}ms 后拉起`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      if (!this.quitting) this.spawn()
    }, delay)
  }

  private write(line: string): void {
    // 写前查 writable：进程已死/流已毁不再入队；竞态窗口内的 EPIPE 由 spawn 时的 'error' 兜底记日志
    if (!this.child?.stdin.writable) return
    this.child.stdin.write(line + '\n')
  }
}

