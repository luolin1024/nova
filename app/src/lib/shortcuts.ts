/**
 * 快捷键注册表（`23` §7.2）：每条注册项 id / scope / label / defaultKey + 用户覆盖。
 * 覆盖存 settings.json 的 `shortcuts`（id → 键位串），启动随设置读回即生效；缺省行为与未自定义完全一致。
 * 录制 / 冲突检测 / 保留键 / 重置都是纯函数，`matchCommand` 是全局 keydown 的唯一判定入口。
 */

import { isMac } from './platform.ts'

/** 一个规范化键位：mod = Ctrl（mac 上 Cmd，展示层统一写 Ctrl，与现有提示一致） */
export interface Binding {
  mod: boolean
  alt: boolean
  shift: boolean
  /** 小写化的主键（'f'、','、'enter'、'f2'…） */
  key: string
}

export interface ShortcutDef {
  id: string
  scope: 'global'
  label: string
  defaultKey: string
}

/** 可自定义的命令（单组合键；Ctrl+Alt+←/→、Ctrl+Tab、Ctrl+PageUp/PageDown 这类成对键保持固定） */
export const SHORTCUT_DEFS: ShortcutDef[] = [
  { id: 'global-search', scope: 'global', label: '全局搜索（命令面板）', defaultKey: 'Ctrl+Shift+F' },
  { id: 'search-modal', scope: 'global', label: '打开搜索（命令面板）', defaultKey: 'Ctrl+K' },
  { id: 'command-mode', scope: 'global', label: '命令面板（只看命令）', defaultKey: 'Ctrl+Shift+P' },
  { id: 'doc-find', scope: 'global', label: '文内查找', defaultKey: 'Ctrl+F' },
  { id: 'graph', scope: 'global', label: '知识图谱', defaultKey: 'Ctrl+G' },
  { id: 'ai-panel', scope: 'global', label: 'AI 助手', defaultKey: 'Ctrl+J' },
  { id: 'col1', scope: 'global', label: '收起/展开列1', defaultKey: 'Ctrl+B' },
  { id: 'mode', scope: 'global', label: '日志流 / 知识库切换', defaultKey: 'Ctrl+\\' },
  { id: 'save', scope: 'global', label: '保存当前笔记', defaultKey: 'Ctrl+S' },
  { id: 'close-tab', scope: 'global', label: '关闭标签', defaultKey: 'Ctrl+W' },
  { id: 'focus', scope: 'global', label: '专注模式', defaultKey: 'Ctrl+Shift+Enter' },
  { id: 'settings', scope: 'global', label: '设置', defaultKey: 'Ctrl+,' },
  // 六项打磨 2026-12-06（registry 全空闲零冲突，全部可改绑）
  { id: 'reveal-file', scope: 'global', label: '定位当前文件', defaultKey: 'Ctrl+Shift+R' },
  { id: 'quick-new', scope: 'global', label: '快速新建笔记', defaultKey: 'Ctrl+N' },
  { id: 'quick-open', scope: 'global', label: '快速切换器', defaultKey: 'Ctrl+O' },
  { id: 'new-journal', scope: 'global', label: '打开今日笔记', defaultKey: 'Ctrl+Shift+J' },
  { id: 'new-sub', scope: 'global', label: '就地新建子笔记', defaultKey: 'Ctrl+Shift+N' },
  { id: 'delete-note', scope: 'global', label: '删除当前笔记', defaultKey: 'Ctrl+D' },
  // T-152：编辑器内一键插入待办勾选行（Ctrl+Shift+T 注册表空闲、系统保留键自审通过）
  { id: 'new-todo', scope: 'global', label: '插入待办行（勾选行）', defaultKey: 'Ctrl+Shift+T' },
]

/** 固定键位占用的组合（不可自定义，冲突检测同样视为已占用） */
const FIXED_KEYS = ['Ctrl+Alt+ArrowLeft', 'Ctrl+Alt+ArrowRight', 'Ctrl+Tab', 'Ctrl+PageUp', 'Ctrl+PageDown']

const MODIFIER_KEYS = new Set(['control', 'shift', 'alt', 'meta'])

/** 解析键位串（'Ctrl+Shift+F'）；未知记号或空主键返回 null（非法存值一律回落默认） */
export function parseKey(s: string): Binding | null {
  let text = s.trim()
  if (!text) return null
  // 'Ctrl++' 这类以 + 结尾的主键
  let plus = false
  if (text.endsWith('+')) {
    plus = true
    text = text.slice(0, -1)
  }
  const parts = text.split('+').map(p => p.trim().toLowerCase()).filter(Boolean)
  if (plus) parts.push('+')
  const b: Binding = { mod: false, alt: false, shift: false, key: '' }
  for (const p of parts) {
    if (p === 'ctrl' || p === 'mod' || p === 'cmd' || p === 'meta') b.mod = true
    else if (p === 'alt') b.alt = true
    else if (p === 'shift') b.shift = true
    else if (!b.key) b.key = p
    else return null
  }
  // 主键只能是单个字符或 ASCII 命名键（enter、f2、arrowleft…）；其它内容视为非法存值
  return b.key && (b.key.length === 1 || /^[a-z0-9]+$/i.test(b.key)) ? b : null
}

/** 键位串展示形态：Ctrl / Alt / Shift 顺序，主键规范化大写（f2 → F2、enter → Enter） */
export function formatKey(b: Binding): string {
  const key = b.key.length === 1 ? b.key.toUpperCase() : b.key.charAt(0).toUpperCase() + b.key.slice(1)
  return [b.mod && 'Ctrl', b.alt && 'Alt', b.shift && 'Shift', key].filter(Boolean).join('+')
}

export const sameBinding = (a: Binding, b: Binding): boolean =>
  a.mod === b.mod && a.alt === b.alt && a.shift === b.shift && a.key === b.key

/**
 * 从 keydown 录制键位。纯修饰键（还没按下主键）与输入法合成期返回 null，调用方继续等待。
 */
export function eventBinding(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'isComposing'>): Binding | null {
  if (e.isComposing) return null
  const key = e.key.toLowerCase()
  if (!key || MODIFIER_KEYS.has(key) || key === 'dead' || key === 'unidentified' || key === 'process') return null
  return { mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey, key }
}


/** 系统保留键不可绑定（`23` §7.2 第 1 条）；无修饰键的可输入字符也不可绑定（第 3 条：无修饰键按键属于输入框） */
export function isReserved(b: Binding): boolean {
  // 裸键（无 Ctrl / Alt）只放行 F1–F12，其余交给输入框（`23` §7.2 第 3 条）
  if (!b.mod && !b.alt && !/^f\d+$/.test(b.key)) return true
  if (b.alt && b.key === 'f4') return true
  if (b.mod && b.alt && (b.key === 'delete' || b.key === 'backspace')) return true
  if (isMac && b.mod && !b.alt && ['q', 'h', 'm', 'tab'].includes(b.key)) return true
  if (FIXED_KEYS.some(k => sameBinding(b, parseKey(k)!))) return true
  return false
}

/** 生效键位表：默认 + 用户覆盖（非法覆盖值忽略）。同 id 覆盖替换默认。 */
export function effectiveBindings(overrides: Record<string, string> | undefined): { id: string; label: string; binding: Binding }[] {
  return SHORTCUT_DEFS.map(d => {
    const parsed = overrides?.[d.id] ? parseKey(overrides[d.id]) : null
    return { id: d.id, label: d.label, binding: parsed ?? parseKey(d.defaultKey)! }
  })
}

/** 这条键位已被谁占用；exceptId 之外才算冲突。返回占用方 id 或 null */
export function bindingOwner(bindings: { id: string; binding: Binding }[], b: Binding, exceptId?: string): string | null {
  const hit = bindings.find(x => x.id !== exceptId && sameBinding(x.binding, b))
  return hit?.id ?? null
}

export const labelOf = (id: string): string => SHORTCUT_DEFS.find(d => d.id === id)?.label ?? id

/** 全局 keydown 的唯一判定入口：命中返回命令 id */
export function matchCommand(
  e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  bindings: { id: string; binding: Binding }[],
): string | null {
  const b: Binding = { mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey, key: e.key.toLowerCase() }
  return bindings.find(x => sameBinding(x.binding, b))?.id ?? null
}

/** 记录一条自定义（覆盖同 id 旧值）；返回新映射 */
export function setOverride(overrides: Record<string, string>, id: string, key: string): Record<string, string> {
  return { ...overrides, [id]: key }
}

/** 重置单条 / 全部恢复默认 */
export function resetOverride(overrides: Record<string, string>, id?: string): Record<string, string> {
  if (!id) return {}
  const next = { ...overrides }
  delete next[id]
  return next
}
