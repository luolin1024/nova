import { app, crashReporter } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 崩溃捕获全链（阶段 3）：Tauri 壳 crash.rs 语义的 Electron 对等实现。
 * - crashReporter（进程级）：渲染/主进程真崩溃的 minidump 落 `$NOVA_HOME/logs/crashdumps/`
 *   （Tauri 2.13 无 WebView 崩溃枚举、crashpad 恒空的上游缺口，在 Electron 侧补齐）。
 * - 前端全局错误（B4）：renderer main.tsx 的 unhandledrejection 链 → invoke('log_crash') →
 *   本模块按 crash.rs 行格式落盘：`UTC时间\t<kind>\t<code>\t<detail>`，一条 crash 一行，
 *   detail 换行转义成字面 `\n`；业务日志同步留 `ERROR crash:` 痕（同文件目录 nova.<date>.log）。
 * - 本地明细只落本地（本地优先红线）；上传（telemetry 双门）仍由 sidecar 的 telemetry 面承载。
 */

const MSG_MAX = 512
const STACK_MAX = 2048
/** 每次运行的 crash 总量上限（抛错循环不得无限刷盘），与 crash.rs PER_BOOT_CAP 同值 */
const PER_BOOT_CAP = 200

let written = 0
let logsDir = ''

/** app ready 前调用：crash dump 目录指到 $NOVA_HOME/logs/crashdumps */
export function initCrashReporter(novaHome: string): void {
  logsDir = path.join(novaHome, 'logs')
  app.setPath('crashDumps', path.join(logsDir, 'crashdumps'))
  crashReporter.start({ uploadToServer: false })
}

/** log_crash 命令面（kind 固定 js_error，表外枚举整条丢弃，fail-closed 同 crash.rs） */
export function logCrash(kind: string, code: string, message: string, stack: string): void {
  if (kind !== 'js_error' || (code !== 'error' && code !== 'rejection')) return
  let detail = cut(message, MSG_MAX)
  const st = cut(stack, STACK_MAX)
  if (st) detail += '\\n' + st
  record('js_error', code, detail)
}

/** 正常退出留痕（Tauri RunEvent::ExitRequested 的 user_exit 对等） */
export function recordExit(): void {
  record('exit', 'user_exit', '用户关闭（全部窗口退出）')
}

function record(kind: string, code: string, detail: string): void {
  if (written++ >= PER_BOOT_CAP) return
  const line = `${nowUtc()}\t${kind}\t${code}\t${oneLine(detail)}`
  // crash 明细（本地完整明细）+ 业务日志 ERROR 痕（tracing 通道同口径，s26 双断言）
  append(crashFile('nova-crash'), line)
  append(crashFile('nova'), `${nowUtc()} ERROR crash: crash: ${oneLine(detail)} kind="${kind}" code="${code}"`)
  // 待确认队列（国内口径 T-124）：下次启动弹窗确认后才上报；exit 行不入队（正常关闭不算崩溃）
  if (kind !== 'exit') appendPending(kind, code)
}

/** 待确认崩溃队列：logs/crash-pending.jsonl，每行 {ts,kind,code}；>200 行截断保尾部（防无限增长） */
export function appendPending(kind: string, code: string): void {
  const file = path.join(logsDir, 'crash-pending.jsonl')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
    lines.push(JSON.stringify({ ts: nowUtc(), kind, code }))
    if (lines.length > 200) lines = lines.slice(-200)
    fs.writeFileSync(file, lines.join('\n') + '\n')
  } catch {
    // 队列失败不影响业务与本地明细
  }
}

function crashFile(prefix: string): string {
  // 沿 tracing-appender Rotation::DAILY 命名：nova.<date>.log / nova-crash.<date>.log（本地日期）
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  return path.join(logsDir, `${prefix}.${date}.log`)
}

function append(file: string, line: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, line + '\n')
  } catch {
    // 日志失败不影响业务（crash.rs 同口径）
  }
}

function nowUtc(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z')
}

/** detail 内换行统一转义成字面 `\n`（format_line 同语义） */
function oneLine(detail: string): string {
  return detail.replace(/\r/g, '').replace(/\n/g, '\\n')
}

/** char 边界截断（前端任意文本；按字符数截，不断字） */
function cut(s: string, maxChars: number): string {
  return [...s].length <= maxChars ? s : [...s].slice(0, maxChars).join('')
}
