// 容量门修复④（启动懒化）冷启动自验探针：nova-core 独立进程 × N，
// 协议与 verify/bench/run.mjs 冷启动档逐项一致（spawn→open_vault→list_notes 200 条），
// 额外采样 spawn→首个最便宜 RPC（get_settings）的响应时间 = 进程拉起 + App 装配 + 设置装载的
// 非扫描启动开销（④ 的直接作用面）。用法：
//   node probe-cold-lazyboot.mjs --exe <nova-core.exe> --root <库根> --home <NOVA_HOME> [--n 5] [--tag before]
// 产出：verify/run-lazyboot-1210/<tag>.json
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { startCore } from '../bench/rpc.mjs'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const REPO = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const ROOT = arg('root', 'C:/nova-bench-1209/vault-300k')
const HOME = arg('home', 'C:/nova-bench-1209/home-300k')
const EXE = arg('exe', '')
const N = Number(arg('n', 5))
const TAG = arg('tag', 'before')
const OUT = path.join(REPO, 'verify', 'run-lazyboot-1210')
const LONG = Number(arg('rpc-timeout', 120)) * 1000
fs.mkdirSync(OUT, { recursive: true })
if (!EXE || !fs.existsSync(EXE)) { console.error('FATAL: --exe 不存在'); process.exit(1) }
if (!fs.existsSync(ROOT)) { console.error('FATAL: 库根不存在'); process.exit(1) }

const runs = []
for (let i = 0; i < N; i++) {
  const t0 = performance.now()
  const core = startCore(EXE, { home: HOME, allowRoot: ROOT })
  // 首个便宜 RPC：spawn + App::new + settings 装配 + 分发的开销（不含库扫描）
  const boot = await core.timed('get_settings', {}, 30_000).catch(e => ({ v: { err: String(e) }, ms: -1 }))
  const open = await core.timed('open_vault', { root: ROOT }, 60_000)
  const page = await core.timed('list_notes', { root: ROOT, limit: 200, offset: 0 }, LONG)
  const total = performance.now() - t0
  if (!page.v || page.v.ok === false) { console.error(`list_notes 失败：${JSON.stringify(page.v)}`); await core.close(); process.exit(1) }
  runs.push({
    run: i + 1,
    boot_ms: +boot.ms.toFixed(1),
    open_ms: +open.ms.toFixed(1),
    first_page_ms: +page.ms.toFixed(1),
    total_ms: +total.toFixed(1),
  })
  await core.close()
  console.log(`#${i + 1}: total=${total.toFixed(0)}ms boot=${boot.ms.toFixed(0)} open=${open.ms.toFixed(0)} page=${page.ms.toFixed(0)}`)
}
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] }
const stat = k => ({ n: runs.length, p50: +pct(runs.map(r => r[k]), 50).toFixed(1), min: +Math.min(...runs.map(r => r[k])).toFixed(1), max: +Math.max(...runs.map(r => r[k])).toFixed(1) })
const summary = { root: ROOT, exe: EXE, tag: TAG, startedAt: new Date().toISOString(), runs, stats: { boot: stat('boot_ms'), open: stat('open_ms'), first_page: stat('first_page_ms'), total: stat('total_ms') } }
const dest = path.join(OUT, `${TAG}.json`)
fs.writeFileSync(dest, JSON.stringify(summary, null, 2))
console.log(`\n=== ${TAG} ===\n` + JSON.stringify(summary.stats, null, 2))
