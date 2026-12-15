import { useEffect, useId, useState } from 'react'
import { backend, onMcpState, type McpServerConfig, type McpServerView } from '../../lib/backend'
import type { McpCandidate } from '../../lib/generated/McpCandidate'
import type { McpScan } from '../../lib/generated/McpScan'
import { argsToText, commandError, emptyServer, envToText, grantLabel, parseArgLines, parseEnvLines, stateBadgeClass, stateLabel, urlError, type McpGrant } from '../../lib/mcp'
import { cls } from '../../lib/store'
import { inputClass } from './shared'

const smallButton =
  'rounded-sm border border-line bg-paper px-2 py-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'

interface Draft {
  name: string
  transport: string
  command: string
  argsText: string
  url: string
  envText: string
  enabled: boolean
}

const toDraft = (s: McpServerConfig): Draft => ({
  name: s.name,
  transport: s.transport,
  command: s.command,
  argsText: argsToText(s.args),
  url: s.url,
  envText: envToText(s.env),
  enabled: s.enabled,
})

const toConfig = (d: Draft): McpServerConfig => ({
  name: d.name.trim(),
  transport: d.transport,
  command: d.command.trim(),
  args: parseArgLines(d.argsText),
  url: d.url.trim(),
  env: parseEnvLines(d.envText),
  enabled: d.enabled,
  allowed_tools: {},
})

/** 商店扫描源徽标（T-129：~/.claude.json 的 mcpServers、~/.codex/config.toml 的 mcp_servers） */
const SOURCE_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' }

/** 外部配置导入卡（T-129）：候选行 = 名称 + 来源 + 连接方式；导入/更新一键，凭据不回显（Rust 端直读落盘） */
function ImportCard({ servers, onImported }: { servers: McpServerView[]; onImported(views: McpServerView[]): void }) {
  const [scan, setScan] = useState<McpScan | null>(null)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    backend
      .mcpScanExternal()
      .then(setScan)
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  const imported = (name: string) => servers.some(s => s.name === name)
  const pending = (scan?.candidates ?? []).filter(c => !imported(c.name))

  const doImport = async (list: McpCandidate[]) => {
    if (list.length === 0) return
    setImporting(true)
    setError(null)
    try {
      let views: McpServerView[] = servers
      for (const c of list) {
        views = await backend.mcpImportExternal(c.source, c.name)
      }
      onImported(views)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="mb-3 rounded-md border border-line bg-paper-deep p-3" role="group" aria-label="导入外部 MCP 配置">
      <div className="flex items-center gap-1.5 pb-1">
        <span className="text-caption font-medium text-muted">外部配置（Claude Code / Codex 里已配好的 MCP 服务器）</span>
        <button
          type="button"
          onClick={() => void doImport(pending)}
          disabled={importing || pending.length === 0}
          title={pending.length === 0 ? '没有可导入的新服务器' : `导入 ${pending.length} 个未导入的服务器`}
          className="ml-auto rounded-sm bg-accent-solid px-2 py-1 text-caption font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45"
        >
          {importing ? '导入中…' : `全部导入${pending.length > 0 ? `（${pending.length}）` : ''}`}
        </button>
      </div>
      {error && (
        <p role="alert" className="pb-1 text-caption text-danger">{error}</p>
      )}
      {scan === null ? (
        <p className="py-1 text-caption text-faint">正在扫描外部配置…</p>
      ) : scan.candidates.length === 0 ? (
        <p className="py-1 text-caption text-faint">没有发现外部 MCP 配置（~/.claude.json 与 ~/.codex/config.toml 均无 mcpServers 段或不存在）。</p>
      ) : (
        <ul aria-label="外部 MCP 配置候选" className="space-y-1">
          {scan.candidates.map(c => {
            const done = imported(c.name)
            return (
              <li key={`${c.source}/${c.name}`} className="flex items-center gap-2">
                <span className="min-w-0 truncate text-small text-ink">{c.name}</span>
                <span className="flex-none rounded-full border border-line bg-paper px-1.5 py-0.5 text-caption text-faint">{SOURCE_LABEL[c.source] ?? c.source}</span>
                <span className="min-w-0 flex-1 truncate text-caption text-faint" title={c.transport === 'http' ? c.url : [c.command, ...c.args].join(' ')}>
                  {c.transport === 'http' ? c.url : [c.command, ...c.args].join(' ')}
                </span>
                {done ? (
                  <span className="flex-none rounded-full border border-accent bg-accent-soft px-1.5 py-0.5 text-caption font-medium text-accent-ink">已导入</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void doImport([c])}
                    disabled={importing}
                    className="flex-none rounded-sm border border-line bg-paper px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
                  >
                    导入
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {scan !== null && scan.errors.length > 0 && (
        <p className="pt-1 text-caption text-warning">{scan.errors.length} 条已跳过：{scan.errors.join('；')}</p>
      )}
      {scan !== null && scan.candidates.length > 0 && (
        <p className="pt-1 text-caption text-faint">导入后默认停用（启用才会连接）；重复导入 = 更新连接参数，已授权的工具与启停状态保留。</p>
      )}
    </div>
  )
}

function draftError(d: Draft): string | null {
  if (!d.name.trim()) return '名称不能为空'
  if (d.transport === 'http') return urlError(d.url)
  return commandError(d.command)
}

/** Server 表单：新建 / 编辑（名称新建后不可改，name 是唯一键） */
function ServerForm({ base, initial, onSaved, onClose }: { base: string; initial: McpServerConfig | null; onSaved(views: McpServerView[]): void; onClose(): void }) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(initial ?? emptyServer()))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const isNew = initial === null
  const err = draftError(draft)

  const save = async () => {
    if (err) return
    setBusy(true)
    setError(null)
    try {
      const config = toConfig(draft)
      if (!isNew && initial) config.allowed_tools = initial.allowed_tools
      onSaved(await backend.mcpSaveServer(config))
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div role="group" aria-label={isNew ? '新增 MCP 服务器' : '编辑 MCP 服务器'} className="mb-3 rounded-md border border-line bg-paper-deep p-3">
      <div className="flex items-center gap-3 py-1.5">
        <label htmlFor={`${base}-name`} className="w-20 flex-none text-caption text-muted">
          名称
        </label>
        <input
          id={`${base}-name`}
          value={draft.name}
          disabled={!isNew}
          onChange={e => setDraft(d => ({ ...d, name: e.target.value }))}
          placeholder="my-tools"
          spellCheck={false}
          className={cls(inputClass, !isNew && 'opacity-60')}
        />
      </div>
      <div className="flex items-center gap-3 py-1.5">
        <span className="w-20 flex-none text-caption text-muted">传输</span>
        <div role="radiogroup" aria-label="传输类型" className="flex rounded-sm border border-line bg-paper p-0.5">
          {(['stdio', 'http'] as const).map(t => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={draft.transport === t}
              onClick={() => setDraft(d => ({ ...d, transport: t }))}
              className={cls(
                'rounded-xs px-3 py-1 text-label transition-colors duration-(--nova-duration-fast) ease-standard',
                draft.transport === t ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted hover:text-ink',
              )}
            >
              {t === 'stdio' ? '本地命令' : 'HTTP'}
            </button>
          ))}
        </div>
      </div>
      {draft.transport === 'stdio' ? (
        <>
          <div className="flex items-center gap-3 py-1.5">
            <label htmlFor={`${base}-cmd`} className="w-20 flex-none text-caption text-muted">
              命令
            </label>
            <input
              id={`${base}-cmd`}
              value={draft.command}
              onChange={e => setDraft(d => ({ ...d, command: e.target.value }))}
              placeholder="node"
              spellCheck={false}
              className={inputClass}
            />
          </div>
          <div className="flex items-center gap-3 py-1.5">
            <label htmlFor={`${base}-args`} className="w-20 flex-none text-caption text-muted">
              参数
            </label>
            <input
              id={`${base}-args`}
              value={draft.argsText}
              onChange={e => setDraft(d => ({ ...d, argsText: e.target.value }))}
              placeholder='server.mjs --port 8080（引号可包带空格的段）'
              spellCheck={false}
              className={inputClass}
            />
          </div>
          <div className="flex items-start gap-3 py-1.5">
            <label htmlFor={`${base}-env`} className="w-20 flex-none pt-1.5 text-caption text-muted">
              环境变量
            </label>
            <textarea
              id={`${base}-env`}
              rows={2}
              value={draft.envText}
              onChange={e => setDraft(d => ({ ...d, envText: e.target.value }))}
              placeholder={'每行一条：KEY=VALUE\n白名单传给子进程；本期明文存本地设置文件'}
              spellCheck={false}
              className="w-full resize-y rounded-sm border border-line bg-panel px-2 py-1.5 text-body text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint focus:border-accent"
            />
          </div>
        </>
      ) : (
        <div className="flex items-center gap-3 py-1.5">
          <label htmlFor={`${base}-url`} className="w-20 flex-none text-caption text-muted">
            地址
          </label>
          <div className="min-w-0 flex-1">
            <input
              id={`${base}-url`}
              value={draft.url}
              onChange={e => setDraft(d => ({ ...d, url: e.target.value }))}
              placeholder="https://mcp.example.com 或 http://127.0.0.1:8080"
              spellCheck={false}
              className={inputClass}
            />
            <p className="mt-0.5 text-caption text-faint">只允许 https 与本机回环 http；不支持 HTTP+SSE。</p>
          </div>
        </div>
      )}
      <label className="flex items-center gap-1.5 py-1.5 text-caption text-muted">
        <input type="checkbox" checked={draft.enabled} onChange={e => setDraft(d => ({ ...d, enabled: e.target.checked }))} className="accent-(--nova-color-accent-default)" />
        保存后立即连接
      </label>
      {error && (
        <p role="alert" className="pb-1 text-caption text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onClose} className="rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-muted hover:text-ink">
          取消
        </button>
        <button
          type="button"
          disabled={!!err || busy}
          onClick={() => void save()}
          className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse hover:bg-accent-hover disabled:opacity-45"
        >
          保存
        </button>
      </div>
    </div>
  )
}

/** 单个工具的授权三态（P5 默认拒绝；写 = 单独授权 + 每次调用本地确认） */
function GrantPicker({ tool, grant, onChange }: { tool: string; grant: McpGrant; onChange(grant: string): void }) {
  const options: { key: McpGrant; text: string }[] = [
    { key: 'deny', text: '拒绝' },
    { key: 'read', text: '读' },
    { key: 'write', text: '写' },
  ]
  return (
    <div role="radiogroup" aria-label={`工具 ${tool} 的授权`} className="flex flex-none rounded-sm border border-line bg-paper p-0.5">
      {options.map(o => (
        <button
          key={o.key}
          type="button"
          role="radio"
          aria-checked={grant === o.key}
          title={o.key === 'write' ? '写授权：每次调用还要本地确认' : grantLabel(o.key)}
          onClick={() => onChange(o.key)}
          className={cls(
            'rounded-xs px-2 py-0.5 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
            grant === o.key ? (o.key === 'write' ? 'bg-accent-soft font-medium text-warning' : o.key === 'read' ? 'bg-accent-soft font-medium text-accent-ink' : 'bg-line-soft font-medium text-muted') : 'text-muted hover:text-ink',
          )}
        >
          {o.text}
        </button>
      ))}
    </div>
  )
}

/** 设置 → 扩展：MCP 服务器（N3a）：列表 CRUD、启停、状态徽章、每工具授权 */
export function McpSection() {
  const base = useId()
  const [servers, setServers] = useState<McpServerView[] | null>(null)
  const [editing, setEditing] = useState<McpServerConfig | null | undefined>(undefined) // undefined=收起，null=新建
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = () => {
    backend
      .mcpList()
      .then(setServers)
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  useEffect(refresh, [])

  // 状态机变化（后台连接、降级、失败）→ 刷新徽章
  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onMcpState(() => {
      backend
        .mcpList()
        .then(setServers)
        .catch(() => {})
    }).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [])

  const toggle = async (v: McpServerView) => {
    setError(null)
    try {
      setServers(await backend.mcpSetEnabled(v.name, !v.enabled))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const reconnect = async (name: string) => {
    setError(null)
    try {
      setServers(await backend.mcpConnect(name))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const remove = async (name: string) => {
    if (confirmRemove !== name) {
      setConfirmRemove(name)
      return
    }
    setConfirmRemove(null)
    setError(null)
    try {
      setServers(await backend.mcpRemoveServer(name))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const setGrant = async (server: string, tool: string, grant: string) => {
    setError(null)
    try {
      await backend.mcpSetToolGrant(server, tool, grant)
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const [importOpen, setImportOpen] = useState(false)

  return (
    <div>
      <div className="flex items-center justify-between pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">MCP 服务器（连接外部工具给 AI 用）</h3>
        <div className="flex flex-none items-center gap-1.5">
          <button
            type="button"
            onClick={() => setImportOpen(v => !v)}
            aria-expanded={importOpen}
            className={cls(smallButton, importOpen && 'border-accent font-medium text-accent-ink')}
          >
            导入外部配置
          </button>
          <button type="button" onClick={() => setEditing(null)} className={smallButton}>
            添加服务器
          </button>
        </div>
      </div>

      {importOpen && servers !== null && <ImportCard servers={servers} onImported={setServers} />}

      {editing !== undefined && (
        <ServerForm base={base} initial={editing} onSaved={setServers} onClose={() => setEditing(undefined)} />
      )}

      {error && (
        <p role="alert" className="pb-2 text-caption text-danger">
          {error}
        </p>
      )}

      {servers !== null && servers.length === 0 && editing === undefined && (
        <p className="py-2 text-small leading-relaxed text-faint">
          还没有 MCP 服务器。添加一个（本地命令或 HTTP 地址），连接后它的工具会出现在 AI 助手里；每个工具默认未授权，写类工具每次调用都会先向你确认。
        </p>
      )}

      <div>
        {servers?.map(v => (
          <div key={v.name} className="border-b border-line-soft py-3 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 truncate text-body-lg text-ink">{v.name}</span>
              <span className="flex-none rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">{v.transport}</span>
              <span className={cls('flex-none text-caption font-medium', stateBadgeClass(v.state))} title={v.detail || undefined}>
                ● {stateLabel(v.state)}
                {v.detail && `：${v.detail}`.slice(0, 80)}
              </span>
              {v.version && (
                <span className="flex-none text-caption text-faint" title="协商的协议版本（回退可见）">
                  {v.version}
                </span>
              )}
              <span className="ml-auto flex flex-none items-center gap-1.5">
                {(v.state === 'failed' || v.state === 'degraded' || v.state === 'stopped') && v.enabled && (
                  <button type="button" onClick={() => void reconnect(v.name)} className={smallButton}>
                    重连
                  </button>
                )}
                {v.enabled && v.state !== 'stopped' && (
                  <button type="button" onClick={() => setEditing(v)} className={smallButton}>
                    编辑
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void remove(v.name)}
                  className={cls(
                    'rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                    confirmRemove === v.name ? 'border-danger font-medium text-danger' : 'border-line bg-paper text-muted hover:border-accent hover:text-accent-ink',
                  )}
                >
                  {confirmRemove === v.name ? '再点一次确认删除' : '删除'}
                </button>
                <label className="text-caption text-muted">
                  <input type="checkbox" checked={v.enabled} onChange={() => void toggle(v)} className="ml-1 accent-(--nova-color-accent-default)" />
                  {v.enabled ? '已启用' : '已停用'}
                </label>
              </span>
            </div>

            {v.tools.length > 0 && (
              <ul aria-label={`${v.name} 的工具授权`} className="mt-2 space-y-1">
                {v.tools.map(t => (
                  <li key={t.name} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-small text-ink" title={t.description}>
                      {t.name}
                      {t.description && <span className="ml-1.5 text-caption text-faint">{t.description.slice(0, 50)}</span>}
                    </span>
                    {t.schema_changed && (
                      <span className="flex-none text-caption font-medium text-warning" title="工具的描述或参数定义与上次批准时不一致，原授权已作废">
                        工具已变更，需重新授权
                      </span>
                    )}
                    <GrantPicker tool={t.name} grant={t.grant} onChange={g => void setGrant(v.name, t.name, g)} />
                  </li>
                ))}
              </ul>
            )}
            {v.enabled && v.state === 'ready' && v.tools.length === 0 && (
              <p className="mt-1 text-caption text-faint">连接成功，但这个服务器没有提供任何工具。</p>
            )}
          </div>
        ))}
      </div>
      <p className="pt-2 text-caption text-faint">
        工具默认未授权（P5 默认拒绝）；「写」授权的工具每次调用都会弹窗确认，拒绝可选「永远拒绝该工具」。调用只记 server、工具、耗时与结果大小，不记参数与返回正文。
      </p>
    </div>
  )
}
