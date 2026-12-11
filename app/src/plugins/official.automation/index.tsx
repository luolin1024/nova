/**
 * 官方插件 official.automation（ADR-056 / 33 规范 §5）：Manifest v1 + 视图包装。
 * 数据层不动：automation.rs 与 V16 表保留核心（官方门面，规范 §5 诚实注记）。
 */
import { OFFICIAL_PLUGINS, officialManifestOf, type PluginManifestV1, type PluginViewContext } from '../../lib/pluginRegistry'
import { AutomationView } from './AutomationView'

/** 随包清单（33 规范 §3 Manifest v1），由目录条目生成（构造即校验） */
export const manifest: PluginManifestV1 = officialManifestOf(OFFICIAL_PLUGINS.find(e => e.id === 'official.automation')!)

/** 视图包装：注册表挂载机制调用 */
export function render(ctx: PluginViewContext) {
  return <AutomationView root={ctx.root} />
}
