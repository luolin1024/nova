import { useEffect, useRef, useState } from 'react'
import type { AppSettings } from '../../lib/backend'
import {
  SHORTCUT_DEFS,
  bindingOwner,
  effectiveBindings,
  eventBinding,
  formatKey,
  isReserved,
  labelOf,
  parseKey,
  resetOverride,
  setOverride,
} from '../../lib/shortcuts'
import { cls } from '../../lib/store'

interface Props {
  /** settings.shortcuts：命令 id → 键位串；缺失的 id 用默认键位 */
  overrides: Record<string, string>
  /** 只传改动字段，经 SettingsDialog 的保存通道写 settings.json（NOVA_HOME），启动随设置读回生效 */
  onSave(patch: Partial<AppSettings>): Promise<void>
}

/** 当前键位展示：覆盖值规范化（非法存值回落默认） */
const displayKey = (overrides: Record<string, string>, id: string, defaultKey: string): string => {
  const parsed = overrides[id] ? parseKey(overrides[id]) : null
  return formatKey(parsed ?? parseKey(defaultKey)!)
}

/**
 * 快捷键分组（打磨轮 C7，`23` §7.2）：每条显示当前键，点击「修改」进入录制（keydown 捕获），
 * 占用即拒绝并提示占用方；重置单条 / 全部恢复默认。成对固定键（Ctrl+Alt+←/→、Ctrl+Tab、Ctrl+PageUp/PageDown）不在此列。
 */
export function ShortcutsSection({ overrides, onSave }: Props) {
  const [recording, setRecording] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const bindingsRef = useRef(effectiveBindings(overrides))
  bindingsRef.current = effectiveBindings(overrides)

  // 录制：capture 阶段拦下按键，设置对话框的 Esc、全局快捷键都收不到这次事件
  useEffect(() => {
    if (!recording) return
    const onCapture = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecording(null)
        return
      }
      const b = eventBinding(e)
      if (!b) return // 只按了修饰键：继续等主键
      setRecording(null)
      if (isReserved(b)) {
        setMessage(`${formatKey(b)} 是保留键，不能绑定`)
        return
      }
      const owner = bindingOwner(bindingsRef.current, b, recording)
      if (owner) {
        // 六项打磨报错文案表：冲突文案统一为「快捷键已被「{功能名}」占用。」
        setMessage(`快捷键已被「${labelOf(owner)}」占用。`)
        return
      }
      setMessage(`已把「${labelOf(recording)}」设为 ${formatKey(b)}`)
      void onSave({ shortcuts: setOverride(overrides, recording, formatKey(b)) })
    }
    window.addEventListener('keydown', onCapture, true)
    return () => window.removeEventListener('keydown', onCapture, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording])

  const hasOverrides = Object.keys(overrides).length > 0

  return (
    <>
      <div className="border-b border-line-soft">
        {SHORTCUT_DEFS.map(def => {
          const overridden = !!overrides[def.id]
          return (
            <div key={def.id} className="flex h-9 items-center justify-between gap-3 border-b border-line-soft last:border-b-0">
              <span className="min-w-0 flex-1 truncate text-body text-ink">{def.label}</span>
              {recording === def.id ? (
                <span className="flex-none animate-pulse rounded-sm border border-accent bg-accent-soft px-2 py-0.5 text-caption text-accent-ink">
                  按下新键，Esc 取消
                </span>
              ) : (
                <>
                  <kbd
                    className={cls(
                      'flex-none rounded-sm border bg-paper px-2 py-0.5 text-caption',
                      overridden ? 'border-accent text-accent-ink' : 'border-line text-muted',
                    )}
                  >
                    {displayKey(overrides, def.id, def.defaultKey)}
                  </kbd>
                  <button
                    type="button"
                    onClick={() => {
                      setMessage(null)
                      setRecording(def.id)
                    }}
                    className="flex-none rounded-sm border border-line px-1.5 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                  >
                    修改
                  </button>
                  {overridden && (
                    <button
                      type="button"
                      aria-label={`恢复「${def.label}」默认键位`}
                      onClick={() => {
                        setMessage(`已恢复「${def.label}」默认键位`)
                        void onSave({ shortcuts: resetOverride(overrides, def.id) })
                      }}
                      className="flex-none rounded-sm border border-line px-1.5 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                    >
                      重置
                    </button>
                  )}
                </>
              )}
            </div>
          )
        })}
      </div>
      <div className="flex items-center justify-between gap-3 pt-2">
        <p aria-live="polite" className="min-w-0 flex-1 text-caption text-faint">
          {message ?? '点「修改」后直接按新组合键；Ctrl/Alt/Shift 只按修饰键会一直等待，Esc 取消录制。'}
        </p>
        {hasOverrides && (
          <button
            type="button"
            onClick={() => {
              setMessage('已全部恢复默认键位')
              void onSave({ shortcuts: resetOverride(overrides) })
            }}
            className="flex-none rounded-sm border border-line px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            全部恢复默认
          </button>
        )}
      </div>
    </>
  )
}
