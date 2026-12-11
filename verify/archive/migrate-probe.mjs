// 容量门收官批探针：V20 迁移一次性建索成本 + 图谱冷调（预热关）。
// 用法：
//   node migrate-probe.mjs <exe> <vaultRoot> <home>              # 开库一次（含 V20 迁移，若未迁），计时
//   node migrate-probe.mjs <exe> <vaultRoot> <home> --warm      # 二次开库（无迁移，暖扫描）
//   node migrate-probe.mjs <exe> <vaultRoot> <home> --coldgraph # graph_prewarm=false，开库后立即测 get_graph 200/5000
import { startCore } from '../bench/rpc.mjs'
import fs from 'node:fs'
const [exe, root, home] = process.argv.slice(2)
const mode = process.argv.slice(3).join(' ')
if (!fs.existsSync(home)) fs.mkdirSync(home, { recursive: true })
if (mode.includes('coldgraph')) {
  fs.writeFileSync(`${home}/settings.json`, JSON.stringify({ graph_prewarm: false, active_profile_id: 'bench', ai_profiles: [{ id: 'bench', name: 'bench', base_url: 'http://127.0.0.1:18081/v1', chat_model: 'mock-chat', embed_model: '', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 }] }))
}
const core = startCore(exe, { home, allowRoot: root })
const open = await core.timed('open_vault', { root }, 900_000)
console.log(`open_ms=${Math.round(open.ms)} ok=${open.v.ok} notes=${open.v.result?.notes ?? '?'} mode=${mode || 'migrate'}`)
if (mode.includes('coldgraph')) {
  for (const n of [200, 5000]) {
    const g = await core.timed('get_graph', { root, max_nodes: n }, 900_000)
    console.log(`graph top-${n} cold=${Math.round(g.ms)}ms ok=${g.v.ok} nodes=${g.v.result?.nodes?.length ?? -1} edges=${g.v.result?.edges?.length ?? -1}`)
  }
}
await core.close()
