// 运行：node --test src/lib/telemetry.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bucketLib,
  bucketMs,
  bucketCount,
  isoWeekKey,
  weekDates,
  prevWeekKey,
  aiProviderOf,
  aiModelFamilyOf,
  createTelemetry,
  type TelemetryEvent,
  type TelemetryIO,
  type TlmState,
} from './telemetry.ts'

// ---------- 分桶（03 §V1 冻结边界） ----------

test('library size buckets', () => {
  assert.equal(bucketLib(0), 0)
  assert.equal(bucketLib(49), 0)
  assert.equal(bucketLib(50), 1)
  assert.equal(bucketLib(199), 1)
  assert.equal(bucketLib(200), 2)
  assert.equal(bucketLib(499), 2)
  assert.equal(bucketLib(500), 3)
  assert.equal(bucketLib(999), 3)
  assert.equal(bucketLib(1000), 4)
  assert.equal(bucketLib(4999), 4)
  assert.equal(bucketLib(5000), 5)
  assert.equal(bucketLib(99999), 5)
})

test('cold start ms buckets', () => {
  assert.equal(bucketMs(0), 0)
  assert.equal(bucketMs(999), 0)
  assert.equal(bucketMs(1000), 1)
  assert.equal(bucketMs(1999), 1)
  assert.equal(bucketMs(2000), 2)
  assert.equal(bucketMs(4999), 2)
  assert.equal(bucketMs(5000), 3)
  assert.equal(bucketMs(14999), 3)
  assert.equal(bucketMs(15000), 4)
  assert.equal(bucketMs(59999), 4)
  assert.equal(bucketMs(60000), 5)
  assert.equal(bucketMs(60001), 5)
})

test('count buckets carry the D-4 boundary (>=3 in bucket 2)', () => {
  assert.equal(bucketCount(0), 0)
  assert.equal(bucketCount(1), 1)
  assert.equal(bucketCount(2), 1)
  assert.equal(bucketCount(3), 2)
  assert.equal(bucketCount(9), 2)
  assert.equal(bucketCount(10), 3)
  assert.equal(bucketCount(29), 3)
  assert.equal(bucketCount(30), 4)
  assert.equal(bucketCount(99), 4)
  assert.equal(bucketCount(100), 5)
})

// ---------- ISO 周 ----------

test('iso week keys', () => {
  assert.equal(isoWeekKey(new Date('2026-11-30T00:00:00Z')), '2026-W49') // 周一
  assert.equal(isoWeekKey(new Date('2026-12-06T23:00:00Z')), '2026-W49') // 同周周日
  assert.equal(isoWeekKey(new Date('2026-01-01T00:00:00Z')), '2026-W01')
  assert.equal(isoWeekKey(new Date('2025-12-29T00:00:00Z')), '2026-W01') // 跨年周
  assert.equal(isoWeekKey(new Date('2026-12-31T00:00:00Z')), '2026-W53')
})

test('week dates are monday-first utc', () => {
  assert.deepEqual(weekDates('2026-W49'), [
    '2026-11-30',
    '2026-12-01',
    '2026-12-02',
    '2026-12-03',
    '2026-12-04',
    '2026-12-05',
    '2026-12-06',
  ])
  assert.equal(weekDates('2026-W01')[0], '2025-12-29')
  assert.equal(prevWeekKey('2026-W49'), '2026-W48')
  assert.equal(prevWeekKey('2026-W01'), '2025-W52') // 上一周是 Dec 22–28（2025 的 W52；W53 是 2026-W01 同一周的旧年标签）
})

// ---------- 管道 ----------

/**
 * 可持久化的假 IO：store 模拟 localStorage（同实例可反复 create），sent 记录每次发送，clock.t 可拨动。
 */
function fakeIO(clock = { t: Date.parse('2026-11-25T10:00:00Z') }) {
  const sent: TelemetryEvent[] = []
  const announced: boolean[] = [] // Rust 同意门同步记录（telemetry_set_enabled）
  let store: Partial<TlmState> | null = null
  const io: TelemetryIO = {
    load: () => store,
    save: s => {
      store = s
    },
    send: e => {
      if (e.event === 'boom') throw new Error('网络炸了') // 供「失败丢弃」用例
      sent.push(e)
    },
    announce: enabled => {
      announced.push(enabled)
    },
    now: () => new Date(clock.t),
    uuid: () => 'install-uuid-1',
  }
  return { io, sent, announced, clock, read: () => store ?? {} }
}

test('consent 未决前不发任何事件（默认开在 App 启动点经 decide(true) 应用，T-116）', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  assert.equal(t.needsConsent(), true)
  t.appStarted(1200)
  t.libraryOpened(1200, 'opened_existing')
  t.trackSave('a.md', '正文 [[甲]]')
  t.noteOpen()
  t.maybeRollup()
  assert.deepEqual(sent, [])
  assert.equal(t.enabled(), false)
})

test('T-116 默认开：首启未做选择时，App 启动点应用默认开——consent_outcome{granted} 恰一条，事件照发', () => {
  const { io, sent, announced } = fakeIO()
  const t = createTelemetry(io)
  if (t.needsConsent()) t.decide(true) // App.tsx boot 的默认应用点
  assert.equal(t.enabled(), true)
  t.appStarted(1200)
  const outcomes = sent.filter(e => e.event === 'consent_outcome')
  assert.equal(outcomes.length, 1, '每安装恰一条 consent_outcome')
  assert.equal(outcomes[0]?.outcome, 'granted')
  assert.ok(sent.some(e => e.event === 'app_started'), '默认开后事件正常发送')
  assert.deepEqual(announced, [true], 'Rust 同意门同步为开')
})

test('T-116 用户显式关闭持久：重启不翻回默认开（denied 优先于默认），Rust 门同步为关', () => {
  const { io, sent, announced } = fakeIO()
  const t1 = createTelemetry(io)
  t1.setEnabled(false) // 设置 → 关于 里显式关闭
  assert.equal(sent.length, 0)
  const t2 = createTelemetry(io) // 重启（同一份本地状态）
  assert.equal(t2.needsConsent(), false, '已显式选择：不再触发默认开')
  assert.equal(t2.enabled(), false, '显式关闭不被默认开翻回')
  assert.equal(announced.at(-1), false, '重启启动即把关同步给 Rust（fail-closed 门保持关）')
  t2.appStarted(50)
  assert.equal(sent.length, 0, '关闭态下不发任何事件')
})

test('grant: consent_outcome then buffered app_started, in that order', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.appStarted(1200) // consent 未决，先积压
  assert.deepEqual(sent, [])
  t.decide(true)
  assert.equal(t.enabled(), true)
  assert.equal(sent.length, 2)
  const [consent, started] = sent
  assert.equal(consent.event, 'consent_outcome')
  assert.equal(consent.outcome, 'granted')
  assert.equal(started.event, 'app_started')
  assert.equal(started.library_size_bucket, 4) // 1200 篇 → 桶 4（1000–4999）
  // 信封：install_id + 分钟精度 ts；schema_ver/app_ver/os 由 Rust 编译期常量给出，不经 JS
  assert.equal(consent.install_id, 'install-uuid-1')
  assert.equal(consent.ts, '2026-11-25T10:00:00Z')
  assert.equal('schema_ver' in consent, false)
  assert.equal('app_ver' in consent, false)
  assert.equal('os' in consent, false)
})

test('consent decided after the vault opened still sends first_library_setup once', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.appStarted(1200) // boot：库已随上次设置打开
  t.libraryOpened(1200, 'opened_existing') // consent 未决，跳过但记住口径
  t.decide(true) // 补发：consent_outcome → app_started → first_library_setup
  const setup = sent.filter(e => e.event === 'first_library_setup')
  assert.equal(setup.length, 1)
  assert.equal(setup[0].origin, 'opened_existing')
  assert.equal(setup[0].library_size_bucket, 4) // 1200 篇 → 桶 4
  t.libraryOpened(1300, 'opened_existing') // 之后开库不重发
  assert.equal(sent.filter(e => e.event === 'first_library_setup').length, 1)
})

test('origin comes explicitly from the call site (created_new for a new library)', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.libraryOpened(0, 'created_new')
  assert.equal(sent.find(e => e.event === 'first_library_setup')?.origin, 'created_new')
})

test('deny: exactly one consent_outcome{denied}, then radio silence', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.appStarted(1200)
  t.decide(false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].event, 'consent_outcome')
  assert.equal(sent[0].outcome, 'denied')
  t.appStarted(1200)
  t.libraryOpened(1200, 'opened_existing')
  t.trackSave('a.md', '正文 [[甲]]')
  t.noteOpen()
  t.maybeRollup()
  t.decide(false) // 重复拒绝也不再发
  assert.equal(sent.length, 1)
  assert.equal(t.needsConsent(), false)
})

test('send failure is swallowed, never retried', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  const before = sent.length
  // send() 直接抛错（生产 io 是 invoke().catch()；这里验证调用方不炸、不重试、不排队）
  const throwing = createTelemetry({
    ...io,
    send: () => {
      throw new Error('down')
    },
  })
  assert.doesNotThrow(() => throwing.appStarted(10))
  assert.equal(sent.length, before)
})

test('daily counters: per-save edits, per-doc new links, 30min window consumed once', () => {
  const { io, clock, read } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.noteOpen()
  t.trackSave('a.md', '正文 [[甲]]') // 新文档的新链接：l+1，窗口内：se+1
  t.trackSave('a.md', '正文 [[甲]]') // 同文档同链接：只有 e 增加
  clock.t += 60 * 1000
  t.trackSave('b.md', '[[甲]] 和 [[乙]]') // b.md 没存过：甲、乙对它都是新建 → l+2
  clock.t += 31 * 60 * 1000 // 窗口已过 30min
  t.trackSave('c.md', '无链接')
  const day = read().days?.['2026-11-25']
  assert.equal(day?.e, 4) // 4 次保存（a 两次）
  assert.equal(day?.l, 3)
  assert.equal(day?.se, 1)
  assert.equal(day?.docs.length, 3) // 三个不同文档
})

test('weekly rollup: wako at 3 loop days, edits bucket counts distinct docs, sent once', () => {
  const { io, sent, clock } = fakeIO() // 2026-11-25 属于 2026-W48
  const t = createTelemetry(io)
  t.decide(true)
  t.libraryOpened(600, 'opened_existing')
  // 周三、周五、周日各编辑不同文档：3 个活跃天 → WAKO
  t.trackSave('a.md', '[[x]]')
  clock.t = Date.parse('2026-11-27T10:00:00Z')
  t.trackSave('b.md', '[[y]]')
  clock.t = Date.parse('2026-11-29T10:00:00Z')
  t.trackSave('c.md', '[[z]]')
  clock.t = Date.parse('2026-11-30T09:00:00Z') // 周一（W49）：W48 已结束
  t.maybeRollup()
  const rollups = sent.filter(e => e.event === 'weekly_rollup')
  assert.equal(rollups.length, 1) // 只补 since 所在的 W48，不无限回填
  const r = rollups[0]
  assert.equal(r.week_iso, '2026-W48')
  assert.equal(r.days_active, 3)
  assert.equal(r.closed_loop_days, 3)
  assert.equal(r.wako, 1)
  assert.equal(r.edits_bucket, 2) // a/b/c 三个不同文档 → 桶 2（3–9）
  assert.equal(r.link_creates_bucket, 2)
  assert.equal(r.ai_mode, 'none')
  assert.equal(r.sync_active, 0)
  assert.equal(r.library_size_bucket, 3) // 600 篇
  assert.equal(r.origin_cohort, 'existing_new')
  t.maybeRollup() // 已发送的周不重发
  assert.equal(sent.filter(e => e.event === 'weekly_rollup').length, 1)
})

// ---------- M1b 的 AI 事件（03 §4 V2/V3） ----------

test('provider and model family are folded into frozen enums locally', () => {
  assert.equal(aiProviderOf('http://localhost:11434/v1'), 'local')
  assert.equal(aiProviderOf('http://127.0.0.1:1234/v1'), 'local')
  assert.equal(aiProviderOf('https://api.deepseek.com/v1'), 'byok')
  assert.equal(aiProviderOf(''), null)
  assert.equal(aiProviderOf(undefined), null)
  assert.equal(aiModelFamilyOf('deepseek-chat'), 'deepseek')
  assert.equal(aiModelFamilyOf('qwen2.5:7b'), 'qwen')
  assert.equal(aiModelFamilyOf('gpt-4o'), 'gpt')
  assert.equal(aiModelFamilyOf('claude-3'), 'claude')
  assert.equal(aiModelFamilyOf('mistral-7b'), 'other')
  assert.equal(aiModelFamilyOf(''), null)
})

test('ai_request ok marks the day ai-active; first answer fires exactly once per install', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.aiRequest('chat', 'ok', 4200, { base_url: 'https://api.deepseek.com/v1', chat_model: 'deepseek-chat' })
  t.aiRequest('write', 'ok', 800, { base_url: 'https://api.deepseek.com/v1', chat_model: 'deepseek-chat' })
  const requests = sent.filter(e => e.event === 'ai_request')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].kind, 'chat')
  assert.equal(requests[0].outcome, 'ok')
  assert.equal(requests[0].provider, 'byok')
  assert.equal(requests[0].model_family, 'deepseek')
  assert.equal(requests[0].duration_bucket, 2) // 2–5s → 桶 2
  const first = sent.filter(e => e.event === 'ai_first_answer')
  assert.equal(first.length, 1, '每安装至多一条')
  assert.equal(first[0].provider, 'byok')
  // 无 ctx 时 provider 沿用最近 setAiMode 的取值
  t.setAiMode('local')
  t.aiRequest('write', 'ok', 100)
  assert.equal(sent.filter(e => e.event === 'ai_request')[2].provider, 'local')
  assert.equal(sent.filter(e => e.event === 'ai_first_answer').length, 1)
})

test('ai_request err: counted, but no active day and no first answer', () => {
  const { io, sent, read } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.aiRequest('chat', 'err', 300, { base_url: 'http://localhost:11434/v1', chat_model: 'qwen' })
  assert.equal(sent.filter(e => e.event === 'ai_first_answer').length, 0)
  assert.equal(read().days?.['2026-11-25']?.aa ?? 0, 0)
  t.aiRequest('chat', 'ok', 300, { base_url: 'http://localhost:11434/v1', chat_model: 'qwen' })
  assert.equal(read().days?.['2026-11-25']?.aa, 1)
  assert.equal(sent.find(e => e.event === 'ai_first_answer')?.provider, 'local')
})

test('ai events before consent or after deny send nothing', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.aiRequest('chat', 'ok', 100, { base_url: 'http://localhost:11434/v1' })
  t.aiCitationJump(20)
  t.aiDiffDecision('applied_all', 3)
  t.decide(false)
  t.aiRequest('chat', 'ok', 100, { base_url: 'http://localhost:11434/v1' })
  assert.equal(sent.filter(e => e.event !== 'consent_outcome').length, 0)
})

test('citation jump buckets the running daily count and the open latency', () => {
  const { io, sent, read } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.aiCitationJump(40)
  t.aiCitationJump(1200)
  const jumps = sent.filter(e => e.event === 'ai_citation_jump')
  assert.equal(jumps.length, 2)
  assert.equal(jumps[0].jumps_bucket, 1)
  assert.equal(jumps[1].jumps_bucket, 1) // 当日累计 2 → 桶 1
  assert.equal(jumps[0].open_ms_bucket, 0)
  assert.equal(jumps[1].open_ms_bucket, 1) // 1–2s → 桶 1
  assert.equal(read().days?.['2026-11-25']?.jp, 2)
})

test('diff decision applied opens the 30min post-edit window; the next save emits ai_post_edit once', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.aiDiffDecision('applied_partial', 3)
  t.trackSave('a.md', '采纳后改了两笔') // 窗口内的保存 → ai_post_edit
  t.trackSave('a.md', '再改一次') // 窗口已消费：不再发
  assert.equal(sent.filter(e => e.event === 'ai_post_edit').length, 1)
  assert.equal(sent.find(e => e.event === 'ai_post_edit')?.value, 1)
  // 再应用一次，但编辑发生在 31 分钟后：窗口已过期
  t.aiDiffDecision('applied_all', 1)
  clock.t += 31 * 60 * 1000
  t.trackSave('a.md', '过期后的编辑')
  assert.equal(sent.filter(e => e.event === 'ai_post_edit').length, 1, '窗口外的编辑不发')
  // 拒绝不开窗口
  t.aiDiffDecision('rejected', 2)
  t.trackSave('a.md', '拒绝后的编辑')
  assert.equal(sent.filter(e => e.event === 'ai_post_edit').length, 1)
})

test('weekly rollup carries the AI branch: active days, jump and diff buckets, ai_mode', () => {
  const { io, sent, clock } = fakeIO() // 2026-11-25（周二）属于 2026-W48
  const t = createTelemetry(io)
  t.decide(true)
  t.setAiMode('byok')
  t.aiRequest('chat', 'ok', 500, { base_url: 'https://api.deepseek.com/v1' }) // 周二活跃
  t.aiCitationJump(30)
  t.aiDiffDecision('applied_all', 4)
  clock.t = Date.parse('2026-11-26T10:00:00Z') // 周三
  t.aiRequest('write', 'ok', 900, { base_url: 'https://api.deepseek.com/v1' }) // 第二个活跃天
  t.aiRequest('chat', 'err', 100, { base_url: 'https://api.deepseek.com/v1' }) // 失败不计活跃
  clock.t = Date.parse('2026-11-30T09:00:00Z') // 下周一：W48 已结束
  t.maybeRollup()
  const r = sent.find(e => e.event === 'weekly_rollup')
  assert.equal(r?.ai_active_days, 2)
  assert.equal(r?.ai_jumps_bucket, 1)
  assert.equal(r?.ai_diff_applied_bucket, 1)
  assert.equal(r?.ai_mode, 'byok')
})

test('weekly ai branch of an untouched install stays zeros with ai_mode none', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  clock.t = Date.parse('2026-11-30T09:00:00Z')
  t.maybeRollup()
  const r = sent.find(e => e.event === 'weekly_rollup')
  assert.equal(r?.ai_active_days, 0)
  assert.equal(r?.ai_jumps_bucket, 0)
  assert.equal(r?.ai_diff_applied_bucket, 0)
  assert.equal(r?.ai_mode, 'none')
})

test('blank weeks still roll up as zeros (retention denominators)', () => {
  const { io, sent, clock } = fakeIO({ t: Date.parse('2026-10-05T10:00:00Z') }) // W41，之后消失两周
  const t = createTelemetry(io)
  t.decide(true)
  clock.t = Date.parse('2026-10-26T10:00:00Z') // 三周后回来（W44）
  t.maybeRollup()
  const weeks = sent.filter(e => e.event === 'weekly_rollup').map(e => e.week_iso)
  assert.deepEqual(weeks, ['2026-W41', '2026-W42', '2026-W43']) // 空白周也要进留存分母
  assert.equal(sent.find(e => e.week_iso === '2026-W43')?.days_active, 0)
  assert.equal(sent.find(e => e.week_iso === '2026-W43')?.wako, 0)
})

test('settings off wipes local counters; re-enable never re-sends consent_outcome', () => {
  const { io, sent, read } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.trackSave('a.md', '[[x]]')
  t.setEnabled(false)
  assert.equal(t.enabled(), false)
  assert.deepEqual(read().days, {})
  assert.deepEqual(read().prev_links, {})
  t.setEnabled(true)
  t.trackSave('b.md', '[[y]]')
  assert.equal(t.enabled(), true)
  assert.equal(sent.filter(e => e.event === 'consent_outcome').length, 1) // 一次性
  assert.equal(read().days?.['2026-11-25']?.e, 1) // 关闭前的计数已清掉，只剩开启后的
})

// ---------- first_index（03 §4 冻结的独立事件） ----------

test('first_index: done=1 with ms bucket, exactly once per install', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.indexStarted()
  clock.t += 20 * 1000 // 首索引跑了 20s
  t.indexDone()
  const ev = sent.filter(e => e.event === 'first_index')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].first_index_done, 1)
  assert.equal(ev[0].first_index_ms_bucket, 4) // 15–60s → 桶 4
  t.indexStarted()
  t.indexDone() // 之后的索引不再是「首索引」
  assert.equal(sent.filter(e => e.event === 'first_index').length, 1)
})

test('first_index: failure branch sends done=0 without ms bucket', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.indexStarted()
  t.indexFailed()
  const ev = sent.find(e => e.event === 'first_index')
  assert.equal(ev?.first_index_done, 0)
  assert.equal('first_index_ms_bucket' in (ev ?? {}), false) // 失败没有耗时
  t.indexDone() // 失败已定，成功也不重发（每安装至多一条）
  assert.equal(sent.filter(e => e.event === 'first_index').length, 1)
})

test('first_index: abandoned install stays silent (server infers from app_started without first_index)', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.indexStarted()
  t.appStarted(50)
  // 没有索引完成也没有失败分支：不发任何 first_index
  assert.equal(sent.some(e => e.event === 'first_index'), false)
})

test('first_index observed before consent is held, flushed after decide(true), then never again', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  t.indexStarted() // 首启顺序：先索引，后弹同意框
  clock.t += 20 * 1000
  t.indexDone() // 同意未决：不发，攒着
  assert.equal(sent.some(e => e.event === 'first_index'), false)
  t.decide(true)
  const ev = sent.filter(e => e.event === 'first_index')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].first_index_done, 1)
  assert.equal(ev[0].first_index_ms_bucket, 4) // 攒的是同意前的真实首索引耗时（20s → 桶 4）
  t.indexStarted()
  t.indexDone() // 补发过之后不再发
  assert.equal(sent.filter(e => e.event === 'first_index').length, 1)
})

test('first_index failure observed before consent is held as done=0', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.indexStarted()
  t.indexFailed() // 未决：攒 done=0
  assert.equal(sent.some(e => e.event === 'first_index'), false)
  t.decide(true)
  const ev = sent.filter(e => e.event === 'first_index')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].first_index_done, 0)
  assert.equal('first_index_ms_bucket' in (ev[0] ?? {}), false)
})

test('first_index held result survives restart; a second boot must not overwrite it', () => {
  const { io, sent, clock, read } = fakeIO()
  const t1 = createTelemetry(io)
  t1.indexStarted()
  clock.t += 20 * 1000
  t1.indexDone() // 未决，持久化攒着
  assert.equal(read().first_index_pend?.ok, true)
  assert.equal(read().first_index_pend?.ms, 20000)
  const t2 = createTelemetry(io) // 重启（同一份本地状态）
  t2.indexStarted()
  t2.indexDone() // 二次启动的增量索引不得顶替首索引
  assert.equal(sent.some(e => e.event === 'first_index'), false)
  t2.decide(true)
  const ev = sent.filter(e => e.event === 'first_index')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].first_index_ms_bucket, 4) // 发的是重启前攒下的真实首索引
})

test('first_index held result is discarded when consent is denied', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.indexStarted()
  t.indexDone() // 未决：攒着
  t.decide(false) // 拒绝：不发任何事件
  assert.equal(sent.length, 1)
  assert.equal(sent[0].event, 'consent_outcome')
})

// ---------- 冷启动采样时机（裁定：取样在 appStarted() 调用时刻） ----------

test('cold start ms is sampled at appStarted(), not at flush time', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  t.appStarted(1200) // 此刻取样：距实例创建 ≈ 0ms
  clock.t += 10 * 60 * 1000 // 用户在同意框停了 10 分钟
  t.decide(true)
  const started = sent.find(e => e.event === 'app_started')
  assert.equal(started?.cold_start_ms_bucket, 0) // 补发用取样值；若在 decide 时才算会是桶 5
})

// ---------- V2 漏斗：ai_config_opened / saved / test ----------

test('config funnel: opened each entry, saved with provider, test with err_code enum', () => {
  const { io, sent } = fakeIO()
  const t = createTelemetry(io)
  t.decide(true)
  t.aiConfigOpened()
  t.aiConfigOpened() // 每次进入分组都计一次
  t.aiConfigSaved('https://api.deepseek.com/v1')
  t.aiConfigTest('ok')
  t.aiConfigTest('conn')
  const opened = sent.filter(e => e.event === 'ai_config_opened')
  assert.equal(opened.length, 2)
  assert.equal('provider' in opened[0], false, 'opened 无事件字段')
  const saved = sent.find(e => e.event === 'ai_config_saved')
  assert.equal(saved?.provider, 'byok')
  const tests = sent.filter(e => e.event === 'ai_config_test')
  assert.deepEqual(tests.map(e => e.result), ['ok', 'conn'])
  // 拒绝时整条漏斗静默
  const { io: io2, sent: sent2 } = fakeIO()
  const t2 = createTelemetry(io2)
  t2.decide(false)
  t2.aiConfigOpened()
  t2.aiConfigSaved('https://api.deepseek.com/v1')
  t2.aiConfigTest('ok')
  assert.equal(sent2.filter(e => e.event !== 'consent_outcome').length, 0)
})

// ---------- 出网字段白名单（18 §12.1：新增字段默认拒绝） ----------

const ENVELOPE_KEYS = ['install_id', 'ts', 'event']
const EVENT_TABLE: Record<string, string[]> = {
  consent_outcome: ['outcome'],
  app_started: ['library_size_bucket', 'cold_start_ms_bucket'],
  first_library_setup: ['origin', 'library_size_bucket'],
  first_index: ['first_index_done', 'first_index_ms_bucket'],
  weekly_rollup: [
    'week_iso',
    'days_active',
    'closed_loop_days',
    'wako',
    'edits_bucket',
    'link_creates_bucket',
    'ai_active_days',
    'ai_jumps_bucket',
    'ai_diff_applied_bucket',
    'library_size_bucket',
    'origin_cohort',
    'ai_mode',
    'sync_active',
  ],
  ai_request: ['kind', 'outcome', 'provider', 'model_family', 'duration_bucket'],
  ai_first_answer: ['provider'],
  ai_citation_jump: ['jumps_bucket', 'open_ms_bucket'],
  ai_diff_decision: ['decision', 'blocks_bucket'],
  ai_post_edit: ['value'],
  ai_config_opened: [],
  ai_config_saved: ['provider'],
  ai_config_test: ['result'],
}

test('outgoing field sets exactly equal the frozen event table, for every event', () => {
  const { io, sent, clock } = fakeIO()
  const t = createTelemetry(io)
  // 一条流水线凑齐十类事件
  t.appStarted(1200)
  t.libraryOpened(1200, 'opened_existing')
  t.decide(true) // consent_outcome + 补发 app_started + first_library_setup
  t.indexStarted()
  t.indexDone() // first_index
  t.aiRequest('chat', 'ok', 4200, { base_url: 'https://api.deepseek.com/v1', chat_model: 'deepseek-chat' }) // ai_request + ai_first_answer
  t.aiCitationJump(40)
  t.aiDiffDecision('applied_all', 3)
  t.trackSave('a.md', '采纳后编辑') // ai_post_edit（apply 后 30 分钟内）
  t.aiConfigOpened()
  t.aiConfigSaved('https://api.deepseek.com/v1')
  t.aiConfigTest('ok')
  clock.t = Date.parse('2026-11-30T09:00:00Z')
  t.maybeRollup() // weekly_rollup（W48）
  const seen = new Set<string>()
  for (const e of sent) {
    seen.add(e.event)
    const fields = Object.keys(e).filter(k => !ENVELOPE_KEYS.includes(k)).sort()
    assert.deepEqual(fields, [...EVENT_TABLE[e.event]].sort(), `事件 ${e.event} 的出网字段不等于冻结事件表`)
  }
  assert.deepEqual(
    [...seen].sort(),
    Object.keys(EVENT_TABLE).sort(),
    '十三类事件都必须在流水线中出现',
  )
})
