// 全局收尾：只杀本套件 spawn 的 pid（登记于 run-review/e2e/pids.json）。禁杀非自建进程。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

// 仓库根按本文件位置解析（曾硬编码 navo 旧路径，改名 nova 后收尾失效）
const ROOT = path.resolve(__dirname, '../..')
const PIDS = path.join(ROOT, 'verify', 'run-review', 'e2e', 'pids.json')

export default async function () {
  if (!fs.existsSync(PIDS)) return
  let entries: { pid: number }[] = []
  try { entries = JSON.parse(fs.readFileSync(PIDS, 'utf8')) } catch { return }
  for (const { pid } of entries) {
    try { spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }) } catch {}
  }
  await new Promise(r => setTimeout(r, 3000))
  fs.rmSync(PIDS, { force: true })
}
