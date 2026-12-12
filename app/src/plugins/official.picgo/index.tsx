/**
 * 官方插件 official.picgo（T-48 PicGo 图床）：服务型官方插件——无顶级视图，不占导航。
 * 贡献三段（T-55 口径）：manifest 声明（contributes.commands / contributes.sidebar）→
 * 本目录模块的运行时实现（命令 run / 抽屉面板 / 粘贴上传器）→ 宿主面（命令面板 + 插件抽屉 + 粘贴管线）。
 * 配置存 plugin_storage（`config` 键，只存 PicGo 服务地址；床端与上传参数在 PicGo 侧配置）。
 */
import { officialEnabled, OFFICIAL_PLUGINS, officialManifestOf, type PluginManifestV1 } from '../../lib/pluginRegistry'
import { openPluginPanel, getState } from '../../lib/store'
import { backend } from '../../lib/backend'
import { fileToDataUrl, normalizePicgoConfig, pasteImageRoute, PICGO_PLUGIN_ID, registerPicgoUploader, uploadToPicgo } from '../../lib/picgo'
import { PicGoPanel } from './PicGoPanel'

/** 随包清单（33 规范 §3 Manifest v1），由目录条目生成（构造即校验） */
export const manifest: PluginManifestV1 = officialManifestOf(OFFICIAL_PLUGINS.find(e => e.id === PICGO_PLUGIN_ID)!)

/** 命令贡献的运行时实现（声明在 manifest.contributes.commands，装配期校验两边一致） */
export const commands = [{ id: 'open-panel', title: 'PicGo：打开图床面板', run: () => openPluginPanel(PICGO_PLUGIN_ID) }]

/** 侧栏入口贡献的运行时实现（插件抽屉渲染） */
export const panel = () => <PicGoPanel />

/** 当前粘贴路由的插件侧状态（启用 + 服务地址可解析 = 就绪；配置缺省回落，无「未配置」态） */
function picgoState(): 'off' | 'ready' {
  return officialEnabled(getState().settings, PICGO_PLUGIN_ID) ? 'ready' : 'off'
}

/** 粘贴上传器：编辑器 picgo 档经 lib/picgo 注册槽进到这里；提示型错误整句抛出（编辑器原文 toast） */
async function uploadPaste(file: File): Promise<string> {
  const route = pasteImageRoute('picgo', picgoState())
  if (route.kind !== 'picgo') throw new Error(route.kind === 'notice' ? route.message : '本地粘贴不应进入图床上传路径')
  let cfg = normalizePicgoConfig(null)
  try {
    cfg = normalizePicgoConfig(await backend.pluginStorageGet(PICGO_PLUGIN_ID, 'config'))
  } catch {
    // 存储读失败沿用缺省服务地址（PicGo 出厂端口），上传报错时自然暴露真因
  }
  const dataUrl = await fileToDataUrl(file)
  return uploadToPicgo(cfg, dataUrl)
}

// 装配即注册（App 引入插件装配层后生效；重复导入以最后一次为准）
registerPicgoUploader(uploadPaste)
