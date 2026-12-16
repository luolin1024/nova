/**
 * 官方插件 official.messaging（T-107 A1）：Manifest v1 + 视图包装。
 * 渠道档案在 Rust settings（channels 段），凭据只在系统钥匙串（msg-key:<id>）；
 * 入站会话映射在库内 msg_peers（可重建索引）。本视图只读表与提交，状态机全在 sidecar。
 */
import { OFFICIAL_PLUGINS, officialManifestOf, type PluginManifestV1, type PluginViewContext } from '../../lib/pluginRegistry'
import { openToolTab } from '../../lib/store'
import { MessagingView } from './MessagingView'

/** 随包清单（33 规范 §3 Manifest v1），由目录条目生成（构造即校验） */
export const manifest: PluginManifestV1 = officialManifestOf(OFFICIAL_PLUGINS.find(e => e.id === 'official.messaging')!)

/** 视图包装：注册表挂载机制调用 */
export function render(ctx: PluginViewContext) {
  return <MessagingView root={ctx.root} />
}

/** 命令贡献（T-55 三段一致：manifest.commands 声明 = 本实现 = 装配层校验；T-163 面板补位） */
export const commands = [{ id: 'open', title: '打开消息通道', run: () => openToolTab('messaging') }]
