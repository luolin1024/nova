/**
 * 插件装配层（ADR-056 / 33 规范 §4 发现→安装（bundled=登记即装）→启停）：
 * bundled 官方插件（视图型 + 服务型）的目录条目（lib/pluginRegistry）与目录模块（official.* 目录）在这里合体，
 * App/导航/命令面板/插件抽屉只消费本清单——经注册表动态挂载，不硬编码任何单个插件。
 * hub / picgo 已迁出官方内置（T-121 ④）：沙箱包落 resources/plugins-available，经设置·插件「可安装」安装。
 */
import { OFFICIAL_PLUGINS, officialManifestOf, type OfficialPluginEntry, type PluginViewContext } from '../lib/pluginRegistry'
import { backend } from '../lib/backend'
import { fileToDataUrl, normalizePicgoConfig, parseUploadResult, registerPicgoUploader } from '../lib/picgo'
import { getState } from '../lib/store'
import type { ReactNode } from 'react'
import * as projects from './official.projects'
import * as automation from './official.automation'
import * as messaging from './official.messaging'

/** 装配完成的一条官方插件：目录条目 + 运行时贡献（manifest 取所在目录的随包清单） */
export interface OfficialPluginView extends OfficialPluginEntry {
  /** 随包清单声明的权限（设置·插件行展示） */
  permissions: string[]
  /** 视图包装：注册表挂载机制调用（服务型插件无视图，缺省） */
  render?(ctx: PluginViewContext): ReactNode
  /** 命令贡献的运行时实现（声明在 manifest.contributes.commands） */
  commands?: { id: string; title: string; run(): void }[]
  /** 侧栏入口贡献的运行时实现（插件抽屉渲染） */
  panel?(): ReactNode
}

/** 目录模块的运行时贡献面（视图型给 render，服务型给 commands/panel；manifest 构造即校验） */
interface PluginModule {
  manifest: { id: string }
  render?(ctx: PluginViewContext): ReactNode
  commands?: { id: string; title: string; run(): void }[]
  panel?(): ReactNode
}

const MODULES: Record<string, PluginModule> = {
  'official.projects': projects,
  'official.automation': automation,
  'official.messaging': messaging,
}

/** bundled 官方插件装配清单（注册表顺序 = 设置·插件行顺序）；清单/实现对不上直接抛错（装配期校验） */
export const OFFICIAL_PLUGIN_VIEWS: OfficialPluginView[] = OFFICIAL_PLUGINS.map(entry => {
  const mod = MODULES[entry.id]
  if (!mod) throw new Error(`插件目录缺少装配模块：${entry.id}`)
  const manifest = officialManifestOf(entry)
  if (mod.manifest.id !== entry.id) throw new Error(`插件目录清单与注册表条目不一致：${mod.manifest.id} ≠ ${entry.id}`)
  // 命令贡献三段一致（T-55）：manifest 声明 = 目录模块实现，错位即装配失败
  const declared = (manifest.contributes?.commands ?? []).map(c => c.id).join(',')
  const runtime = (mod.commands ?? []).map(c => c.id).join(',')
  if (declared !== runtime) throw new Error(`插件命令声明与实现不一致：${entry.id}（${declared} ≠ ${runtime}）`)
  return {
    ...entry,
    permissions: manifest.permissions,
    ...(mod.render ? { render: mod.render } : {}),
    ...(mod.commands ? { commands: mod.commands } : {}),
    ...(mod.panel ? { panel: mod.panel } : {}),
  }
})

/** 命令贡献的运行时查找：run 由目录模块提供（宿主命令面板不硬编码任何插件动作） */
export function officialCommandRun(pluginId: string, commandId: string): (() => void) | undefined {
  return OFFICIAL_PLUGIN_VIEWS.find(p => p.id === pluginId)?.commands?.find(c => c.id === commandId)?.run
}

// ---------- PicGo 粘贴上传（T-121 ④e，装配层单点）----------
// 沙箱包 picgo 安装且启用 → 经受控桥（picgo_exec，仅 127.0.0.1）上传图床；未装/停用 → 单点回落本地图片目录。
// 编辑器只认 lib/picgo 的注册槽，不感知插件存在与否（MarkdownEditor 零改动）。

const PICGO_PLUGIN_ID = 'picgo'

const jsonOf = (body: string): unknown => {
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

registerPicgoUploader(async file => {
  const dataUrl = await fileToDataUrl(file)
  const enabled = getState().plugins.some(p => p.id === PICGO_PLUGIN_ID && p.enabled)
  if (!enabled) {
    // 回落本地：策略仍是 picgo 也照落本地目录——图床缺席不阻断粘贴
    const root = getState().root
    if (!root) throw new Error('请先打开一个知识库再粘贴图片')
    return backend.saveAttachment(root, file.name || 'image.png', dataUrl.slice(dataUrl.indexOf(',') + 1))
  }
  let cfg = normalizePicgoConfig(null)
  try {
    cfg = normalizePicgoConfig(await backend.pluginStorageGet(PICGO_PLUGIN_ID, 'config'))
  } catch {
    // 存储读失败沿用缺省服务地址（PicGo 出厂端口），上传报错时自然暴露真因
  }
  const res = (await backend.picgoExec(cfg, { op: 'upload', data_url: dataUrl })) as { status: number; body: string }
  if (res.status !== 200) throw new Error(`PicGo 上传失败：HTTP ${res.status}`)
  return parseUploadResult(jsonOf(res.body))
})
