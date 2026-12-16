import { backend, type ApiProtocol, type AiConnection, type AiModelEntry, type DetectedLocal, type ResearchConfigPatch, type ResearchStatus } from '../../lib/backend'
import { cls } from '../../lib/store'
import { useState, type ReactNode } from 'react'
import { Later, Row, inputClass } from './shared'

/** 思考深度（chat 条目字段；对话请求按档透传 reasoning） */
const THINKING_OPTIONS: { key: AiModelEntry['thinking']; text: string }[] = [
  { key: 'off', text: '关闭' },
  { key: 'low', text: '低' },
  { key: 'mid', text: '中' },
  { key: 'high', text: '高' },
]

/** 条目行收起态的摘要（思考深度 + 上下文上限） */
const THINKING_TEXT: Record<AiModelEntry['thinking'], string> = { off: '思考关', low: '思考低', mid: '思考中', high: '思考高' }

/** 本机探测到的服务显示名（T-118⑤；只按端点表标注的 app 名显示，泛化不特判产品） */
export const DETECTED_APP_LABELS: Record<string, string> = { ollama: 'Ollama', lmstudio: 'LM Studio', 'openai-compatible': 'OpenAI 兼容' }
/** 内置本地向量模型标识（与 Rust MODEL_FILE 同名；无版本号概念，重下即同版） */
const LOCAL_MODEL_ID = 'bge-small-zh-v1.5-int8'

/** 端点等价（host:port 比较，忽略 scheme / 结尾 /v1 与 localhost 写法）：探测地址与连接地址写法可能不同 */
const sameEndpoint = (a: string, b: string) => {
  const norm = (u: string) => u.trim().replace(/^https?:\/\//i, '').replace(/^localhost/i, '127.0.0.1').replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase()
  return norm(a) === norm(b)
}

/** 内置向量模型下载进度（ADR-048；只响应用户点按钮，永不自动） */
export interface ModelDl {
  phase: 'idle' | 'downloading' | 'error'
  received: number
  total: number
  message: string | null
}

const selectClass =
  'h-8 w-full rounded-sm border border-line bg-paper px-1.5 text-label text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint focus:border-accent'

interface Props {
  base: string
  /** 连接草稿（保存随 settings.ai_connections 整对象落盘） */
  connections: AiConnection[]
  /** 模型条目草稿（chat + embed 同清单，kind 区分） */
  entries: AiModelEntry[]
  activeChatId: string
  /** 活跃向量条目；null = 内置本地 */
  activeEmbedId: string | null
  /** 各连接的 has_key（aiStatus 投影；Key 本体只进钥匙串） */
  hasKey: Record<string, boolean>
  /** 各连接的 Key 草稿（留空 = 保持钥匙串现值，永不进设置文件） */
  keyDrafts: Record<string, string>
  setKeyDraft(id: string, v: string): void
  /** 展开的连接（模型条目清单可见；默认展开活跃连接） */
  openConn: string | null
  setOpenConn(id: string | null): void
  /** 正在编辑凭据的连接（key/protocol/base_url 表单展开） */
  credConn: string | null
  setCredConn(id: string | null): void
  /** 正在行内编辑的模型条目（收起态只显名字，点编辑才展开） */
  openModel: string | null
  setOpenModel(id: string | null): void
  /** 处于「再点一次确认清除 Key」态的连接 */
  clearArm: string | null
  onPatchConnection(id: string, patch: Partial<AiConnection>): void
  onPatchEntry(id: string, patch: Partial<AiModelEntry>): void
  onAddConnection(): void
  onAddModel(connectionId: string): void
  onAddEmbed(): void
  onDeleteConnection(id: string): void
  onDeleteEntry(id: string): void
  onSetActiveChat(id: string): void
  onSetActiveEmbed(id: string | null): void
  onClearKey(connectionId: string): void
  /** ai_status 探测到的本机模型服务（T-118⑤）；null = 没探测到 */
  detectedLocal: DetectedLocal | null
  /** 一键导入：建连接（loopback 免 Key）+ 每个模型一条对话条目，随「保存」落盘 */
  onImportDetected(d: DetectedLocal): void
  /** 最近一次「测试连接」拿到的模型清单（datalist 建议） */
  suggestions: string[]
  aiMsg: { ok: boolean; text: string } | null
  modelDl: ModelDl
  localModel: { downloaded: boolean; bytes: number } | null
  onTest(connectionId: string): void
  onDownloadLocalModel(): void
  /** 删除已下载的内置模型两文件（行尾 ⋯ 菜单两步确认后；删完状态复位、下载按钮恢复） */
  onDeleteLocalModel(): void
  /** T-129②：渲染在 nova-pi 配置与向量模型之间（智能体小节挂载点，页签内顺序 = 配置 → 智能体 → 向量模型） */
  between?: ReactNode
}

/** 智能体 · 智能体配置子页签（T-129②，原「模型对接」；凭据/模型分离 T-109）：上区「nova-pi 配置」= 连接列表（凭据层）
 *  跨连接聚合模型条目；`between` 挂智能体小节；下区「向量模型」= 内置本地卡 + 远端向量条目。Key 按连接 id 分存钥匙串 */
export function AiSection({ base, connections, entries, activeChatId, activeEmbedId, hasKey, keyDrafts, setKeyDraft, openConn, setOpenConn, credConn, setCredConn, openModel, setOpenModel, clearArm, onPatchConnection, onPatchEntry, onAddConnection, onAddModel, onAddEmbed, onDeleteConnection, onDeleteEntry, onSetActiveChat, onSetActiveEmbed, onClearKey, detectedLocal, onImportDetected, suggestions, aiMsg, modelDl, localModel, onTest, onDownloadLocalModel, onDeleteLocalModel, between }: Props) {
  const chatEntries = entries.filter(e => e.kind === 'chat')
  const embedEntries = entries.filter(e => e.kind === 'embed')
  const localDownloadHint =
    (modelDl.phase === 'error' && modelDl.message) ||
    (localModel?.downloaded ? '已就绪，语义检索自动使用本地推理' : '本地中文小模型（约 24 MB），按需下载，不随安装包分发')
  /** 内置模型行尾 ⋯ 菜单（T-129②）：开合 + 「再点一次确认删除」两步确认臂 */
  const [localMenu, setLocalMenu] = useState(false)
  const [delArm, setDelArm] = useState(false)
  const closeLocalMenu = () => {
    setLocalMenu(false)
    setDelArm(false)
  }
  return (
    <>
      {/* T-118⑤：本机模型服务探测横幅——还没有同端点连接时才出现；一键导入建连接+拉模型条目 */}
      {detectedLocal && !connections.some(c => sameEndpoint(c.base_url, detectedLocal.base_url)) && (
        <div role="status" className="mb-3 flex items-center gap-3 rounded-sm border border-line bg-paper-deep px-2.5 py-2 text-small">
          <span className="min-w-0 flex-1 truncate text-muted">
            检测到本机模型服务（{DETECTED_APP_LABELS[detectedLocal.app] ?? detectedLocal.app}）：{detectedLocal.models.length} 个模型
          </span>
          <button
            type="button"
            onClick={() => onImportDetected(detectedLocal)}
            className="flex-none rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
          >
            一键导入
          </button>
        </div>
      )}
      <p className="text-label font-semibold text-faint">nova-pi 配置</p>
      <div aria-label="模型连接" className="mt-1 flex flex-col gap-1.5">
        {connections.length === 0 && (
          <div className="rounded-sm border border-line-soft bg-paper-deep px-2.5 py-2 text-small text-muted">
            {/* T-129②：0 连接不报错，给引导空态；外部智能体无需配置即可用 */}
            <p>nova-pi 不配置也能用：装了外部智能体（Claude Code 等）可直接对话。</p>
            <p className="mt-0.5">要用自己的 API 服务，添加一条连接并填好地址与 Key。</p>
            <button
              type="button"
              onClick={onAddConnection}
              className="mt-1.5 rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
            >
              添加连接
            </button>
          </div>
        )}
        {connections.map(c => {
          const open = openConn === c.id
          const credOpen = credConn === c.id
          const connEntries = chatEntries.filter(e => e.connection_id === c.id)
          const keyId = `${base}-conn-${c.id}-key`
          return (
            <div key={c.id} className={cls('rounded-sm border', open ? 'border-line' : 'border-line-soft')}>
              {/* 连接头：名字 + 地址；展开 = 其下模型条目清单 */}
              <div className="flex items-center gap-2 px-2 py-1.5 text-small">
                <button type="button" aria-expanded={open} onClick={() => setOpenConn(open ? null : c.id)} className="min-w-0 flex-1 text-left" title={open ? '收起这条连接' : '展开模型条目'}>
                  <span className="font-medium text-ink">{c.name}</span>
                  <span className="ml-2 text-caption text-faint">{c.base_url || '未填地址'}</span>
                  {!open && connEntries.length > 0 && (
                    <span className="ml-2 flex-none text-caption text-faint">
                      {connEntries.length} 条模型 · 默认 {(connEntries.find(e => e.id === activeChatId) ?? connEntries[0]).model}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  aria-expanded={credOpen}
                  onClick={() => {
                    setCredConn(credOpen ? null : c.id)
                    setOpenConn(c.id)
                  }}
                  className="text-caption text-muted hover:text-accent-ink"
                >
                  编辑凭据
                </button>
                {connections.length > 1 && (
                  <button type="button" onClick={() => onDeleteConnection(c.id)} className="text-caption text-muted hover:text-danger" title="删除连接（其下模型条目与钥匙串里的 Key 一并删除）">
                    删除
                  </button>
                )}
              </div>
              {open && (
                <div className="flex flex-col gap-1.5 border-t border-line-soft px-2 py-2">
                  {/* 凭据编辑（编辑凭据钮展开）：name / base_url / 协议 / Key；Key 只进钥匙串 */}
                  {credOpen && (
                    <div className="mb-1 flex flex-col gap-2 rounded-sm bg-paper-deep p-2">
                      <div className="flex items-center gap-2">
                        <label htmlFor={`${base}-conn-${c.id}-name`} className="w-14 flex-none text-caption text-muted">
                          名称
                        </label>
                        <input id={`${base}-conn-${c.id}-name`} spellCheck={false} value={c.name} onChange={e => onPatchConnection(c.id, { name: e.target.value })} className={inputClass} />
                      </div>
                      <div className="flex items-center gap-2">
                        <label htmlFor={`${base}-conn-${c.id}-url`} className="w-14 flex-none text-caption text-muted">
                          地址
                        </label>
                        <input
                          id={`${base}-conn-${c.id}-url`}
                          spellCheck={false}
                          value={c.base_url}
                          onChange={e => onPatchConnection(c.id, { base_url: e.target.value })}
                          placeholder="http://localhost:11434/v1"
                          className={inputClass}
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <label htmlFor={`${base}-conn-${c.id}-protocol`} className="w-14 flex-none text-caption text-muted">
                          协议
                        </label>
                        <select
                          id={`${base}-conn-${c.id}-protocol`}
                          value={c.api_protocol}
                          onChange={e => onPatchConnection(c.id, { api_protocol: e.target.value as ApiProtocol })}
                          className={selectClass}
                          title="Anthropic 无向量接口，向量模型请用内置本地"
                        >
                          <option value="openai">OpenAI 兼容（默认）</option>
                          <option value="anthropic">Anthropic</option>
                        </select>
                      </div>
                      <div className="flex items-center gap-2">
                        <label htmlFor={keyId} className="w-14 flex-none text-caption text-muted">
                          API Key
                        </label>
                        <div className="min-w-0 flex-1">
                          <input
                            id={keyId}
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={keyDrafts[c.id] ?? ''}
                            onChange={e => setKeyDraft(c.id, e.target.value)}
                            placeholder={hasKey[c.id] ? '已保存；留空保持不变' : '本机服务不用填'}
                            className={inputClass}
                          />
                          {hasKey[c.id] && (
                            <button
                              type="button"
                              onClick={() => onClearKey(c.id)}
                              className={cls('mt-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard', clearArm === c.id ? 'font-medium text-danger' : 'text-muted hover:text-ink')}
                            >
                              {clearArm === c.id ? '再点一次确认清除' : '清除已保存的 Key'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                  {/* 模型条目行：收起态只显名字，点编辑才展开表单 */}
                  {connEntries.map(e => (
                    <div key={e.id} data-entry-row className="rounded-sm border border-line-soft px-2 py-1.5">
                      {openModel === e.id ? (
                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center gap-2">
                            <input
                              aria-label="模型名"
                              list={`${base}-ai-models`}
                              spellCheck={false}
                              value={e.model}
                              onChange={ev => onPatchEntry(e.id, { model: ev.target.value })}
                              placeholder="qwen2.5:7b"
                              className={inputClass}
                            />
                            <button type="button" onClick={() => setOpenModel(null)} className="flex-none text-caption text-muted hover:text-ink">
                              收起
                            </button>
                          </div>
                          <div className="flex items-center gap-2">
                            <select aria-label="思考深度" value={e.thinking} onChange={ev => onPatchEntry(e.id, { thinking: ev.target.value as AiModelEntry['thinking'] })} className={selectClass} title="推理强度随对话请求发送；供应商不支持时按报错改回「关闭」">
                              {THINKING_OPTIONS.map(o => (
                                <option key={o.key} value={o.key}>
                                  {o.text}
                                </option>
                              ))}
                            </select>
                            <input
                              aria-label="上下文上限（字符）"
                              type="number"
                              min={0}
                              max={400000}
                              step={1000}
                              value={e.ctx_limit}
                              onChange={ev => onPatchEntry(e.id, { ctx_limit: Math.min(400000, Math.max(0, Math.round(Number(ev.target.value) || 0))) })}
                              title="会话历史窗口的字符数上限，超限自动裁掉最旧的消息；0 = 不裁剪"
                              className={cls(inputClass, 'w-28 flex-none')}
                            />
                            <span className="flex-none text-caption text-faint">字上限</span>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={ev => {
                              const row = ev.currentTarget.closest('[data-entry-row]')
                              setOpenModel(e.id)
                              requestAnimationFrame(() => row?.scrollIntoView({ block: 'nearest' }))
                            }}
                            className="min-w-0 flex-1 text-left"
                            title="编辑这个模型条目"
                          >
                            <span className={cls('truncate', e.model ? 'text-ink' : 'text-faint')}>{e.model || '未命名模型'}</span>
                            {e.model && (
                              <span className="ml-2 text-caption text-faint">
                                {THINKING_TEXT[e.thinking]} · {e.ctx_limit > 0 ? `${e.ctx_limit.toLocaleString()}字` : '不限'}
                              </span>
                            )}
                          </button>
                          {e.id === activeChatId ? (
                            <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">默认</span>
                          ) : (
                            <button type="button" onClick={() => onSetActiveChat(e.id)} className="text-caption text-muted hover:text-accent-ink" title="设为对话默认模型">
                              设默认
                            </button>
                          )}
                          <button type="button" onClick={() => setOpenModel(e.id)} className="text-caption text-muted hover:text-accent-ink">
                            编辑
                          </button>
                          <button type="button" onClick={() => onDeleteEntry(e.id)} className="text-caption text-muted hover:text-danger" title="删除模型条目">
                            删除
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                  <div className="flex items-center gap-3">
                    <button type="button" onClick={() => onAddModel(c.id)} className="rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink hover:border-accent hover:text-accent-ink">
                      ＋ 模型
                    </button>
                    <button type="button" onClick={() => onTest(c.id)} className="rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink hover:border-accent hover:text-accent-ink">
                      测试连接
                    </button>
                    {aiMsg && (
                      <p role="status" className={cls('min-w-0 flex-1 truncate text-right text-caption', aiMsg.ok ? 'text-faint' : 'text-danger')}>
                        {aiMsg.text}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
        {connections.length > 0 && (
          <button type="button" onClick={onAddConnection} className="self-start rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink hover:border-accent hover:text-accent-ink">
            ＋ 连接
          </button>
        )}
      </div>

      {/* T-129②：智能体小节挂载点（nova-pi 配置之后、向量模型之前） */}
      {between}
      <p className="pb-0 pt-4 text-label font-semibold text-faint">向量模型</p>
      {/* 内置本地卡：未安装 = 下载 + 进度；已安装（T-129②）= 「已安装」+ 标识 + 行尾 ⋯ 菜单删除（两步确认）；未选远端向量条目时它就是默认来源 */}
      <Row label="内置本地模型" labelledBy={`${base}-ai-local`} hint={modelDl.phase === 'downloading' ? `正在下载 ${modelDl.total > 0 ? `${Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}%` : ''}` : localDownloadHint}>
        <div>
          <div className="mb-1 flex items-center gap-2 text-small">
            {activeEmbedId == null ? (
              <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">默认</span>
            ) : (
              <button type="button" onClick={() => onSetActiveEmbed(null)} className="text-caption text-muted hover:text-accent-ink" title="语义检索改用内置本地推理">
                设默认
              </button>
            )}
          </div>
          {localModel?.downloaded && modelDl.phase !== 'downloading' ? (
            <div className="relative flex items-center gap-2 text-small">
              <span className="flex-none rounded-full bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">已安装</span>
              <span className="min-w-0 flex-1 truncate text-caption text-faint" title={LOCAL_MODEL_ID}>
                {LOCAL_MODEL_ID} · {Math.max(1, Math.round((localModel.bytes || 0) / 1048576))} MB
              </span>
              <button
                type="button"
                aria-label="内置模型更多操作"
                aria-expanded={localMenu}
                onClick={() => (localMenu ? closeLocalMenu() : setLocalMenu(true))}
                className="flex-none rounded-sm px-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-line-soft hover:text-ink"
              >
                ⋯
              </button>
              {localMenu && (
                <>
                  <button type="button" aria-label="关闭菜单" tabIndex={-1} onClick={closeLocalMenu} className="fixed inset-0 z-10 cursor-default" />
                  <div className="absolute right-0 top-full z-20 mt-1 w-40 rounded-sm border border-line bg-paper py-1 shadow-overlay">
                    <button
                      type="button"
                      onClick={
                        delArm
                          ? () => {
                              closeLocalMenu()
                              onDeleteLocalModel()
                            }
                          : () => setDelArm(true)
                      }
                      className={cls(
                        'w-full px-2.5 py-1 text-left text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                        delArm ? 'font-medium text-danger' : 'text-muted hover:bg-line-soft hover:text-ink',
                      )}
                    >
                      {delArm ? '再点一次确认删除' : '删除模型文件'}
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <button type="button" disabled={modelDl.phase === 'downloading'} onClick={onDownloadLocalModel} className="h-8 w-full rounded-sm border border-line bg-paper text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45">
              {modelDl.phase === 'downloading' ? '下载中…' : '下载（约 24 MB）'}
            </button>
          )}
          {modelDl.phase === 'downloading' && modelDl.total > 0 && (
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-line-soft" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}>
              <div className="h-full bg-accent-solid" style={{ width: `${Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}%` }} />
            </div>
          )}
        </div>
      </Row>
      {/* 远端向量条目：kind=embed，绑定一条连接 */}
      <div aria-label="远端向量模型" className="mt-1 flex flex-col gap-1.5">
        {embedEntries.map(e => {
          const conn = connections.find(c => c.id === e.connection_id)
          return (
            <div key={e.id} className="rounded-sm border border-line-soft px-2 py-1.5">
              {openModel === e.id ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2">
                    <input
                      aria-label="向量模型名"
                      list={`${base}-ai-models`}
                      spellCheck={false}
                      value={e.model}
                      onChange={ev => onPatchEntry(e.id, { model: ev.target.value })}
                      placeholder="bge-m3"
                      className={inputClass}
                    />
                    <button type="button" onClick={() => setOpenModel(null)} className="flex-none text-caption text-muted hover:text-ink">
                      收起
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <label htmlFor={`${base}-embed-${e.id}-conn`} className="flex-none text-caption text-muted">
                      连接
                    </label>
                    <select id={`${base}-embed-${e.id}-conn`} aria-label="所属连接" value={e.connection_id} onChange={ev => onPatchEntry(e.id, { connection_id: ev.target.value })} className={selectClass}>
                      {connections.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setOpenModel(e.id)} className="min-w-0 flex-1 text-left" title="编辑这个向量模型条目">
                    <span className={cls('truncate', e.model ? 'text-ink' : 'text-faint')}>{e.model || '未命名向量模型'}</span>
                    <span className="ml-2 text-caption text-faint">@ {conn?.name ?? '未绑定连接'}</span>
                  </button>
                  {e.id === activeEmbedId ? (
                    <>
                      <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">默认</span>
                      <button type="button" onClick={() => onSetActiveEmbed(null)} className="text-caption text-muted hover:text-accent-ink" title="改用内置本地模型">
                        取消默认
                      </button>
                    </>
                  ) : (
                    <button type="button" onClick={() => onSetActiveEmbed(e.id)} className="text-caption text-muted hover:text-accent-ink" title="语义检索改用这个远端向量模型">
                      设默认
                    </button>
                  )}
                  <button type="button" onClick={() => setOpenModel(e.id)} className="text-caption text-muted hover:text-accent-ink">
                    编辑
                  </button>
                  <button type="button" onClick={() => onDeleteEntry(e.id)} className="text-caption text-muted hover:text-danger" title="删除向量模型条目">
                    删除
                  </button>
                </div>
              )}
            </div>
          )
        })}
        {embedEntries.length === 0 && <p className="text-caption text-faint">未配远端向量模型：语义检索用内置本地模型。</p>}
        {connections.length > 0 && (
          <button type="button" onClick={onAddEmbed} className="self-start rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink hover:border-accent hover:text-accent-ink">
            ＋ 向量模型
          </button>
        )}
      </div>
      <Later>测试连接按连接的草稿直测（草稿 Key 只用于这一次请求，不落盘）。向量条目可与对话不同连接；Anthropic 连接没有向量接口。</Later>
      <datalist id={`${base}-ai-models`}>
        {suggestions.map(m => (
          <option key={m} value={m} />
        ))}
      </datalist>
    </>
  )
}

/** 研究搜索的表单草稿；Key 留空 = 保持钥匙串现值（三态语义与对话 Key 一致） */
export interface ResearchDraft {
  /** 启用引擎链（顺序 = 优先级） */
  engines: string[]
  searxng_url: string
  tavily_key: string
  brave_key: string
  max_sub_questions: number
  max_sources: number
}

export const RESEARCH_EMPTY: ResearchDraft = { engines: ['duckduckgo'], searxng_url: '', tavily_key: '', brave_key: '', max_sub_questions: 5, max_sources: 10 }

/** 引擎清单（固定展示序；链内顺序由排序按钮调整，与 Rust ENGINES 同一张表） */
const ENGINE_OPTIONS: { key: string; label: string; hint: string }[] = [
  { key: 'duckduckgo', label: 'DuckDuckGo', hint: '免 Key，best-effort（上游改版可能失效）' },
  { key: 'searxng', label: 'SearXNG', hint: '自配实例地址，无需 Key' },
  { key: 'tavily', label: 'Tavily', hint: 'BYOK，返回已清洗正文' },
  { key: 'brave', label: 'Brave', hint: 'BYOK' },
]

interface ResearchProps {
  base: string
  draft: ResearchDraft
  setDraft(updater: (d: ResearchDraft) => ResearchDraft): void
  status: ResearchStatus | null
  msg: { ok: boolean; text: string } | null
  setMsg(msg: { ok: boolean; text: string } | null): void
}

/** 研究搜索子节：Key 只进系统钥匙串；留空的源在研究时按报错文案引导，两源全空 = 入口置灰 */
export function ResearchSearchSection({ base, draft, setDraft, status, msg, setMsg }: ResearchProps) {
  const [testing, setTesting] = useState(false)
  const [confirmClear, setConfirmClear] = useState<'tavily' | 'brave' | null>(null)

  const clearKey = (which: 'tavily' | 'brave') => {
    if (confirmClear !== which) {
      setConfirmClear(which)
      return
    }
    setConfirmClear(null)
    const patch: ResearchConfigPatch = which === 'tavily' ? { clear_tavily_key: true } : { clear_brave_key: true }
    void backend
      .researchSetConfig(patch)
      .then(() => setMsg({ ok: true, text: `已清除保存的 ${which === 'tavily' ? 'Tavily' : 'Brave'} Key` }))
      .catch(e => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }))
  }

  const testConnection = () => {
    setTesting(true)
    setMsg({ ok: true, text: '测试中…' })
    // 先落当前草稿再按新配置测：与「测试连接」的对话侧同一口径；测链头引擎
    const head = draft.engines[0] ?? 'duckduckgo'
    void backend
      .researchSetConfig(toPatch(draft))
      .then(() => backend.researchTestConnection(head))
      .then(count => setMsg({ ok: true, text: `连接成功（${ENGINE_OPTIONS.find(o => o.key === head)?.label ?? head}），返回 ${count} 条结果` }))
      .catch(e => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }))
      .finally(() => setTesting(false))
  }

  /** 勾选 = 追加到链尾；取消勾选 = 移出链 */
  const toggleEngine = (key: string) =>
    setDraft(d => ({ ...d, engines: d.engines.includes(key) ? d.engines.filter(e => e !== key) : [...d.engines, key] }))
  /** 上移 / 下移（顺序 = 优先级） */
  const moveEngine = (key: string, delta: -1 | 1) =>
    setDraft(d => {
      const i = d.engines.indexOf(key)
      const j = i + delta
      if (i < 0 || j < 0 || j >= d.engines.length) return d
      const engines = [...d.engines]
      ;[engines[i], engines[j]] = [engines[j], engines[i]]
      return { ...d, engines }
    })

  const keyRow = (which: 'tavily' | 'brave', label: string, hint: string) => {
    const saved = which === 'tavily' ? status?.tavily_key_set : status?.brave_key_set
    const head = which === 'tavily' ? status?.tavily_key_head : status?.brave_key_head
    return (
    <Row label={label} labelledBy={`${base}-research-${which}`} hint={hint}>
      <div>
        <input
          id={`${base}-research-${which}-input`}
          aria-labelledby={`${base}-research-${which}`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={which === 'tavily' ? draft.tavily_key : draft.brave_key}
          onChange={e => setDraft(d => (which === 'tavily' ? { ...d, tavily_key: e.target.value } : { ...d, brave_key: e.target.value }))}
          placeholder={saved ? (head ? `已保存（${head}…）；留空保持不变` : '已保存；留空保持不变') : '免费层即可，tavily.com / brave.com 申请'}
          className={inputClass}
        />
        {(which === 'tavily' ? status?.tavily_key_set : status?.brave_key_set) && (
          <button
            type="button"
            onClick={() => clearKey(which)}
            className={cls(
              'mt-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
              confirmClear === which ? 'font-medium text-danger' : 'text-muted hover:text-ink',
            )}
          >
            {confirmClear === which ? '再点一次确认清除' : '清除已保存的 Key'}
          </button>
        )}
      </div>
    </Row>
    )
  }

  return (

    <>
      <Row label="搜索引擎链" labelledBy={`${base}-research-engines`} hint="勾选启用，按链序自动降级（失败/未配置即落到下一级）；全部失败才报错">
        <div aria-labelledby={`${base}-research-engines`}>
          {draft.engines.length > 0 && (
            <ol className="mb-1.5 space-y-0.5">
              {draft.engines.map((key, i) => (
                <li key={key} className="flex items-center gap-1.5 rounded-sm bg-hover px-1.5 py-0.5 text-caption text-ink">
                  <span className="flex-none tabular-nums text-faint">{i + 1}.</span>
                  <span className="min-w-0 flex-1 truncate">{ENGINE_OPTIONS.find(o => o.key === key)?.label ?? key}</span>
                  <button type="button" aria-label={`上移 ${key}`} disabled={i === 0} onClick={() => moveEngine(key, -1)} className="flex-none px-1 text-muted hover:text-ink disabled:opacity-30">
                    ↑
                  </button>
                  <button type="button" aria-label={`下移 ${key}`} disabled={i === draft.engines.length - 1} onClick={() => moveEngine(key, 1)} className="flex-none px-1 text-muted hover:text-ink disabled:opacity-30">
                    ↓
                  </button>
                </li>
              ))}
            </ol>
          )}
          <div className="space-y-1">
            {ENGINE_OPTIONS.map(o => (
              <label key={o.key} className="flex items-center gap-2 text-caption text-muted" title={o.hint}>
                <input
                  type="checkbox"
                  checked={draft.engines.includes(o.key)}
                  onChange={() => toggleEngine(o.key)}
                  className="accent-(--nova-color-accent-default)"
                />
                <span className="text-ink">{o.label}</span>
                <span className="min-w-0 flex-1 truncate text-faint">{o.hint}</span>
              </label>
            ))}
          </div>
        </div>
      </Row>
      {draft.engines.includes('searxng') && (
        <Row label="SearXNG 实例地址" labelledBy={`${base}-research-searxng`} hint="自托管 / 公共实例的根地址（http(s)）；留空时该引擎在链内被跳过">
          <input
            id={`${base}-research-searxng`}
            spellCheck={false}
            value={draft.searxng_url}
            onChange={e => setDraft(d => ({ ...d, searxng_url: e.target.value }))}
            placeholder="https://searx.example.com"
            className={inputClass}
          />
        </Row>
      )}
      {keyRow('tavily', 'Tavily API Key', '只存系统钥匙串；留空的源在链内跳过')}
      {keyRow('brave', 'Brave API Key', '只存系统钥匙串；留空的源在链内跳过')}
      <Row label="子问题上限" labelledBy={`${base}-research-subs`} hint="拆解生成的子问题数（3–8，默认 5）">
        <input
          id={`${base}-research-subs`}
          type="number"
          min={3}
          max={8}
          value={draft.max_sub_questions}
          onChange={e => setDraft(d => ({ ...d, max_sub_questions: Number(e.target.value) || 5 }))}
          className={inputClass}
        />
      </Row>
      <Row label="来源上限" labelledBy={`${base}-research-sources`} hint="单次研究最多采纳的来源数（5–20，默认 10）">
        <input
          id={`${base}-research-sources`}
          type="number"
          min={5}
          max={20}
          value={draft.max_sources}
          onChange={e => setDraft(d => ({ ...d, max_sources: Number(e.target.value) || 10 }))}
          className={inputClass}
        />
      </Row>
      <div className="flex items-center justify-end gap-3 py-3">
        {msg && (
          <p role="status" className={`min-w-0 flex-1 truncate text-right text-caption ${msg.ok ? 'text-faint' : 'text-danger'}`}>
            {msg.text}
          </p>
        )}
        <button
          type="button"
          disabled={testing}
          onClick={testConnection}
          className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink hover:border-accent hover:text-accent-ink disabled:opacity-45"
        >
          测试连接
        </button>
      </div>
      <Later>研究入口在 AI 坞输入区的「研究」开关；单次抓取并发固定 ≤3，默认只读，落盘前必经 Diff 确认。</Later>
    </>
  )
}

/** 草稿 → 保存补丁：Key 只在非空时写入（三态），上限夹回合法区间 */
export function toPatch(draft: ResearchDraft): ResearchConfigPatch {
  const patch: ResearchConfigPatch = {
    engines: draft.engines.length ? draft.engines : undefined,
    searxng_url: draft.searxng_url.trim(),
    max_sub_questions: Math.min(8, Math.max(3, Math.round(draft.max_sub_questions))),
    max_sources: Math.min(20, Math.max(5, Math.round(draft.max_sources))),
  }
  if (draft.tavily_key.trim()) patch.tavily_key = draft.tavily_key.trim()
  if (draft.brave_key.trim()) patch.brave_key = draft.brave_key.trim()
  return patch
}
