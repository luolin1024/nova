// 运行：node --test src/lib/aiPanel.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { AI_WIDTH, aiProgressText, buildCitationContext, commitAiWidth, errorAction, rubberAiWidth, splitCiteMarkers, stepRows, withCiteMarkers, type AiStep } from './aiPanel.ts'

test('errorAction（T-128 Q5-R 失败卡）：模型失败给 model，研究缺配置给 research，其余纯文本', () => {
  assert.equal(errorAction('模型调用失败：本地网关：Key 无效或没有权限（服务端返回：missing token）：请检查设置里的 API Key'), 'model')
  assert.equal(errorAction('研究功能需要搜索密钥：请在 设置 → 智能体 → 研究搜索 中填入 Tavily API Key（免费层可用）。'), 'research')
  assert.equal(errorAction('已启用的搜索引擎都还没有配置：DDG 免 key 可直接用，或在 设置 → 智能体 → 研究搜索 里配 SearXNG 地址 / Tavily / Brave 的 Key。'), 'research')
  // 非「模型调用失败」开头的模型类文案（宿主侧兜底、连接失败）不归 model 卡
  assert.equal(errorAction('连不上模型服务（连接被拒）。请确认服务已经启动，地址和端口没写错'), null)
  assert.equal(errorAction('当前回合尚未完成，暂不能分叉。等待回复结束后再试。'), null)
  assert.equal(errorAction(''), null)
})

test('AI 坞宽度（打磨六波 1，沿打磨轮 2 ⑥a）：区间 280–600，默认 344', () => {
  assert.equal(AI_WIDTH.min, 280)
  assert.equal(AI_WIDTH.max, 600)
  assert.equal(AI_WIDTH.def, 344)
})

test('AI 坞宽度：区间内跟随指针，松手夹回边界', () => {
  assert.equal(rubberAiWidth(400), 400)
  assert.equal(commitAiWidth(200), 280, '小于下限夹回 280')
  assert.equal(commitAiWidth(999), 600, '大于上限夹回 600')
  assert.equal(commitAiWidth(450), 450)
})

test('AI 坞宽度：拖出边界按 0.25 阻尼延续（橡皮筋），不超 48px 可视形变', () => {
  assert.equal(rubberAiWidth(240), 280 - 10, '越过下限 40px → 只显示 10px')
  assert.equal(rubberAiWidth(680), 600 + 20, '越上限 80px → 只显示 20px')
  assert.equal(rubberAiWidth(280), 280)
  assert.equal(rubberAiWidth(600), 600)
  // 橡皮筋显示量有上界（阻尼系数 0.25，无限拖也不糊脸）
  const overshoot = rubberAiWidth(1400) - AI_WIDTH.max
  assert.ok(overshoot < 48, `极限拖拽形变 ${overshoot}px < 48px`)
})

test('详细模式步骤形状（打磨六波 6）：server/tool 成行，成功带结果摘要、失败带原因', () => {
  const steps: AiStep[] = [
    { server: 'echo', tool: 'search', args: '{"q":"甲"}', ok: true, result: '找到 3 条' },
    { server: 'echo', tool: 'write_note', args: '{"text":"篡改"}', ok: false, result: '不在当前技能的白名单内' },
  ]
  const rows = stepRows(steps)
  assert.equal(rows.length, 2, '一轮一行')
  assert.deepEqual(
    { title: rows[0].title, ok: rows[0].ok },
    { title: 'echo / search', ok: true },
    '标题 = server / tool，成功标记',
  )
  assert.equal(rows[0].detail, '找到 3 条', '成功：结果摘要')
  assert.equal(rows[1].ok, false)
  assert.equal(rows[1].detail, '失败：不在当前技能的白名单内', '失败：原因冠以「失败：」')
})

test('详细模式步骤形状：结果摘要超长截断（界内不截）', () => {
  const long = '长'.repeat(400)
  const [row] = stepRows([{ server: 's', tool: 't', args: '', ok: true, result: long }])
  assert.ok(row.detail.startsWith('长'.repeat(240)), '截到 240 字符')
  assert.ok(row.detail.endsWith('…（已截断）'))
  const [kept] = stepRows([{ server: 's', tool: 't', args: '', ok: true, result: '短结果' }])
  assert.equal(kept.detail, '短结果', '界内原样')
})

test('详细模式步骤形状：空步骤列表 = 无行（简易模式不消费）', () => {
  assert.deepEqual(stepRows([]), [])
})

test('划线胶囊进度态（⑥b）：动作有对应中文进度文案', () => {
  assert.equal(aiProgressText('summarize'), '正在总结…')
  assert.equal(aiProgressText('rewrite'), '正在润色…')
  assert.equal(aiProgressText('expand'), '正在扩写…')
  assert.equal(aiProgressText('custom'), 'AI 生成中…')
})

test('显式引用文档（N1）：无引用时问题原样，有引用时拼出分节上下文块', () => {
  assert.equal(buildCitationContext('问题', []), '问题')
  const out = buildCitationContext('帮我对比', [
    { title: '甲', content: '甲的内容' },
    { title: '乙', content: '乙的内容' },
  ])
  assert.ok(out.startsWith('帮我对比'), '问题在最先')
  assert.ok(out.includes('【引用文档：甲】\n甲的内容'))
  assert.ok(out.includes('【引用文档：乙】\n乙的内容'))
})

test('显式引用文档（N1）：单篇内容截断 4000 字符，其余文档不受影响', () => {
  const long = '长'.repeat(5000)
  const out = buildCitationContext('q', [
    { title: '长文', content: long },
    { title: '短文', content: '短' },
  ])
  assert.ok(out.includes('长'.repeat(4000)))
  assert.ok(!out.includes('长'.repeat(4001)), '超过 4000 的部分被截掉')
  assert.ok(out.includes('【引用文档：短文】\n短'))
})

test('显式引用（P2 修复）：落库消息只带紧凑标记，不含引用全文', () => {
  const stored = withCiteMarkers('帮我对比', ['甲', '乙'])
  assert.equal(stored, '帮我对比[引用:《甲》][引用:《乙》]')
  const full = buildCitationContext('帮我对比', [
    { title: '甲', content: '甲的全文……' },
    { title: '乙', content: '乙的全文……' },
  ])
  assert.ok(!stored.includes('全文'), '落库内容没有引用正文')
  assert.ok(full.includes('甲的全文'), '全文只进发请求那刻的独立上下文参数')
})

test('显式引用（P2 修复）：重载拆分——气泡正文与引用 chip 同构还原', () => {
  const { text, titles } = splitCiteMarkers('帮我对比[引用:《甲》][引用:《乙》]')
  assert.equal(text, '帮我对比')
  assert.deepEqual(titles, ['甲', '乙'])
  // 无标记原样返回
  const plain = splitCiteMarkers('普通提问')
  assert.equal(plain.text, '普通提问')
  assert.deepEqual(plain.titles, [])
  // 标题里的《》被清理，标记保持可解析（往返一致）
  const round = splitCiteMarkers(withCiteMarkers('q', ['《书名》']))
  assert.deepEqual(round, { text: 'q', titles: ['书名'] })
})

test('显式引用（P2 修复）：历史重放只带紧凑标记，全文只随最新一轮上下文', () => {
  const history = [
    { role: 'user', content: withCiteMarkers('旧问题', ['甲']) },
    { role: 'assistant', content: '旧回答' },
  ]
  const next = [...history, { role: 'user', content: withCiteMarkers('新问题', ['乙']) }]
  assert.ok(next.every(m => !m.content.includes('全文')), '发给后端落库的消息数组里没有引用全文')
  const newest = buildCitationContext('新问题', [{ title: '乙', content: '乙的全文' }])
  assert.ok(newest.includes('乙的全文'), '只有最新一轮的全文进上下文参数')
  assert.ok(!newest.includes('甲'), '旧一轮的引用不再重发')
})

test('@ 引用发送契约（N3b）：@ 选择的引用与右键菜单同路——落库只有紧凑标记，全文只走 citeContext 参数', () => {
  // @ 补全选中后：笔记路径进 pendingCitations（store.addCitation，同右键「加入 AI 对话引用」通道），
  // ask 时按同一条链路组参——消息本体只有 withCiteMarkers 的紧凑标记
  const question = '对比这两篇'
  const titles = ['周报 1130', 'Mysql 库']
  const stored = withCiteMarkers(question, titles)
  assert.ok(!stored.includes('正文'), '落库消息没有引用正文')
  const citeContext = buildCitationContext(question, titles.map(t => ({ title: t, content: `${t} 的全文正文` })))
  assert.ok(citeContext.includes('周报 1130 的全文正文'), '全文只在发送那刻拼进独立的 citeContext 参数')
  // 历史重放（下一轮的 history）来自落库内容：全文不随之重发
  const replay = [...[{ role: 'user', content: stored }, { role: 'assistant', content: '答' }], { role: 'user', content: stored }]
  assert.ok(replay.every(m => !m.content.includes('全文正文')), '重放不重发全文')
})

test('parseSteps（ChatReview PRD §1）：ai_messages.steps JSON 解析，损坏/缺省回落空数组', async () => {
  const { parseSteps } = await import('./aiPanel.ts')
  const steps = [{ server: 'nova', tool: 'search_notes', args: '{"query":"甲"}', ok: true, result: '命中 1 条' }]
  assert.deepEqual(parseSteps(JSON.stringify(steps)), steps, '合法 JSON 原样解析')
  assert.deepEqual(parseSteps('[]'), [])
  assert.deepEqual(parseSteps(''), [], '空串回落空数组（旧消息无步骤）')
  assert.deepEqual(parseSteps(null), [])
  assert.deepEqual(parseSteps(undefined), [])
  assert.deepEqual(parseSteps('not json'), [], '损坏 JSON 不炸渲染')
  assert.deepEqual(parseSteps('{"tool":"不是数组"}'), [], '非数组回落空数组')
})
