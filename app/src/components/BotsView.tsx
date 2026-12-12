// Bots 最小版（T-52 路线 2）的切换器：AIPanel 头部一颗钮 + 浮卡（避开派活运行卡区域）。
// 一 Bot 一条常驻会话（X-03 红线：不做群聊）；清单来自 Rust（.nova/bots.json ∪ bots/*/SOUL.md，
// Markdown 即配置，手工建的目录自动入列）。SOUL.md 的读写走笔记正路（readNote / saveNote），
// 唤醒与记忆 Diff 确认门在 AIPanel（会话流与落库都在那一层）。
import { useEffect, useState } from 'react'
import { backend, type BotInfo } from '../lib/backend'
import { cls } from '../lib/store'
import { FloatCard } from './FloatCard'

interface Props {
  root: string
  /** 本会话句柄挂着的 Bot；null = 普通对话 */
  bot: string | null
  streaming: boolean
  /** 选 Bot（第二参 = 它的常驻会话 id，0 = 还没开过会话）；null = 回普通对话 */
  onSelect(name: string | null, conversationId: number): void
  /** 唤醒一轮（AIPanel 编排：SOUL.md 注入 system + 回答末尾 memory 围栏走 Diff 确认） */
  onWake(): void
  /** 新建 / 清单读取失败的报错出口（进会话错误行） */
  onError(message: string): void
}

const primaryButton =
  'rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45'
const ghostButton =
  'rounded-sm border border-line bg-panel px-3 py-1.5 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'

/** Bots 切换器（头部钮 + 浮卡）：选 Bot / 唤醒 / 新建向导（名字 + 人设初始文本） */
export function BotsView({ root, bot, streaming, onSelect, onWake, onError }: Props) {
  const [bots, setBots] = useState<BotInfo[]>([])
  const [open, setOpen] = useState(false)
  /** 新建向导的表单（浮卡内展开）；null = 收起 */
  const [form, setForm] = useState<{ name: string; persona: string } | null>(null)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    let alive = true
    backend
      .botsList(root)
      .then(l => alive && setBots(l))
      .catch(e => alive && onError(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [root])

  const create = () => {
    if (!form?.name.trim() || creating) return
    setCreating(true)
    backend
      .botCreate(root, form.name, form.persona)
      .then(info => {
        setForm(null)
        return backend.botsList(root).then(l => {
          setBots(l)
          onSelect(info.name, info.conversation_id)
          setOpen(false)
        })
      })
      .catch(e => onError(e instanceof Error ? e.message : String(e)))
      .finally(() => setCreating(false))
  }

  const active = bots.find(b => b.name === bot) ?? null
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        title={bot ? `Bot：${bot}（点击切换 / 唤醒 / 新建）` : 'Bots：选一个 Bot 开始常驻会话，或新建'}
        className={cls(
          'max-w-36 truncate rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
          bot ? 'border-accent/40 bg-accent-soft text-accent-ink' : 'border-line bg-paper text-muted hover:border-faint hover:text-ink',
        )}
      >
        🤖 {bot ?? 'Bot'}
      </button>
      {open && (
        <FloatCard labelledBy="bots-title" onClose={() => (setOpen(false), setForm(null))}>
          <div className="flex max-h-96 w-72 flex-col gap-2 overflow-y-auto p-3">
            <h3 id="bots-title" className="text-small font-semibold text-ink">
              Bots
            </h3>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={bot === null}
              onClick={() => {
                onSelect(null, 0)
                setOpen(false)
                setForm(null)
              }}
              className={cls(
                'truncate rounded-md px-2 py-1.5 text-left text-small',
                bot === null ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink hover:bg-line-soft',
              )}
            >
              普通对话
            </button>
            {bots.map(b => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={b.name === bot}
                key={b.name}
                onClick={() => {
                  onSelect(b.name, b.conversation_id)
                  setOpen(false)
                  setForm(null)
                }}
                className={cls(
                  'truncate rounded-md px-2 py-1.5 text-left text-small',
                  b.name === bot ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink hover:bg-line-soft',
                )}
              >
                {b.name}
                {b.conversation_id > 0 && <span className="ml-1 text-caption text-faint">·有会话</span>}
              </button>
            ))}
            {bots.length === 0 && <p className="px-2 py-1 text-caption text-faint">还没有 Bot。新建一个，或直接在库里建 bots/名字/SOUL.md。</p>}
            {bot && (
              <button type="button" onClick={onWake} disabled={streaming} className={primaryButton} title="自主运行一轮：读 SOUL.md → 自省 → 产出；要记的点经 Diff 确认写回 SOUL.md">
                唤醒一轮{streaming ? '（进行中…）' : ''}
              </button>
            )}
            {form === null ? (
              <button type="button" onClick={() => setForm({ name: '', persona: '' })} className={ghostButton}>
                ＋新建 Bot
              </button>
            ) : (
              <div className="flex flex-col gap-2 rounded-md border border-line bg-paper-deep p-2">
                <input
                  autoFocus
                  aria-label="Bot 名字"
                  placeholder="名字（如：写作助手）"
                  value={form.name}
                  onChange={e => setForm({ ...form, name: e.target.value })}
                  className="rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
                />
                <textarea
                  rows={4}
                  aria-label="人设初始文本"
                  placeholder="人设初始文本（可留空）：它是谁、做什么、什么风格…"
                  value={form.persona}
                  onChange={e => setForm({ ...form, persona: e.target.value })}
                  className="resize-none rounded-sm border border-line bg-paper p-2 text-small leading-relaxed text-ink outline-none focus:border-accent"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setForm(null)} className={ghostButton}>
                    取消
                  </button>
                  <button type="button" onClick={create} disabled={!form.name.trim() || creating} className={primaryButton}>
                    创建
                  </button>
                </div>
                <p className="text-caption text-faint">配置即 bots/名字/SOUL.md（Markdown 可直接编辑）；唤醒后它会申请把要记的点追加进去。</p>
              </div>
            )}
            {active && active.frequency !== 'manual' && (
              <p className="text-caption text-faint">登记频率：{active.frequency}（定时唤醒未在本版，先用「唤醒一轮」）。</p>
            )}
          </div>
        </FloatCard>
      )}
    </>
  )
}
