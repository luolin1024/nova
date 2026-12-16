// Bots 管理卡（T-52 路线 2 / T-147 视觉交互重构）：AIPanel 头部一颗钮 + FloatCard 弹卡。
// 一 Bot 一条常驻会话（X-03 红线：不做群聊）；清单来自 Rust（.nova/bots.json ∪ bots/*/SOUL.md，
// Markdown 即配置，手工建的目录自动入列）。四个卡面：主清单（选 Bot / 唤醒 / 入口）、新建、
// 编辑（SOUL.md 整文走 readNote / saveNote 哈希链）、删除确认（沿 DeleteDialog 原语两步确认；
// 删 bots/<名字> 目录，登记残留由 Rust list 过滤，回收站可还原）。
import { useEffect, useRef, useState } from 'react'
import { backend, type BotInfo } from '../lib/backend'
import { cls, useStore } from '../lib/store'
import { soulPath } from '../lib/soul'
import { FloatCard } from './FloatCard'
import { DeleteDialog } from './DeleteDialog'

interface Props {
  root: string
  /** 本会话句柄挂着的 Bot；null = 普通对话 */
  bot: string | null
  streaming: boolean
  /** 选 Bot（第二参 = 它的常驻会话 id，0 = 还没开过会话）；null = 回普通对话 */
  onSelect(name: string | null, conversationId: number): void
  /** 唤醒一轮（AIPanel 编排：SOUL.md 注入 system + 回答末尾 memory 围栏走 Diff 确认） */
  onWake(): void
  /** 新建 / 清单读取失败的报错出口（进会话错误行）；卡内错误就地显示 */
  onError(message: string): void
}

/** 卡面状态：主清单 / 新建表单 / 编辑（含 SOUL 读取基线）/ 删除确认（走 DeleteDialog） */
type Card =
  | { kind: 'menu' }
  | { kind: 'create'; name: string; persona: string }
  | { kind: 'edit'; name: string; soul: string; origin: string; hash: string }
  | { kind: 'delete'; name: string }

const primaryButton =
  'rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45'
const ghostButton =
  'rounded-sm border border-line bg-panel px-3 py-1.5 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'
const fieldClass =
  'w-full rounded-sm border border-line bg-paper-deep px-2 py-1.5 text-body text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard placeholder:text-faint focus:border-accent disabled:opacity-50'
const rowAction =
  'flex-none rounded-xs px-1.5 py-1 text-caption text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-hover'

/** Bots 切换器（头部钮 + 管理卡）：选 Bot / 唤醒 / 新建、编辑（SOUL.md）、删除（两步确认） */
export function BotsView({ root, bot, streaming, onSelect, onWake, onError }: Props) {
  const [bots, setBots] = useState<BotInfo[]>([])
  const [open, setOpen] = useState(false)
  const [card, setCard] = useState<Card>({ kind: 'menu' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const permanent = useStore().settings.delete_mode === 'permanent'
  const nameField = useRef<HTMLInputElement>(null)
  const soulField = useRef<HTMLTextAreaElement>(null)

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

  // FloatCard 挂载后把焦点交给容器（Esc 可用），随后落进卡内首个输入框
  useEffect(() => {
    if (card.kind !== 'create' && card.kind !== 'edit') return
    if (card.kind === 'edit' && !card.hash) return // SOUL 载入解禁提交后本 effect 重跑再落焦（effect 在 commit 后）
    const t = setTimeout(() => (card.kind === 'create' ? nameField.current : soulField.current)?.focus(), 0)
    return () => clearTimeout(t)
  }, [card.kind, card.kind === 'edit' ? card.hash : null])

  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
  /** 换卡面并清就地错误 */
  const go = (c: Card) => {
    setCard(c)
    setErr('')
  }
  const closeAll = () => {
    setOpen(false)
    go({ kind: 'menu' })
  }
  const refresh = () =>
    backend
      .botsList(root)
      .then(setBots)
      .catch(e => onError(errMsg(e)))

  const create = () => {
    if (card.kind !== 'create' || !card.name.trim() || busy) return
    setBusy(true)
    backend
      .botCreate(root, card.name, card.persona)
      .then(info =>
        refresh().then(() => {
          onSelect(info.name, info.conversation_id)
          closeAll()
        }),
      )
      .catch(e => setErr(errMsg(e)))
      .finally(() => setBusy(false))
  }

  /** 进编辑卡：先读 SOUL.md 拿内容与哈希基线（保存走同一哈希链，冲突不覆盖） */
  const openEdit = (name: string) => {
    go({ kind: 'edit', name, soul: '', origin: '', hash: '' })
    backend
      .readNote(root, soulPath(name))
      .then(r => setCard(c => (c.kind === 'edit' && c.name === name ? { ...c, soul: r.content, origin: r.content, hash: r.hash } : c)))
      .catch(e => {
        go({ kind: 'menu' })
        onError(`无法读取 ${soulPath(name)}：${errMsg(e)}`)
      })
  }

  const save = () => {
    if (card.kind !== 'edit' || busy || !card.hash || card.soul === card.origin) return
    setBusy(true)
    backend
      .saveNote(root, soulPath(card.name), card.soul, card.hash)
      .then(r => {
        if (!r.conflict) return refresh().then(() => go({ kind: 'menu' }))
        // 唤醒轮可能刚把记忆写进 SOUL.md：重读最新落回卡片，核对后再保存，绝不覆盖他人写入
        return backend.readNote(root, soulPath(card.name)).then(fresh => {
          setCard(c => (c.kind === 'edit' && c.name === card.name ? { ...c, soul: fresh.content, origin: fresh.content, hash: fresh.hash } : c))
          setErr('SOUL.md 刚被外部更新（可能是一轮唤醒写入了记忆）：你未保存的改动已被替换，已载入最新内容，请在此基础上修改后保存。')
        })
      })
      .catch(e => setErr(errMsg(e)))
      .finally(() => setBusy(false))
  }

  /** 删除 Bot 目录（trash = 进 .trash 可还原；permanent = 按库内删除方式物理删除） */
  const del = (name: string) => {
    if (busy) return
    setBusy(true)
    const run = permanent ? backend.deletePermanent(root, `bots/${name}`) : backend.trashPath(root, `bots/${name}`)
    run
      .then(() =>
        refresh().then(() => {
          if (bot === name) onSelect(null, 0)
          go({ kind: 'menu' })
        }),
      )
      .catch(e => {
        go({ kind: 'menu' })
        onError(errMsg(e))
      })
      .finally(() => setBusy(false))
  }

  const active = bots.find(b => b.name === bot) ?? null
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(v => !v)
          go({ kind: 'menu' })
        }}
        title={bot ? `Bot：${bot}（点击切换 / 唤醒 / 新建）` : 'Bots：选一个 Bot 开始常驻会话，或新建'}
        className={cls(
          'max-w-36 truncate rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
          bot ? 'border-accent/40 bg-accent-soft text-accent-ink' : 'border-line bg-paper text-muted hover:border-faint hover:text-ink',
        )}
      >
        🤖 {bot ?? 'Bot'}
      </button>
      {open && card.kind === 'delete' && (
        <DeleteDialog names={[card.name]} backlinks={null} permanent={permanent} onCancel={() => go({ kind: 'menu' })} onConfirm={() => del(card.name)} />
      )}
      {open && card.kind !== 'delete' && (
        <FloatCard labelledBy={`bots-title-${card.kind}`} onClose={closeAll}>
          {card.kind === 'menu' && (
            <div className="flex flex-col">
              <div className="px-5 pb-1 pt-4">
                <h2 id="bots-title-menu" className="text-title font-semibold text-ink">
                  Bots
                </h2>
              </div>
              <div className="max-h-64 overflow-y-auto px-2 py-1">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={bot === null}
                  onClick={() => {
                    onSelect(null, 0)
                    closeAll()
                  }}
                  className={cls(
                    'w-full truncate rounded-md px-2.5 py-1.5 text-left text-small',
                    bot === null ? 'bg-accent-soft font-medium text-accent-ink' : 'text-ink hover:bg-hover',
                  )}
                >
                  普通对话
                </button>
                {bots.map(b => (
                  <div key={b.name} className={cls('group flex items-center rounded-md', b.name === bot ? 'bg-accent-soft' : 'hover:bg-hover')}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={b.name === bot}
                      onClick={() => {
                        onSelect(b.name, b.conversation_id)
                        closeAll()
                      }}
                      className={cls(
                        'min-w-0 flex-1 truncate rounded-md px-2.5 py-1.5 text-left text-small',
                        b.name === bot ? 'font-medium text-accent-ink' : 'text-ink',
                      )}
                    >
                      {b.name}
                      {b.conversation_id > 0 && <span className="ml-1 text-caption text-faint">·有会话</span>}
                    </button>
                    <button type="button" onClick={() => openEdit(b.name)} aria-label={`编辑 ${b.name}`} className={rowAction}>
                      编辑
                    </button>
                    <button type="button" onClick={() => go({ kind: 'delete', name: b.name })} aria-label={`删除 ${b.name}`} className={cls(rowAction, 'hover:text-danger')}>
                      删除
                    </button>
                  </div>
                ))}
                {bots.length === 0 && <p className="px-2.5 py-2 text-caption text-muted">还没有 Bot。新建一个，或直接在库里建 bots/名字/SOUL.md。</p>}
              </div>
              <div className="flex flex-col border-t border-line-soft px-5 py-3">
                {active && active.frequency !== 'manual' && (
                  <p className="pb-2 text-caption text-faint">唤醒频率 {active.frequency} 已登记；定时唤醒未开放，先用手动「唤醒一轮」。</p>
                )}
                <div className="flex gap-2">
                  {bot && (
                    <button
                      type="button"
                      onClick={onWake}
                      disabled={streaming}
                      className={cls(primaryButton, 'flex-1')}
                      title="自主运行一轮：读 SOUL.md → 自省 → 产出；要记的点经 Diff 确认写回 SOUL.md"
                    >
                      唤醒一轮{streaming ? '（进行中…）' : ''}
                    </button>
                  )}
                  <button type="button" onClick={() => go({ kind: 'create', name: '', persona: '' })} className={cls(ghostButton, bot ? 'flex-1' : 'w-full')}>
                    ＋新建 Bot
                  </button>
                </div>
              </div>
            </div>
          )}
          {card.kind === 'create' && (
            <div>
              <div className="px-5 pb-1 pt-4">
                <h2 id="bots-title-create" className="text-title font-semibold text-ink">
                  新建 Bot
                </h2>
                <p className="mt-1 text-caption text-muted">一份人设一个 Bot，配置就是库里的一份 Markdown。</p>
              </div>
              <div className="flex flex-col gap-3 px-5 py-3">
                <label className="flex flex-col gap-1">
                  <span className="text-label text-muted">
                    名字 <span aria-hidden="true" className="text-danger">*</span>
                  </span>
                  <input
                    ref={nameField}
                    required
                    aria-required="true"
                    placeholder="如：写作助手"
                    maxLength={40}
                    value={card.name}
                    onChange={e => setCard({ ...card, name: e.target.value })}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        create()
                      }
                    }}
                    className={fieldClass}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-label text-muted">
                    人设初始文本 <span className="text-faint">可留空</span>
                  </span>
                  <textarea
                    rows={5}
                    placeholder="它是谁、做什么、什么风格…"
                    value={card.persona}
                    onChange={e => setCard({ ...card, persona: e.target.value })}
                    className={cls(fieldClass, 'resize-none leading-relaxed')}
                  />
                </label>
                {err && <p className="text-caption text-danger">{err}</p>}
                <p className="text-caption text-faint">创建后落盘 bots/名字/SOUL.md，随时可在库里直接编辑。</p>
              </div>
              <div className="flex justify-end gap-2 px-5 py-3">
                <button type="button" onClick={() => go({ kind: 'menu' })} className={ghostButton}>
                  取消
                </button>
                <button type="button" onClick={create} disabled={!card.name.trim() || busy} className={primaryButton}>
                  {busy ? '创建中…' : '创建'}
                </button>
              </div>
            </div>
          )}
          {card.kind === 'edit' && (
            <div>
              <div className="px-5 pb-1 pt-4">
                <h2 id="bots-title-edit" className="text-title font-semibold text-ink">
                  编辑 Bot
                </h2>
                <p className="mt-1 truncate text-caption text-muted">
                  {card.name} · bots/{card.name}/SOUL.md
                </p>
              </div>
              <div className="flex flex-col gap-2 px-5 py-3">
                <textarea
                  ref={soulField}
                  rows={12}
                  disabled={!card.hash}
                  placeholder={card.hash ? undefined : '读取中…'}
                  value={card.soul}
                  onChange={e => setCard({ ...card, soul: e.target.value })}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault()
                      save()
                    }
                  }}
                  className={cls(fieldClass, 'resize-none leading-relaxed')}
                />
                {err && <p className="text-caption text-danger">{err}</p>}
              </div>
              <div className="flex items-center gap-2 border-t border-line-soft px-5 py-3">
                <span className="text-caption text-faint">Ctrl+Enter 保存</span>
                <div className="ml-auto flex flex-none gap-2">
                  <button type="button" onClick={() => go({ kind: 'menu' })} className={ghostButton}>
                    取消
                  </button>
                  <button type="button" onClick={save} disabled={busy || !card.hash || card.soul === card.origin} className={primaryButton}>
                    {busy ? '保存中…' : '保存'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </FloatCard>
      )}
    </>
  )
}
