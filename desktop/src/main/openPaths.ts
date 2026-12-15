import { statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** T-115 OS 开路径（argv / second-instance / open-file 同一入口）的过滤与分类结果 */
export interface OpenPaths {
  /** 目录 → 作为库打开（store.openVault 链） */
  dirs: string[]
  /** 文件 → 打开文档（store.openPath 链） */
  files: string[]
}

/**
 * T-115：从启动参数提取要打开的路径。只收「存在的绝对路径」——开关参数（--inspect、
 * -psn_*）、exe 自身、dev 模式的 `.`（相对路径）全部挡掉；挥发性路径（已被删）静默丢弃。
 * 分类在 main 完成（前端不探盘）；Windows 路径大小写不敏感，归一后比对。
 */
export function openPathsFromArgv(argv: string[], exePath: string, appEntry = ''): OpenPaths {
  const exe = path.normalize(exePath).toLowerCase()
  const entry = appEntry ? path.normalize(appEntry).toLowerCase() : ''
  const out: OpenPaths = { dirs: [], files: [] }
  for (const raw of argv) {
    let a = raw
    // Linux %u / 桌面入口按 freedesktop 传 file:// URI：先解成裸路径（非 file 协议丢弃）
    if (/^file:/i.test(a)) {
      try {
        a = fileURLToPath(a)
      } catch {
        continue
      }
    }
    if (a.startsWith('-') || !path.isAbsolute(a)) continue
    if (path.normalize(a).toLowerCase() === exe) continue
    // dev/e2e 冷启动 `electron.exe <entry.js>`：入口脚本是应用自身，不是用户要开的文档
    // （打包版 argv 无该元素，不受影响）。不挡则 routeFile 把入口父目录当库根领养，静默切库。
    if (entry && path.normalize(a).toLowerCase() === entry) continue
    let dir: boolean
    try {
      dir = statSync(a).isDirectory()
    } catch {
      continue
    }
    ;(dir ? out.dirs : out.files).push(a)
  }
  return out
}
/** T-125 任务栏「新建窗口」旗标（setUserTasks 的 args / 二次启动 argv）：精确全词匹配 */
export function isNewWindowArgv(argv: string[]): boolean {
  return argv.includes('--new-window')
}
/** 库根比对用归一（std::path 语义的 Windows 面）：斜杠统一、去尾分隔符、大小写不敏感；
 * posix 只去尾分隔符（大小写敏感）。argv 路径与 renderer 上报的库根都过这里再比对 */
export function normalizeOsPath(p: string): string {
  const unified = process.platform === 'win32' ? p.replace(/\//g, '\\') : p
  const trimmed = unified.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** 文件的父目录（无父级返回自身） */
export function parentDirOf(p: string): string {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  return i > 0 ? p.slice(0, i) : p
}

/** child 是否在 root 库根之内（分隔符接界，前缀同名字目录不算） */
export function isPathUnder(child: string, root: string): boolean {
  const c = normalizeOsPath(child)
  const r = normalizeOsPath(root)
  const sep = process.platform === 'win32' ? '\\' : '/'
  return c !== r && (c + sep).startsWith(r + sep)
}
