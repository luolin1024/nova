// T-21 结果定级修正（判据归一化）+ 500k 字符模型腿补测
// 修正口径：中文答案空白不敏感（模型常输出「24小时」无空格）；事实命中为准，实体名不强制。
// 另补一条 500k 字符 cite 的 chat_prepare + claude 调用（模型腿透传上限探针），结果并回 raw/t21-results.json。
import fs from 'node:fs'
import path from 'node:path'
import { startSidecar, makeEventHub } from './sidecar.mjs'
import { claudeAsk, extractJson } from './llm.mjs'

const BASE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const RAW = path.join(BASE, 'raw')
const NOVA_HOME = path.join(BASE, 'nova-home')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const norm = s => String(s ?? '').replace(/\s+/g, '')

const NEEDLE_EXPECT_N = {
  A: ['3批', '24小时'],
  B: ['20单', '300ms'],
  C: ['2027-01-15', '平台组'],
}
const ENTITY_NEEDLE_N = { 'corpus-50': ['3天', '4.2'], 'corpus-200': ['20点', '18'], 'corpus-1000': ['27%', '万分之三'] }
const TAG = { 'corpus-50': '苍鹭-50', 'corpus-200': '苍鹭-200', 'corpus-1000': '苍鹭-1000' }

const results = JSON.parse(fs.readFileSync(path.join(RAW, 't21-results.json'), 'utf8'))

// ① 定级修正（对每档两条 QA 的已存答案重新判定）
for (const t of results.tiers) {
  const needleN = ENTITY_NEEDLE_N[t.tier]
  t.plainQa.passedNormalized = norm(t.plainQa.answer).length > 0 && needleN.some(n => norm(t.plainQa.answer).includes(n))
  const cited = t.citedQa
  const ans = extractJson((cited.answer ?? '') + '}') // answer 已含 JSON 尾块（可能被 400 字截断，先按原文试）
  const full = cited.answer ?? ''
  const verdict = {}
  for (const k of ['A', 'B', 'C']) {
    // 优先从答案全文（prose + JSON）找事实：JSON 字段与 prose 都算
    const hay = norm(full)
    const ok = NEEDLE_EXPECT_N[k].every(s => hay.includes(s))
    verdict[k] = ok ? 'correct' : (hay.includes('null') ? 'not_found' : 'partial')
  }
  // A 的「3 批」可能只出现在 prose 而非 JSON 字段——全文判定已覆盖
  cited.verdictNormalized = verdict
}
// ② 500k 模型腿探针：corpus-1000 上以 cite-500000 组装 + claude 回答
const root = path.join(BASE, 'corpus-1000')
const hub = makeEventHub()
const core = startSidecar({ novaHome: NOVA_HOME, allowRoots: [root], onEvent: hub })
try {
  await core.req('open_vault', { root })
  await hub.wait('vault-index-done', 15000).catch(() => {})
  for (let i = 0; i < 60; i++) {
    const s = await core.req('ai_index_authed', { root })
    if (s.queued === 0) break
    await sleep(1500)
  }
  const cite = fs.readFileSync(path.join(RAW, 'cite-500000.txt'), 'utf8')
  const Q = '下面三个问题都以上方资料为准，逐条回答，最后输出一行 JSON：{"A":"...","B":"...","C":"..."}，资料里找不到的就写 null。\n1) 灰度每批的观察窗口是多久？\n2) 全量放行的前置条件有哪些？\n3) 最终复盘会定在哪天、由谁牵头？'
  const t0 = Date.now()
  const prep = await core.req('ai_chat_prepare', { root, question: Q, cite_context: cite, cite_titles: ['苍鹭专项-灰度放量手册'] })
  const prepMs = Date.now() - t0
  const needleInCite = { A: cite.includes('苍鹭-1000-A】'), B: cite.includes('苍鹭-1000-B】'), C: cite.includes('苍鹭-1000-C】') }
  const probe = await claudeAsk(`${prep.system_prompt}\n\n${prep.user_content}`, { cwd: root, timeoutMs: 600000 })
  const full = probe.result ?? ''
  const hay = norm(full)
  const verdict = {}
  for (const k of ['A', 'B', 'C']) verdict[k] = NEEDLE_EXPECT_N[k].every(s => hay.includes(s)) ? 'correct' : 'partial'
  results.probe500k = {
    citeChars: cite.length,
    userChars: prep.user_content.length,
    prepMs,
    needleInCite,
    needleInContent: { A: prep.user_content.includes('苍鹭-1000-A】'), B: prep.user_content.includes('苍鹭-1000-B】'), C: prep.user_content.includes('苍鹭-1000-C】') },
    truncMarkers: (prep.user_content.match(/…（已截断）/g) || []).length,
    ok: probe.ok, wallMs: probe.wallMs, apiMs: probe.durationApiMs,
    inputTokens: probe.usage?.input_tokens, outputTokens: probe.usage?.output_tokens,
    costUsd: probe.costUsd, model: probe.model,
    verdict, answer: full.slice(0, 400), error: probe.error,
  }
} catch (e) {
  results.probe500k = { error: String(e?.message ?? e) }
} finally {
  core.stop()
}
results.regradedAt = new Date().toISOString()
fs.writeFileSync(path.join(RAW, 't21-results.json'), JSON.stringify(results, null, 2), 'utf8')
console.log(JSON.stringify({
  regrade: results.tiers.map(t => ({ tier: t.tier, plainPassed: t.plainQa.passedNormalized, citedVerdict: t.citedQa.verdictNormalized })),
  probe500k: { citeChars: results.probe500k?.citeChars, ok: results.probe500k?.ok, inputTokens: results.probe500k?.inputTokens, verdict: results.probe500k?.verdict, cost: results.probe500k?.costUsd },
}, null, 2))
