// 容量基准测量驱动（REBUILD-PLAN §3 六项红线；verify/bench 专用）
// 用法：node run.mjs --root <库根> --home <NOVA_HOME> [--exe <nova-core.exe路径>] [--mode quick|full]
// 产出：samples/*.csv（原始采样）+ samples/summary.json（六项汇总）
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { startCore } from './rpc.mjs'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const REPO = path.resolve(fileURLToPath(new URL('../..', import.meta.url))) // 仓库根

const ROOT = arg('root', 'C:/nova-bench-1209/vault')
const TAG = arg('tag', path.basename(ROOT.replaceAll('\\', '/')))
const SAMPLES = path.join(REPO, 'verify', 'bench', 'samples', TAG) // 每档独立目录，互不覆盖
fs.mkdirSync(SAMPLES, { recursive: true })
const HOME = arg('home', path.posix.join(path.posix.dirname(ROOT.replaceAll('\\', '/')), 'home'))
const EXE = arg('exe', 'D:/navo-target-qa/debug/nova-core.exe')
const MODE = arg('mode', 'full')
const QUICK = MODE === 'quick'
const N = { search: Number(arg('search-samples', QUICK ? 12 : 120)), graph: Number(arg('graph-samples', QUICK ? 3 : 10)), saves: Number(arg('save-samples', QUICK ? 5 : 30)), cold: Number(arg('cold-samples', QUICK ? 1 : 5)), page: Number(arg('page-samples', QUICK ? 2 : 10)) }
const INDEX_TIMEOUT = Number(arg('index-timeout', QUICK ? 300 : 7200)) * 1000
const IDLE_S = QUICK ? 5 : 60
const LONG = Number(arg('rpc-timeout', QUICK ? 60 : 120)) * 1000 // 大档（≥1M）单调用可到分钟级，--rpc-timeout 提升

const csv = (name, header) => {
  const f = path.join(SAMPLES, name)
  fs.writeFileSync(f, header + '\n')
  return row => fs.appendFileSync(f, row + '\n')
}
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] }
const sum = (label, arr) => ({ label, n: arr.length, p50: +pct(arr, 50).toFixed(1), p95: +pct(arr, 95).toFixed(1), max: +Math.max(...arr).toFixed(1) })

// AI 假端点档案（复用 verify/mock-ai.js，loopback 无 Key 可用：ai::Config::usable 口径）
const MOCK_PORT = 18081
fs.mkdirSync(HOME, { recursive: true })
const settingsFile = path.join(HOME, 'settings.json')
if (!fs.existsSync(settingsFile)) {
  fs.writeFileSync(settingsFile, JSON.stringify({
    active_profile_id: 'bench',
    ai_profiles: [{ id: 'bench', name: 'bench', base_url: `http://127.0.0.1:${MOCK_PORT}/v1`, chat_model: 'mock-chat', embed_model: '', api_protocol: 'openai', thinking: 'off', ctx_limit: 0 }],
  }, null, 2))
}

const summary = { root: ROOT, mode: MODE, startedAt: new Date().toISOString() }
const fail = msg => { console.error('FATAL:', msg); process.exit(1) }
if (!fs.existsSync(EXE)) fail(`nova-core.exe 不存在：${EXE}`)
if (!fs.existsSync(ROOT)) fail(`库根不存在：${ROOT}（先跑 gen.mjs）`)

// ---- RSS 采样（powershell 每秒一拍，WorkingSet64） ----
function startRssSampler(pid) {
  const file = path.join(SAMPLES, 'rss.csv')
  fs.writeFileSync(file, 't_ms,workingset_mb\n')
  const script =
    `$sw=[Diagnostics.Stopwatch]::StartNew();` +
    `while($true){$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;if(-not $p){break};` +
    `Add-Content -Path '${file.replaceAll("'", "''")}' -Value ($sw.ElapsedMilliseconds.ToString() + ',' + [math]::Round($p.WorkingSet64/1MB,1));` +
    `Start-Sleep -Milliseconds 1000}`
  const ps = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore' })
  return () => { try { ps.kill() } catch { /* done */ } }
}
async function readRss() {
  const rows = fs.readFileSync(path.join(SAMPLES, 'rss.csv'), 'utf8').trim().split('\n').slice(1)
    .map(l => { const [t, mb] = l.split(','); return { t: +t, mb: +mb } })
  if (!rows.length) return null
  const cutoff = rows.at(-1).t - IDLE_S * 1000
  const idle = rows.filter(r => r.t >= cutoff)
  return {
    peak_mb: Math.max(...rows.map(r => r.mb)),
    settled_mb: +Math.round(idle.reduce((a, r) => a + r.mb, 0) / Math.max(1, idle.length)),
    samples: rows.length,
  }
}

// ---- Phase 1：首次打开 + 全量索引 ----
{
  const core = startCore(EXE, { home: HOME, allowRoot: ROOT })
  const t0 = performance.now()
  const open = await core.timed('open_vault', { root: ROOT }, LONG) // 1M 库 + 并行 migration 时 open 可到分钟级
  summary.open_vault_ms = +open.ms.toFixed(1)
  if (!open.v.ok) fail(`open_vault 失败：${JSON.stringify(open.v)}`)
  const tIdx = performance.now()
  try {
    // 容量门④：扫描转后台单飞——vault-scan-done 恒发（扫描完成回真值摘要），时长如实报告；
    // 进度事件只在有待索引时发（重开已索引库没有），15s 内没有即视为无待索引
    await core.waitEvent('vault-scan-done', 120_000)
    summary.scan_bg_ms = +Math.round(performance.now() - tIdx)
    const prog = await core.waitEvent('vault-index-progress', 15_000)
    const done = await core.waitEvent('vault-index-done', INDEX_TIMEOUT)
    summary.index_build_ms = +Math.round(performance.now() - tIdx)
    summary.index_last_progress = done ?? null
  } catch { summary.index_build_ms = summary.index_build_ms ?? 0 }
  core.kill()
  console.log(`phase1 首开+索引：open=${summary.open_vault_ms}ms index=${summary.index_build_ms}ms`)
}

// ---- 冷启动首屏：独立进程 × N ----
summary.cold_start = []
for (let i = 0; i < N.cold; i++) {
  const t0 = performance.now()
  const core = startCore(EXE, { home: HOME, allowRoot: ROOT })
  const open = await core.timed('open_vault', { root: ROOT }, LONG)
  const page = await core.timed('list_notes', { root: ROOT, limit: 200, offset: 0 }, LONG)
  const total = performance.now() - t0
  if (!page.v.ok) fail(`list_notes 失败：${JSON.stringify(page.v)}`)
  // 红线口径 = open 返回 + 首页（用户可交互首屏）；扫描后台完成时长单独如实报告（等 scan-done 不计入 total）
  let scan_done_ms = null
  try {
    const tScan = performance.now()
    await core.waitEvent('vault-scan-done', 120_000)
    scan_done_ms = +Math.round(performance.now() - tScan)
  } catch { /* 扫描未完成即超时：如实记 null */ }
  summary.cold_start.push({ run: i + 1, open_ms: +open.ms.toFixed(1), first_page_ms: +page.ms.toFixed(1), total_ms: +total.toFixed(1), scan_done_ms })
  await core.close()
  console.log(`cold #${i + 1}: total=${total.toFixed(0)}ms (open=${open.ms.toFixed(0)} page=${page.ms.toFixed(0)})`)
}

// ---- 常驻进程：热态指标 ----
const core = startCore(EXE, { home: HOME, allowRoot: ROOT })
const stopRss = startRssSampler(core.child.pid)
await core.request('open_vault', { root: ROOT }, LONG)
const counts = { nodes: null, edges: null, notes: null, pages: [] }

// list_notes 分页（lib 全量返回 + dispatch 截片：offset 越深成本越同）
const pageCsv = csv('list_notes.csv', 'phase,offset,ms')
{
  const first = []
  for (let i = 0; i < N.page; i++) {
    const r = await core.timed('list_notes', { root: ROOT, limit: 200, offset: 0 }, LONG)
    first.push(r.ms); pageCsv(`first,0,${r.ms.toFixed(1)}`)
  }
  counts.first_page = sum('list_notes 首页', first)
  for (const off of [1000, 10_000, 100_000, 500_000]) {
    const r = await core.timed('list_notes', { root: ROOT, limit: 200, offset: off }, LONG)
    pageCsv(`deep,${off},${r.ms.toFixed(1)}`)
    counts.pages.push({ offset: off, ms: +r.ms.toFixed(1) })
  }
}

// children 游标（get_tree 单层展开：根 → 顶层 → 子域）
const treeCsv = csv('get_tree.csv', 'level,ms,entries')
{
  const root = []
  for (let i = 0; i < N.page; i++) {
    const r = await core.timed('get_tree', { root: ROOT }, 60_000)
    root.push(r.ms); treeCsv(`root,${r.ms.toFixed(1)},${r.v.ok ? r.v.result.length : -1}`)
  }
  counts.tree_root = sum('get_tree 根层', root)
  const top = await core.timed('get_tree', { root: ROOT, dir: '领域-05' }, 60_000)
  const sub = await core.timed('get_tree', { root: ROOT, dir: '领域-05/子域-2' }, 60_000)
  treeCsv(`top,${top.ms.toFixed(1)},${top.v.ok ? top.v.result.length : -1}`)
  treeCsv(`sub,${sub.ms.toFixed(1)},${sub.v.ok ? sub.v.result.length : -1}`)
  counts.tree_walk = { top_ms: +top.ms.toFixed(1), sub_ms: +sub.ms.toFixed(1) }
}

// 检索 p50/p95（常见词轮换）
const searchCsv = csv('search.csv', 'query,ms,hits')
if (!arg('skip-search')) {
  await core.timed('search', { root: ROOT, query: '系统', limit: 20 }, 60_000) // 预热：首查含分词器与页缓存冷启动，不入样本
  const queries = ['系统', '数据', '网络', '设计', '学习', '项目', '时间', '方法']
  const times = []
  for (let i = 0; i < N.search; i++) {
    const q = queries[i % queries.length]
    const r = await core.timed('search', { root: ROOT, query: q, limit: 20 }, 60_000)
    if (!r.v.ok) fail(`search 失败：${JSON.stringify(r.v)}`)
    times.push(r.ms)
    searchCsv(`${q},${r.ms.toFixed(1)},${r.v.result.length}`)
  }
  counts.search = sum('search p50/p95', times)
  console.log(`search: p50=${counts.search.p50}ms p95=${counts.search.p95}ms max=${counts.search.max}ms`)
}

// 图谱 top-200 聚合 + 局部图谱
const graphCsv = csv('get_graph.csv', 'max_nodes,ms,nodes,edges')
if (!arg('skip-graph')) {
  const times = []
  for (let i = 0; i < N.graph; i++) {
    const r = await core.timed('get_graph', { root: ROOT, max_nodes: 200 }, LONG * 5)
    if (!r.v.ok) fail(`get_graph 失败：${JSON.stringify(r.v)}`)
    times.push(r.ms)
    graphCsv(`200,${r.ms.toFixed(1)},${r.v.result.nodes.length},${r.v.result.edges.length}`)
    counts.nodes = r.v.result.nodes.length
  }
  counts.graph_top200 = sum('get_graph top200', times)
  const big = await core.timed('get_graph', { root: ROOT, max_nodes: 5000 }, LONG * 10)
  graphCsv(`5000,${big.ms.toFixed(1)},${big.v.ok ? big.v.result.nodes.length : -1},${big.v.ok ? big.v.result.edges.length : -1}`)
  counts.graph_top5000_ms = +big.ms.toFixed(1)
  const hubList = await core.request('list_notes', { root: ROOT, limit: 1, offset: 0 }, 60_000)
  const hubPath = hubList.result?.[0]?.path
  const local = await core.timed('get_local_graph', { root: ROOT, path: hubPath, depth: 2, max: 24 }, LONG * 5)
  counts.local_graph_ms = local.v.ok ? +local.ms.toFixed(1) : null
  console.log(`graph: top200 p95=${counts.graph_top200.p95}ms (top5000 单次 ${counts.graph_top5000_ms}ms, local ${counts.local_graph_ms}ms)`)
}

// save_note → 索引就绪（index_paths 在 save 内同步执行，RPC 返回即已入索引）
const saveCsv = csv('save_note.csv', 'i,ms,saved_event_after')
{
  const probe = `bench-probe-${Date.now()}.md` // 每轮唯一：重跑同库不会撞「新建已存在」
  let hash = ''
  const savedCount = () => core.countEvents('automation-event', p => p && p.type === 'doc.saved') // 线口头：automation-event{type}
  const before = savedCount()
  const times = []
  for (let i = 0; i < N.saves; i++) {
    const token = `基准探针-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`
    const content = `# 基准探针 ${i}\n\n${token}\n\n唯一索引验证词：探针${i}号机。\n`
    const r = await core.timed('save_note', { root: ROOT, path: probe, content, expected_hash: hash }, 60_000)
    if (!r.v.ok) fail(`save_note 失败：${JSON.stringify(r.v)}`)
    hash = r.v.result.hash
    times.push(r.ms)
    saveCsv(`${i},${r.ms.toFixed(1)},${savedCount() - before}`)
    // 抽 3 次验证「返回即检索得到」
    if (i === 0 || i === Math.floor(N.saves / 2) || i === N.saves - 1) {
      const s = await core.request('search', { root: ROOT, query: `探针${i}号机`, limit: 5 }, 30_000)
      saveCsv(`verify_${i},${s.result?.some(h => h.path === probe) ? 'indexed' : 'MISSING'},`)
    }
  }
  counts.save_note = sum('save_note', times)
  counts.doc_saved_events = savedCount() - before
  console.log(`save_note: p50=${counts.save_note.p50}ms p95=${counts.save_note.p95}ms events=${counts.doc_saved_events}`)
}

// Agent 并发：10 / 20 路 ai_stream → mock-ai；期间穿插 search 测响应
{
  const mock = spawn(process.execPath, [path.join(REPO, 'verify', 'mock-ai.js')], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    mock.stdout.on('data', d => { if (String(d).includes('listening')) resolve() })
    mock.on('exit', () => reject(new Error('mock-ai 提前退出')))
    setTimeout(() => reject(new Error('mock-ai 启动超时')), 10_000)
  })
  const concCsv = csv('ai_stream.csv', 'run,concurrency,stream_i,ms,deltas_total,ok')
  const msgs = [{ role: 'user', content: '容量基准并发测试：请输出一段中文。' }]
  const streamOnce = async i => {
    const before = core.countEvents('ai-stream')
    const r = await core.timed('ai_stream', { root: ROOT, kind: 'write', messages: msgs }, 60_000)
    return { i, ms: r.ms, ok: r.v.ok === true, deltas: core.countEvents('ai-stream') - before }
  }
  try {
    await streamOnce(0) // 预热（provider 就绪）
    for (const conc of [10, 20]) {
      const searchDuring = []
      const t0 = performance.now()
      const streams = Array.from({ length: conc }, (_, i) => streamOnce(i))
      const searches = (async () => {
        for (let k = 0; k < 5; k++) {
          await new Promise(r => setTimeout(r, 200))
          const r = await core.timed('search', { root: ROOT, query: '系统', limit: 20 }, 60_000)
          searchDuring.push(r.ms)
        }
      })()
      const results = await Promise.all(streams)
      await searches
      const wall = performance.now() - t0
      const okAll = results.every(x => x.ok)
      for (const x of results) concCsv(`${wall.toFixed(0)},${conc},${x.i},${x.ms.toFixed(0)},${x.deltas},${x.ok}`)
      counts[`concurrent_${conc}`] = { wall_ms: +wall.toFixed(0), ok: okAll, stream_p50_ms: +pct(results.map(x => x.ms), 50).toFixed(0), deltas_total: results.reduce((a, x) => a + x.deltas, 0), search_during_p95_ms: searchDuring.length ? +pct(searchDuring, 95).toFixed(1) : null }
      console.log(`concurrency ${conc}: wall=${wall.toFixed(0)}ms ok=${okAll} deltas=${counts[`concurrent_${conc}`].deltas_total} search-during-p95=${counts[`concurrent_${conc}`].search_during_p95_ms}ms`)
    }
  } finally { mock.kill() }
}

// ---- 稳态：空闲 IDLE_S 秒后收尾 ----
await new Promise(r => setTimeout(r, IDLE_S * 1000))
await core.close()
stopRss()
summary.rss = await readRss()

// ---- 库规模核对（node:sqlite 只读，读不到则跳过） ----
try {
  const { DatabaseSync } = await import('node:sqlite')
  const novaDir = path.join(ROOT, '.nova')
  const dbFile = fs.readdirSync(novaDir).find(f => f.endsWith('.db') || f.endsWith('.sqlite'))
  if (dbFile) {
    const db = new DatabaseSync(path.join(novaDir, dbFile), { readOnly: true })
    counts.notes = db.prepare('SELECT count(*) n FROM notes').get().n
    counts.links = db.prepare('SELECT count(*) n FROM links').get().n
    counts.resolved_edges = db.prepare('SELECT count(*) n FROM links WHERE dst_note IS NOT NULL').get().n
    db.close()
  }
} catch (e) { counts.db_check_error = e.message }

summary.counts = counts
fs.writeFileSync(path.join(SAMPLES, 'summary.json'), JSON.stringify(summary, null, 2))
console.log('\n=== 六项汇总 ===')
console.log(JSON.stringify({
  检索: counts.search, 图谱top200: counts.graph_top200,
  冷启动: summary.cold_start, RSS: summary.rss,
  并发: { c10: counts.concurrent_10, c20: counts.concurrent_20 },
  save_note: counts.save_note, 库规模: { notes: counts.notes, links: counts.links, edges: counts.resolved_edges },
}, null, 2))
