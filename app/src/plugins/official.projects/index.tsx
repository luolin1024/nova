/**
 * 官方插件 official.projects（ADR-056 / 33 规范 §5）：Manifest v1 + 视图包装。
 * 数据层：T-162 项目卡（projects.rs，md 唯一事实源）；本目录只做前端装配——
 * 视图注册进插件注册表，启用即挂载、停用即摘除。
 */
import { OFFICIAL_PLUGINS, officialManifestOf, type PluginManifestV1, type PluginViewContext } from '../../lib/pluginRegistry'
import { ProjectsView } from './ProjectsView'

/** 随包清单（33 规范 §3 Manifest v1），由目录条目生成（构造即校验） */
export const manifest: PluginManifestV1 = officialManifestOf(OFFICIAL_PLUGINS.find(e => e.id === 'official.projects')!)

/** 视图包装：注册表挂载机制调用（33 规范 §2 官方档顶级视图能力） */
export function render(ctx: PluginViewContext) {
  return <ProjectsView root={ctx.root} metas={ctx.metas} activeDoc={ctx.activeDoc} onOpenDoc={ctx.openDoc} />
}
