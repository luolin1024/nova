import { useState } from 'react'
import { backend, type ApiProtocol, type AiProfile, type AiStatus, type ResearchConfigPatch, type ResearchStatus } from '../../lib/backend'
import { cls } from '../../lib/store'
import { Later, Row, inputClass } from './shared'

/** 思考深度（档案字段；对话请求按档透传 reasoning） */
const THINKING_OPTIONS: { key: AiProfile['thinking']; text: string }[] = [
  { key: 'off', text: '关闭' },
  { key: 'low', text: '低' },
  { key: 'mid', text: '中' },
  { key: 'high', text: '高' },
]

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
  /** 档案草稿（主对话框持有；保存随设置整对象落盘） */
  profiles: AiProfile[]
  activeProfileId: string
  /** 正在编辑的档案 id（列表单选） */
  editId: string
  /** 编辑中档案的 Key 草稿（留空 = 保持钥匙串现值；永进设置文件） */
  keyDraft: string
  setKeyDraft(v: string): void
  onPatch(id: string, patch: Partial<AiProfile>): void
  onSelect(id: string): void
  onNew(): void
  onDelete(id: string): void
  onSetDefault(id: string): void
  offline: boolean
  onOffline(v: boolean): void
  aiStatus: AiStatus | null
  models: string[]
  aiMsg: { ok: boolean; text: string } | null
  modelDl: ModelDl
  localModel: { downloaded: boolean; bytes: number } | null
  confirmingKeyClear: boolean
  onTest(): void
  onClearKey(): void
  onDownloadLocalModel(): void
}

/** Agents 分组 · AI 模型对接（多模型档案制 2026-12-09）：档案列表（新建/编辑/删/设默认）
 *  + 编辑表单（含思考深度 / 上下文上限）。active = 实际对话使用的档案；Key 按档案 alias 分存钥匙串 */
export function AiSection({ base, profiles, activeProfileId, editId, keyDraft, setKeyDraft, onPatch, onSelect, onNew, onDelete, onSetDefault, offline, onOffline, aiStatus, models, aiMsg, modelDl, localModel, confirmingKeyClear, onTest, onClearKey, onDownloadLocalModel }: Props) {
  const edit = profiles.find(p => p.id === editId)
  const editHasKey = aiStatus?.profiles.find(p => p.id === editId)?.has_key ?? false
  const hasKey = !!(keyDraft.trim() || editHasKey)
  return (
    <>
      {/* 档案列表：单选行 = 正在编辑的档案；active 徽标 = 实际对话使用的档案 */}
      <div role="radiogroup" aria-label="模型档案" className="mb-1 flex flex-col gap-1">
        {profiles.map(p => (
          <div key={p.id} className={cls('flex items-center gap-2 rounded-sm border px-2 py-1.5 text-small', p.id === editId ? 'border-accent bg-accent-soft/40' : 'border-line-soft')}>
            <button type="button" role="radio" aria-checked={p.id === editId} onClick={() => onSelect(p.id)} className="min-w-0 flex-1 text-left" title="编辑这个档案">
              <span className="font-medium text-ink">{p.name}</span>
              <span className="ml-2 text-caption text-faint">{p.chat_model || '未填对话模型'}</span>
              {p.id === activeProfileId && <span className="ml-2 rounded-full bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">默认</span>}
              <span className="ml-2 text-caption text-faint">{p.base_url || '未填地址'}</span>
            </button>
            {p.id !== activeProfileId && (
              <button type="button" onClick={() => onSetDefault(p.id)} className="text-caption text-muted hover:text-accent-ink" title="设为对话默认档案">
                设默认
              </button>
            )}
            {profiles.length > 1 && (
              <button type="button" onClick={() => onDelete(p.id)} className={cls('text-caption', p.id === activeProfileId ? 'text-faint' : 'text-muted hover:text-danger')} disabled={p.id === activeProfileId} title={p.id === activeProfileId ? '先设别的档案为默认，再删除' : '删除档案（钥匙串里的 Key 一并清除）'}>
                删除
              </button>
            )}
          </div>
        ))}
        <button type="button" onClick={onNew} className="self-start rounded-sm border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink hover:border-accent hover:text-accent-ink">
          ＋ 新建档案
        </button>
      </div>

      {edit && (
        <>
          <Row label="档案名称" labelledBy={`${base}-ai-name`} hint="列表与对话内切换器里显示的名字">
            <input id={`${base}-ai-name`} spellCheck={false} value={edit.name} onChange={e => onPatch(edit.id, { name: e.target.value })} className={inputClass} />
          </Row>
          <Row label="服务地址" labelledBy={`${base}-ai-url`} hint="OpenAI 兼容基址，按服务商文档原样填（Ollama 填 http://localhost:11434/v1；智谱填 https://open.bigmodel.cn）">
            <input id={`${base}-ai-url`} spellCheck={false} value={edit.base_url} onChange={e => onPatch(edit.id, { base_url: e.target.value })} placeholder="http://localhost:11434/v1" className={inputClass} />
          </Row>
          <Row label="API Key" labelledBy={`${base}-ai-key`} hint="按档案分存系统钥匙串，不进配置文件与日志；本机服务不用填">
            <div>
              <input
                id={`${base}-ai-key`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={keyDraft}
                onChange={e => setKeyDraft(e.target.value)}
                placeholder={hasKey ? '已保存；留空保持不变' : '本机服务不用填'}
                className={inputClass}
              />
              {editHasKey && (
                <button
                  type="button"
                  onClick={onClearKey}
                  className={cls('mt-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard', confirmingKeyClear ? 'font-medium text-danger' : 'text-muted hover:text-ink')}
                >
                  {confirmingKeyClear ? '再点一次确认清除' : '清除已保存的 Key'}
                </button>
              )}
            </div>
          </Row>
          <Row label="接口协议" labelledBy={`${base}-ai-protocol`} hint="OpenAI 兼容（默认）或 Anthropic（POST {基址}/v1/messages，Claude 同款网关；智谱填 https://open.bigmodel.cn/api/anthropic）。Anthropic 无向量接口，向量模型请留空用内置本地模型">
            <select id={`${base}-ai-protocol`} value={edit.api_protocol} onChange={e => onPatch(edit.id, { api_protocol: e.target.value as ApiProtocol })} className={selectClass}>
              <option value="openai">OpenAI 兼容（默认）</option>
              <option value="anthropic">Anthropic</option>
            </select>
          </Row>
          <Row label="对话模型" labelledBy={`${base}-ai-chat`} hint="回答与划线改写用的模型">
            <input id={`${base}-ai-chat`} list={`${base}-ai-models`} spellCheck={false} value={edit.chat_model} onChange={e => onPatch(edit.id, { chat_model: e.target.value })} placeholder="qwen2.5:7b" className={inputClass} />
          </Row>
          <Row label="向量模型" labelledBy={`${base}-ai-embed`} hint="语义检索与引用定位用的模型；留空时用下面的内置本地模型">
            <input id={`${base}-ai-embed`} list={`${base}-ai-models`} spellCheck={false} value={edit.embed_model} onChange={e => onPatch(edit.id, { embed_model: e.target.value })} placeholder="bge-m3" className={inputClass} />
          </Row>
          <Row label="思考深度" labelledBy={`${base}-ai-thinking`} hint="推理强度按档随对话请求发送（关闭 = 普通对话）；供应商不支持时按报错改回「关闭」">
            <select id={`${base}-ai-thinking`} value={edit.thinking} onChange={e => onPatch(edit.id, { thinking: e.target.value as AiProfile['thinking'] })} className={selectClass}>
              {THINKING_OPTIONS.map(o => (
                <option key={o.key} value={o.key}>
                  {o.text}
                </option>
              ))}
            </select>
          </Row>
          <Row label="上下文上限（字符）" labelledBy={`${base}-ai-ctx`} hint="会话历史窗口的字符数上限，超限自动裁掉最旧的消息（留新）；0 = 不裁剪">
            <input
              id={`${base}-ai-ctx`}
              type="number"
              min={0}
              max={400000}
              step={1000}
              value={edit.ctx_limit}
              onChange={e => onPatch(edit.id, { ctx_limit: Math.min(400000, Math.max(0, Math.round(Number(e.target.value) || 0))) })}
              className={inputClass}
            />
          </Row>
          <datalist id={`${base}-ai-models`}>
            {models.map(m => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </>
      )}
      <Row label="内置向量模型" labelledBy={`${base}-ai-local`} hint={modelDl.phase === 'downloading' ? `正在下载 ${modelDl.total > 0 ? `${Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}%` : ''}` : (modelDl.phase === 'error' && modelDl.message) || (localModel?.downloaded ? '已就绪，语义检索自动使用本地推理' : '本地中文小模型（约 24 MB），按需下载，不随安装包分发')}>
        <div>
          <button type="button" disabled={modelDl.phase === 'downloading'} onClick={onDownloadLocalModel} className="h-8 w-full rounded-sm border border-line bg-paper text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45">
            {localModel?.downloaded ? (modelDl.phase === 'downloading' ? '下载中…' : '已下载（可重新下载）') : '下载（约 24 MB）'}
          </button>
          {modelDl.phase === 'downloading' && modelDl.total > 0 && (
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-line-soft" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}>
              <div className="h-full bg-accent-solid" style={{ width: `${Math.min(100, Math.round((modelDl.received / modelDl.total) * 100))}%` }} />
            </div>
          )}
        </div>
      </Row>
      <Row label="只用本机模型" labelledBy={`${base}-ai-offline`} hint="开启后拦截对非本机地址的模型请求（127.0.0.1 除外）；对所有档案生效">
        <input id={`${base}-ai-offline`} type="checkbox" checked={offline} onChange={e => onOffline(e.target.checked)} className="accent-(--nova-color-accent-default)" />
      </Row>
      <div className="flex items-center justify-end gap-3 py-3">
        {aiMsg && (
          <p role="status" className={`min-w-0 flex-1 truncate text-right text-caption ${aiMsg.ok ? 'text-faint' : 'text-danger'}`}>
            {aiMsg.text}
          </p>
        )}
        <button type="button" onClick={onTest} className="rounded-sm border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink hover:border-accent hover:text-accent-ink">
          测试连接
        </button>
      </div>
      <Later>测试连接按「正在编辑的档案」直测（草稿 Key 只用于这一次请求，不落盘）。智能体（多步任务、批量整理）按路线在后续里程碑提供。</Later>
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

  const keyRow = (which: 'tavily' | 'brave', label: string, hint: string) => (
    <Row label={label} labelledBy={`${base}-research-${which}`} hint={hint}>
      <div>
        <input
          id={`${base}-research-${which}`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={which === 'tavily' ? draft.tavily_key : draft.brave_key}
          onChange={e => setDraft(d => (which === 'tavily' ? { ...d, tavily_key: e.target.value } : { ...d, brave_key: e.target.value }))}
          placeholder={(which === 'tavily' ? status?.tavily_key_set : status?.brave_key_set) ? '已保存；留空保持不变' : '免费层即可，tavily.com / brave.com 申请'}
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
