// 运行：node --test src/lib/settingsGroups.test.ts
// 设计波 2026-12-03：设置双栏（左分组目录 + 右内容）。目录清单是纯数据，这里锁定其完整性。
// 打磨五波 2026-12-04 重组：AI 一个菜单（模型对接/MCP/技能三子节）、网页并入文件与链接、云同步并入账号。
import test from 'node:test'
import assert from 'node:assert/strict'
import { AI_TABS, SETTINGS_GROUPS } from './settingsGroups.ts'

test('设置目录：分组清单完整（设置中心批后 9 项）且 key 与 label 均不重复', () => {
  const keys = SETTINGS_GROUPS.map(g => g.key)
  const labels = SETTINGS_GROUPS.map(g => g.label)
  assert.equal(new Set(keys).size, keys.length, 'key 不重复')
  assert.equal(new Set(labels).size, labels.length, 'label 不重复')
  for (const required of ['appearance', 'ai', 'account', 'plugins', 'editor', 'files', 'shortcuts', 'privacy', 'about']) {
    assert.ok(keys.includes(required), `目录含分组 ${required}`)
  }
  assert.ok(!keys.includes('ui'), '「界面」组撤销：默认组织模式行删除（Ctrl+\\ 切换仍持久化）')
})

test('设置重组（打磨五波）：MCP/技能并进 AI 菜单、网页并入文件与链接、云同步并入账号（不再有独立目录项）', () => {
  const keys = SETTINGS_GROUPS.map(g => g.key)
  assert.ok(!keys.includes('mcp') && !keys.includes('skills'), '① MCP/技能不再是独立目录项（AI 组内子节承载）')
  assert.ok(!keys.includes('web'), '② 「网页与链接」并入「文件与链接」')
  assert.ok(!keys.includes('cloudsync'), '③ 云同步组撤销（入口与说明并入「账号」）')
  assert.ok(keys.includes('plugins') && keys.includes('files') && keys.includes('account'), '保留插件/文件与链接/账号目录项')
})

test('AI 组顶栏页签（六项打磨 2026-12-06）：恰四签、顺序=模型对接/研究搜索/MCP/技能', () => {
  assert.deepEqual(AI_TABS.map(t => t.key), ['models', 'research', 'mcp', 'skills'])
  assert.deepEqual(AI_TABS.map(t => t.label), ['模型对接', '研究搜索', 'MCP', '技能'])
})
