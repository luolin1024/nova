// T-90 Reranker 决策实测：现有混合检索（FTS5 bm25 + bge-small-zh 向量 + RRF 融合 + 标题加权）baseline
// vs 轻量 Reranker（LLM listwise 重排，本机 claude CLI）。
// 评测集：eval-queries.json（30 条口语化查询 × 期望命中文档，二值相关）。
// 指标：nDCG@5 / nDCG@10 / MRR / Recall@5 / Recall@10 + 延迟 + 费用。
// 产出 raw/t90-results.json
import fs from 'node:fs'
import path from 'node:path'
import { startSidecar, makeEventHub } from './sidecar.mjs'
import { claudeAsk, extractJsonArray } from './llm.mjs'

const BASE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const RAW = path.join(BASE, 'raw')
const NOVA_HOME = path.join(BASE, 'nova-home')
const ROOT = path.join(BASE, 'eval-corpus')
const K_CANDIDATES = 20
const RERANK_CONCURRENCY = 3
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log('[t90]', ...a)

// ---------- 指标（二值相关：期望文档 = 相关） ----------
const rankOf = (docs, expected) => docs.findIndex(d => d === expected)
const ndcgAtK = (docs, expected, k) => {
  const r = rankOf(docs, expected)
  if (r < 0 || r >= k) return 0
  return Math.log2(2) / Math.log2(r + 2)
}
const mrr = (docs, expected) => {
  const r = rankOf(docs, expected)
  return r < 0 ? 0 : 1 / (r + 1)
}
const recallAtK = (docs, expected, k) => {
  const r = rankOf(docs, expected)
  return r >= 0 && r < k ? 1 : 0
}

const summarize = (rows, msOf) => {
  const n = rows.length
  const avg = f => rows.reduce((s, r) => s + f(r), 0) / n
  const lat = rows.map(msOf).sort((a, b) => a - b)
  return {
    n,
    ndcg5: +avg(r => r.ndcg5).toFixed(4),
    ndcg10: +avg(r => r.ndcg10).toFixed(4),
    mrr: +avg(r => r.mrr).toFixed(4),
    recall5: +avg(r => r.recall5).toFixed(4),
    recall10: +avg(r => r.recall10).toFixed(4),
    msP50: lat[Math.floor(n / 2)] ?? null,
    msP95: lat[Math.min(lat.length, Math.ceil(n * 0.95)) - 1] ?? null,
    msMean: +avg(msOf).toFixed(1),
  }
}
const rankBuckets = (rows, getDocs) => {
  const b = { rank1: 0, rank2_5: 0, rank6_10: 0, rank11_20: 0, miss: 0 }
  for (const r of rows) {
    const rk = rankOf(getDocs(r), r.expected)
    if (rk === 0) b.rank1++
    else if (rk >= 1 && rk <= 4) b.rank2_5++
    else if (rk >= 5 && rk <= 9) b.rank6_10++
    else if (rk >= 10 && rk <= 19) b.rank11_20++
    else b.miss++
  }
  return b
}

// ---------- LLM listwise 重排 ----------
const rerankPrompt = (query, candidates) => {
  const list = candidates
    .map((c, i) => `${i + 1}. 【${c.path}】${c.title}${c.heading ? ' › ' + c.heading : ''}\n   ${c.text.slice(0, 160).replace(/\s+/g, ' ')}`)
    .join('\n')
  return [
    '你是检索重排器。下面给了一个用户查询和若干检索候选（编号 + 出处 + 摘要）。',
    '请按与查询的相关性从高到低，把全部候选编号排成一个 JSON 数组输出。只输出 JSON 数组，不要任何解释。',
    `查询：${query}`,
    '候选：',
    list,
  ].join('\n')
}

async function rerankOne(query, candidates) {
  const res = await claudeAsk(rerankPrompt(query, candidates), { cwd: ROOT, timeoutMs: 180000 })
  if (!res.ok) return { ok: false, ms: res.wallMs, error: res.error }
  const arr = extractJsonArray(res.result) ?? []
  const ids = arr.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= candidates.length)
  const unique = [...new Set(ids)]
  if (unique.length !== candidates.length) {
    // 输出不完整：缺失的编号按原名次补在后面（保守降级，不丢候选）
    const seen = new Set(unique)
    for (let i = 1; i <= candidates.length; i++) if (!seen.has(i)) unique.push(i)
    return { ok: true, ms: res.wallMs, degraded: true, rawLen: ids.length, inputTokens: res.usage?.input_tokens, outputTokens: res.usage?.output_tokens, costUsd: res.costUsd, model: res.model, order: unique }
  }
  return { ok: true, ms: res.wallMs, inputTokens: res.usage?.input_tokens, outputTokens: res.usage?.output_tokens, costUsd: res.costUsd, model: res.model, order: unique }
}

// ---------- main ----------
const results = { startedAt: new Date().toISOString(), env: null, baseline: null, compare: null }
const hub = makeEventHub()
const core = startSidecar({ novaHome: NOVA_HOME, allowRoots: [ROOT], onEvent: hub })
try {
  // 索引评测库
  const t0 = Date.now()
  await core.req('open_vault', { root: ROOT })
  await hub.wait('vault-index-done', 300000).catch(e => log('vault-index-done 等待超时，继续', e.message))
  const t1 = Date.now()
  await core.req('ai_index_authed', { root: ROOT })
  const deadline = Date.now() + 300000
  while (Date.now() < deadline) {
    const s = await core.req('ai_index_authed', { root: ROOT })
    if (s.queued === 0) { log('index done', JSON.stringify(s), `${Date.now() - t1}ms`); break }
    await sleep(1500)
  }
  results.env = { openScanMs: Date.now() - t0, indexMs: Date.now() - t1 }

  const evalSet = JSON.parse(fs.readFileSync(path.join(BASE, 'eval-queries.json'), 'utf8'))
  log('queries:', evalSet.queries.length)

  // ① baseline：混合检索 k=20（保留完整命中元数据供重排用）
  const baseRows = []
  for (const q of evalSet.queries) {
    const t = Date.now()
    let hits = []
    let err = null
    try { hits = await core.req('ai_retrieve', { root: ROOT, query: q.query, k: K_CANDIDATES }) } catch (e) { err = String(e?.message ?? e) }
    const ms = Date.now() - t
    const docs = hits.map(h => h.path)
    baseRows.push({
      query: q.query, expected: q.doc,
      hits: hits.map(h => ({ path: h.path, title: h.title, heading: h.heading ?? null, text: h.text ?? '', score: h.score })),
      docs,
      ndcg5: ndcgAtK(docs, q.doc, 5), ndcg10: ndcgAtK(docs, q.doc, 10),
      mrr: mrr(docs, q.doc), recall5: recallAtK(docs, q.doc, 5), recall10: recallAtK(docs, q.doc, 10),
      rank: rankOf(docs, q.doc), ms, err,
    })
    log('base', JSON.stringify({ q: q.query.slice(0, 24), rank: rankOf(docs, q.doc), ms, hits: hits.length }))
  }
  results.baseline = { summary: summarize(baseRows, r => r.ms), buckets: rankBuckets(baseRows, r => r.docs), rows: baseRows }
  log('baseline', JSON.stringify(results.baseline.summary), JSON.stringify(results.baseline.buckets))

  // ② rerank：top-20 候选 → claude listwise（worker pool 并发 3）
  const rerankRes = new Array(baseRows.length).fill(null)
  let nextIdx = 0
  const launchOne = async () => {
    while (nextIdx < baseRows.length) {
      const i = nextIdx++
      log('rerank start', i, baseRows[i].query.slice(0, 24))
      rerankRes[i] = await rerankOne(baseRows[i].query, baseRows[i].hits).catch(e => ({ ok: false, ms: 0, error: String(e?.message ?? e) }))
      log('rerank done', i, JSON.stringify({ ok: rerankRes[i].ok, ms: rerankRes[i].ms, degraded: rerankRes[i].degraded, err: rerankRes[i].error?.slice(0, 60) }))
    }
  }
  await Promise.all(Array.from({ length: Math.min(RERANK_CONCURRENCY, baseRows.length) }, launchOne))

  // ③ 重排后名次 → 指标
  const finalRows = baseRows.map((base, i) => {
    const r = rerankRes[i]
    if (!r?.ok) return { query: base.query, expected: base.expected, rerankOk: false, rerankError: r?.error ?? 'no-result', rerankMs: r?.ms ?? 0, docsReranked: base.docs, ndcg5: base.ndcg5, ndcg10: base.ndcg10, mrr: base.mrr, recall5: base.recall5, recall10: base.recall10, ms: base.ms }
    const docsReranked = r.order.map(n => base.docs[n - 1])
    return {
      query: base.query, expected: base.expected,
      rerankOk: true, degraded: r.degraded ?? false, rerankMs: r.ms, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: r.costUsd, model: r.model,
      docsReranked, baselineRank: base.rank, rerankedRank: rankOf(docsReranked, base.expected),
      ndcg5: ndcgAtK(docsReranked, base.expected, 5), ndcg10: ndcgAtK(docsReranked, base.expected, 10),
      mrr: mrr(docsReranked, base.expected), recall5: recallAtK(docsReranked, base.expected, 5), recall10: recallAtK(docsReranked, base.expected, 10),
      ms: base.ms + r.ms,
    }
  })
  const okRows = finalRows.filter(r => r.rerankOk)
  const baselineOnlyMs = rows => rows.map(r => r.ms - (r.rerankMs ?? 0))
  const baseLat = baselineOnlyMs(finalRows)
  const baseLatSorted = [...baseLat].sort((a, b) => a - b)
  results.compare = {
    baseline: results.baseline.summary,
    rerank: {
      ...summarize(okRows, r => r.ms),
      rerankOnlyMsP50: [...okRows.map(r => r.rerankMs)].sort((a, b) => a - b)[Math.floor(okRows.length / 2)],
      retrievalOnlyMsP50: baseLatSorted[Math.floor(baseLatSorted.length / 2)],
    },
    rerankCostUsd: +okRows.reduce((s, r) => s + (r.costUsd ?? 0), 0).toFixed(4),
    rerankTokens: okRows.reduce((s, r) => s + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0),
    rerankFailures: finalRows.length - okRows.length,
    rerankDegraded: okRows.filter(r => r.degraded).length,
    bucketsReranked: rankBuckets(finalRows, r => r.docsReranked),
    rows: finalRows,
  }
  log('compare', JSON.stringify({ baseline: results.compare.baseline, rerank: results.compare.rerank, cost: results.compare.rerankCostUsd, fails: results.compare.rerankFailures, degraded: results.compare.rerankDegraded }))
  log('bucketsReranked', JSON.stringify(results.compare.bucketsReranked))
} catch (e) {
  results.error = String(e?.stack ?? e)
  log('ERROR', results.error)
} finally {
  core.stop()
}
results.finishedAt = new Date().toISOString()
fs.writeFileSync(path.join(RAW, 't90-results.json'), JSON.stringify(results, null, 2), 'utf8')
log('DONE → raw/t90-results.json')
