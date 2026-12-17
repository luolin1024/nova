// 运行：node --test src/lib/store.test.ts
//
// S11①/S20 是防丢稿红线：改名与恢复版本必须先把编辑器未保存的输入落盘，落不了就不动。
// store.ts 是浏览器模块（backend 读 window、telemetry 读 localStorage），Node 里先补最小存根
// 再动态 import；没有 window.nova，backend 全走演示回退（内存库），与浏览器预览同一条路径。
// app 源码的相对 import 不带扩展名（打包器口径），Node 解析不了：register 一个补 .ts 后缀的
// resolve 钩子，只影响本测试进程，`node --test` 裸命令照常跑。
import { register } from 'node:module'
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^[.\\/]/.test(specifier)) {
      try {
        return await nextResolve(specifier + '.ts', context)
      } catch {
        // 不是缺扩展名：按原始错误抛
      }
    }
    throw e
  }
}`),
  import.meta.url,
)

const g = globalThis as Record<string, unknown>
g.window = g
g.dispatchEvent = () => true
g.document = { documentElement: { dataset: {} } }
g.matchMedia = () => ({ matches: false })
// T-171 会话已读标记走 localStorage（durable UI 态）：node 里给最小存根
const lsStore: Record<string, string> = {}
g.localStorage = {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = String(v) },
}

import assert from 'node:assert/strict'
import test from 'node:test'

const { backend } = await import('./backend.ts')
const { demo } = await import('./demo.ts')
const store = await import('./store.ts')
const tabLayout = await import('./tabLayout.ts')

/** 装一个假编辑器：flush 时把 `markdown` 作为用户刚输入的未保存内容上报（等价真编辑器的 onChange） */
function fakeEditor(markdown: string): void {
  store.setEditor({
    flush: async () => {
      store.onEdit(store.getState().loadSeq, markdown)
      return markdown
    },
  })
}

/** openSplit / activateRightTab / moveTabToRight 是 void 动作：换右列显示前先落盘（异步），等它落地再断言 */
async function until(check: () => boolean, ticks = 100): Promise<void> {
  for (let i = 0; i < ticks && !check(); i++) await new Promise(r => setTimeout(r, 10))
}

test('右槽开/收正交（rightSlotOpen）：Ctrl+J 开着时 comp↔dock、收着时先开并切坞；五钮置值且开；⛶ 收整列', async () => {
  // 本用例必须是文件里第一个用例：此刻模块态尚未 openVault（root = null）
  assert.equal(store.getState().root, null, '前置：还没有打开任何库')
  assert.equal(store.getState().rightSlot, 'comp', '默认 = 组件栏')
  assert.equal(store.getState().rightSlotOpen, true, '默认 = 右区开（常驻沿旧观感）')
  // Ctrl+J：开着时 comp↔dock 互切，右区开合不动
  store.toggleAiDock()
  assert.equal(store.getState().rightSlot, 'dock', 'Ctrl+J：槽切到坞')
  assert.equal(store.getState().rightSlotOpen, true, 'Ctrl+J 不动右区开合')
  store.toggleAiDock()
  assert.equal(store.getState().rightSlot, 'comp', '再按 Ctrl+J：坞回组件态')
  // ⛶ 收起整个右区 → Ctrl+J 先开且切坞
  store.toggleRightSlot()
  assert.equal(store.getState().rightSlotOpen, false, '⛶ 收起：右区整列隐藏')
  store.toggleAiDock()
  assert.equal(store.getState().rightSlotOpen, true, '收起态 Ctrl+J：先开右区')
  assert.equal(store.getState().rightSlot, 'dock', '收起态 Ctrl+J：且切到坞')
  store.toggleAiDock()
  assert.equal(store.getState().rightSlot, 'comp', '开态 Ctrl+J：坞回组件态')
  // 五钮语义（setRightSlot）：置值且开
  store.toggleRightSlot()
  store.setRightSlot('comp')
  assert.equal(store.getState().rightSlotOpen, true, '组件钮置值即开区')
  assert.equal(store.getState().rightSlot, 'comp', '组件钮置 comp')
  store.setRightSlot('dock')
  assert.equal(store.getState().rightSlot, 'dock', '✦ 置 dock 且开区')
  // 恢复默认，不污染后续用例
  store.setRightSlot('comp')
})

test('列1 收起/展开（布局七件 4）：toggleCol1 翻转收起态；expandCol1 只展开不收起；默认展开', async () => {
  assert.equal(store.getState().col1Collapsed, false, '默认 = 列1 展开')
  store.toggleCol1()
  assert.equal(store.getState().col1Collapsed, true, '收起：列1 连分隔条整列隐藏')
  store.expandCol1()
  assert.equal(store.getState().col1Collapsed, false, '模式栏「知识库」钮通道展开列1')
  store.expandCol1()
  assert.equal(store.getState().col1Collapsed, false, '已展开时 expandCol1 幂等（保持展开）')
  store.toggleCol1()
  store.toggleCol1()
  assert.equal(store.getState().col1Collapsed, false, 'Ctrl+B 同通道翻转两次回展开（不污染后续用例）')
})

test('改名前一律 flush：被改名的不是活动标签时，活动标签的未保存输入也先落盘（S11①）', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)

  const unsaved = '# 卡片笔记写作法\n\n用户刚输入、还没落盘的段落。'
  fakeEditor(unsaved)

  // 改名的是另一篇笔记：旧实现只在「改名的就是活动标签」时才 flush，这里必须也落盘
  await store.renamePath('pages/缓慢阅读的实践.md', 'pages/缓慢阅读的实践（改名）.md')

  assert.equal(demo.read('pages/缓慢阅读的实践.md'), '', '原路径已不在：改名确实发生了')
  assert.ok(demo.read('pages/缓慢阅读的实践（改名）.md').includes('阅读的速度'), '改名后的内容跟过去')
  assert.ok(demo.read('pages/卡片笔记写作法.md').includes('还没落盘的段落'), '改名前活动标签的未保存输入已落盘')
})

test('恢复版本前先 flush：恢复发生在未保存输入落盘之后（S20）', async () => {
  const path = 'pages/卡片笔记写作法.md'
  await backend.createVersion(demo.root, path, '手动')
  const versioned = demo.read(path)
  const vid = (await backend.listVersions(demo.root, path))[0].id

  // 再造一笔未保存输入；窥探 restoreVersion 执行那一刻磁盘上的内容
  const unsaved = `${versioned}\n恢复前应先落盘的第二段。`
  fakeEditor(unsaved)
  const realRestore = backend.restoreVersion.bind(backend)
  let diskAtRestore = ''
  let restores = 0
  backend.restoreVersion = async (root: string, p: string, id: number) => {
    restores++
    diskAtRestore = demo.read(p)
    return realRestore(root, p, id)
  }

  assert.ok(await store.restoreVersionSafe(demo.root, path, vid), 'flush 成功：恢复执行')
  assert.equal(restores, 1)
  assert.ok(diskAtRestore.includes('恢复前应先落盘的第二段'), '恢复发生在未保存输入落盘之后')
  assert.equal(demo.read(path), versioned, '恢复后磁盘是版本内容')
})

test('flush 落不了盘（序列化失败）时：不恢复、不改名（防丢稿闸门）', async () => {
  const path = 'pages/卡片笔记写作法.md'
  const before = demo.read(path)
  store.onSerializeError(new Error('编辑器序列化失败'))

  assert.equal(await store.restoreVersionSafe(demo.root, path, 1), false, '落不了盘就不恢复')
  await assert.rejects(
    store.renamePath('pages/缓慢阅读的实践（改名）.md', 'pages/再改一次.md'),
    /改名已取消/,
    '落不了盘就不改名',
  )
  assert.equal(demo.read(path), before, '磁盘未被恢复动作动过')
  assert.ok(demo.read('pages/再改一次.md') === '' && demo.read('pages/缓慢阅读的实践（改名）.md').includes('阅读的速度'), '磁盘未被改名动作动过')
})

test('分屏守卫（C6/两列）：两列不同时显示同一篇文档', async () => {
  store.onSerializeOk() // 解除上一用例留下的序列化拦截，让本批用例的 flush 能走通
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  assert.deepEqual(store.getState().splitPaths, [])
  await store.openSplit('pages/缓慢阅读的实践（改名）.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'], '不同文档允许分屏')
  await store.openSplit('pages/卡片笔记写作法.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'], '主编辑区已有的那篇被拒绝')
  await store.openSplit('pages/缓慢阅读的实践（改名）.md')
  await until(() => store.getState().splitActive === 'pages/缓慢阅读的实践（改名）.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'], '重复打开同一篇不变化（提升显示）')
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md')
  assert.ok(await store.closeSplit())
  assert.deepEqual(store.getState().splitPaths, [])
  assert.equal(store.getState().splitActive, null)
})

test('双链跳转 = 在右列打开目标（A2）：目标不动主区，已在右列只提升显示', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.openBesideByTitle('卡片笔记写作法')
  assert.equal(store.getState().splitPaths.length, 0, '目标就是主区这篇：不重复打开')
  store.openBesideByTitle('缓慢阅读的实践（改名）')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'], '右列打开目标')
  store.openBesideByTitle('缓慢阅读的实践（改名）')
  await until(() => store.getState().splitActive === 'pages/缓慢阅读的实践（改名）.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'], '目标已在右列：不重复开，只提升显示')
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md')
  assert.ok(await store.closeSplit())
})

test('跨列拖拽：主区标签拖入右列 = 搬家替换右列显示，原文档留在右列标签条', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  await store.openPath('pages/缓慢阅读的实践（改名）.md', true)
  store.openSplit('pages/卡片笔记写作法.md') // 文件树拖入：右列显示卡片，标签条 [卡片]
  await until(() => store.getState().splitActive === 'pages/卡片笔记写作法.md')
  store.moveTabToRight('pages/缓慢阅读的实践（改名）.md') // 主区标签拖入右列
  await until(
    () =>
      JSON.stringify(store.getState().splitPaths) === JSON.stringify(['pages/卡片笔记写作法.md', 'pages/缓慢阅读的实践（改名）.md']) &&
      store.getState().splitActive === 'pages/缓慢阅读的实践（改名）.md' &&
      !store.getState().tabs.some(t => t.path === 'pages/缓慢阅读的实践（改名）.md'),
  )
  assert.deepEqual(store.getState().splitPaths, ['pages/卡片笔记写作法.md', 'pages/缓慢阅读的实践（改名）.md'])
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md', '拖入的那篇替换右列当前显示')
  assert.ok(!store.getState().tabs.some(t => t.path === 'pages/缓慢阅读的实践（改名）.md'), '主区标签关掉（标签搬家，不双栖）')
  // 主区不再显示搬家的那篇（下一站避开右列正在显示的卡片 → 主区空，卡片留在右列标签条可点回）
  const after = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.ok(!after || after.path !== 'pages/缓慢阅读的实践（改名）.md', '主区不含搬家的那篇')
  assert.ok(await store.closeSplit())
})

test('跨列拖拽（主区落盘失败）：当前文档拖不进右列，仍只在主区显示（P2 复审）', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.setEditor({ flush: async () => '' }) // 中和旧假编辑器
  demo.create('pages/拖拽冲突稿.md', '# 拖拽冲突稿')
  await store.openPath('pages/拖拽冲突稿.md', true)
  store.onSerializeError(new Error('序列化失败')) // 主区这篇落不了盘
  store.moveTabToRight('pages/拖拽冲突稿.md')
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(store.getState().splitPaths, [], '主区落不了盘：不进右列')
  const active = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.equal(active?.path, 'pages/拖拽冲突稿.md', '仍只在主区显示')
  store.onSerializeOk()
  await store.closeTab(store.getState().activeId!)
  demo.trash('pages/拖拽冲突稿.md')
})

test('跨列拖拽（右列落盘失败）：主区这篇不搬家，两列维持原样（P2 复审）', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.setEditor({ flush: async () => '' })
  await store.openPath('pages/缓慢阅读的实践（改名）.md', true) // 主区活动 = 缓慢
  store.openSplit('pages/卡片笔记写作法.md') // 右列显示卡片
  await until(() => store.getState().splitPaths.length === 1)
  store.setPaneEditor({ flush: async () => false }) // 右列这篇落不了盘
  store.moveTabToRight('pages/缓慢阅读的实践（改名）.md')
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(store.getState().splitPaths, ['pages/卡片笔记写作法.md'], '右列不换显示')
  assert.equal(store.getState().splitActive, 'pages/卡片笔记写作法.md')
  assert.ok(store.getState().tabs.some(t => t.path === 'pages/缓慢阅读的实践（改名）.md'), '主区标签还在（没搬家）')
  const active = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.equal(active?.path, 'pages/缓慢阅读的实践（改名）.md', '这篇仍只在主区显示')
  store.setPaneEditor(null)
  assert.ok(await store.closeSplit())
})

test('关标签落到右列显示中的文档：主区空置不让两列同显一篇（P2 复审）', async () => {
  await store.openVault(demo.root)
  store.setEditor({ flush: async () => '' })
  demo.create('pages/关签甲.md', '# 关签甲')
  demo.create('pages/关签乙.md', '# 关签乙')
  await store.openPath('pages/关签乙.md', true) // tabs [乙]
  await store.openPath('pages/关签甲.md', true) // tabs [乙, 甲]，活动甲
  store.openSplit('pages/关签乙.md') // 右列显示乙（乙在主区只是不活动标签）
  await until(() => store.getState().splitPaths.length === 1)
  await store.closeTab(store.getState().activeId!) // 关甲 → 就近下一站乙正被右列显示，主区避开它
  assert.deepEqual(store.getState().splitPaths, ['pages/关签乙.md'], '右列不动（closeTab 不裁右列标签）')
  const after = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.ok(!after || after.path !== 'pages/关签乙.md', '主区不显示右列正在显示的乙（一篇只在一个窗格）')
  demo.trash('pages/关签甲.md')
  await store.trashPath('pages/关签乙.md')
  await store.closeSplit() // 清掉右列残留，不污染后续用例
})

test('两列 → 单列收缩：右列标签拖回主列，右列关空即收起', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.openSplit('pages/缓慢阅读的实践（改名）.md')
  await until(() => store.getState().splitPaths.length === 1)
  await store.detachToMain('pages/缓慢阅读的实践（改名）.md')
  assert.deepEqual(store.getState().splitPaths, [], '右列关空即收起：回到单列')
  assert.equal(store.getState().splitActive, null)
  const active = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.equal(active?.path, 'pages/缓慢阅读的实践（改名）.md', '主区显示拖回的这篇')
  assert.ok(await store.closeSplit())
})

test('统一标签条（右列）：提升显示、主区那篇被拒、关闭后活动落到邻位、关空收列', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  demo.create('pages/右列丙.md', '# 丙')
  store.openSplit('pages/缓慢阅读的实践（改名）.md')
  await until(() => store.getState().splitPaths.length === 1)
  store.openSplit('pages/右列丙.md')
  await until(() => store.getState().splitPaths.length === 2)
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md', 'pages/右列丙.md'])
  assert.equal(store.getState().splitActive, 'pages/右列丙.md', '新开即显示')
  store.activateRightTab('pages/缓慢阅读的实践（改名）.md')
  await until(() => store.getState().splitActive === 'pages/缓慢阅读的实践（改名）.md')
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md', '标签条点击提升显示')
  store.activateRightTab('pages/卡片笔记写作法.md')
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md', '主区正在显示的那篇不能进右列')
  await store.closeRightTab('pages/缓慢阅读的实践（改名）.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/右列丙.md'])
  assert.equal(store.getState().splitActive, 'pages/右列丙.md', '关的是前一位：显示的那篇不动')
  demo.create('pages/右列丁.md', '# 丁')
  store.openSplit('pages/右列丁.md')
  await until(() => store.getState().splitPaths.length === 2)
  await store.closeRightTab('pages/右列丁.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/右列丙.md'], '关最后一张：活动退前一位')
  assert.equal(store.getState().splitActive, 'pages/右列丙.md')
  assert.ok(await store.closeRightTab('pages/右列丙.md'))
  assert.deepEqual(store.getState().splitPaths, [], '关空收列')
  assert.equal(store.getState().splitActive, null)
  demo.trash('pages/右列丙.md')
  demo.trash('pages/右列丁.md')
})

test('右列落不了盘（冲突）时不换显示、不关列（防丢稿）', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.openSplit('pages/缓慢阅读的实践（改名）.md')
  await until(() => store.getState().splitPaths.length === 1)
  demo.create('pages/右列换稿.md', '# 换稿')
  store.setPaneEditor({ flush: async () => false }) // 模拟右列这篇有更改没能落盘
  store.openSplit('pages/右列换稿.md')
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(store.getState().splitActive, 'pages/缓慢阅读的实践（改名）.md', '落不了盘就不换显示')
  assert.ok(!(await store.closeSplit()), '收不了列')
  assert.deepEqual(store.getState().splitPaths, ['pages/缓慢阅读的实践（改名）.md'])
  store.setPaneEditor(null)
  assert.ok(await store.closeSplit())
  demo.trash('pages/右列换稿.md')
})

test('焦点流转（双链并排跳转）：右列换显示文档时请求焦点，原地不动不请求', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  const seq0 = store.getState().splitFocusSeq
  store.openBesideByTitle('缓慢阅读的实践（改名）')
  await until(() => store.getState().splitFocusSeq === seq0 + 1)
  assert.equal(store.getState().splitFocusSeq, seq0 + 1, '打开右列 = 焦点请求 +1（SplitPane 装载完把焦点交给右列）')
  store.openBesideByTitle('卡片笔记写作法')
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(store.getState().splitFocusSeq, seq0 + 1, '目标就是主区这篇：原地不动，不请求焦点')
  store.openBesideByTitle('缓慢阅读的实践（改名）')
  await until(() => store.getState().splitFocusSeq === seq0 + 2)
  assert.equal(store.getState().splitFocusSeq, seq0 + 2, '已在右列显示中：双链点击仍把焦点交过去')
  assert.ok(await store.closeSplit())
})

test('右列登记的路径随改名跟随（活动文档跟着换显示路径）', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  demo.create('pages/右列改名稿.md', '# 改名稿')
  store.openSplit('pages/右列改名稿.md')
  await until(() => store.getState().splitPaths.length === 1)
  await store.renamePath('pages/右列改名稿.md', 'pages/右列改名稿（新）.md')
  assert.deepEqual(store.getState().splitPaths, ['pages/右列改名稿（新）.md'], '右列清单跟随改名')
  assert.equal(store.getState().splitActive, 'pages/右列改名稿（新）.md', '显示文档跟着换路径')
  assert.ok(await store.closeSplit())
  demo.trash('pages/右列改名稿（新）.md')
})

test('移动到…（A1）：跨目录复用改名事务，重名自动加后缀，移动到自己被拒', async () => {
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  store.setEditor({ flush: async () => '' }) // 中和前面用例装的假编辑器：这里不模拟未保存输入
  // 演示库的 journal 目录存在：移过去
  await store.movePath('pages/卡片笔记写作法.md', 'journal')
  assert.ok(demo.read('journal/卡片笔记写作法.md').length > 0, '文件移到了 journal 目录')
  assert.equal(demo.read('pages/卡片笔记写作法.md'), '', '原路径已空')
  // 重名：journal 下先有同名，再移一篇过去应自动加「 2」
  demo.create('pages/甲.md', '# 甲')
  demo.create('journal/甲.md', '# 占位')
  await store.movePath('pages/甲.md', 'journal')
  assert.equal(demo.read('journal/甲 2.md'), '# 甲', '目标重名自动追加序号')
  // 移到自己（或子目录）被拒
  demo.create('a/b.md', '# b')
  await store.movePath('a', 'a')
  assert.ok(demo.read('a/b.md'), '自己不动')
  // 清理演示库：移走与试验文件全部移除，卡片笔记写作法按原样放回 pages（后续用例依赖它）
  demo.trash('journal/卡片笔记写作法.md')
  demo.trash('journal/甲 2.md')
  demo.trash('journal/甲.md')
  demo.trash('a/b.md')
  demo.create('pages/卡片笔记写作法.md', '# 卡片笔记写作法\n\n核心不是卡片数量，而是索引习惯：每张卡片都必须放进至少一条已有的脉络里。\n\n- 文献笔记要短，用自己的话\n- 永久卡片是「为发表而写」\n- 链接优先于分类\n\n#阅读方法\n')
})

test('移动到…（复核打回①）：移回自己所在的目录 = no-op，不误触发重名后缀改名', async () => {
  await store.openVault(demo.root)
  store.setEditor({ flush: async () => '' })
  demo.create('pages/原地.md', '# 原地')
  const before = demo.read('pages/原地.md')
  await store.movePath('pages/原地.md', 'pages')
  assert.equal(demo.read('pages/原地.md'), before, '同目录移动：原路径原内容不动')
  assert.equal(demo.read('pages/原地 2.md'), '', '没有被误加「 2」改出名')
  assert.ok(demo.list().every(n => !n.path.includes('原地 2')), '清单里没有改名产物')
  demo.trash('pages/原地.md')
})

test('收藏（A1）：settings.favorites 按库登记、改名跟随、删除清理', async () => {
  await store.openVault(demo.root)
  store.setEditor({ flush: async () => '' }) // 中和前面用例装的假编辑器
  demo.create('pages/收藏试验.md', '# 收藏试验')
  store.toggleFavorite('pages/收藏试验.md')
  assert.ok(store.favoritesOf().includes('pages/收藏试验.md'), '收藏后可见')
  store.toggleFavorite('pages/收藏试验.md')
  assert.ok(!store.favoritesOf().includes('pages/收藏试验.md'), '再点一次取消')
  store.toggleFavorite('pages/收藏试验.md')
  await store.renamePath('pages/收藏试验.md', 'pages/收藏试验（改名）.md')
  assert.ok(store.favoritesOf().includes('pages/收藏试验（改名）.md'), '收藏路径跟着改名')
  await store.trashPath('pages/收藏试验（改名）.md')
  assert.ok(!store.favoritesOf().includes('pages/收藏试验（改名）.md'), '删除的收藏被清掉')
})

test('重要版本标记（C8④）：星标只进设置映射，键为 root|path，取消后清键', () => {
  const key = store.versionStarKey(demo.root, 'pages/卡片笔记写作法.md')
  let map = {}
  map = store.toggleVersionStar(map, key, 3)
  map = store.toggleVersionStar(map, key, 7)
  assert.deepEqual(map[key], [3, 7])
  map = store.toggleVersionStar(map, store.versionStarKey(demo.root, 'pages/其它.md'), 1)
  assert.deepEqual(map[store.versionStarKey(demo.root, 'pages/其它.md')], [1], '不同笔记互不干扰')
  map = store.toggleVersionStar(map, key, 7)
  assert.deepEqual(map[key], [3])
  map = store.toggleVersionStar(map, key, 3)
  assert.ok(!(key in map), '取消最后一个星标后清掉键，设置不堆积空条目')
})

test('显式引用文档（N1）：文件加一篇、文件夹展开成库内笔记、去重、移除', async () => {
  await store.openVault(demo.root)
  const { titleOf } = await import('./store.ts')
  assert.deepEqual(store.expandCitation('pages/卡片笔记写作法.md', demo.list()), ['pages/卡片笔记写作法.md'], '文件原样')
  const expanded = store.expandCitation('pages', demo.list())
  assert.ok(expanded.length >= 2 && expanded.every(p => p.startsWith('pages/')), '文件夹按前缀展开成库内笔记')
  assert.deepEqual(store.expandCitation('不存在的目录', demo.list()), [], '空文件夹展开为空')

  store.addCitation('pages/卡片笔记写作法.md')
  assert.deepEqual(store.getState().pendingCitations, ['pages/卡片笔记写作法.md'], '面板「引用文档」区可见（AIPanel 按 state 渲染）')
  assert.equal(store.getState().rightSlot, 'dock', '加入引用后右槽切坞（引用入口联动），结果可见')
  assert.equal(titleOf('pages/卡片笔记写作法.md'), '卡片笔记写作法', '芯片显示标题')

  store.addCitation('pages') // 文件夹：展开去重，已有的那篇不重复
  const cites = store.getState().pendingCitations
  assert.equal(cites.filter(p => p === 'pages/卡片笔记写作法.md').length, 1, '重复引用不堆叠')
  assert.ok(cites[1]?.startsWith('pages/缓慢阅读的实践'), '文件夹里的其余笔记进了清单（名字随前序用例的改名而变')

  store.removeCitation('pages/卡片笔记写作法.md')
  assert.equal(store.getState().pendingCitations.length, 1, '可移除')
  store.removeCitation('pages/卡片笔记写作法.md') // 幂等
  assert.equal(store.getState().pendingCitations.length, 1, '重复移除不误删')
})

test('显式引用文档（N1）：清单封顶 30 篇，超出截断', async () => {
  await store.openVault(demo.root)
  // 清干净上个用例的引用，让上限计算确定性成立
  while (store.getState().pendingCitations.length) store.removeCitation(store.getState().pendingCitations[0])
  const big = Array.from({ length: 40 }, (_, i) => ({
    path: `n/${String(i).padStart(2, '0')}.md`,
    title: `笔记${i}`,
    size: 1,
    mtime: 0,
    created_at: 0,
    updated_at: 0,
  }))
  assert.equal(store.CITATION_CAP, 30)
  const fresh = store.expandCitation('n', big)
  assert.equal(fresh.length, 40, '文件夹展开成 40 篇')
  const room = Math.max(0, store.CITATION_CAP - store.getState().pendingCitations.length)
  assert.equal(fresh.slice(0, room).length, 30, '只取到上限 30 篇')
  assert.equal(fresh.length - fresh.slice(0, room).length, 10, '10 篇被截断（提示文案的 dropped）')
})

test('显式引用文档（N1）：切库清空引用清单（D1 同口径）', async () => {
  await store.openVault(demo.root)
  if (store.getState().pendingCitations.length === 0) store.addCitation('pages/卡片笔记写作法.md')
  assert.ok(store.getState().pendingCitations.length > 0, '前置：有引用')
  await store.openVault(`${demo.root}-B`)
  assert.deepEqual(store.getState().pendingCitations, [], '切库后不跨库泄漏')
  await store.openVault(demo.root)
})

test('会话流状态按会话隔离（工作模式重构 PRD §0.3 多会话并行沿用）：单一活跃会话，坞与 AI 会话模式同源', async () => {
  await store.openVault(demo.root)
  const activeBefore = store.getState().activeId
  // 初始无会话
  assert.equal(store.getState().aiActiveId, null)
  // 开两个会话（坞的快捷路径 / AI 会话模式列表）：标签条不动（会话不再是标签），活跃指针指向新建的
  store.openConversation(demo.root, null)
  const a = store.getState().aiActiveId!
  // T-145：新对话不堆叠空句柄——干净空句柄再点「新对话」呈现同一句柄
  store.openConversation(demo.root, null)
  assert.equal(store.getState().aiActiveId, a, '空句柄去重：不另造新句柄')
  // 各会话的会话流状态互不串扰（键 = 会话句柄 id）；a 挂上消息+流式+报错后不再算空句柄
  store.aiUpdate(a, s => ({ ...s, messages: [...s.messages, { role: 'user', content: 'A 问', cites: [] }], streaming: true, error: 'A 的错误' }))
  store.openConversation(demo.root, null)
  const b = store.getState().aiActiveId!
  assert.notEqual(a, b, '非空句柄不复用：新对话开新句柄')
  assert.equal(store.getState().activeId, activeBefore, '开会话不打断当前文档')
  assert.equal(store.aiSessionOf(b).messages.length, 0)
  assert.equal(store.aiSessionOf(b).streaming, false)
  assert.equal(store.aiSessionOf(a).messages[0].content, 'A 问')
  // 切到 B：活跃指针顺移，A 的会话流状态原样保留（流式中切换模式不停轮的内存前提）
  store.aiUpdate(b, s => ({ ...s, messages: [...s.messages, { role: 'user', content: 'B 问', cites: [] }] }))
  store.openConversation(demo.root, null)
  assert.notEqual(store.getState().aiActiveId, a)
  assert.equal(store.aiSessionOf(a).messages[0].content, 'A 问', 'A 的消息不因切换丢失')
  // 坞交接单向（PRD §7.2）：点引用 → 笔记进 doc 标签 + 槽切坞；回 AI 标签走模式栏（坞无反向切换钮）
  store.handoffToKnowledge('pages/卡片笔记写作法.md', null)
  await until(() => store.getState().tabs.some(t => t.path === 'pages/卡片笔记写作法.md'))
  assert.ok(store.getState().tabs.some(t => t.path === 'pages/卡片笔记写作法.md'), '交接把笔记带进标签条')
  assert.equal(store.getState().rightSlot, 'dock', '交接后槽切坞')
  store.openToolTab('ai')
  await until(() => store.getState().tabs.find(t => t.id === store.getState().activeId)?.path === 'tool:ai')
  assert.equal(store.getState().tabs.find(t => t.id === store.getState().activeId)?.path, 'tool:ai', '顶栏图标回 AI 标签')
  await store.openVault(demo.root)
})

test('工具伪标签（统一标签页架构 2026-12-10）：六钮开标签单实例、doc 通道不在场、布局不入盘', async () => {
  await store.openVault(demo.root)
  store.openToolTab('timers')
  await until(() => store.getState().tabs.find(t => t.id === store.getState().activeId)?.path === 'tool:timers')
  const s1 = store.getState()
  assert.equal(s1.tabs.find(t => t.id === s1.activeId)?.path, 'tool:timers', '工作流标签打开且激活')
  assert.equal(s1.content, '', '工具标签不装载正文（doc 通道不在场）')
  store.openToolTab('timers')
  assert.equal(store.getState().tabs.length, s1.tabs.length, '同 kind 再点只聚焦不重复开')
  store.openToolTab('ai')
  await until(() => store.getState().tabs.some(t => t.path === 'tool:ai') && store.getState().aiActiveId !== null)
  assert.ok(store.getState().aiActiveId !== null, 'AI 标签确保有活跃会话')
  // 工具标签在场时打开笔记：切到 doc 标签，tool: 标签原地不动、不被导航
  await store.openPath('pages/卡片笔记写作法.md', false)
  await until(() => store.getState().tabs.find(t => t.id === store.getState().activeId)?.path === 'pages/卡片笔记写作法.md')
  assert.equal(store.getState().tabs.find(t => t.id === store.getState().activeId)?.path, 'pages/卡片笔记写作法.md', '笔记标签激活')
  assert.equal(store.getState().tabs.find(t => t.path === 'tool:timers')?.path, 'tool:timers', 'tool: 标签原地保留')
  store.openToolTab('todos')
  await until(() => store.getState().tabs.some(t => t.path === 'tool:todos'))
  await store.focusDocTab()
  await until(() => !store.getState().tabs.find(t => t.id === store.getState().activeId)?.path.startsWith('tool:'))
  assert.ok(!store.getState().tabs.find(t => t.id === store.getState().activeId)?.path.startsWith('tool:'), '知识库钮回到一枚笔记标签')
  // 布局映射：tool:/web: 一律不入盘
  const entry = tabLayout.buildTabLayout(store.getState().tabs, store.getState().activeId, [], null)
  assert.equal(JSON.stringify(entry).includes('tool:'), false, '工具标签不入落盘布局')
  store.closeToolTab('timers')
  store.closeToolTab('ai')
  store.closeToolTab('todos')
  await until(() => !store.getState().tabs.some(t => t.path.startsWith('tool:')))
  assert.equal(store.getState().tabs.some(t => t.path.startsWith('tool:')), false, 'closeToolTab 摘除同 kind 全部标签')
  // 清掉本用例防抖写进演示设置的布局残留，后续用例回到既有起点
  await store.saveSettings({ tab_layout: {}, last_doc: {} })
  await store.openVault(demo.root)
})

test('布局持久化映射（tabLayout，工作模式重构 §2）：布局只含笔记标签；遗留 convid 键静默摘除', async () => {
  await store.openVault(demo.root)
  // 落盘映射（纯函数）：标签只承载笔记
  const entry = tabLayout.buildTabLayout(
    [
      { id: 1, path: 'pages/a.md' },
      { id: 2, path: 'pages/b.md' },
      { id: 3, path: 'tool:ai' },
      { id: 4, path: 'web:https://example.com' },
    ],
    2,
    ['pages/a.md'],
    'pages/a.md',
  )
  assert.deepEqual(entry, { tabs: ['pages/a.md', 'pages/b.md'], active: 'pages/b.md', split: ['pages/a.md'], split_active: 'pages/a.md' })
  // 恢复：磁盘上已不在清单里的静默摘除；0aa 的 convid/conv 遗留键一律摘除；活动指针落在被摘除键上时清空
  const plan = tabLayout.restoreLayout(
    { tabs: ['pages/a.md', 'convid/99', 'conv/3', 'pages/没了.md'], active: 'pages/没了.md', split: [], split_active: null },
    new Set(['pages/a.md']),
  )
  assert.deepEqual(plan.tabs, ['pages/a.md'], '遗留会话键与已删笔记摘除')
  assert.equal(plan.active, null, '活动指针落在被摘除的键上时清空')
  await store.openVault(demo.root)
})

test('删除会话（store.deleteAiConversation）：句柄与运行态随之摘除，无半态', async () => {
  await store.openVault(demo.root)
  // demo 后端的会话清单恒为空：直接造一个会话句柄（模拟已落库），删除后必须消失
  store.openConversation(demo.root, null)
  const id = store.getState().aiActiveId!
  store.aiUpdate(id, s => ({ ...s, conversationId: 42 }))
  store.openConversation(demo.root, 42)
  assert.equal(store.getState().aiActiveId, id, '同会话去重：呈现既有句柄，不造双句柄')
  await store.deleteAiConversation(demo.root, 42)
  assert.equal(store.aiSessionOf(id).conversationId, null, '运行态已摘除（读数回落空会话）')
  await store.openVault(demo.root)
})

test('会话交互故障修复（T-145）：装载失败句柄重开即重试；清单装载失败不吞成空列表', async () => {
  await store.openVault(demo.root)
  const realMessages = backend.aiMessages.bind(backend)
  let failMessages = true
  let loadCalls = 0
  backend.aiMessages = ((_root: string, _conversationId: number) => {
    loadCalls++
    return failMessages ? Promise.reject(new Error('侧边车没起来')) : realMessages(_root, _conversationId)
  }) as typeof backend.aiMessages
  store.openConversation(demo.root, 7)
  const h = store.getState().aiActiveId!
  await until(() => store.aiSessionOf(h).error !== null)
  assert.equal(store.aiSessionOf(h).messages.length, 0, '装载失败：transcript 空且报错在身')
  // 清单装载失败：原因进镜像（列表空态可见可重试），成功装载即清
  const realConvs = backend.aiConversations.bind(backend)
  backend.aiConversations = (() => Promise.reject(new Error('清单读不到'))) as typeof backend.aiConversations
  await store.refreshAiConversations(demo.root)
  assert.equal(store.getState().aiConvsError, '清单读不到', '失败原因在案')
  backend.aiConversations = realConvs
  await store.refreshAiConversations(demo.root)
  assert.equal(store.getState().aiConvsError, null, '成功装载即清错')
  // 列表重开同一会话：命中既有句柄并自动重试装载——点击恒有响应，报错退场
  failMessages = false
  store.openConversation(demo.root, 7)
  assert.equal(store.getState().aiActiveId, h, '同会话去重：不另造句柄')
  await until(() => loadCalls >= 2 && store.aiSessionOf(h).error === null)
  assert.equal(store.aiSessionOf(h).error, null, '重试装载成功，报错退场')
  backend.aiMessages = realMessages
  await store.openVault(demo.root)
})

test('AI 坞宽度（打磨六波 1）：拖宽随设置落盘（280–600 夹取在 Rust sanitize，settings.rs 有对应用例）', async () => {
  await store.openVault(demo.root)
  await store.saveSettings({ ai_width: 500 })
  assert.equal(store.getState().settings.ai_width, 500, '拖宽提交后随设置落盘')
  store.setWidth('ai_width', 420)
  assert.equal(store.getState().settings.ai_width, 420, '拖动中先改内存，松手 commit 才写盘')
  await store.openVault(demo.root)
})

test('统一标签条（2026-12-04）：标题栏同列拖拽换位——主列换 Tab 对象、右列换路径，显示与活动都不动', async () => {
  await store.openVault(demo.root)
  store.setEditor({ flush: async () => '' })
  demo.create('pages/排序甲.md', '# 甲')
  await store.openPath('pages/卡片笔记写作法.md', true)
  await store.openPath('pages/排序甲.md', true) // 主列 [卡片, 甲]，活动甲
  const active0 = store.getState().activeId
  store.reorderTab('pages/排序甲.md', 'pages/卡片笔记写作法.md', false, 'left')
  assert.deepEqual(store.getState().tabs.map(t => t.path), ['pages/排序甲.md', 'pages/卡片笔记写作法.md'], '主列换位：甲挪到卡片前面')
  assert.equal(store.getState().activeId, active0, '换位不是切换：活动标签不变')
  const moved = store.getState().tabs[0]
  assert.ok(moved.history.length > 0 && moved.id === active0, 'Tab 对象（含历史）原样挪动，不新建')
  // 右列两张标签换位：顺序变，右列显示不动（甲先退为不活动主列标签才能进右列）
  await store.activateTab(store.getState().tabs.find(t => t.path === 'pages/卡片笔记写作法.md')!.id)
  store.openSplit('pages/排序甲.md')
  await until(() => store.getState().splitPaths.length === 1)
  demo.create('pages/排序乙.md', '# 乙')
  store.openSplit('pages/排序乙.md')
  await until(() => store.getState().splitPaths.length === 2)
  assert.deepEqual(store.getState().splitPaths, ['pages/排序甲.md', 'pages/排序乙.md'])
  assert.equal(store.getState().splitActive, 'pages/排序乙.md')
  store.reorderTab('pages/排序乙.md', 'pages/排序甲.md', false, 'right')
  assert.deepEqual(store.getState().splitPaths, ['pages/排序乙.md', 'pages/排序甲.md'], '右列换位')
  assert.equal(store.getState().splitActive, 'pages/排序乙.md', '右列显示不随换位改变')
  // 无效落点：目标不在同一列里 → 原样不动
  store.reorderTab('pages/排序乙.md', 'pages/卡片笔记写作法.md', false, 'right')
  assert.deepEqual(store.getState().splitPaths, ['pages/排序乙.md', 'pages/排序甲.md'], '跨列落点不归排序管')
  await store.closeSplit()
  demo.trash('pages/排序甲.md')
  demo.trash('pages/排序乙.md')
})

test('统一标签条（2026-12-04）：右列未保存标记（paneDirty）经 setPaneDirty 上报，标题栏脏点数据源', async () => {
  assert.equal(store.getState().paneDirty, false, '初始无脏')
  store.setPaneDirty(true)
  assert.equal(store.getState().paneDirty, true, '右列编辑器上报未保存')
  store.setPaneDirty(true) // 幂等
  assert.equal(store.getState().paneDirty, true)
  store.setPaneDirty(false)
  assert.equal(store.getState().paneDirty, false, '落盘/换显示后清脏')
})

test('专注浮层（六项打磨 4）：Ctrl+J 走浮层独立开关，退出专注自动收回，专注不因浮层退出', async () => {
  store.toggle('focus')
  assert.ok(store.getState().focus, '前置：进入专注')
  assert.equal(store.getState().focusAiOpen, false, '默认收起')
  store.toggleFocusAi()
  assert.ok(store.getState().focusAiOpen, '专注下 Ctrl+J 浮层浮出')
  assert.ok(store.getState().focus, '浮层不退出专注')
  store.toggleFocusAi()
  assert.equal(store.getState().focusAiOpen, false, '再按收回')
  store.toggleFocusAi()
  store.toggle('focus')
  assert.ok(!store.getState().focus, '退出专注')
  assert.equal(store.getState().focusAiOpen, false, '退专注顺带收浮层（浮层只在专注下有意义）')
  // 非专注下 Ctrl+J 仍是坞开关（行为不变），浮层开关是 no-op
  store.toggleFocusAi()
  assert.equal(store.getState().focusAiOpen, false)
  const before = store.getState().rightSlot
  store.toggleAiDock()
  assert.notEqual(store.getState().rightSlot, before, '非专注 Ctrl+J 仍翻转右槽坞态（此前用例可能留开态）')
  store.toggleAiDock()
})

test('快速新建（复修①）：根级激活笔记 Ctrl+N 落 pages 兜底，不再产出「x.m」假目录', async () => {
  await store.openVault(demo.root)
  // 根级笔记（无 /）：裸 slice(0, lastIndexOf('/')) 会把「根笔记.md」算成「根笔记.m」假目录
  await store.openPath('根笔记.md', true)
  await store.quickNewNote()
  await until(() => store.getState().tabs.some(t => t.path === 'pages/未命名.md'))
  const made = store.getState().tabs.find(t => t.path === 'pages/未命名.md')
  assert.ok(made, '新笔记落在 pages/未命名.md（根级 → 库根 → createUnder 的 pages 兜底）')
  assert.equal(demo.read('pages/未命名.md'), '# 未命名\n\n', '磁盘上是新建的空笔记')
  assert.equal(demo.list().some(n => n.path.includes('.m/')), false, '不再产出「x.m/」假目录')
  // 子目录激活：仍落同目录（既有语义回归）
  await store.openPath('pages/卡片笔记写作法.md', true)
  await store.quickNewNote()
  await until(() => store.getState().tabs.some(t => t.path === 'pages/未命名 2.md'))
  assert.ok(store.getState().tabs.some(t => t.path === 'pages/未命名 2.md'), '子目录激活 → 同目录')
})

test('lastNotePath（复修③）：预览后从各标签 history 回退取最近 md，插入链接主流程不再禁用', async () => {
  await store.openVault(demo.root)
  // 主流程：开 md → 单击 png（openPath 统一语义 = 未开新建：png 得到自己的签并被激活，
  // md 留在自己的标签里——回退扫描从各标签 history 取到它）
  await store.openPath('pages/卡片笔记写作法.md', true)
  await store.openPath('pics/截图.png', false)
  const active = store.getState().tabs.find(t => t.id === store.getState().activeId)
  assert.equal(active?.path, 'pics/截图.png', '前置：活动标签已是预览文件')
  assert.equal(store.lastNotePath(), 'pages/卡片笔记写作法.md', '从标签 history 回退取到最近 md（按钮不再必禁用）')
  // 无 md 足迹：仍为 null（按钮禁用口径不变）
  for (const id of store.getState().tabs.map(t => t.id)) await store.closeTab(id)
  await until(() => store.getState().tabs.length === 0)
  assert.equal(store.lastNotePath(), null, '没有任何 md 足迹 → null（禁用口径不变）')
})
test('toast 同文案去重（1214 修复 #6）：30s 内重复上报静默，不同文案照常展示', () => {
  store.toast('向量服务暂不可用')
  const first = store.getState().toast
  assert.ok(first, '首次上报展示')
  store.toast('向量服务暂不可用')
  assert.equal(store.getState().toast?.id, first?.id, '同文案 30s 内重复 → 静默（不重闪）')
  store.toast('另一个错误')
  assert.equal(store.getState().toast?.text, '另一个错误', '不同文案不被去重')
  store.dismissToast()
})
test('T-125 boot(pick=true)：有 last_vault 也不自动恢复（任务栏「新建窗口」旗标窗停选库界面）', async () => {
  const cur = await backend.getSettings()
  await backend.setSettings({ ...cur, last_vault: 'D:\\nova-t125-demo' })
  const rootBefore = store.getState().root
  await store.boot(true)
  assert.equal(store.getState().booted, true, 'boot 完成：渲染层停在选库界面')
  assert.notEqual(store.getState().root, 'D:\\nova-t125-demo', '旗标窗不恢复上库（开了会把 root 切到该路径）')
  assert.equal(store.getState().root, rootBefore, 'root 不因 boot(pick=true) 变化')
})
test('W4Fix5 新建建议信号：正文空 → 活跃文档签词干补 title（工具/网页/无签不回退）；无建议仍静默原落点', async () => {
  // newNote 的建议流只在知识库模式走：saveSettings 同时更新会话态与落盘
  const cur = await backend.getSettings()
  await store.saveSettings({ mode: 'vault' })
  await store.openVault(demo.root)
  await store.openPath('pages/卡片笔记写作法.md', true)
  // AI 位置建议有库门槛（MIN_LIBRARY_NOTES = 10）：演示库垫足，收尾清掉
  const pads: string[] = []
  while (demo.list().length < 10) {
    const p = `pages/垫库${pads.length}.md`
    demo.create(p, `# 垫库${pads.length}\n`)
    pads.push(p)
  }
  await store.sync()
  try {
    // 侧栏新建前正文为空 → contentExcerpt = ''（实证形态；fakeEditor 要等 flush，这里直落 onEdit）
    store.onEdit(store.getState().loadSeq, '')
    const seen: { title?: string; contentHint?: string }[] = []
    const orig = backend.recommendLocation
    backend.recommendLocation = async (_root, title, contentHint) => {
      seen.push({ title, contentHint })
      return null // 无建议 = 原落点继续（卡不开，newNote 走默认流程收尾）
    }
    try {
      await store.newNote()
    } finally {
      backend.recommendLocation = orig
    }
    assert.equal(seen.length, 1, '建议查询仍只发一轮')
    assert.equal(seen[0].title, '卡片笔记写作法', '活跃文档签文件名词干补作 title 信号（W4Fix5）')
    assert.equal(seen[0].contentHint, '', 'hint 仍为空')
  } finally {
    await store.saveSettings({ mode: cur.mode })
    for (const p of pads) demo.trash(p)
  }
})

test('会话列表状态（T-171）：未落库活动会话进列表、运行中/未读/已读判定、点开与看完收尾即已读', async () => {
  await store.openVault(demo.root)
  const now = Math.floor(Date.now() / 1000)
  const origAiConvs = backend.aiConversations
  const conv = { id: 1711, title: '已落库会话', created_at: now - 7200, updated_at: now - 3600, runtime: null }
  backend.aiConversations = async () => [conv]
  try {
    await store.refreshAiConversations(demo.root)
    // ① 落库会话「完成后从未打开」→ 未读绿点
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, 'unread', '完成后未打开 = 未读')
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.runtime, 'pi-sdk', 'runtime null 解析为默认 pi-sdk（行首智能体图标用）')
    // ② 点开 = 已读：绿点熄灭（openConversation 萂已读标记）
    store.openConversation(demo.root, 1711)
    await until(() => store.aiReadAtOf(demo.root, 1711) > 0)
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, null, '点开即已读')
    // ③ 活跃句柄在跑 → running 压过未读；用户看着它收尾（活跃句柄翻 false）= 已读，不亮点
    store.aiUpdate(store.getState().aiActiveId!, s => ({ ...s, streaming: true }))
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, 'running', '运行中优先呈现')
    store.aiUpdate(store.getState().aiActiveId!, s => ({ ...s, streaming: false }))
    await until(() => store.aiReadAtOf(demo.root, 1711) >= now, 50)
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, null, '看着收尾不亮点')
    // ④ 后台完成（updated_at 越过已读时刻且句柄非活跃）→ 未读回归
    store.openConversation(demo.root, null) // 用户切去别的会话，1711 的句柄沉到后台
    const bgKey = Object.entries(store.getState().aiSessions).find(([, h]) => h.conversationId === 1711)![0]
    store.aiUpdate(Number(bgKey), s => ({ ...s, streaming: true }))
    backend.aiConversations = async () => [{ ...conv, updated_at: now + 5 }]
    await store.refreshAiConversations(demo.root)
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, 'running', '后台续跑仍标运行中')
    store.aiUpdate(Number(bgKey), s => ({ ...s, streaming: false })) // 非活跃收尾：不标已读
    assert.equal(store.aiConvRows(demo.root).find(r => r.id === 1711)?.status, 'unread', '后台完成的新回复回归未读')
    // ⑤ 未落库活动会话（首轮在跑）进列表并标运行中；点它按句柄呈现
    store.openConversation(demo.root, null)
    const liveKey = store.getState().aiActiveId!
    store.aiUpdate(liveKey, s => ({ ...s, streaming: true, runtimeOverride: 'claude', messages: [...s.messages, { role: 'user' as const, content: '首轮问题', cites: [] }] }))
    const live = store.aiConvRows(demo.root).find(r => r.key === liveKey)
    assert.ok(live, '未落库活动会话有行（「＋新对话」立即可见）')
    assert.equal(live?.status, 'running', '首轮在跑标运行中')
    assert.equal(live?.title, '首轮问题', '标题取首条用户消息')
    assert.equal(live?.runtime, 'claude', '活动会话行透出句柄的运行时覆盖')
    // ⑥ 干净空句柄：激活中的立现「新对话」行（UiuxT171 P2：＋新对话后列表零反馈的打回项）；沉后台后不占行
    store.openConversation(demo.root, null)
    const blankKey = store.getState().aiActiveId!
    const blankRow = store.aiConvRows(demo.root).find(r => r.key === blankKey)
    assert.ok(blankRow, '激活空句柄占行（「＋新对话」立即可见）')
    assert.equal(blankRow?.title, '新对话', '空句柄行标题「新对话」')
    assert.equal(blankRow?.status, null, '空句柄行无状态标')
    store.presentAiSession(liveKey) // 句柄沉为非激活
    assert.ok(!store.aiConvRows(demo.root).some(r => r.key === blankKey), '非激活干净空句柄不占行')
    // ⑦ presentAiSession 切回活动句柄
    store.presentAiSession(liveKey)
    assert.equal(store.getState().aiActiveId, liveKey, '点未落库行回到该句柄')
    assert.ok(store.getState().aiSessions[blankKey], '句柄仍在（后台会话不被打扰）')
  } finally {
    backend.aiConversations = origAiConvs
  }
})
