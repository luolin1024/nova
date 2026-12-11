/**
 * 插件装配层（ADR-056 / 33 规范 §4 发现→安装（bundled=登记即装）→启停）：
 * bundled 官方插件三件的目录条目（lib/pluginRegistry）与视图包装（official.* 目录）在这里合体，
 * App/导航/命令面板只消费本清单——经注册表动态挂载，不硬编码任何单个插件。
 */
import { OFFICIAL_PLUGINS, type OfficialPluginEntry, type PluginViewContext } from '../lib/pluginRegistry'
import type { ReactNode } from 'react'
import * as projects from './official.projects'
import * as automation from './official.automation'
import * as learning from './official.learning'
import * as hub from './official.hub'

/** 装配完成的一条官方插件：目录条目 + 视图包装（manifest 取所在目录的随包清单） */
export interface OfficialPluginView extends OfficialPluginEntry {
  /** 随包清单声明的权限（设置·插件行展示） */
  permissions: string[]
  render(ctx: PluginViewContext): ReactNode
}

const RENDERERS = { projects, automation, learning, hub } as const

/** bundled 官方插件装配清单（目录顺序 = 导航顺序）；清单与包装 id 对不上直接抛错（装配期校验） */
export const OFFICIAL_PLUGIN_VIEWS: OfficialPluginView[] = OFFICIAL_PLUGINS.map(entry => {
  const dir = RENDERERS[entry.view]
  if (dir.manifest.id !== entry.id) throw new Error(`插件目录清单与注册表条目不一致：${dir.manifest.id} ≠ ${entry.id}`)
  return { ...entry, permissions: dir.manifest.permissions, render: dir.render }
})
