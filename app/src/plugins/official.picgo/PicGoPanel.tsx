/**
 * PicGo 图床面板（T-48 侧栏入口贡献的面板实现）：服务地址配置 + 探活。
 * 插件抽屉（PluginPanel）经装配层 panel 贡献挂载；保存走 plugin_storage。
 */
import { useEffect, useState } from 'react'
import { backend } from '../../lib/backend'
import { normalizePicgoConfig, picgoHeartbeat, PICGO_DEFAULT_SERVER, PICGO_PLUGIN_ID } from '../../lib/picgo'
import { cls, toast } from '../../lib/store'

/** PicGo 图床面板：服务地址 + 连接状态 + 用法一句话（上手极简：启用插件 → 设置里把粘贴策略切到 PicGo 即用） */
export function PicGoPanel() {
  const [server, setServer] = useState(PICGO_DEFAULT_SERVER)
  const [live, setLive] = useState<boolean | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        setServer(normalizePicgoConfig(await backend.pluginStorageGet(PICGO_PLUGIN_ID, 'config')).server)
      } catch {
        // 读不到就用缺省地址，不阻断面板
      }
      setLive(await picgoHeartbeat(normalizePicgoConfig({ server })))
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const probe = async () => setLive(await picgoHeartbeat(normalizePicgoConfig({ server })))

  const save = async () => {
    const cfg = normalizePicgoConfig({ server })
    setServer(cfg.server)
    await backend.pluginStorageSet(PICGO_PLUGIN_ID, 'config', cfg)
    toast(`已保存：${cfg.server}`)
    setLive(await picgoHeartbeat(cfg))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <p className="text-small leading-relaxed text-muted">
        在 <span className="text-ink">设置 → 粘贴图片策略</span> 切到「PicGo 图床」后，粘贴的图片经本机 PicGo
        上传到你配置的图床并回链。床端与上传参数在 PicGo 侧配置，这里只填 nova 对接的服务地址。
      </p>
      <label className="block text-caption text-faint" htmlFor="picgo-server">
        PicGo 服务地址
      </label>
      <div className="flex gap-1.5">
        <input
          id="picgo-server"
          value={server}
          onChange={e => setServer(e.target.value)}
          placeholder={PICGO_DEFAULT_SERVER}
          className="min-w-0 flex-1 rounded-sm border border-line bg-paper px-2 py-1 text-small text-ink outline-none focus:border-accent"
          spellCheck={false}
        />
        <button
          type="button"
          onClick={() => void save()}
          className="rounded-sm bg-accent-solid px-2.5 py-1 text-small font-medium text-inverse hover:bg-accent-hover"
        >
          保存
        </button>
      </div>
      <div className="flex items-center gap-2">
        <span
          className={cls('h-1.5 w-1.5 rounded-full', live === true ? 'bg-ok' : live === false ? 'bg-danger' : 'bg-faint')}
          aria-hidden="true"
        />
        <span className="text-caption text-muted">
          {live === true ? '已连接 PicGo 服务' : live === false ? '未检测到 PicGo 服务' : '检测中…'}
        </span>
        <button type="button" onClick={() => void probe()} className="ml-auto text-caption text-accent hover:text-accent-ink">
          重新检测
        </button>
      </div>
      {live === false && (
        <p className="text-caption leading-relaxed text-faint">
          未检测到服务：启动 PicGo 应用（设置里打开「Server」）或在终端运行 <code className="text-muted">picgo server</code>，
          然后重新检测。
        </p>
      )}
    </div>
  )
}
