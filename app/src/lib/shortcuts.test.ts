// 运行：node --test src/lib/shortcuts.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SHORTCUT_DEFS,
  bindingOwner,
  effectiveBindings,
  eventBinding,
  formatKey,
  isReserved,
  labelOf,
  matchCommand,
  parseKey,
  resetOverride,
  setOverride,
} from './shortcuts.ts'

const key = (over: Partial<KeyboardEvent>): KeyboardEvent =>
  ({ key: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over }) as KeyboardEvent
const defaults = () => effectiveBindings(undefined)

test('缺省行为与改造前一致：Ctrl+F 文内查找、Ctrl+Shift+F / Ctrl+K 命令面板（T-148 单一搜索入口）、Ctrl+Shift+P 只看命令', () => {
  const d = defaults()
  assert.equal(matchCommand(key({ key: 'f', ctrlKey: true }), d), 'doc-find')
  assert.equal(matchCommand(key({ key: 'F', ctrlKey: true, shiftKey: true }), d), 'global-search', '大写键名也识别')
  assert.equal(matchCommand(key({ key: 'p', ctrlKey: true, shiftKey: true }), d), 'command-mode')
  assert.equal(matchCommand(key({ key: 'k', ctrlKey: true }), d), 'search-modal', 'Ctrl+K = 打开搜索（命令面板）')
  assert.equal(matchCommand(key({ key: 's', ctrlKey: true }), d), 'save')
  assert.equal(matchCommand(key({ key: 'f' }), d), null, '没有修饰键不误触发')
  assert.equal(matchCommand(key({ key: 'f', metaKey: true }), d), 'doc-find', 'mac 用 Cmd 等价 Ctrl')
})

test('parseKey / formatKey 往返；非法存值解析为 null（回落默认）', () => {
  for (const s of ['Ctrl+Shift+F', 'Ctrl+,', 'Ctrl+\\', 'Ctrl+Enter', 'Alt+F2']) {
    assert.equal(formatKey(parseKey(s)!), s)
  }
  assert.deepEqual(parseKey('ctrl+shift+f'), parseKey('Ctrl+Shift+F'), '小写也能解析')
  assert.equal(parseKey('Ctrl++')!.key, '+', '以 + 结尾的主键')
  assert.equal(parseKey(''), null)
  assert.equal(parseKey('bogus+ctrl+x'), null, '未知记号拒绝')
})

test('录制：eventBinding 从 keydown 提取键位；纯修饰键与输入法合成期返回 null 继续等待', () => {
  assert.deepEqual(eventBinding(key({ key: 'g', ctrlKey: true })), parseKey('Ctrl+G'))
  assert.equal(eventBinding(key({ key: 'Control', ctrlKey: true })), null, '只按了修饰键')
  assert.equal(eventBinding(key({ key: 'Shift' })), null)
  assert.equal(eventBinding(key({ key: 'g', ctrlKey: true, isComposing: true })), null, '输入法合成期不处理')
})

test('覆盖生效：自定义 graph 为 Ctrl+Shift+G 后新键命中、旧键让位；其余命令不受影响', () => {
  const withOverride = effectiveBindings(setOverride({}, 'graph', 'Ctrl+Shift+G'))
  assert.equal(matchCommand(key({ key: 'G', ctrlKey: true, shiftKey: true }), withOverride), 'graph')
  assert.equal(matchCommand(key({ key: 'g', ctrlKey: true }), withOverride), null, '默认键被覆盖后不再触发')
  assert.equal(matchCommand(key({ key: 's', ctrlKey: true }), withOverride), 'save', '其它命令不受影响')
  // 非法覆盖值（手改坏 settings.json）安全回落默认
  const corrupt = effectiveBindings({ graph: '不是键位' })
  assert.equal(matchCommand(key({ key: 'g', ctrlKey: true }), corrupt), 'graph')
})

test('冲突检测：占用即拒绝并提示占用方', () => {
  const d = defaults()
  const owner = bindingOwner(d, parseKey('Ctrl+G')!)
  assert.equal(owner, 'graph')
  assert.equal(labelOf(owner!), '知识图谱')
  assert.equal(bindingOwner(d, parseKey('Ctrl+Shift+G')!), null, '空位可用')
  // 录制到自己当前键：不算冲突（等同没改）
  assert.equal(bindingOwner(d, parseKey('Ctrl+G')!, 'graph'), null)
})

test('保留键：裸键与系统保留不可绑定；固定成对键位同样视为占用', () => {
  assert.equal(isReserved(parseKey('G')!), true, '无修饰键的可输入字符保留')
  assert.equal(isReserved(parseKey('F2')!), false, 'F1–F12 允许')
  assert.equal(isReserved(parseKey('Alt+F4')!), true)
  assert.equal(isReserved(parseKey('Ctrl+Alt+Delete')!), true)
  assert.equal(isReserved(parseKey('Ctrl+Tab')!), true, '固定键位（切换标签）')
  assert.equal(isReserved(parseKey('Ctrl+Alt+ArrowLeft')!), true)
  assert.equal(isReserved(parseKey('Ctrl+K')!), false, 'Ctrl+K 未被系统保留（现为打开搜索的默认键，仍可改绑）')
})

test('重置：单条恢复默认、全部清空', () => {
  const overrides = setOverride(setOverride({}, 'graph', 'Ctrl+Shift+G'), 'save', 'Ctrl+Shift+S')
  const one = resetOverride(overrides, 'graph')
  assert.deepEqual(effectiveBindings(one).find(x => x.id === 'graph')!.binding, parseKey('Ctrl+G')!, '单条回落默认')
  assert.deepEqual(effectiveBindings(one).find(x => x.id === 'save')!.binding, parseKey('Ctrl+Shift+S')!, '其余保留')
  assert.deepEqual(resetOverride(overrides), {}, '全部恢复默认')
})

test('注册表字段固定：id / scope / label / defaultKey（`23` §7.2），默认键位两两不冲突', () => {
  for (const d of SHORTCUT_DEFS) {
    assert.ok(d.id && d.label && parseKey(d.defaultKey), `注册项完整：${d.id}`)
    assert.equal(d.scope, 'global')
  }
  for (let i = 0; i < SHORTCUT_DEFS.length; i++) {
    for (let j = i + 1; j < SHORTCUT_DEFS.length; j++) {
      const a = parseKey(SHORTCUT_DEFS[i].defaultKey)!
      const b = parseKey(SHORTCUT_DEFS[j].defaultKey)!
      assert.ok(
        !(a.mod === b.mod && a.alt === b.alt && a.shift === b.shift && a.key === b.key),
        `默认键位冲突：${SHORTCUT_DEFS[i].id} vs ${SHORTCUT_DEFS[j].id}`,
      )
    }
  }
})
