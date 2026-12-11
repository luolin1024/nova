// 一键入口：起 fixture 服务 → 跑保真集 harness → 出报告。产物落 verify/fidelity/run-<MMDD-HHmmss>/。
// 用法：node verify/fidelity/run.mjs [--public] [--only <id 正则>] [--out <目录名>]
import { startFidelityServer } from './fixtures/server.mjs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const args = process.argv.slice(2)
const stamp = new Date().toISOString().slice(5, 10).replace('-', '') + '-' + new Date().toTimeString().slice(0, 5).replace(':', '')
const outIdx = args.indexOf('--out')
const out = outIdx >= 0 ? args[outIdx + 1] : `run-${stamp}`

const started = await startFidelityServer()
const { origin, longChars } = started
console.log(`[run] fixture 服务就绪：${origin}（长文 ${longChars} 字）`)

const harnessUrl = pathToFileURL(path.join(import.meta.dirname, 'harness.mjs')).href
let code = 0
try {
  const { runHarness } = await import(harnessUrl)
  code = await runHarness({ origin, out })
} finally {
  started.server.close()
  process.exitCode = code
}
