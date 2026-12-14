import { useCallback, useEffect, useState } from 'react'
import { backend, type MsgChannelView, type MsgPeerView } from '../../lib/backend'
import { EMPTY_CRED_DRAFT, MSG_CHANNEL_SPECS, credMissing, specOf, type MsgCredDraft } from '../../lib/msgChannels'
import { cls, openConversation, openToolTab, toast } from '../../lib/store'

/**
 * 消息通道视图（T-107 A1）：渠道状态卡（连接状态 / 开关 / 测试连接 / 删除）+
 * 凭据表单（App ID / App Secret，密码框不回显；空 = 保留已存凭据）+ 入站会话列表。
 * 后端语义：无凭据 = 零网络；AI 回复走现有对话环；写盘唯一通道是 Diff 门。
 */

/** 状态点颜色：绿 = 已连接/仅发送驻留；黄 = 启动中/未配置；灰 = 停用/停止；红 = 连接失败 */
function statusDot(status: string, enabled: boolean, configured: boolean): string {
  if (!enabled) return 'bg-faint'
  if (!configured) return 'bg-warning'
  if (status.includes('失败') || status.includes('被拒') || status.includes('中断')) return 'bg-danger'
  if (status.includes('已连接') || status.includes('仅发送')) return 'bg-ok'
  return 'bg-warning'
}

const timeText = (secs: number | null): string => (secs && secs > 0 ? new Date(secs * 1000).toLocaleString() : '')

const errText = (e: unknown): string => String(e instanceof Error ? e.message : e).replace(/^Error: /, '')

export function MessagingView({ root }: { root: string }) {
  const [channels, setChannels] = useState<MsgChannelView[] | null>(null)
  const [peers, setPeers] = useState<MsgPeerView[]>([])
  /** 新建表单（kind/name/凭据）；编辑态按通道 id 展开（editForm[id]），凭据框不回显已存明文 */
  const [newForm, setNewForm] = useState<{ kind: string; name: string } & MsgCredDraft>({ kind: 'feishu', name: '', ...EMPTY_CRED_DRAFT })
  const [editForm, setEditForm] = useState<Record<string, MsgCredDraft>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const r = await backend.msgChannels()
      setChannels(r.channels)
    } catch (e) {
      toast(`通道清单读取失败：${errText(e)}`)
    }
    if (root) setPeers(await backend.msgInboundList(root).catch(() => []))
  }, [root])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const channelOf = (id: string): MsgChannelView | undefined => channels?.find(c => c.id === id)

  const saveNew = async () => {
    const name = newForm.name.trim()
    const miss = credMissing(newForm.kind, newForm)
    if (miss) {
      toast(`凭据要填完整：还缺 ${miss}`)
      return
    }
    setBusy(true)
    try {
      const r = await backend.msgChannelUpsert(
        { kind: newForm.kind, name, enabled: true },
        {
          app_id: newForm.app_id.trim(),
          app_secret: newForm.app_secret.trim(),
          corpid: newForm.corpid.trim(),
          agentid: newForm.agentid.trim(),
          bridge_url: newForm.bridge_url.trim(),
        },
      )
      setChannels(r.channels)
      setNewForm({ kind: newForm.kind, name: '', ...EMPTY_CRED_DRAFT })
      toast('通道已保存，正在建立连接')
      // 保存即测：把凭据校验结果直接给用户（假服务/真服务同一路径）
      const saved = r.channels.find(c => !channelOf(c.id))
      if (saved) {
        const t = await backend.msgChannelTest(saved.id).catch(e => ({ ok: false, message: errText(e) }))
        toast(t.ok ? `「${saved.name}」连接成功` : `「${saved.name}」连接检查未通过：${t.message}`)
      }
      void refresh()
    } catch (e) {
      toast(`保存失败：${errText(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const saveCreds = async (id: string) => {
    const draft = editForm[id]
    if (!draft) return
    const cur = channelOf(id)
    const miss = credMissing(cur?.kind ?? 'feishu', draft)
    if (miss) {
      toast(`凭据要填完整：还缺 ${miss}（留空不会清除已存凭据，请填新值覆盖）`)
      return
    }
    setBusy(true)
    try {
      const r = await backend.msgChannelUpsert({ id, kind: cur?.kind ?? 'feishu', name: cur?.name ?? '', enabled: cur?.enabled ?? false }, {
        app_id: draft.app_id.trim(),
        app_secret: draft.app_secret.trim(),
        corpid: draft.corpid.trim(),
        agentid: draft.agentid.trim(),
        bridge_url: draft.bridge_url.trim(),
      })
      setChannels(r.channels)
      setEditForm(m => ({ ...m, [id]: EMPTY_CRED_DRAFT }))
      setEditingId(null)
      toast('凭据已更新，连接将自动重建')
    } catch (e) {
      toast(`保存失败：${errText(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (c: MsgChannelView) => {
    try {
      const r = await backend.msgChannelToggle(c.id, !c.enabled)
      setChannels(r.channels)
      toast(!c.enabled ? `「${c.name}」已启用` : `「${c.name}」已停用`)
    } catch (e) {
      toast(`操作失败：${errText(e)}`)
    }
  }

  const test = async (c: MsgChannelView) => {
    setTestingId(c.id)
    try {
      const t = await backend.msgChannelTest(c.id)
      toast(t.ok ? `「${c.name}」连接成功` : `「${c.name}」连接检查未通过：${t.message}`)
    } catch (e) {
      toast(`「${c.name}」测试失败：${errText(e)}`)
    } finally {
      setTestingId(null)
    }
  }

  const remove = async (id: string) => {
    try {
      const r = await backend.msgChannelDelete(id)
      setChannels(r.channels)
      toast('通道已删除，凭据随档清除')
    } catch (e) {
      toast(`删除失败：${errText(e)}`)
    } finally {
      setConfirmDelete(null)
    }
  }

  const openSession = (p: MsgPeerView) => {
    openToolTab('ai')
    openConversation(root, p.conversation_id)
  }

  return (
    <div className="mx-auto max-w-measure px-7.5 pb-30 pt-8.5" aria-label="消息通道视图">
      <div className="mb-4 flex items-baseline gap-3">
        <h2 className="text-headline font-semibold text-ink">消息通道</h2>
        {channels && <span className="text-small text-faint">{channels.length} 个通道</span>}
      </div>
      <p className="mb-4 text-caption text-faint">
          配置你自己的机器人凭据，在聊天软件里直接和 Nova 对话。凭据只保存在本机系统钥匙串，不会上传；收到的消息只在对话里出现，AI 写盘仍需你在界面上确认。
        </p>

      {/* 新建通道 */}
      <div className="mb-4 rounded-md border border-line bg-panel p-3" aria-label="添加消息通道">
        <div className="mb-2 text-small font-medium text-ink">添加渠道</div>
        <div className="mb-2 flex flex-wrap gap-2">
          <select
            value={newForm.kind}
            aria-label="渠道类型"
            onChange={e => setNewForm(f => ({ ...f, kind: e.target.value }))}
            className="rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
          >
            {MSG_CHANNEL_SPECS.map(k => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
          <input
            value={newForm.name}
            aria-label="通道名称"
            placeholder="名字（可选，默认用渠道名）"
            onChange={e => setNewForm(f => ({ ...f, name: e.target.value }))}
            className="w-40 rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
          />
          {(specOf(newForm.kind)?.fields ?? []).map(f => (
            <input
              key={f.key}
              value={newForm[f.key]}
              aria-label={f.label}
              type={f.secret ? 'password' : 'text'}
              autoComplete={f.secret ? 'new-password' : 'off'}
              placeholder={f.placeholder}
              onChange={e => setNewForm(form => ({ ...form, [f.key]: e.target.value }))}
              className="w-52 rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
            />
          ))}
          <button
            type="button"
            onClick={() => void saveNew()}
            disabled={busy}
            className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50"
          >
            保存并连接
          </button>
        </div>
        {/* 渠道说明卡：收发能力边界 + 从哪拿凭据（利他口径） */}
        <div className="mt-2 rounded-sm bg-paper-deep p-2.5" aria-label={`${newForm.kind}渠道说明`}>
          <div className="mb-1 flex items-center gap-2">
            <span className="text-caption font-medium text-ink">{specOf(newForm.kind)?.label}</span>
            {specOf(newForm.kind)?.sendOnly && (
              <span className="rounded-sm bg-warning-soft px-1.5 py-0.5 text-caption text-warning" aria-label="仅发送徽标">
                仅发送
              </span>
            )}
          </div>
          {(specOf(newForm.kind)?.guide ?? []).map((line, i) => (
            <p key={i} className="text-caption text-faint">
              {line}
            </p>
          ))}
        </div>
      </div>

      {/* 通道状态卡 */}
      {channels === null ? (
        <p className="text-caption text-faint">正在读取通道…</p>
      ) : channels.length === 0 ? (
        <div className="rounded-md border border-dashed border-line bg-panel p-6 text-center text-small text-faint" aria-label="还没有通道">
          还没有消息通道。添加一个渠道，把机器人凭据填进来，就能在聊天软件里和 Nova 对话了。
        </div>
      ) : (
        <div className="mb-4 overflow-hidden rounded-md border border-line bg-panel" aria-label="通道清单">
          {channels.map(c => {
            const editing = editingId === c.id
            return (
              <div key={c.id} className="border-b border-line p-3 last:border-b-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cls('h-2 w-2 flex-none rounded-full', statusDot(c.status, c.enabled, c.configured))} title={c.status} />
                  <span className="text-small font-medium text-ink">{c.name}</span>
                  <span className="rounded-sm bg-paper-deep px-1.5 py-0.5 text-caption text-faint">{c.kind_label}</span>
                  {specOf(c.kind)?.sendOnly && (
                    <span className="rounded-sm bg-warning-soft px-1.5 py-0.5 text-caption text-warning" aria-label={`${c.name}仅发送徽标`}>
                      仅发送
                    </span>
                  )}
                  <span className="text-caption text-muted">{c.status}</span>
                  {c.last_active_at ? <span className="text-caption text-faint">最近消息 {timeText(c.last_active_at)}</span> : null}
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => void toggle(c)}
                    className="rounded-sm border border-line px-2 py-1 text-caption text-ink hover:bg-paper-deep"
                  >
                    {c.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void test(c)}
                    disabled={testingId === c.id}
                    className="rounded-sm border border-line px-2 py-1 text-caption text-ink hover:bg-paper-deep disabled:opacity-50"
                  >
                    {testingId === c.id ? '测试中…' : '测试连接'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId(editing ? null : c.id)}
                    className="rounded-sm border border-line px-2 py-1 text-caption text-ink hover:bg-paper-deep"
                  >
                    {editing ? '收起' : '更换凭据'}
                  </button>
                  {confirmDelete === c.id ? (
                    <button
                      type="button"
                      onClick={() => void remove(c.id)}
                      className="rounded-sm border border-danger px-2 py-1 text-caption text-danger-ink hover:bg-danger-soft"
                    >
                      确认删除？
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(c.id)}
                      className="rounded-sm border border-line px-2 py-1 text-caption text-muted hover:bg-paper-deep"
                    >
                      删除
                    </button>
                  )}
                </div>
                {editing && (
                  <div className="mt-2 flex flex-wrap items-center gap-2" aria-label={`更换 ${c.name} 的凭据`}>
                    {(specOf(c.kind)?.fields ?? []).map(f => (
                      <input
                        key={f.key}
                        value={editForm[c.id]?.[f.key] ?? ''}
                        aria-label={f.label}
                        type={f.secret ? 'password' : 'text'}
                        autoComplete={f.secret ? 'new-password' : 'off'}
                        placeholder={`${f.label}（新值${f.required ? '' : '，可留空'}）`}
                        onChange={e =>
                          setEditForm(m => ({
                            ...m,
                            [c.id]: { ...(m[c.id] ?? EMPTY_CRED_DRAFT), [f.key]: e.target.value },
                          }))
                        }
                        className="w-52 rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
                      />
                    ))}
                    <button
                      type="button"
                      onClick={() => void saveCreds(c.id)}
                      disabled={busy}
                      className="rounded-sm border border-accent px-2.5 py-1 text-small font-medium text-accent-ink hover:bg-accent-soft disabled:opacity-50"
                    >
                      保存
                    </button>
                    <span className="text-caption text-faint">已存凭据不回显；必填项都填新值才会覆盖。</span>
                  </div>
                )}
                {/* 渠道说明卡（行内精简版：只保留能力边界一句） */}
                {specOf(c.kind)?.sendOnly && <p className="mt-1.5 text-caption text-faint">{specOf(c.kind)?.guide.at(-1)}</p>}
              </div>
            )
          })}
        </div>
      )}

      {/* 入站会话列表 */}
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="text-small font-medium text-ink">入站会话</h3>
        <span className="text-caption text-faint">来自渠道的消息会话（点开进 AI 标签页查看）</span>
      </div>
      {peers.length === 0 ? (
        <div className="rounded-md border border-dashed border-line bg-panel p-6 text-center text-small text-faint" aria-label="还没有入站会话">
          还没有入站会话。在聊天软件里给机器人发一条消息，这里就会出现对应会话。
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border border-line bg-panel" aria-label="入站会话清单">
          {peers.map(p => {
            const ch = channelOf(p.channel_id)
            return (
              <button
                key={`${p.channel_id}:${p.peer}`}
                type="button"
                onClick={() => openSession(p)}
                className="flex w-full items-center gap-2 border-b border-line p-3 text-left last:border-b-0 hover:bg-paper-deep"
              >
                <span className="flex-none rounded-sm bg-paper-deep px-1.5 py-0.5 text-caption text-faint">{ch?.name ?? p.channel_id}</span>
                <span className="min-w-0 flex-1 truncate text-small text-ink">{p.title || '（会话不存在）'}</span>
                <span className="flex-none text-caption text-faint">{p.sender || p.peer}</span>
                <span className="flex-none text-caption text-faint">{timeText(p.last_at)}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
