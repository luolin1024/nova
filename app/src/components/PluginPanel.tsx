import { useCallback, useMemo, useRef, type ReactNode } from 'react'
import { backend } from '../lib/backend'
import { attachSession, type PluginDeps } from '../lib/plugins/bridge'
import type { PluginInfo } from '../lib/plugins/manifest'
import { officialEnabled } from '../lib/pluginRegistry'
import { OFFICIAL_PLUGIN_VIEWS } from '../plugins'
import { parseSources, pullSource } from '../lib/hub'
import { normalizePicgoConfig } from '../lib/picgo'
import { webdavSync as runWebdavSync } from '../lib/sync/prodIo'
import { clearPluginCommands, closePluginPanel, cls, getState, pluginReadNote, pluginWriteNote, registerPluginCommand, toast, useStore } from '../lib/store'

/**
 * 插件面板（ADR-052 侧边栏入口）：每个启用的插件挂一个沙箱 iframe（`nova-plugin` 协议 + allow-scripts，
 * 禁 same-origin），面板只是显隐，不卸载——命令登记与会话常在。宿主桥是唯一交互面。
 */
export function PluginPanel() {
  const s = useStore()
  const enabled = s.plugins.filter(p => p.enabled)
  // 官方侧栏贡献（T-55）：抽屉复用同一容器，面板组件由插件目录模块提供
  const officialActive = s.pluginPanel
    ? OFFICIAL_PLUGIN_VIEWS.find(p => p.id === s.pluginPanel && p.panel && officialEnabled(s.settings, p.id))
    : undefined
  const sandboxActive = officialActive ? null : s.pluginPanel ? enabled.find(p => p.id === s.pluginPanel) ?? null : null
  const active = officialActive ?? sandboxActive

  return (
    <>
      {active && <div className="fixed inset-0 z-(--nova-z-drawer)" onClick={closePluginPanel} aria-hidden="true" />}
      {officialActive?.panel && (
        <PluginDrawer key={officialActive.id} title={officialActive.name} version={officialActive.version} official visible>
          {officialActive.panel()}
        </PluginDrawer>
      )}
      {enabled.map(p => {
        const visible = sandboxActive?.id === p.id && p.permissions.includes('sidebar')
        return (
          <PluginDrawer key={p.id} title={p.name} version={p.version} official={p.official} visible={visible}>
            <PluginFrame plugin={p} />
          </PluginDrawer>
        )
      })}
    </>
  )
}

/** 插件抽屉容器（侧边栏入口的宿主面）：官方贡献面板与沙箱 iframe 共用同一壳 */
function PluginDrawer({ title, version, official, visible, children }: { title: string; version: string; official?: boolean; visible: boolean; children: ReactNode }) {
  return (
    <div
      className={cls(
        'nova-fade-in fixed inset-y-0 right-rail z-(--nova-z-drawer) flex w-86 flex-col border-l border-line bg-paper shadow-card',
        !visible && 'hidden',
      )}
      role={visible ? 'complementary' : undefined}
      aria-label={`插件：${title}`}
      aria-hidden={!visible}
    >
      <div className="flex flex-none items-center gap-2 border-b border-line-soft px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-body-lg font-medium text-ink">{title}</span>
        <span className="text-caption text-faint">v{version}</span>
        {official && (
          <span className="rounded-full border border-line bg-panel px-1.5 py-0.5 text-caption text-faint">官方</span>
        )}
        <button
          type="button"
          aria-label="关闭插件面板"
          title="关闭"
          onClick={closePluginPanel}
          className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
        >
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      {children}
    </div>
  )
}

/** 单个插件的沙箱 iframe；挂载时登记桥会话，卸载时注销并清掉它登记的命令 */
function PluginFrame({ plugin }: { plugin: PluginInfo }) {
  const deps = useMemo(() => makeDeps(plugin), [plugin])
  const detach = useRef<(() => void) | null>(null)
  const ref = useCallback(
    (el: HTMLIFrameElement | null) => {
      detach.current?.()
      detach.current = null
      if (el) {
        detach.current = attachSession(el, plugin.id, plugin, deps)
      } else {
        clearPluginCommands(plugin.id) // 会话销毁，命令面板里它登记的命令一并收掉
      }
    },
    [plugin, deps],
  )
  return (
    <iframe
      ref={ref}
      title={`${plugin.name} 面板`}
      /* sandbox 只给脚本：opaque origin，无同源、无表单、无顶层导航 */
      sandbox="allow-scripts"
      /* Windows（WebView2）下自定义协议是 http://<scheme>.localhost；协议端由 Rust 供文档与文件 */
      src={`http://nova-plugin.localhost/${plugin.id}/`}
      className="min-h-0 w-full flex-1 border-0 bg-transparent"
    />
  )
}

/** 桥能力的宿主实现：四能力 + 受控网络桥，全部落到既有 store/后端协议 */
function makeDeps(plugin: PluginInfo): PluginDeps {
  const storageGet = async (key: string) => backend.pluginStorageGet(plugin.id, key)
  return {
    readNote: pluginReadNote,
    writeNote: pluginWriteNote,
    storageGet,
    storageSet: (key, value) => backend.pluginStorageSet(plugin.id, key, value),
    storageRemove: key => backend.pluginStorageSet(plugin.id, key, null),
    webdavGetConfig: async () => ({
      base_url: String((await storageGet('base_url')) ?? ''),
      username: String((await storageGet('username')) ?? ''),
      password_set: await webdavPasswordSet(),
    }),
    webdavSetConfig: async ({ base_url, username }) => {
      await backend.pluginStorageSet(plugin.id, 'base_url', base_url)
      await backend.pluginStorageSet(plugin.id, 'username', username)
    },
    webdavSetPassword: async password => {
      const r = await backend.webdavExec({ base_url: '', username: '' }, { op: 'set_password', password })
      if (r.kind !== 'password_status') throw new Error('设置应用密码失败')
    },
    webdavSync: onProgress => {
      const root = getState().root
      if (!root) return Promise.reject(new Error('请先打开一个知识库'))
      return runWebdavSync({ pluginId: plugin.id, root, onProgress })
    },
    // 信息中心（沙箱包，ADR-062）：宿主代执行抓取+解析+入库，插件 iframe 只管配置与触发
    hubPull: async source => {
      const root = getState().root
      if (!root) throw new Error('请先打开一个知识库')
      const [src] = parseSources([source])
      if (!src) throw new Error('订阅源格式不对：检查地址后重试')
      return pullSource(src, {
        fetch: url => backend.hubExec(url),
        listNames: async dir => {
          const tree = await backend.getTree(root, dir).catch(() => [])
          return tree.filter(n => n.kind === 'file').map(n => n.name)
        },
        saveNote: async (path, content) => {
          await backend.saveNote(root, path, content, '')
        },
      })
    },
    // PicGo（沙箱包，ADR-062）：配置只从本插件存储读取（插件不可指定任意主机），网络在 Rust 侧仅 127.0.0.1
    picgoExec: async params => {
      const cfg = normalizePicgoConfig(await storageGet('config'))
      if (params?.op === 'upload') return backend.picgoExec(cfg, { op: 'upload', data_url: String(params.data_url) })
      return backend.picgoExec(cfg, { op: 'heartbeat' })
    },
    onDenied: toast,
    registerCommand: command => registerPluginCommand(plugin.id, plugin.name, command),
  }
}

/** 应用密码是否已存钥匙串（密码动作不依赖服务器配置） */
async function webdavPasswordSet(): Promise<boolean> {
  const r = await backend.webdavExec({ base_url: '', username: '' }, { op: 'password_status' })
  return r.kind === 'password_status' ? r.set : false
}
