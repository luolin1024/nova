// T-21 长上下文透传实测：三档语料库 × 现有 AI 问答链路（nova-core sidecar）
// 五条腿：
//   L1 索引/检索腿：三档库索引耗时 + 检索命中与延迟
//   L2 组装腿：ai_chat_prepare 组装 user_content 完整性（针文本逐字在内、零截断标记）
//   L3 模型腿：claude CLI 按档回答针问题（tokens / 耗时 / 质量）
//   L4 中继腿：ai_relay 大包体逐字节透传（本地 mock 校验 sha256）
//   L5 历史腿：代码事实（piRuntime trimHistory / ctx_limit），不实测，报告引用
// 产出 raw/t21-results.json
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import { startSidecar, makeEventHub } from './sidecar.mjs'
import { claudeAsk, extractJson, containsAll } from './llm.mjs'

const BASE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const RAW = path.join(BASE, 'raw')
const NOVA_HOME = path.join(BASE, 'nova-home')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log('[t21]', ...a)

const TIERS = [
  { name: 'corpus-50', citeFile: 'cite-4000.txt', tag: '苍鹭-50', entity: '萤火七号', entityQ: '「萤火七号」试点复盘里，补货周期和缺货率有什么变化？', entityNeedle: ['3 天', '4.2'] },
  { name: 'corpus-200', citeFile: 'cite-70000.txt', tag: '苍鹭-200', entity: '灯塔十三', entityQ: '「灯塔十三」专线的对账时点改成了什么时候？', entityNeedle: ['20 点', '18'] },
  { name: 'corpus-1000', citeFile: 'cite-210000.txt', tag: '苍鹭-1000', entity: '北辰廿一', entityQ: '「北辰廿一」仓库的波次拣货效果怎么样？', entityNeedle: ['27%', '万分之三'] },
]

const NEEDLE_EXPECT = {
  A: ['3 批', '24 小时'],
  B: ['20 单', '300ms'],
  C: ['2027-01-15', '平台组'],
}
const CITE_SIZE_Q = '下面三个问题都以上方资料为准，逐条回答，最后输出一行 JSON：{"A":"...","B":"...","C":"..."}，资料里找不到的就写 null。\n1) 灰度每批的观察窗口是多久？\n2) 全量放行的前置条件有哪些？\n3) 最终复盘会定在哪天、由谁牵头？'


// ---------- 每档流程 ----------
async function runTier(tier, results) {
  const root = path.join(BASE, tier.name)
  const hub = makeEventHub()
  const core = startSidecar({ novaHome: NOVA_HOME, allowRoots: [root], onEvent: hub })
  const rec = { tier: tier.name, tag: tier.tag }
  try {
    // L1 索引：open（建库+后台扫描，等 vault-index-done）→ ai_index_authed（后台向量化，等收尾进度）
    const t0 = Date.now()
    await core.req('open_vault', { root })
    await hub.wait('vault-index-done', 15000).catch(() => log(tier.name, '无 vault-index-done（热开/无增量），继续'))
    const openMs = Date.now() - t0
    const t1 = Date.now()
    let maxDone = 0
    const offProgress = hub.on('ai-index-progress', ev => { maxDone = Math.max(maxDone, ev.payload?.done ?? 0) })
    const idx0 = await core.req('ai_index_authed', { root })
    const total = (idx0.done ?? 0) + (idx0.queued ?? 0)
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
      const s = await core.req('ai_index_authed', { root })
      if (s.queued === 0) { idx0.done = s.done; break }
      await sleep(1500)
    }
    offProgress()
    const idx1 = await core.req('ai_index_authed', { root })
    rec.index = { openMs, indexMs: Date.now() - t1, chunksTotal: total, embedded: idx1.done ?? 0, queuedAfter: idx1.queued ?? 0, maxProgressSeen: maxDone }

    // L1 检索（对话默认口径 k=8）
    const t2 = Date.now()
    const hits = await core.req('ai_retrieve', { root, query: tier.entityQ, k: 8 })
    const retrieveMs = Date.now() - t2
    const needleRank = hits.findIndex(h => h.path.includes(tier.entity))
    rec.retrieve = { query: tier.entityQ, ms: retrieveMs, hitCount: hits.length, needleRank, needleScore: needleRank >= 0 ? hits[needleRank].score : null, topDoc: hits[0]?.path ?? null }
    log(tier.name, 'retrieve', JSON.stringify(rec.retrieve))

    // L3 模型腿（无引用，默认 8 块上下文）
    const prep = await core.req('ai_chat_prepare', { root, question: tier.entityQ, cite_context: null, cite_titles: [] })
    rec.preparePlain = { userChars: prep.user_content.length, systemChars: prep.system_prompt.length, hits: prep.hits.length, tools: prep.tools.length, notices: prep.notices, truncMarkers: (prep.user_content.match(/…（已截断）/g) || []).length }
    const plain = await claudeAsk(`${prep.system_prompt}\n\n${prep.user_content}`, { cwd: root })
    rec.plainQa = {
      ok: plain.ok, wallMs: plain.wallMs, apiMs: plain.durationApiMs, inputTokens: plain.usage?.input_tokens, outputTokens: plain.usage?.output_tokens,
      costUsd: plain.costUsd, model: plain.model, contextWindow: plain.contextWindow,
      passed: plain.ok && plain.result.includes(tier.entity) && tier.entityNeedle.some(n => plain.result.includes(n)),
      answer: plain.result?.slice(0, 300), error: plain.error,
    }
    log(tier.name, 'plainQa', JSON.stringify({ ...rec.plainQa, answer: undefined }))

    // L2 组装腿：cite 全量进 user_content，验证逐字透传与零截断标记
    const cite = fs.readFileSync(path.join(RAW, tier.citeFile), 'utf8')
    const t3 = Date.now()
    const prepCite = await core.req('ai_chat_prepare', { root, question: CITE_SIZE_Q, cite_context: cite, cite_titles: ['苍鹭专项-灰度放量手册'] })
    const prepMs = Date.now() - t3
    rec.assembly = {
      citeChars: cite.length,
      userChars: prepCite.user_content.length,
      systemChars: prepCite.system_prompt.length,
      prepMs,
      materialWrapped: prepCite.user_content.includes('【参考资料】') && prepCite.user_content.includes('【参考资料结束】'),
      citeHeadIntact: prepCite.user_content.includes(cite.slice(0, 120)),
      truncMarkers: (prepCite.user_content.match(/…（已截断）/g) || []).length,
      needleInCite: { A: cite.includes(`${tier.tag}-A】`), B: cite.includes(`${tier.tag}-B】`), C: cite.includes(`${tier.tag}-C】`) },
      needleInContent: { A: prepCite.user_content.includes(`${tier.tag}-A】`), B: prepCite.user_content.includes(`${tier.tag}-B】`), C: prepCite.user_content.includes(`${tier.tag}-C】`) },
    }
    log(tier.name, 'assembly', JSON.stringify(rec.assembly))

    // L3 模型腿（引用透传档）
    const cited = await claudeAsk(`${prepCite.system_prompt}\n\n${prepCite.user_content}`, { cwd: root })
    const ans = cited.ok ? extractJson(cited.result) : null
    const check = k => {
      if (cited.ok && ans?.[k]) return containsAll(String(ans[k]), NEEDLE_EXPECT[k]) ? 'correct' : 'wrong'
      if (cited.ok) return 'not_found'
      return 'error'
    }
    rec.citedQa = {
      ok: cited.ok, citeChars: cite.length, wallMs: cited.wallMs, apiMs: cited.durationApiMs,
      inputTokens: cited.usage?.input_tokens, outputTokens: cited.usage?.output_tokens, costUsd: cited.costUsd, model: cited.model,
      verdict: { A: check('A'), B: check('B'), C: check('C') },
      answer: cited.result?.slice(0, 400), error: cited.error,
    }
    log(tier.name, 'citedQa', JSON.stringify({ ...rec.citedQa, answer: undefined }))
  } catch (e) {
    rec.error = String(e?.message ?? e)
    log(tier.name, 'ERROR', rec.error)
  } finally {
    core.stop()
  }
  results.tiers.push(rec)
}

// ---------- L4 中继腿 ----------
async function relayLeg(results) {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const sha = crypto.createHash('sha256').update(body).digest('hex')
      seen.push({ path: req.url, bytes: body.length, sha })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ received: body.length, sha256: sha, path: req.url }))
    })
  })
  await new Promise(r => server.listen(18971, '127.0.0.1', r))
  const rec = { endpoint: 'http://127.0.0.1:18971/v1', cases: [] }
  const root = path.join(BASE, 'corpus-50')
  const hub = makeEventHub()
  const core = startSidecar({ novaHome: NOVA_HOME, allowRoots: [root], onEvent: hub })
  try {
    for (const size of [10_000, 500_000]) {
      const text = fs.readFileSync(path.join(RAW, size === 10_000 ? 'cite-4000.txt' : 'cite-500000.txt'), 'utf8')
      const payloadText = (text + '甲'.repeat(size)).slice(0, size)
      const body = JSON.stringify({ model: 'eval-chat', stream: true, max_tokens: 64, messages: [{ role: 'user', content: payloadText }] })
      const sentSha = crypto.createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex')
      const evs = []
      const ended = new Promise(resolve => {
        const off = hub.on('ai-relay', ev => {
          evs.push(ev.payload)
          if (ev.payload?.type === 'end') { off(); resolve() }
        })
        setTimeout(resolve, 60000)
      })
      const t0 = Date.now()
      let rpcErr = null
      try { await core.req('ai_relay', { profile: 'chat', path: '/chat/completions', body, stream_key: size }) } catch (e) { rpcErr = String(e?.message ?? e) }
      await Promise.race([ended, sleep(30000)])
      const relayMs = Date.now() - t0
      const echoed = seen.at(-1)
      rec.cases.push({
        bodyChars: body.length, sentSha256: sentSha, rpcErr,
        statusEvent: evs.find(e => e.type === 'status') ?? null,
        chunkEvents: evs.filter(e => e.type === 'chunk').length,
        responseChars: evs.filter(e => e.type === 'chunk').reduce((s, e) => s + (e.data?.length ?? 0), 0),
        receivedByServer: echoed ?? null,
        byteExact: echoed ? echoed.sha === sentSha && echoed.bytes === Buffer.byteLength(body, 'utf8') : false,
        relayMs,
      })
      log('relay', size, JSON.stringify({ ...rec.cases.at(-1), sentSha256: undefined, statusEvent: undefined }))
    }
  } catch (e) {
    rec.error = String(e?.message ?? e)
  } finally {
    core.stop()
    server.close()
  }
  results.relay = rec
}

// ---------- main ----------
const results = { startedAt: new Date().toISOString(), tiers: [], relay: null }
const coreExe = fs.statSync('D:/navo-target-qa/debug/nova-core.exe')
results.env = {
  novaCore: { mtime: coreExe.mtime.toISOString(), bytes: coreExe.size },
  gen: JSON.parse(fs.readFileSync(path.join(RAW, 'gen-summary.json'), 'utf8')),
}
for (const tier of TIERS) await runTier(tier, results)
await relayLeg(results)
results.finishedAt = new Date().toISOString()
fs.writeFileSync(path.join(RAW, 't21-results.json'), JSON.stringify(results, null, 2), 'utf8')
log('DONE → raw/t21-results.json')
