import { utilityProcess, type UtilityProcess } from 'electron'
import path from 'node:path'

/**
 * T-111 工作流脚本沙箱（主进程侧）：automation 引擎的 script 节点经 sidecar 事件桥发来
 * `workflow-script-request`（{ id, script, allowed_domains, timeout_secs }），这里起
 * utilityProcess 子进程（workflow-sandbox-worker：vm 语境 + 白名单 fetch + readability）跑脚本，
 * 结果带 id 经 `__workflow_script_complete`（B4：`__` 前缀 = 壳内部命令）invoke 回 sidecar。
 * 超时杀进程（60s 上限）；并发帽防一批运行把机器拉满。
 */

const SCRIPT_TIMEOUT_MS = 60_000
const SCRIPT_SIZE_MAX = 200_000
const MAX_CONCURRENT = 4

const running = new Map<string, UtilityProcess>()

/** sidecar 事件入口（index.ts 的 onEvent 钩子接入）：非脚本事件原样忽略 */
export function handleSidecarEvent(
  event: string,
  payload: unknown,
  invoke: (cmd: string, params: Record<string, unknown>) => Promise<unknown>,
): void {
  if (event !== 'workflow-script-request') return
  void runScript(payload as { id?: string; script?: string; allowed_domains?: unknown; timeout_secs?: unknown }, invoke)
}

function runScript(
  req: { id?: string; script?: string; allowed_domains?: unknown; timeout_secs?: unknown },
  invoke: (cmd: string, params: Record<string, unknown>) => Promise<unknown>,
): void {
  const fail = (error: string) => {
    void invoke('__workflow_script_complete', { id: req.id ?? '', ok: false, output: null, error }).catch(() => {})
  }
  if (!req.id || typeof req.script !== 'string' || req.script.length > SCRIPT_SIZE_MAX) {
    fail('脚本请求无效')
    return
  }
  if (running.size >= MAX_CONCURRENT) {
    fail('脚本沙箱繁忙（并发超限），稍后重试')
    return
  }
  const timeoutMs =
    typeof req.timeout_secs === 'number' && req.timeout_secs > 0 ? Math.min(req.timeout_secs * 1000, SCRIPT_TIMEOUT_MS) : SCRIPT_TIMEOUT_MS
  // 内存帽 256MB（V8 堆超限 = RangeError → error 回传）；每脚本一个进程，跑完即杀
  const child = utilityProcess.fork(path.join(__dirname, 'workflow-sandbox-worker.js'), [], {
    execArgv: ['--max-old-space-size=256'],
    stdio: 'inherit',
  })
  running.set(req.id, child)
  let done = false
  const cleanup = () => {
    done = true
    clearTimeout(timer)
    running.delete(req.id!)
  }
  const timer = setTimeout(() => {
    if (done) return
    child.kill()
    // exit 回调在 cleanup 后 sees running.delete 失败 → 兜底不会重复报错；这里主动报超时
    cleanup()
    fail(`脚本执行超时（超过 ${Math.round(timeoutMs / 1000)}s，已终止）`)
  }, timeoutMs)
  child.on('message', (msg: unknown) => {
    if (done) return
    const m = msg as { id?: string; ok?: boolean; output?: unknown; error?: string }
    if (m?.id !== req.id) return
    cleanup()
    child.kill()
    void invoke('__workflow_script_complete', { id: req.id, ok: Boolean(m.ok), output: m.output ?? null, error: String(m.error ?? '') }).catch(() => {})
  })
  child.on('exit', () => {
    if (done) return
    cleanup()
    fail('脚本进程异常退出（可能崩溃或被系统终止）')
  })
  child.postMessage({ id: req.id, script: req.script, domains: Array.isArray(req.allowed_domains) ? req.allowed_domains.map(String) : [] })
}
