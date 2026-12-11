// V22 迁移触发器：打开库一次，让迁移链跑 V21→V22（备份 + tf-index 回填），打印耗时后退出。
// 用法：node migrate-v22.mjs <root> <home> [exe]
import { performance } from 'node:perf_hooks'
import { startCore } from './rpc.mjs'

const root = process.argv[2]
const home = process.argv[3]
const exe = process.argv[4] ?? 'D:/navo-target-qa/debug/nova-core.exe'
if (!root || !home) {
  console.error('用法：node migrate-v22.mjs <root> <home> [exe]')
  process.exit(1)
}
const core = startCore(exe, { home, allowRoot: root })
const t0 = performance.now()
const open = await core.request('open_vault', { root }, 6 * 3600 * 1000)
const s = ((performance.now() - t0) / 1000).toFixed(1)
if (!open.ok) {
  console.error(`open_vault 失败：${JSON.stringify(open)}`)
  core.kill()
  process.exit(1)
}
console.log(`open_vault ok in ${s}s（open=${open.ms ?? '?'}ms，notes=${open.result?.notes ?? '?'}）`)
core.kill()
