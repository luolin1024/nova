// 运行：node --test src/lib/skills.test.ts
// Skills（N3b + skills 交互重做 PRD）前端纯逻辑：`/` 唤起的查询解析与候选过滤、
// 发送的前导 /技能 解析、触发词匹配（research 技能转交 W1 流程）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assembleSkillParams, enabledSkills, matchesTriggers, resolveSlash, RESEARCH_SKILL_ID, slashCandidates, slashQuery, triggerSuggestions, type SkillView, type SkillsList } from './skills.ts'

const skill = (id: string, enabled: boolean, extra: Partial<SkillView> = {}): SkillView => ({
  id,
  name: id,
  description: '',
  triggers: [],
  version: '1.0.0',
  entry_type: 'prompt',
  entry_file: 'prompts/main.md',
  tool_allowlist: [],
  inputs: [],
  pinyin: [],
  enabled,
  origin: 'installed',
  shadowed: false,
  ...extra,
})

test('面板技能选择器（N3b）：只列已启用的技能，空/null 安全', () => {
  const list: SkillsList = { skills: [skill('a', true), skill('b', false), skill('c', true)], errors: [] }
  assert.deepEqual(enabledSkills(list).map(s => s.id), ['a', 'c'])
  assert.deepEqual(enabledSkills({ skills: [], errors: ['x：坏'] }), [])
  assert.deepEqual(enabledSkills(null), [])
})

test('触发词匹配（W2）：命中任一触发词即真，不分大小写，空触发词不命中', () => {
  assert.equal(matchesTriggers('帮我调研一下本地优先笔记工具', ['调研', '研究']), true)
  assert.equal(matchesTriggers('ReSearch 这件事怎么看', ['research']), true, '英文触发词不分大小写')
  assert.equal(matchesTriggers('今天天气不错', ['调研', '研究']), false)
  assert.equal(matchesTriggers('调研', []), false, '无触发词不命中')
  assert.equal(matchesTriggers('任意问题', ['', '  ']), false, '空白触发词不命中')
  assert.equal(matchesTriggers('', ['调研']), false, '空问题不命中')
})

test('内置研究技能（W2）：随包 SKILL.md 的触发词就是「研究/调研类问题」的现役口径，假端点转交靠它', () => {
  const md = fs.readFileSync(
    fileURLToPath(new URL(`../../src-tauri/resources/skills/${RESEARCH_SKILL_ID}/SKILL.md`, import.meta.url)),
    'utf8',
  )
  const frontmatter = md.split('---')[1] ?? ''
  const triggers = [...frontmatter.matchAll(/^\s*-\s+(.+)$/gm)].map(m => m[1].trim())
  assert.ok(triggers.includes('调研') && triggers.includes('研究'), `触发词缺研究/调研：${triggers}`)
  // 真实问题的命中/不命中（send 路由的验收口径）
  assert.equal(matchesTriggers('帮我调研一下双链笔记工具的现状', triggers), true)
  assert.equal(matchesTriggers('深入研究一下增量索引的原理', triggers), true)
  assert.equal(matchesTriggers('帮我写一篇周报', triggers), false, '写作类问题不进研究流程')
  assert.equal(matchesTriggers('总结一下这篇笔记', triggers), false, '摘要类问题不进研究流程')
})

// ---------- `/` 唤起（skills 交互重做 PRD 裁定 1） ----------

test('slashQuery：以 / 开头且 / 后到光标无空白才弹补全，查询词剥掉 /', () => {
  assert.equal(slashQuery('/', 1), '', '刚打出 /：空查询列全部')
  assert.equal(slashQuery('/dem', 4), 'dem')
  assert.equal(slashQuery('/知识整理', 5), '知识整理', '中文查询词')
  assert.equal(slashQuery('/名称 问题', 8), null, '已带空格 = 直发形态，面板关')
  assert.equal(slashQuery('你好 /dem', 8), null, '/ 不在输入开头不触发')
  assert.equal(slashQuery('dem', 3), null, '非 / 开头不触发')
  assert.equal(slashQuery('/', 0), null, '光标在 / 之前不触发')
})

test('slashCandidates：启用技能优先级序，子串不分大小写匹配 name/description/id；停用与遮蔽旁路可见', () => {
  const list: SkillView[] = [
    skill('knowledge-writing', true, { name: '写作起草', description: '基于引用文档起草' }),
    skill('knowledge-research', true, { name: '知识研究', description: '联网深度研究', origin: 'builtin' }),
    skill('demo', true, { origin: 'vault_pi', shadowed: true, name: 'Demo', description: '同名覆盖的库级副本' }),
    skill('stopped', false, { name: '停用技能' }),
  ]
  assert.deepEqual(slashCandidates(list, '').map(s => s.id), ['knowledge-writing', 'knowledge-research', 'demo'], '空查询列全部启用（含遮蔽旁）')
  assert.deepEqual(slashCandidates(list, 'DEM').map(s => s.id), ['demo'], 'id 子串不分大小写')
  assert.deepEqual(slashCandidates(list, '研究').map(s => s.id), ['knowledge-research'], 'description 命中')
  assert.deepEqual(slashCandidates(list, '写作').map(s => s.id), ['knowledge-writing'], 'name 命中')
  assert.deepEqual(slashCandidates(list, 'zzz'), [], '无命中为空（面板给「没有匹配」文案）')
  assert.deepEqual(slashCandidates(list, ' stopped'), [], '空白查询词 trim 后仍过滤')
})

test('triggerSuggestions（T-32）：查询词是触发词的前缀或包含触发词即建议；空查询/停用/遮蔽不出', () => {
  const list: SkillView[] = [
    skill('knowledge-research', true, { name: '知识研究', triggers: ['调研', '深度研究', 'Research'] }),
    skill('stopped', false, { triggers: ['调研'] }),
    skill('shadow', true, { shadowed: true, triggers: ['调研'] }),
  ]
  assert.deepEqual(triggerSuggestions(list, '调').map(s => s.id), ['knowledge-research'], '前缀：正在打')
  assert.deepEqual(triggerSuggestions(list, '帮我调研一下').map(s => s.id), ['knowledge-research'], '包含：词已打进输入')
  assert.deepEqual(triggerSuggestions(list, '深度研').map(s => s.id), ['knowledge-research'], '多字触发词同样前缀命中')
  assert.deepEqual(triggerSuggestions(list, 'rese').map(s => s.id), ['knowledge-research'], '英文触发词不分大小写')
  assert.deepEqual(triggerSuggestions(list, ''), [], '空查询面板已列全部，不重复建议')
  assert.deepEqual(triggerSuggestions(list, 'zzz'), [], '无接近触发词不出')
})

test('resolveSlash：直发 /名称 = 选中生效一轮；未知 /名称 整段原文按普通对话；裸 / 与非 / 返回 null', () => {
  const list: SkillView[] = [
    skill(RESEARCH_SKILL_ID, true, { name: '知识研究', origin: 'builtin' }),
    skill('demo', true, { name: 'Demo', origin: 'vault_pi' }),
  ]
  assert.deepEqual(resolveSlash(list, '/knowledge-research 帮我调研双链'), { id: RESEARCH_SKILL_ID, rest: '帮我调研双链' })
  assert.deepEqual(resolveSlash(list, '/demo   写周报 '), { id: 'demo', rest: '写周报' }, '多空白分隔，rest 去首尾空白')
  assert.deepEqual(resolveSlash(list, '/Demo'), { id: 'demo', rest: '' }, '名称精确匹配不分大小写；rest 空 = 选中生效')
  assert.deepEqual(resolveSlash(list, '/知识研究 调研'), { id: RESEARCH_SKILL_ID, rest: '调研' }, '中文名称可唤起')
  const unknown = resolveSlash(list, '/nope 你好')
  assert.ok(unknown && 'token' in unknown && unknown.id === null && unknown.token === 'nope' && unknown.rest === '/nope 你好', '未知：整段原文回传')
  assert.equal(resolveSlash(list, '/'), null, '裸 / 按普通对话')
  assert.equal(resolveSlash(list, '/ 已停用技能?'), null, '/ 后空白不算技能 token')
  assert.equal(resolveSlash(list, '普通问题'), null, '非 / 开头')
  assert.deepEqual(resolveSlash(list, '/stopped x'), { id: null, token: 'stopped', rest: '/stopped x' }, '不在清单的技能同未知口径')
  const shadowed = [skill('demo', true, { origin: 'vault_pi', shadowed: true }), skill('demo', true, { origin: 'installed' })]
  assert.deepEqual(resolveSlash(shadowed, '/demo x'), { id: 'demo', rest: 'x' }, '遮蔽条目不参与直发解析（生效的永远是未遮蔽那份）')
})

test('enabledSkills（N3b）：只列已启用的技能，空/null 安全', () => {
  const list: SkillsList = { skills: [skill('a', true), skill('b', false), skill('c', true)], errors: [] }
  assert.deepEqual(enabledSkills(list).map(s => s.id), ['a', 'c'])
  assert.deepEqual(enabledSkills({ skills: [], errors: ['x：坏'] }), [])
  assert.deepEqual(enabledSkills(null), [])
})

test('slashCandidates 拼音别名（T-61）：全拼/首字母别名子串命中，不分大小写；停用不出', () => {
  const list: SkillView[] = [
    skill('beifen', true, { name: '备份', pinyin: ['beifen', 'bf'] }),
    skill('zhishi-research', true, { name: '知识研究', origin: 'builtin', pinyin: ['zhishiyanjiu', 'zsyj'] }),
    skill('stopped', false, { name: '停用', pinyin: ['tingyong'] }),
  ]
  assert.deepEqual(slashCandidates(list, 'bf').map(s => s.id), ['beifen'], '首字母别名命中')
  assert.deepEqual(slashCandidates(list, 'yanjiu').map(s => s.id), ['zhishi-research'], '全拼片段命中')
  assert.deepEqual(slashCandidates(list, 'ZSYJ').map(s => s.id), ['zhishi-research'], '别名不分大小写')
  assert.deepEqual(slashCandidates(list, '备份').map(s => s.id), ['beifen'], '中文名照常命中')
  assert.deepEqual(slashCandidates(list, 'ting'), [], '停用技能别名不命中')
})

test('assembleSkillParams（T-61）：非空值收进参数表，空白跳过；未声明字段不收', () => {
  const inputs = [
    { name: 'tone', label: '语气', type: 'text' },
    { name: 'extra', label: '备注', type: 'textarea' },
  ]
  assert.deepEqual(assembleSkillParams(inputs, { tone: '  正式  ', extra: '', undeclared: 'x' }), { tone: '正式' })
  assert.deepEqual(assembleSkillParams(inputs, {}), {})
  assert.deepEqual(assembleSkillParams([], { tone: '正式' }), {})
})
