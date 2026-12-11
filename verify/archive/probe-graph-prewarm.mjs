// 终验探针：图谱预热缓存是否真实生效（2026-12-12 gate 用，一次性）
// 口径：open → 等 scan-done + 60s（排除一切预热竞态）→ get_graph top-200 ×2 计时。
// 预热生效 = 两样本 ~ms 级；仍 ~9s = prewarm→cache 链路断（真回归）。
import { startCore } from '../bench/rpc.mjs'

const EXE = process.env.NOVA_BENCH_EXE ?? 'D:/navo-target-qa/debug/nova-core.exe'
const HOME = 'C:/nova-bench-1209/home-1m'
const ROOT = 'C:/nova-bench-1209/vault-1m'

const core = startCore(EXE, { home: HOME, allowRoot: ROOT })
const open = await core.timed('open_vault', { root: ROOT }, 120_000)
console.log('open:', open.ms.toFixed(1), 'ms ok=', open.v.ok)
try { await core.waitEvent('vault-scan-done', 120_000); console.log('scan-done') } catch { console.log('scan-done: 超时/未发') }
console.log('settle 60s（预热surely完成）...')
await new Promise(r => setTimeout(r, 60_000))
for (let i = 1; i <= 2; i++) {
  const g = await core.timed('get_graph', { root: ROOT, max_nodes: 200 }, 120_000)
  console.log(`top200 #${i}:`, g.ms.toFixed(1), 'ms nodes=', g.v.ok ? g.v.result.nodes.length : -1)
}
core.kill()
process.exit(0)
