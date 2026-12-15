// 运行：node --test src/lib/settingsGroups.test.ts
// 设计波 2026-12-03：设置双栏（左分组目录 + 右内容）。目录清单是纯数据，这里锁定其完整性。
// 打磨五波 2026-12-04 重组：AI 一个菜单（模型对接/MCP/技能三子节）、网页并入文件与链接、云同步并入账号。
// T-116（2026-12-14）：「隐私」并入「关于」（遥测两开关随关于页「数据与隐私」小节），目录 9 项 → 8 项。
// T-114 最终裁定 + T-118 设置收口（2026-12-15）：AI 区块更名「智能体」，智能体配置为其内一节（模型配置下方）。
// T-129（2026-12-15）：分组顺序 = 账号、智能体、快捷键、文件与链接、外观、编辑器、插件、关于；子页签「模型对接」更名「智能体配置」（key 不变）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { AI_TABS, SETTINGS_GROUPS } from './settingsGroups.ts'

test('设置目录：分组清单完整（隐私并入关于后 8 项）且 key 与 label 均不重复', () => {
  const keys = SETTINGS_GROUPS.map(g => g.key)
  const labels = SETTINGS_GROUPS.map(g => g.label)
  assert.equal(new Set(keys).size, keys.length, 'key 不重复')
  assert.equal(new Set(labels).size, labels.length, 'label 不重复')
  for (const required of ['appearance', 'ai', 'account', 'plugins', 'editor', 'files', 'shortcuts', 'about']) {
    assert.ok(keys.includes(required), `目录含分组 ${required}`)
  }
  assert.ok(!keys.includes('ui'), '「界面」组撤销：默认组织模式行删除（Ctrl+\\ 切换仍持久化）')
  assert.ok(!keys.includes('privacy'), '「隐私」组并入「关于」：遥测两开关随关于页「数据与隐私」小节（T-116）')
  // T-114 最终裁定 + T-118：AI 区块更名「智能体」（智能体配置 = 区块内一节，模型配置下方；不与 AI 平级、不单独成区）
  assert.equal(labels[keys.indexOf('ai')], '智能体', 'AI 区块标签 = 智能体')
  assert.ok(!labels.includes('AI'), '旧「AI」标签清干净')
})

test('设置重组（打磨五波）：MCP/技能并进 AI 菜单、网页并入文件与链接、云同步并入账号（不再有独立目录项）', () => {
  const keys = SETTINGS_GROUPS.map(g => g.key)
  assert.ok(!keys.includes('mcp') && !keys.includes('skills'), '① MCP/技能不再是独立目录项（AI 组内子节承载）')
  assert.ok(!keys.includes('web'), '② 「网页与链接」并入「文件与链接」')
  assert.ok(!keys.includes('cloudsync'), '③ 云同步组撤销（入口与说明并入「账号」）')
  assert.ok(keys.includes('plugins') && keys.includes('files') && keys.includes('account'), '保留插件/文件与链接/账号目录项')
})

test('AI 组顶栏页签（六项打磨 2026-12-06）：恰四签、顺序=智能体配置/研究搜索/MCP/技能（T-129② 更名，key 不变）', () => {
  assert.deepEqual(AI_TABS.map(t => t.key), ['models', 'research', 'mcp', 'skills'])
  assert.deepEqual(AI_TABS.map(t => t.label), ['智能体配置', '研究搜索', 'MCP', '技能'])
})

test('设置组顺序（T-129① 负责人指定）：账号、智能体、快捷键、文件与链接、外观、编辑器、插件、关于', () => {
  assert.deepEqual(SETTINGS_GROUPS.map(g => g.key), [
    'account',
    'ai',
    'shortcuts',
    'files',
    'appearance',
    'editor',
    'plugins',
    'about',
  ])
})
