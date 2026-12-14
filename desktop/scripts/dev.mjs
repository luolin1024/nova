import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
// 一条命令起开发双进程：app/ 的 vite(:1420，renderer 热更新) + electron-vite dev
// （main/preload 改动自动重启壳）。前端单一源：vite 直接跑在 app/，不拷贝不构建。
// 用法：cd desktop && pnpm dev    （可选 NOVA_CORE_CMD=... pnpm dev 接 sidecar；
// 缺省无 sidecar = 页面壳 + invoke 显式错误面）
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.resolve(here, '..')
const appDir = path.resolve(desktop, '..', 'app')
const VITE_URL = 'http://localhost:1420'
const isWin = process.platform === 'win32'

const killTree = (child) => {
  if (!child.pid || child.exitCode !== null) return
  if (isWin) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else child.kill('SIGTERM')
}

const sh = (command, opts = {}) => spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts })
// sidecar 缺省装配：NOVA_CORE_CMD 显式优先；否则落回仓库内 cargo 产物（存在才传，缺产物时
// 保持壳的显式错误面契约——页面壳照常渲染，invoke 收 ABSENT_HINT）
const coreBin = `nova-core${isWin ? '.exe' : ''}`
const coreCmd = process.env.NOVA_CORE_CMD
  ?? (existsSync(path.join(appDir, 'src-tauri', 'target', 'debug', coreBin))
    ? path.join(appDir, 'src-tauri', 'target', 'debug', coreBin)
    : undefined)
console.log(`[dev] sidecar = ${coreCmd ?? '未找到（页面壳显式错误面）'}`)
const vite = sh(`pnpm --dir "${appDir}" exec vite`)
let electronStarted = false

const startElectron = () => {
  if (electronStarted) return
  electronStarted = true
  console.log('[dev] 启动 Electron 壳（electron-vite dev）...')
  const ev = sh('pnpm exec electron-vite dev', {
    cwd: desktop,
    env: { ...process.env, ELECTRON_RENDERER_URL: VITE_URL, ...(coreCmd ? { NOVA_CORE_CMD: coreCmd } : {}) },
    stdio: 'inherit',
  })
  ev.on('exit', (code) => {
    killTree(vite)
    process.exit(code ?? 0)
  })
}

vite.stdout.on('data', (chunk) => {
  const text = chunk.toString()
  if (/(ready in|Local:)/.test(text)) startElectron()
  process.stdout.write(text)
})
vite.stderr.on('data', (chunk) => process.stderr.write(chunk))
vite.on('exit', (code) => {
  if (!electronStarted) {
    console.error(`[dev] vite 退出（code ${code}），Electron 未启动`)
    process.exit(1)
  }
})

const cleanup = () => {
  killTree(vite)
  process.exit(0)
}
process.on('SIGINT', cleanup)
process.on('SIGTERM', cleanup)
