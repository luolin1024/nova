// 一条命令起开发双进程：app/ 的 vite(:1420，renderer 热更新) + electron-vite dev
// （main/preload 改动自动重启壳）。前端单一源：vite 直接跑在 app/，不拷贝不构建。
// 用法：cd desktop && pnpm dev    （可选 NOVA_CORE_CMD=... pnpm dev 接 sidecar；
// 缺省无 sidecar = 页面壳 + invoke 显式错误面）
import { spawn } from 'node:child_process'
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

console.log('[dev] 启动 app 前端 vite（:1420）...')
const vite = sh(`pnpm --dir "${appDir}" exec vite`)
let electronStarted = false

const startElectron = () => {
  if (electronStarted) return
  electronStarted = true
  console.log('[dev] 启动 Electron 壳（electron-vite dev）...')
  const ev = sh('pnpm exec electron-vite dev', {
    cwd: desktop,
    env: { ...process.env, ELECTRON_RENDERER_URL: VITE_URL },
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
