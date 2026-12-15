import { useEffect, useState } from 'react'
import { backend, type MarketEntry, type PluginAvailable } from '../lib/backend'
import { OFFICIAL_PLUGINS, officialEnabled, toggleOfficialPlugin, type PluginViewKey } from '../lib/pluginRegistry'
import { permissionLabel, type PluginInfo } from '../lib/plugins/manifest'
import { cls, closePluginPanel, closeToolTab, getState, loadPlugins, openPluginPanel, saveSettings, setPluginEnabled, toast, uninstallPlugin, useStore } from '../lib/store'

/** 授权待确认的插件 + 允许启用的前提（安装=授权 UI 列权限，PRD 状态流转：安装+授权 → 启用） */
type Pending = PluginInfo | null

/** 市场（ADR-052）：GitHub 索引仅展示 + 跳转仓库，本期不做在线装 */
function MarketList() {
  const [entries, setEntries] = useState<MarketEntry[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = async () => {
    setBusy(true)
    setError('')
    try {
      setEntries(await backend.pluginMarketList())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pt-3">
      <div className="flex items-center justify-between pb-2">
        <h3 className="text-label font-semibold text-faint">市场（GitHub 索引 · 仅免费插件 · 本期只展示）</h3>
        <button
          type="button"
          disabled={busy}
          onClick={() => void refresh()}
          className="rounded-sm border border-line bg-paper px-2.5 py-1 text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
        >
          {entries === null ? '拉取索引' : '刷新'}
        </button>
      </div>
      {error && (
        <p role="alert" className="pb-2 text-caption text-danger">
          {error}
        </p>
      )}
      {entries !== null && entries.length === 0 && <p className="pb-2 text-caption text-faint">索引为空。</p>}
      {entries?.map(m => (
        <div key={m.repo} className="border-b border-line-soft py-2 last:border-b-0">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-body text-ink">
              {m.name}
              {m.version && <span className="ml-1.5 text-caption text-faint">v{m.version}</span>}
            </span>
            <button
              type="button"
              onClick={() => void backend.pluginOpenRepo(m.repo).catch(e => toast(e instanceof Error ? e.message : String(e)))}
              className="flex-none rounded-sm border border-line bg-paper px-2 py-1 text-caption text-muted hover:border-accent hover:text-accent-ink"
            >
              在 GitHub 查看
            </button>
          </div>
          {m.description && <p className="mt-0.5 text-caption text-faint">{m.description}</p>}
        </div>
      ))}
    </div>
  )
}

/** 设置 → 插件：官方插件启停（ADR-056/33 规范 §4，启停随 settings 落盘）+ 沙箱插件清单、
 * 本地导入（目录/zip）、授权启用/停用、卸载（ADR-052） */
export function PluginSettings() {
  const s = useStore()
  const [pending, setPending] = useState<Pending>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [avail, setAvail] = useState<PluginAvailable[] | null>(null)

  useEffect(() => {
    let alive = true
    backend
      .pluginAvailableList()
      .then(v => alive && setAvail(v))
      .catch(() => alive && setAvail([]))
    return () => {
      alive = false
    }
  }, [])

  /** 可安装区（T-121 ④d）：随应用分发的沙箱包一键安装，装后走与本地导入相同的授权流 */
  const installAvailable = async (id: string) => {
    setBusy(true)
    try {
      const m = await backend.pluginInstallFromResources(id)
      await loadPlugins()
      void backend.pluginAvailableList().then(v => setAvail(v))
      const fresh = getState().plugins.find(p => p.name === m.name && p.version === m.version) ?? null
      setPending(fresh)
    } catch (e) {
      toast(`安装失败：${e instanceof Error ? e.message : String(e)}。可重新安装一次`)
    } finally {
      setBusy(false)
    }
  }

  /** 官方插件启停：停用即摘除视图与导航（数据表不动）；正在看的那个视图切回知识库；开着的服务面板随停用收掉 */
  const toggleOfficial = (id: string, view: PluginViewKey | undefined, on: boolean) => {
    void saveSettings({ official_plugins: toggleOfficialPlugin(s.settings.official_plugins, id, on) })
    // 贡献制（PRD §7.3）：停用的插件其贡献视图立即收起（贡献图标随启停摘除由 Ribbon 聚合承担）
    if (!on && view) closeToolTab(view)
    if (!on && getState().pluginPanel === id) closePluginPanel()
  }

  const install = async (zip: boolean) => {
    const path = await (zip ? backend.pluginPickZip() : backend.pluginPickFolder())
    if (!path) return
    setBusy(true)
    try {
      const m = await backend.pluginInstall(path)
      await loadPlugins()
      // 安装后默认停用，立刻走授权：列出权限清单，确认才启用
      const fresh = getState().plugins.find(p => p.name === m.name && p.version === m.version) ?? null
      setPending(fresh)
    } catch (e) {
      toast(`安装失败：${e instanceof Error ? e.message : String(e)}。可重新安装一次`)
    } finally {
      setBusy(false)
    }
  }

  const authorize = async () => {
    if (!pending) return
    setBusy(true)
    await setPluginEnabled(pending.id, true)
    setBusy(false)
    setPending(null)
  }

  const toggle = (p: PluginInfo) => {
    if (p.enabled) {
      void setPluginEnabled(p.id, false)
    } else {
      setPending(p) // 启用前先过授权
    }
  }

  const remove = async (id: string) => {
    if (confirmRemove !== id) {
      setConfirmRemove(id)
      return
    }
    setConfirmRemove(null)
    await uninstallPlugin(id)
    // 卸载后即时刷新「可安装」区（否则「已安装」标滞留到重开设置才自愈）
    void backend
      .pluginAvailableList()
      .then(v => setAvail(v))
      .catch(() => setAvail([]))
  }

  return (
    <div>
      {/* 官方插件（ADR-056：随包分发、登记即装，可停用不可卸载；33 规范 §5 三件） */}
      <div className="flex items-center justify-between pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">官方内置（随应用分发 · 可停用 · 不可卸载）</h3>
      </div>
      <div className="mb-4 border-b border-line-soft">
        {OFFICIAL_PLUGINS.map(p => (
          <div key={p.id} data-plugin-id={p.id} className="border-b border-line-soft py-3 last:border-b-0">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-body-lg text-ink">
                {p.name}
                <span className="ml-1.5 text-caption text-faint">v{p.version}</span>
                <span className="ml-1.5 rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">官方</span>
              </span>
              <label className="flex-none text-caption text-muted">
                <input
                  type="checkbox"
                  checked={officialEnabled(s.settings, p.id)}
                  onChange={() => toggleOfficial(p.id, p.view, !officialEnabled(s.settings, p.id))}
                  className="ml-1 accent-(--nova-color-accent-default)"
                />
                {officialEnabled(s.settings, p.id) ? '已启用' : '已停用'}
              </label>
              {p.contributes.sidebar && officialEnabled(s.settings, p.id) && (
                <button
                  type="button"
                  onClick={() => openPluginPanel(p.id)}
                  className="flex-none rounded-sm border border-line bg-paper px-2 py-0.5 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                >
                  配置
                </button>
              )}
            </div>
            <p className="mt-1 text-caption text-faint">
              {p.description}
              {p.permission ? ` · 权限：${permissionLabel(p.permission)}` : ''}
            </p>
          </div>
        ))}
      </div>

      {/* 可安装（T-121 ④d）：随应用分发的沙箱包（hub / picgo 等），一键安装后走同款授权启用流 */}
      {avail && avail.length > 0 && (
        <div className="mb-4">
          <h3 className="pb-2 pt-1 text-label font-semibold text-faint">可安装（官方沙箱包 · 可装卸）</h3>
          <div className="border-b border-line-soft">
            {avail.map(p => (
              <div key={p.id} className="border-b border-line-soft py-3 last:border-b-0">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-body-lg text-ink">
                    {p.name}
                    <span className="ml-1.5 text-caption text-faint">v{p.version}</span>
                  </span>
                  {p.installed ? (
                    <span className="flex-none text-caption text-faint">已安装</span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void installAvailable(p.id)}
                      className="flex-none rounded-sm border border-accent px-2.5 py-0.5 text-caption font-medium text-accent-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-soft disabled:opacity-45"
                    >
                      安装
                    </button>
                  )}
                </div>
                {p.description && <p className="mt-1 text-caption text-faint">{p.description}</p>}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between pb-2 pt-1">
        <h3 className="text-label font-semibold text-faint">插件</h3>
        <div className="flex gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void install(false)}
            className="rounded-sm border border-line bg-paper px-2.5 py-1 text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
          >
            从文件夹安装
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void install(true)}
            className="rounded-sm border border-line bg-paper px-2.5 py-1 text-label text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
          >
            从 zip 安装
          </button>
        </div>
      </div>

      {pending && (
        <div role="dialog" aria-label="授权插件" className="mb-3 rounded-md border border-accent bg-accent-soft p-3">
          <p className="text-body font-medium text-ink">「{pending.name}」请求以下权限：</p>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-small text-muted">
            {pending.permissions.length === 0 ? (
              <li>无特殊权限</li>
            ) : (
              pending.permissions.map(p => <li key={p}>{permissionLabel(p)}</li>)
            )}
          </ul>
          <div className="mt-2.5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPending(null)}
              className="rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-muted hover:text-ink"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void authorize()}
              className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse hover:bg-accent-hover disabled:opacity-45"
            >
              确认授权并启用
            </button>
          </div>
        </div>
      )}

      {s.plugins.length === 0 ? (
        <p className="py-3 text-small leading-relaxed text-faint">
          还没有安装插件。插件在独立沙箱里运行，能做什么完全由你授权的权限决定；上方「可安装」随应用分发，市场（GitHub
          索引）将在后续版本提供。
        </p>
      ) : (
        <div className="border-b border-line-soft">
          {s.plugins.map(p => (
            <div key={p.id} className="border-b border-line-soft py-3 last:border-b-0">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-body-lg text-ink">
                  {p.name}
                  <span className="ml-1.5 text-caption text-faint">v{p.version}</span>
                  {p.official && (
                    <span className="ml-1.5 rounded-full border border-line bg-paper-deep px-1.5 py-0.5 text-caption text-faint">官方</span>
                  )}
                </span>
                {p.enabled && p.permissions.includes('sidebar') && (
                  <button
                    type="button"
                    onClick={() => openPluginPanel(p.id)}
                    className="flex-none rounded-sm border border-line bg-paper px-2 py-1 text-caption text-muted hover:border-accent hover:text-accent-ink"
                  >
                    打开面板
                  </button>
                )}
                {!p.official && (
                  <button
                    type="button"
                    onClick={() => void remove(p.id)}
                    className={cls(
                      'flex-none rounded-sm border px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                      confirmRemove === p.id
                        ? 'border-danger font-medium text-danger'
                        : 'border-line bg-paper text-muted hover:border-accent hover:text-accent-ink',
                    )}
                  >
                    {confirmRemove === p.id ? '再点一次确认卸载（清除数据）' : '卸载'}
                  </button>
                )}
                <label className="flex-none text-caption text-muted">
                  <input
                    type="checkbox"
                    checked={p.enabled}
                    onChange={() => toggle(p)}
                    className="ml-1 accent-(--nova-color-accent-default)"
                  />
                  {p.enabled ? '已启用' : '已停用'}
                </label>
              </div>
              <p className="mt-1 text-caption text-faint">
                权限：{p.permissions.length === 0 ? '无特殊权限' : p.permissions.map(permissionLabel).join('；')}
              </p>
            </div>
          ))}
        </div>
      )}
      <p className="pt-2 text-caption text-faint">
        插件运行在独立沙箱里，只能调用你授权过的能力；权限之外的请求会被拒绝并提示。官方插件不可卸载，可停用。
      </p>

      <MarketList />
    </div>
  )
}
