/**
 * 官方插件 official.hub（T-27 Information Hub 连接器）：Manifest v1 + 视图包装。
 * 纯前端能力面：源配置存 plugin_storage（`official.hub`:`sources`），网络取数经壳命令
 * hub_fetch（desktop main net.fetch），入库走 save_note 新建语义（safe_join + 白名单在 sidecar）。
 */
import { OFFICIAL_PLUGINS, officialManifestOf, type PluginManifestV1, type PluginViewContext } from '../../lib/pluginRegistry'
import { HubView } from './HubView'

/** 随包清单（33 规范 §3 Manifest v1），由目录条目生成（构造即校验） */
export const manifest: PluginManifestV1 = officialManifestOf(OFFICIAL_PLUGINS.find(e => e.id === 'official.hub')!)

/** 视图包装：注册表挂载机制调用 */
export function render(ctx: PluginViewContext) {
  return <HubView root={ctx.root} />
}
