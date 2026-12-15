// 运行：node --test src/lib/pluginRegistry.test.ts
// 插件注册表 v1（ADR-056/057、33-插件规范 §3/§4，W-P1）：Manifest v1 校验、bundled 官方插件目录、
// 启停状态（settings 惯例：只落停用项，缺省=启用）。本文件只测纯逻辑，不 import 任何组件。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFICIAL_PLUGINS,
  PERMISSION_WHITELIST,
  contributedCommands,
  contributedSidebarEntries,
  isPanelContribution,
  officialEnabled,
  officialManifestOf,
  officialPanelOpen,
  toggleOfficialPlugin,
  validateManifestV1,
  type PluginManifestV1,
  contributedViews,
} from './pluginRegistry.ts'

const officialManifest = (overrides: Partial<PluginManifestV1> = {}): unknown => ({
  id: 'official.projects',
  name: 'Projects',
  version: '1.0.0',
  tier: 'official',
  entry: { view: 'ProjectsView' },
  permissions: ['view.projects'],
  minAppVersion: '0.1.0',
  description: '项目管理与任务看板',
  author: 'Nova Official',
  ...overrides,
})

test('Manifest v1 校验：合法官方清单通过，字段与白名单逐项落实（33 规范 §3）', () => {
  const m = validateManifestV1(officialManifest())
  assert.equal(m.id, 'official.projects')
  assert.equal(m.tier, 'official')
  assert.equal((m.entry as { view: string }).view, 'ProjectsView')

  // 沙箱档（v1 形态）：entry 是目录内相对路径，id 不得占用 official. 命名空间
  const sandbox = validateManifestV1(officialManifest({ id: 'com.example.demo', tier: 'sandbox', entry: 'entry.js', permissions: ['commands'] }))
  assert.equal(sandbox.entry, 'entry.js')

  for (const [value, why] of [
    [officialManifest({ id: 'projects', tier: 'official' }), '官方 id 缺命名空间'],
    [officialManifest({ id: 'official.大写', tier: 'official' }), '官方 id 含非法字符'],
    [officialManifest({ id: 'official.projects', tier: 'sandbox' }), 'sandbox 档占用 official. 命名空间'],
    [officialManifest({ id: 'com.x', tier: 'sandbox', entry: 'e.js' }), '缺 tier'],
    [officialManifest({ id: 'com.x', tier: 'bogus', entry: 'e.js' }), 'tier 越界'],
    [officialManifest({ version: '', entry: { view: 'V' } }), '空版本'],
    [officialManifest({ name: '', entry: { view: 'V' } }), '空名称'],
    [officialManifest({ entry: { view: '' } }), '官方档空视图入口'],
    [officialManifest({ entry: 'e.js' }), '官方档缺 entry.view'],
    [officialManifest({ id: 'com.x', tier: 'sandbox', entry: '/abs.js' }), '沙箱绝对路径入口'],
    [officialManifest({ id: 'com.x', tier: 'sandbox', entry: '../outside.js' }), '沙箱入口穿越'],
    [officialManifest({ minAppVersion: '' }), '缺最低应用版本'],
    ['not-an-object', '清单不是对象'],
  ] as [unknown, string][]) {
    assert.throws(() => validateManifestV1(value), `${why} 应被拒绝`)
  }
})

test('未知权限拒绝；顶级视图权限仅官方档可声明（33 规范 §3 校验条款）', () => {
  assert.throws(() => validateManifestV1(officialManifest({ permissions: ['no-such-perm'] })), '白名单外权限拒绝')
  assert.throws(() => validateManifestV1(officialManifest({ permissions: 'commands' })), '权限不是数组拒绝')
  assert.throws(
    () => validateManifestV1(officialManifest({ id: 'com.example.demo', tier: 'sandbox', entry: 'e.js', permissions: ['view.projects'] })),
    '沙箱档声明官方视图权限拒绝',
  )
  // 六项 v0 沙箱权限官方档也可声明（白名单是并集），加上视图项正好十项
  const m = validateManifestV1(officialManifest({ permissions: ['commands', 'sidebar', 'note.read', 'note.write', 'settings.storage', 'sync.webdav', 'view.projects', 'view.automation', 'view.messaging'] }))
  assert.equal(m.permissions.length, 9)
  assert.equal(PERMISSION_WHITELIST.length, 9, '白名单 = 六 v0 项 + 三视图项（T-121 ④：hub 迁沙箱包，view.hub 摘除）')
})

test('bundled 官方插件目录（33 规范 §5 + T-55/T-107 + T-121 ④）：视图三件、id 命名空间、随包清单全过校验；hub/PicGo 已迁沙箱包', () => {
  assert.deepEqual(OFFICIAL_PLUGINS.map(p => p.id), ['official.projects', 'official.automation', 'official.messaging'])
  assert.equal(OFFICIAL_PLUGINS.some(p => p.id === 'official.hub' || p.id === 'official.picgo'), false, 'hub/PicGo 迁 resources/plugins-available（Ribbon 入口随之自动消失）')
  for (const p of OFFICIAL_PLUGINS) {
    assert.ok(p.id.startsWith('official.'), `${p.id} 在官方命名空间`)
    const m = officialManifestOf(p)
    assert.equal(m.tier, 'official')
  }
  for (const p of OFFICIAL_PLUGINS.filter(x => x.view)) {
    assert.equal(p.permission, `view.${p.view}`, `${p.id} 视图权限与挂载视图对应`)
    const m = officialManifestOf(p)
    assert.ok('view' in m.entry && m.entry.view === `${p.name}View`, `${p.id} 随包清单以视图入口签发`)
    assert.deepEqual(m.permissions, [p.permission], '随包清单只声明视图权限（官方门面走 authorize_root）')
  }
})

test('启停状态（33 规范 §4，settings 惯例）：缺省=启用，落盘只存停用项，启用即摘除键', () => {
  assert.equal(officialEnabled({}, 'official.projects'), true, '无记录 = 启用')
  assert.equal(officialEnabled({ official_plugins: undefined }, 'official.projects'), true)
  assert.equal(officialEnabled({ official_plugins: { 'official.projects': false } }, 'official.projects'), false, '停用项生效')

  let map = toggleOfficialPlugin(undefined, 'official.projects', false)
  assert.deepEqual(map, { 'official.projects': false }, '停用 = 记 false')
  assert.equal(officialEnabled({ official_plugins: map }, 'official.projects'), false)

  map = toggleOfficialPlugin(map, 'official.projects', true)
  assert.deepEqual(map, {}, '启用 = 摘除键（不落启用项）')
  assert.equal(officialEnabled({ official_plugins: map }, 'official.projects'), true)

  // 不改传入对象；多插件互不干扰
  const original = { 'official.messaging': false }
  const next = toggleOfficialPlugin(original, 'official.automation', false)
  assert.deepEqual(original, { 'official.messaging': false }, '纯函数不改入参')
  assert.deepEqual(next, { 'official.messaging': false, 'official.automation': false })
})

test('贡献点 v0（PRD §7.3 / 33 规范 §3.1）：旧 manifest 无 contributes 字段 = 无贡献不报错；合法声明聚合进顶栏；停用插件声明摘除', () => {
  // 兼容性：旧格式（无 contributes）校验通过且不贡献
  const legacy = validateManifestV1({
    id: 'official.legacy', name: 'Legacy', version: '1.0.0', tier: 'official',
    entry: { view: 'LegacyView' }, permissions: ['view.projects'], minAppVersion: '0.1.0',
    description: '', author: '',
  })
  assert.equal(legacy.contributes, undefined, '无声明字段 = 无贡献')
  assert.equal(contributedViews({}, [legacy]).filter(c => c.pluginId === 'official.legacy').length, 0)
  // 合法声明：聚合进顶栏（order 排序）；停用后摘除
  const declared = validateManifestV1({
    id: 'official.rich', name: 'Rich', version: '1.0.0', tier: 'official',
    entry: { view: 'RichView' }, permissions: ['view.projects'], minAppVersion: '0.1.0',
    description: '', author: '', contributes: { views: [{ view: 'rich', label: '富视图', order: 2 }] },
  })
  const all = contributedViews({ official_plugins: { 'official.rich': false } }, [legacy, declared])
  assert.equal(all.filter(c => c.pluginId === 'official.rich').length, 0, '停用插件贡献摘除')
  const enabled = contributedViews({}, [legacy, declared])
  const rich = enabled.find(c => c.pluginId === 'official.rich')
  assert.ok(rich, '启用插件的声明进聚合')
  assert.equal(rich!.view, 'rich')
  assert.equal(rich!.label, '富视图')
  assert.ok(enabled.some(c => c.view === 'home'), '核心主页贡献恒在')
  assert.ok(enabled.findIndex(c => c.view === 'rich') < enabled.findIndex(c => c.view === 'home'), 'order 越小越靠前（rich=2 先于 home=13）')
  // 非法形状拒绝
  assert.throws(() => validateManifestV1({
    id: 'official.bad', name: 'Bad', version: '1.0.0', tier: 'official',
    entry: { view: 'BadView' }, permissions: ['view.projects'], minAppVersion: '0.1.0',
    description: '', author: '', contributes: { views: [{ label: '没有 view 键' }] },
  }), /缺少 view 键/, '声明缺 view 键 = 无效清单')
})
test('贡献点 v1（T-55）：contributes.commands/sidebar 形状校验——非数组/缺 id 或 title/重复 id 拒绝，合法声明通过', () => {
  const base = { id: 'official.cmdy', name: 'Cmdy', version: '1.0.0', tier: 'official', entry: { view: 'CmdyView' }, permissions: ['view.projects'], minAppVersion: '0.1.0', description: '', author: '' }
  assert.throws(() => validateManifestV1({ ...base, contributes: { commands: 'nope' } }), /contributes.commands 必须是数组/)
  assert.throws(() => validateManifestV1({ ...base, contributes: { commands: [{ id: 'a' }] } }), /需要 id 与 title/)
  assert.throws(() => validateManifestV1({ ...base, contributes: { commands: [{ id: 'a', title: 'A' }, { id: 'a', title: 'A2' }] } }), /id 重复/)
  assert.throws(() => validateManifestV1({ ...base, contributes: { sidebar: [{ title: '没有 id' }] } }), /需要 id 与 title/)
  assert.throws(() => validateManifestV1({ ...base, contributes: { sidebar: 'nope' } }), /contributes.sidebar 必须是数组/)
  const m = validateManifestV1({ ...base, contributes: { commands: [{ id: 'open', title: '打开' }], sidebar: [{ id: 'panel', title: '面板', icon: 'hub' }] } })
  assert.deepEqual(m.contributes?.commands, [{ id: 'open', title: '打开' }])
  assert.deepEqual(m.contributes?.sidebar, [{ id: 'panel', title: '面板', icon: 'hub' }])
})

test('贡献点 v1：contributedCommands 聚合——启用进列、停用摘除、无声明为空、保声明顺序', () => {
  const a = { id: 'official.a', contributes: { commands: [{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }] } }
  const b = { id: 'official.b', contributes: { commands: [{ id: 'z', title: 'Z' }] } }
  const none = { id: 'official.none', contributes: {} }
  assert.deepEqual(contributedCommands({}, [a, b]).map(c => `${c.pluginId}:${c.id}`), ['official.a:x', 'official.a:y', 'official.b:z'])
  assert.deepEqual(contributedCommands({ official_plugins: { 'official.a': false } }, [a, b]).map(c => c.pluginId), ['official.b'], '停用插件命令摘除')
  assert.deepEqual(contributedCommands({}, [none]), [], '无声明不贡献')
})

test('T-122 沙箱视图贡献：汇入注册表、重名让位官方、停用即摘除、畸形声明容错', () => {
  const official = OFFICIAL_PLUGINS.map(e => ({ id: e.id, contributes: e.contributes }))
  const sandbox = (id: string, enabled: boolean, views: unknown) => ({ id, enabled, contributions: { views } })
  // 汇入：{id,title,icon} 归一为 {view,label,icon}，pluginId = 插件 id；核心主页不受影响
  const out = contributedViews({}, official, [sandbox('hub', true, [{ id: 'hub', title: '信息中心' }])])
  const hub = out.find(c => c.pluginId === 'hub')
  assert.ok(hub, '启用沙箱插件的贡献进聚合')
  assert.equal(hub!.view, 'hub')
  assert.equal(hub!.label, '信息中心')
  assert.ok(out.some(c => c.view === 'home'), '核心主页不受影响')
  // 优先级：与官方视图重名 → 官方保留，沙箱声明让位（不重复出钮）
  const clash = contributedViews({}, official, [sandbox('fake', true, [{ id: 'projects', title: '假项目' }])])
  const projects = clash.filter(c => c.view === 'projects')
  assert.equal(projects.length, 1, '重名不重复出钮')
  assert.equal(projects[0].pluginId, 'official.projects', '重名让位于官方内置')
  assert.ok(isPanelContribution({ pluginId: 'hub' }), '沙箱贡献 = 插件抽屉')
  assert.ok(!isPanelContribution({ pluginId: 'official.projects' }) && !isPanelContribution({ pluginId: null }), '官方/核心贡献 = 顶栏标签')
  // 停用即摘除（启停/卸载经 loadPlugins 刷新 s.plugins → 入口即时消失）
  assert.equal(
    contributedViews({}, official, [sandbox('hub', false, [{ id: 'hub', title: '信息中心' }])]).filter(c => c.pluginId === 'hub').length,
    0,
    '停用插件贡献摘除',
  )
  // 畸形声明容错：Rust 只透传不校验形状，非法声明 = 无贡献不炸
  assert.deepEqual(contributedViews({}, [], [sandbox('junk', true, 'nope')]).map(c => c.view), ['home'])
})

test('贡献点 v1：contributedSidebarEntries 同语义；officialPanelOpen 随启停与声明开关（T-121 ④：官方清单已无侧栏贡献）', () => {
  const a = { id: 'official.a', contributes: { sidebar: [{ id: 'panel', title: '面板' }] } }
  assert.deepEqual(contributedSidebarEntries({}, [a]).map(s => s.title), ['面板'])
  assert.deepEqual(contributedSidebarEntries({ official_plugins: { 'official.a': false } }, [a]), [], '停用即摘除')
  for (const id of OFFICIAL_PLUGINS.map(p => p.id)) {
    assert.equal(officialPanelOpen({}, id), false, `${id} 无侧栏声明，没有官方面板`)
  }
})
