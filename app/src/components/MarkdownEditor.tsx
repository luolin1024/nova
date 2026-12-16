import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { Crepe } from '@milkdown/crepe'
import { languages as cmLanguages } from '@codemirror/language-data'
import { editorViewCtx, parserCtx, serializerCtx } from '@milkdown/kit/core'
import { Slice, type Node as PmNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import { dropCursor } from '@milkdown/kit/prose/dropcursor'
import type { EditorView } from '@milkdown/kit/prose/view'
import { htmlSchema } from '@milkdown/kit/preset/commonmark'
import { uploadConfig } from '@milkdown/kit/plugin/upload'
import { $prose } from '@milkdown/kit/utils'
import { forgetWikiView, setWikiOpenHandler, setWikiTitles, wikiDecorations } from './editorWiki'
import { calloutDecorations } from './editorCallout'
import { mermaidDecorations } from './editorMermaid'
import { tocDecorations } from './editorToc'
import { footnoteJumpDecorations } from './editorFootnote'
import { attachDialogPreview } from './editorDialogPreview'
import { findDecorations, forgetFindView, registerFindView } from './editorFind'
import { tabUiOf, tabUiSave } from '../lib/tabUi'
import { novaFormat, novaFormatCss, novaFormatConfig, COLOR_PRESETS, HIGHLIGHT_PRESETS } from '../lib/formatExt'
import { splitFrontmatter } from '../lib/frontmatter'
import { aiProgressText } from '../lib/aiPanel'
import { findHeadingPos } from '../lib/jumpHeading'
import { findMatches } from '../lib/findMatch'
import { findFullwidthDouble, wikiInsertRange } from '../lib/editorInput'
import { rankNotes, type NoteRef } from '../lib/noteMatch'
import { formatLinkInsert, type LinkFormat } from '../lib/links'
import { decodeBlockDrag, encodeBlockDrag, BLOCK_MIME } from '../lib/blockDnd'
import { decodeAssetUrl, isRelativeImageSrc, stripAssetUrls, toAssetUrl } from '../lib/assets'
import { fileToDataUrl, imageUrlMarkdown, picgoUploader } from '../lib/picgo'
import { backend } from '../lib/backend'
import { getState, insertTemplateAtCursor } from '../lib/store'
import { openLink } from '../lib/openLink'
import { BrandMark } from './BrandMark'
import { NoteAnnotations } from './NoteAnnotations'

/** 选中文字后可以做的三种 AI 写作 */
export type AiWriteKind = 'summarize' | 'rewrite' | 'expand' | 'custom'

/** 回归检查注入口，仅开发构建读取（tests/stale-editor.html 用它让序列化确定性抛异常）；生产构建不引用 */
declare global {
  interface Window {
    __novaSerializeHook?: (markdown: string) => void
  }
}

/** 划线 AI 动作（UI 批 2026-12-10）：图标 = 负责人供图 SVG（app/public）内联，fill 走 currentColor；扩写钮已删 */
const AI_ACTIONS: { kind: Exclude<AiWriteKind, 'expand'>; label: string; hint: string; icon: string }[] = [
  {
    kind: 'summarize',
    label: '总结',
    hint: '用 AI 总结选中的文字',
    icon: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1024 1024" fill="currentColor"><path d="M521.216 51.968c6.0416 1.024 11.9296 2.9696 17.408 5.8368l7.7824 5.0176 6.8608 6.144c4.2496 4.4544 7.68 9.5744 10.3424 15.1552l3.2256 8.704 0.1536 0.7168 67.2256 260.7616 2.048 6.2464a49.3568 49.3568 0 0 0 33.3824 29.184l260.7616 67.1744 0.6144 0.1536h-0.0512c9.0112 2.5088 17.2032 7.168 23.9616 13.5168l6.1952 6.912 5.0688 7.8336a57.088 57.088 0 0 1-35.2256 81.6128l-0.5632 0.1536-260.7616 67.1744a49.408 49.408 0 0 0-35.4304 35.4304l-67.2256 260.7616-0.2048 0.768a56.9344 56.9344 0 0 1-109.7728 0l-0.1536-0.768L389.632 669.696a49.3056 49.3056 0 0 0-35.4304-35.4304l-260.7616-67.2256-0.8192-0.2048a57.0368 57.0368 0 0 1-40.6528-45.6192L51.2 512l0.768-9.216c1.4848-9.0624 5.12-17.7152 10.752-25.088l6.144-6.912c6.656-6.3488 14.848-11.008 23.7568-13.568l0.8192-0.256 260.7616-67.2768a49.3568 49.3568 0 0 0 35.4816-35.4304l67.1744-260.7104 0.2048-0.7168A57.0368 57.0368 0 0 1 512 51.2l9.216 0.768zM458.752 372.1728A120.832 120.832 0 0 1 372.0704 458.752L165.9904 512l206.08 53.1456a120.832 120.832 0 0 1 84.48 79.0016l2.2528 7.68 53.0944 206.0288 53.1456-205.9776a120.7296 120.7296 0 0 1 86.7328-86.7328L857.9072 512 651.776 458.8544a120.832 120.832 0 0 1-86.7328-86.6816L511.9488 166.144 458.752 372.1728zM136.192 809.5744v-6.8608h-6.8096a35.6864 35.6864 0 1 1 0-71.3728h6.8096v-6.8096a35.6864 35.6864 0 1 1 71.3728 0v6.8096h6.8096a35.6864 35.6864 0 0 1 0 71.3728h-6.8096v6.8608a35.7376 35.7376 0 0 1-71.3728 0z m680.0896-510.1056v-49.3056h-49.3056a35.7376 35.7376 0 0 1 0-71.424h49.3056v-49.3056a35.7376 35.7376 0 0 1 71.3728 0v49.3056h49.3056a35.7376 35.7376 0 0 1 0 71.424h-49.3056v49.3056a35.6864 35.6864 0 1 1-71.3728 0z"/></svg>`,
  },
  {
    kind: 'rewrite',
    label: '润色',
    hint: '用 AI 润色选中的文字',
    icon: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1024 1024" fill="currentColor"><path d="M749.129143 740.717714a38.912 38.912 0 0 0-45.787429 8.923429 43.081143 43.081143 0 0 0 0.950857 59.245714l198.948572 199.533714 4.827428 4.096a39.058286 39.058286 0 0 0 54.125715-7.168 43.154286 43.154286 0 0 0-2.925715-57.051428l-199.021714-199.533714-5.046857-4.388572-6.070857-3.657143zM658.797714 65.316571a50.176 50.176 0 0 0-54.272 5.778286l-196.681143 155.794286-232.667428-77.165714a49.737143 49.737143 0 0 0-32.914286 0.438857l-6.290286 2.779428A54.857143 54.857143 0 0 0 110.665143 219.428571l81.92 241.956572L50.029714 667.209143a55.369143 55.369143 0 0 0-9.801143 32.914286l0.658286 7.021714a52.443429 52.443429 0 0 0 52.809143 45.568l247.222857-6.144 144.457143 204.507428c6.802286 9.508571 16.384 16.530286 27.062857 19.748572l6.144 1.462857a51.785143 51.785143 0 0 0 58.294857-38.034286l70.729143-245.979428 231.936-79.433143a52.004571 52.004571 0 0 0 26.550857-20.699429l3.218286-5.558857a55.296 55.296 0 0 0-16.822857-69.705143L689.152 367.177143l-1.170286-253.586286a54.198857 54.198857 0 0 0-29.184-48.274286z m-56.758857 113.371429l5.924572 2.852571 0.877714 203.337143 0.438857 6.802286c1.901714 15.36 10.020571 29.110857 22.308571 37.814857l161.133715 120.978286-186.002286 63.707428-6.070857 2.633143a53.394286 53.394286 0 0 0-27.648 33.645715l-61.44 196.388571-115.858286-163.84-4.827428-5.851429a50.834286 50.834286 0 0 0-38.619429-16.237714l-199.094857 0.292572 114.395428-164.937143 3.510858-5.778286a55.954286 55.954286 0 0 0 3.291428-44.324571L212.845714 249.856l186.660572 62.171429a50.176 50.176 0 0 0 47.396571-8.777143l155.062857-124.562286z m325.485714 42.569143l-46.811428 21.430857-5.046857 2.779429a42.861714 42.861714 0 0 0-14.409143 55.149714 39.424 39.424 0 0 0 51.638857 18.797714l46.811429-21.577143 5.046857-2.706285a42.861714 42.861714 0 0 0 14.336-55.076572 39.424 39.424 0 0 0-51.565715-18.797714zM883.126857 7.241143a39.497143 39.497143 0 0 0-51.712 18.651428l-40.521143 79.652572-2.340571 5.412571a42.422857 42.422857 0 0 0 21.430857 52.662857c19.309714 8.923429 41.910857 0.731429 51.785143-18.724571l40.521143-79.506286 2.340571-5.485714a42.422857 42.422857 0 0 0-21.504-52.662857z"/></svg>`,
  },
  {
    kind: 'custom',
    label: '对话',
    hint: '输入指令，让 AI 按你的要求改写选中的文字',
    icon: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1024 1024" fill="currentColor"><path d="M536.27259221 262.76901888a48.54518557 48.54518557 0 1 0-48.54518442 0V317.81925888H317.81925888a97.09036999 97.09036999 0 0 0-97.09036999 97.09037113v315.54370332a97.09036999 97.09036999 0 0 0 97.09036999 97.09037h388.36148224a97.09036999 97.09036999 0 0 0 97.09036999-97.09037V414.90963001a97.09036999 97.09036999 0 0 0-97.09036999-97.09037113h-169.90814891V262.76901888zM536.27259221 366.36444445H706.18074112a48.54518557 48.54518557 0 0 1 48.54518443 48.54518556v315.54370332a48.54518557 48.54518557 0 0 1-48.54518443 48.54518557H317.81925888a48.54518557 48.54518557 0 0 1-48.54518443-48.54518557V414.90963001a48.54518557 48.54518557 0 0 1 48.54518443-48.54518556h218.45333333zM172.18370333 463.45481443a24.27259221 24.27259221 0 0 1 24.27259334 24.27259336v145.63555555a24.27259221 24.27259221 0 0 1-48.54518556 0v-145.63555555A24.27259221 24.27259221 0 0 1 172.18370333 463.45481443z m266.99851889 169.90814891a24.27259221 24.27259221 0 0 0 0 48.54518443h145.63555556a24.27259221 24.27259221 0 0 0 0-48.54518443h-145.63555556zM851.81629667 463.45481443a24.27259221 24.27259221 0 0 1 24.27259222 24.27259336v145.63555555a24.27259221 24.27259221 0 0 1-48.54518556 0v-145.63555555a24.27259221 24.27259221 0 0 1 24.27259334-24.27259336z m-388.36148224 48.54518557a48.54518557 48.54518557 0 1 0-97.09036998 0 48.54518557 48.54518557 0 0 0 97.09036998 0z m194.18074112 0a48.54518557 48.54518557 0 1 0-97.09036998 0 48.54518557 48.54518557 0 0 0 97.09036998 0z"/></svg>`,
  },
]

/** 「插入模板」（T-120⑤c 编辑器入口）的图标：模板文件形（折角页 + 两行正文），fill 走 currentColor */
const ICON_TEMPLATE = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1024 1024" fill="currentColor"><path d="M671.9 87.8H228.3c-25.1 0-45.5 20.4-45.5 45.5v757.4c0 25.1 20.4 45.5 45.5 45.5h567.4c25.1 0 45.5-20.4 45.5-45.5V257.1zm-36.6 55.9l151.5 151.5H635.3zm115.9 738H237.3V142.3h343.5v207.4c0 15.1 12.3 27.3 27.3 27.3h143.1zM341.4 497.5h341.2v54.6H341.4zm0 137.3h341.2v54.6H341.4zm0 137.3h205.1v54.6H341.4z"/></svg>`

/** 合并色钮图标 = 字体颜色和背景颜色.svg（app/public，负责人供图）原样内联；fill 走 currentColor 适配深色 */
const ICON_PALETTE = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 1024 1024" fill="currentColor"><path d="M182.034 872.396l283.734-740h106.703l301.813 740H762.721l-85.422-224H366.752l-81.031 224H182.034z m212.562-304h251.89l-77.219-204.844c-23.844-62.172-41.516-113.563-53.047-154.156-9.516 47.656-22.765 94.906-39.765 141.75l-81.859 217.25z"/></svg>`
const ALIGN_ICONS: Record<string, string> = {
  center: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16M7 10h10M4 14h16M7 18h10"/></svg>`,
  right: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16M10 10h10M4 14h16M10 18h10"/></svg>`,
}

/** 按内容在文档里找回一段文字的位置（AI 写作等待确认期间文档被改过时用）；找不到返回 null */
function findText(view: EditorView, text: string): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null
  view.state.doc.descendants((node, pos) => {
    if (found || !node.isTextblock) return false
    const at = node.textContent.indexOf(text)
    if (at >= 0) found = { from: pos + 1 + at, to: pos + 1 + at + text.length }
    return !found
  })
  return found
}

/** 搜索命中定位意图（SRCH-FULL-02）：先登记、编辑器就绪即消费——openPath 的 Promise 链
 *  快不过新编辑器的异步创建，纯事件会丢；同笔记已开（不重建）时经 `nova:goto-term` 直达 */
let pendingGoto: { path: string; term: string } | null = null
/** 登记一次「打开笔记后定位到命中词」的意图（命令面板打开命中笔记时调用，T-148 起 SearchDialog 已并入面板） */
export function queueSearchGoto(path: string, term: string): void {
  pendingGoto = path && term ? { path, term } : null
}

export interface MarkdownEditorHandle {
  /** 立即序列化并上报当前文档，返回 Markdown（切标签 / 关标签 / Ctrl+S / 切库前调用） */
  flush: () => Promise<string>
  /** 把焦点交给当前编辑器（右列焦点请求落在已显示文档、无重建时用）；未就绪时静默 */
  focusNow: () => void
  /**
   * 同步落盘基线（ADR-047 保存时格式化）：格式化写盘后调用，编辑器把这次外来的改写记为基线，
   * 不当作新的用户编辑；正在显示的未格式化正文在下一次真实修改时按原样上报，保存时再次格式化。
   */
  syncBaseline: (markdown: string) => void
  /**
   * 把块 Markdown 解析后插入文档末尾（T-88 跨文档块移动的落点）；走编辑器事务，可撤销。
   * 返回 false = 编辑器未就绪，块没进文档——调用方必须提示重试，不得改走直写盘（会盖掉编辑器内容）。
   */
  appendBlock: (md: string) => boolean
  /**
   * 光标处插入一行待办勾选行 `- [ ] `（T-152 快捷键 / 命令面板入口）：光标在列表项里 = 同级
   * 延续，空段落 = 整行换成任务行，其余 = 当前块后追加。走文档模型事务（可撤销），落盘沿
   * 保存链。返回 false = 编辑器未就绪，没插入。
   */
  insertTodo: () => boolean
}

interface Props {
  path: string
  /** 变化时强制重建编辑器（外部写入：恢复版本） */
  rebuildKey: string
  markdown: string
  notes: NoteRef[]
  /** 当前知识库根（ADR-058 图片管线：粘贴落盘 / 工具条替换删除 / nova-asset 归一）；缺省 = 无图片能力 */
  root?: string
  /** 粘贴图片策略（设置 paste_image_policy；2026-12-09 修订：内联档撤除，只余 local/picgo） */
  pastePolicy?: 'local' | 'picgo'
  /** 删除方式（工具条删除按它落盘：trash / permanent） */
  deleteMode?: 'trash' | 'permanent'
  /** 双链书写格式（设置 link_format）：[[ 补全的插入产出 */
  linkFormat?: LinkFormat
  /** 对话框内实时预览（T-42，设置 editor_dialog_preview）：插入链接/图片对话框输入地址时下方实时渲染 */
  dialogPreview?: boolean
  /** 装载完成后把焦点交给正文（用户主动导航过来时），接着就能直接输入 */
  autoFocus?: boolean
  /** 仅在文档真的变化后调用；未编辑的编辑器绝不调用 */
  onChange: (markdown: string) => void
  /** 序列化失败时上报（store 置保存错误态并拦截切换）；不上报的话编辑会静默丢失（B1） */
  onSerializeError?: (err: unknown) => void
  /** 报过错之后首次序列化成功时上报（store 解除拦截）；撤销触发格式后内容未变、onChange 不发，必须走这条通道 */
  onSerializeOk?: () => void
  /**
   * AI 写作（选中文字时 Crepe 工具条上的「总结 / 润色 / 对话」）：返回用户在 Diff 里
   * 确认之后的文字，null = 取消。kind = custom 时 instruction 是用户输入的指令。
   * 没有这个属性就不显示这些按钮。确认之前编辑器不做任何改动，所以也不会写盘（ADR-021）。
   */
  onAiWrite?: (kind: AiWriteKind, text: string, instruction?: string) => Promise<string | null>
  /** 补全里选择「新建」时创建笔记并返回打开路径 */
  onCreateNote?: (title: string) => Promise<string | null>
  onOpenNote?: (path: string) => void
  /** 点击双链按标题打开目标笔记 */
  onOpenByTitle?: (title: string) => void
  /** 瞬时提示（图片管线的报错文案与回执，store toast） */
  onToast?: (text: string) => void
}

interface Sug {
  query: string
  alias: string
  items: { title: string; dir: string }[]
  /** 非空 = 新建笔记项（值为待建标题） */
  createTitle: string
  idx: number
  x: number
  y: number
}

/** 补全最多列这么多候选 */
const SUG_LIMIT = 10

interface EditorApi {
  flush: () => string
  /** 外部改写落盘内容（保存时格式化）后同步序列化基线 */
  syncBaseline: (markdown: string) => void
  gotoHeading: (text: string) => void
  gotoTag: (needle: string) => void
  /** 搜索命中定位：选中该词的首处命中并滚到居中（SRCH-FULL-02）。
   *  返回是否真的尝试过（编辑器就绪）——没就绪时调用方要留着 pendingGoto 稍后再试 */
  gotoTerm: (term: string) => boolean
}

/** 变更上报节流：最多每 300ms 序列化一次 */
const REPORT_INTERVAL = 300
/** 滚动高亮：标题顶边越过滚动容器顶边多少像素后算作当前标题 */
const ACTIVE_HEADING_OFFSET = 24
/** Milkdown 会把字面 [[ ]] 转义成 \[ \]；落盘前反转义，保证文件里直接是 [[笔记名]] */
const ESCAPED_BRACKETS = /\\([[\]])/g
const CHANGE_KEY = new PluginKey('NOVA_CHANGE_TRACK')
const HEADING_SELECTOR = '.ProseMirror :is(h1, h2, h3, h4, h5, h6)'
const ASSET_KEY = new PluginKey('NOVA_ASSET_SRC')
/** 当前知识库根（App 换库时更新）：图片 src 归一与 html 图片渲染都要拼 nova-asset URL */
let assetRoot = ''
export function setAssetRoot(root: string): void {
  assetRoot = root
}

/** 库内相对图片 src → nova-asset 协议 URL（ADR-058 裁定 1：单点收口，已带协议来源的不动） */
const normalizeImages = $prose(
  () =>
    new Plugin({
      key: ASSET_KEY,
      appendTransaction: (trs, _old, next) => {
        if (!assetRoot) return null
        const init = trs.some(tr => tr.getMeta(ASSET_KEY) === 'init')
        // 只在有内容变化（replace 步骤）或装载归一时扫描；纯选区事务零开销
        if (!init && !trs.some(tr => tr.steps.some(s => 'slice' in s))) return null
        const tr = next.tr
        next.doc.descendants((node, pos) => {
          const src = String(node.attrs.src ?? '')
          if ((node.type.name === 'image' || node.type.name === 'image-block') && isRelativeImageSrc(src)) {
            // 属性替换不改变节点尺寸：doc 坐标全程有效
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: toAssetUrl(src) })
          }
          return true
        })
        return tr.docChanged ? tr : null
      },
    }),
)

/** 宽度拖拽产物的严格形状：`<img src="..." width="...">`，src 限 URL 安全字符集——其余 html 值保持原生文本渲染 */
const IMG_HTML_RE = /^<img src="([a-zA-Z0-9_/.%?=&:#-]+)"(?: width="(\d{1,4})")?>$/

/** html 节点里的宽度图按真实 <img> 渲染（ADR-058：仅拖拽过的图产生内联 HTML，重开文档宽度保留且所见即图） */
const novaHtmlImg = htmlSchema.extendSchema(prev => ctx => {
  const base = prev(ctx)
  return {
    ...base,
    toDOM: (node: PmNode) => {
      const value = String(node.attrs.value ?? '')
      const m = IMG_HTML_RE.exec(value)
      if (!m) return base.toDOM?.(node) ?? ['span', { 'data-type': 'html', 'data-value': value }, value]
      const span = document.createElement('span')
      span.dataset.type = 'html'
      span.dataset.value = value
      const img = document.createElement('img')
      img.src = isRelativeImageSrc(m[1]) && assetRoot ? toAssetUrl(m[1]) : m[1]
      if (m[2]) {
        img.setAttribute('width', m[2])
        img.style.width = `${m[2]}px`
      }
      span.appendChild(img)
      return span
    },
  }
})

/** image-block 序列化会把未调整的图带比例 alt（`![1.00](x.png)`）；落盘前洗成 `![](x.png)`（PRD 形状，
 * 纯数字 alt 才是比例产物，用户手写的文字 alt 不动） */
const RATIO_ALT = /!\[\d+(?:\.\d+)?\]/g

/** 最近的纵向滚动容器；编辑器自身不滚动，滚动发生在 App 的外层容器 */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY
    if (oy === 'auto' || oy === 'scroll') return p
  }
  return null
}

/**
 * Milkdown Crepe 编辑器：随笔记切换重建实例；[[ 补全；变更事件驱动上报（无轮询）。
 * 切换路径 / 关标签前由 App 先 `await ref.flush()`；销毁时不再上报 ——
 * 那一刻 App 可能已经换了活动路径，迟到的正文会被写进另一篇笔记。
 */
export const MarkdownEditor = forwardRef<MarkdownEditorHandle, Props>(function MarkdownEditor(
  { path, rebuildKey, markdown, notes, root, pastePolicy, deleteMode, linkFormat, dialogPreview, autoFocus, onChange, onSerializeError, onSerializeOk, onCreateNote, onOpenNote, onOpenByTitle, onAiWrite, onToast },
  ref,
) {
  const rootRef = useRef<HTMLDivElement>(null)
  // autoFocus 经 ref 读：请求可能在编辑器创建之后才翻转（右列焦点请求的 effect 晚于子组件装载），
  // 闭包里的 prop 会一直是创建时刻的旧值
  const autoFocusRef = useRef(autoFocus)
  autoFocusRef.current = autoFocus
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onSerializeErrorRef = useRef(onSerializeError)
  onSerializeErrorRef.current = onSerializeError
  const onSerializeOkRef = useRef(onSerializeOk)
  onSerializeOkRef.current = onSerializeOk
  const onAiWriteRef = useRef(onAiWrite)
  onAiWriteRef.current = onAiWrite
  /** 当前这份编辑器对应的 ProseMirror 视图；只在创建之后、销毁之前有值 */
  const viewRef = useRef<EditorView | null>(null)
  const notesRef = useRef(notes)
  notesRef.current = notes
  const onCreateRef = useRef(onCreateNote)
  onCreateRef.current = onCreateNote
  const onOpenRef = useRef(onOpenNote)
  onOpenRef.current = onOpenNote
  const onOpenTitleRef = useRef(onOpenByTitle)
  onOpenTitleRef.current = onOpenByTitle
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast
  /** 图片工具条的活动目标（ADR-058）：pos/size 为文档坐标，rel = 库内相对路径（data: 图不出工具条）；img 供宽度拖拽直接改样式 */
  const [imgBar, setImgBar] = useState<{ pos: number; size: number; rel: string; src: string; x: number; y: number; w: number; h: number; img: HTMLImageElement } | null>(null)
  /** 宽度拖拽的会话：句柄 pointerdown 起记，pointerup 落成内联 HTML（仅拖拽过的图产生 HTML） */
  const dragRef = useRef<{ startX: number; startW: number; img: HTMLImageElement; bar: { pos: number; src: string }; width: number } | null>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  /** 「替换」要改指的文档位置（隐藏 file input 与工具条目标解耦；波 C 语义 = 写新文件 + 本处引用改指向） */
  const replacePosRef = useRef<number | null>(null)
  /** 「修改路径」的内联输入（波 C）：把 pos 处引用改指到输入的库内相对路径 */
  const [pathEdit, setPathEdit] = useState<{ pos: number; value: string; x: number; y: number } | null>(null)
  /** 当前这份编辑器的即时操作；未就绪或已销毁时为 null */
  const apiRef = useRef<EditorApi | null>(null)
  /** 发起 AI 写作时的选区；确认之后按它替换 */
  const aiSelection = useRef<{ from: number; to: number; text: string; plain: string } | null>(null)
  /** 当前这份编辑器的 Markdown 解析与序列化；AI 写作替换选区时用 */
  const parserRef = useRef<((markdown: string) => PmNode) | null>(null)
  const serializerRef = useRef<((node: PmNode) => string) | null>(null)
  /** Crepe 工具条的 AI 按钮入口；onRun 在编辑器构建时注册，借 ref 拿到最新实现 */
  const aiRunRef = useRef<(kind: AiWriteKind, view: EditorView) => void>(() => {})
  /** 调色板 / 对齐入口（同上） */
  const paletteRef = useRef<(view: EditorView) => void>(() => {})
  const alignRef = useRef<(align: 'center' | 'right', view: EditorView) => void>(() => {})
  /** 浮动调色板 / AI 对话输入框的位置（视口坐标） */
  const [palette, setPalette] = useState<{ x: number; y: number } | null>(null)
  const paletteBoxRef = useRef<HTMLDivElement | null>(null)
  // 点外部收起色板：色板内与合并色钮本身除外（钮上再点走 onRun 的 toggle 收起）
  useEffect(() => {
    if (!palette) return
    const close = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (paletteBoxRef.current?.contains(t) || t?.closest?.('[data-toolbar-item="nova-palette"]')) return
      setPalette(null)
    }
    document.addEventListener('mousedown', close, true)
    return () => document.removeEventListener('mousedown', close, true)
  }, [palette])
  /** 划线批注（T-53）：选区非空且非输入态时，正文右缘浮出「批注」pin */
  const [annoPin, setAnnoPin] = useState<{ x: number; y: number; quote: string } | null>(null)
  /** 批注输入浮卡的草稿（null = 关闭）；quote 在 pin 点击 / Ctrl+Shift+M 时刻定格 */
  const [annoDraft, setAnnoDraft] = useState<{ quote: string } | null>(null)
  // 经 ref 给下面的选区跟踪读：浮卡开着时不再动 pin（也免掉打字期间的无谓重渲染）
  const annoDraftRef = useRef(annoDraft)
  annoDraftRef.current = annoDraft
  // 选区跟踪：selectionchange → rAF 后取 PM 选区（编辑器持有焦点、非输入态、非空才出 pin）
  useEffect(() => {
    let frame = 0
    const compute = () => {
      frame = 0
      if (annoDraftRef.current) return
      const view = viewRef.current
      if (!view || view.isDestroyed || !view.hasFocus() || view.composing) {
        setAnnoPin(p => (p ? null : p))
        return
      }
      const { from, to } = view.state.selection
      const quote = from === to ? '' : view.state.doc.textBetween(from, to, '\n').trim()
      if (!quote) {
        setAnnoPin(p => (p ? null : p))
        return
      }
      const at = view.coordsAtPos(from)
      const next = {
        x: Math.min(view.dom.getBoundingClientRect().right + 12, window.innerWidth - 36),
        y: Math.max(8, Math.min(at.top, window.innerHeight - 36)),
        quote,
      }
      setAnnoPin(p => (p && p.x === next.x && p.y === next.y && p.quote === next.quote ? p : next))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(compute)
    }
    document.addEventListener('selectionchange', schedule)
    return () => {
      document.removeEventListener('selectionchange', schedule)
      cancelAnimationFrame(frame)
    }
  }, [])
  // 快捷键 Ctrl+Shift+M：呼出当前选区的批注输入（无选区时不动）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || e.metaKey || !e.ctrlKey || !e.shiftKey) return
      if (e.key !== 'm' && e.key !== 'M') return
      const view = viewRef.current
      if (!view || view.isDestroyed) return
      const { from, to } = view.state.selection
      const quote = from === to ? '' : view.state.doc.textBetween(from, to, '\n').trim()
      if (!quote) return
      e.preventDefault()
      setAnnoDraft({ quote })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // 换文档重建：划线 pin 与未保存的批注草稿随旧文档作废
  useEffect(() => {
    setAnnoPin(null)
    setAnnoDraft(null)
  }, [path, rebuildKey])
  // FloatCard 以 onClose 为 effect 依赖（挂载聚焦 / 外点关闭监听）：传稳定引用，避免每次渲染重跑
  const closeAnnoDraft = useCallback(() => setAnnoDraft(null), [])
  const [aiInput, setAiInput] = useState<{ x: number; y: number } | null>(null)
  // 浮层输入框外点即收（1214 修复 #5）：AI 指令与图片路径两个胶囊浮层，点胶囊外任意空白收起，
  // 与「有没有输入内容」解耦；Esc 各自已有。capture 与调色板外点同款，抢在其它全局处理器前
  useEffect(() => {
    if (!aiInput && !pathEdit) return
    const close = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest?.('[data-nova-float-input]')) return
      setAiInput(null)
      setPathEdit(null)
    }
    document.addEventListener('mousedown', close, true)
    return () => document.removeEventListener('mousedown', close, true)
  }, [aiInput, pathEdit])
  const markdownRef = useRef(markdown)
  markdownRef.current = markdown
  const [sug, setSug] = useState<Sug | null>(null)
  const sugRef = useRef<Sug | null>(null)
  sugRef.current = sug
  const linkFormatRef = useRef<LinkFormat>(linkFormat ?? 'wiki')
  linkFormatRef.current = linkFormat ?? 'wiki'
  const pastePolicyRef = useRef(pastePolicy ?? 'local')
  /** 对话框内实时预览开关：预览注入器经回调实时读，开关切换不需要重建编辑器 */
  const dialogPreviewRef = useRef(dialogPreview ?? false)
  dialogPreviewRef.current = dialogPreview ?? false
  pastePolicyRef.current = pastePolicy ?? 'local'
  const deleteModeRef = useRef(deleteMode ?? 'trash')
  deleteModeRef.current = deleteMode ?? 'trash'
  const vaultRootRef = useRef(root ?? '')
  vaultRootRef.current = root ?? ''
  const docPathRef = useRef(path)
  docPathRef.current = path

  /** 在光标处插入一段 Markdown 并按解析器成节点（粘贴图片用：`![](rel)` 直接入图，不留原文） */
  const insertMarkdownNodes = useCallback((md: string) => {
    const view = viewRef.current
    const parser = parserRef.current
    if (!view || !parser) return
    const { from, to } = view.state.selection
    const tr = view.state.tr.replaceRange(from, to, Slice.maxOpen(parser(md).content))
    view.dispatch(tr)
    view.focus()
  }, [])

  /** 光标处插入待办勾选行（T-152）：schema 直构 `bullet_list > list_item(checked:false) > 段落`，
   * 不走 remark 解析（空任务行的解析形状依赖 remark 细节；纯文本插入会被序列化转义）。
   * 列表项光标 = 同级延续；空段落整行换；其余当前块后追加。可撤销事务，光标落进新任务行 */
  const insertTodo = useCallback((): boolean => {
    const view = viewRef.current
    if (!view || view.isDestroyed) return false
    const schema = view.state.schema
    const itemType = schema.nodes.list_item
    const listType = schema.nodes.bullet_list
    if (!itemType || !listType) return false
    const item = itemType.create({ checked: false }, schema.nodes.paragraph.create())
    const list = listType.create(null, item)
    const { $from } = view.state.selection
    const tr = view.state.tr
    // 列表延续：光标在任意深度的列表项里 → 同级追加任务项（新项段落内容位 = at+2）
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type === itemType) {
        const at = $from.after(d)
        tr.insert(at, item)
        tr.setSelection(TextSelection.create(tr.doc, at + 2))
        view.dispatch(tr.scrollIntoView())
        view.focus()
        return true
      }
    }
    // 块级：顶层空段落整行换成任务列表，否则块后追加（新行段落内容位 = 落点+3）
    const start = $from.before(1)
    const end = $from.after(1)
    const emptyBlock = $from.depth === 1 && $from.node(1).type === schema.nodes.paragraph && $from.node(1).content.size === 0
    if (emptyBlock) tr.replaceWith(start, end, list)
    else tr.insert(end, list)
    tr.setSelection(TextSelection.create(tr.doc, (emptyBlock ? start : end) + 3))
    view.dispatch(tr.scrollIntoView())
    view.focus()
    return true
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      // 编辑器还没建好时，当前文档就是传入的 markdown
      flush: async () => apiRef.current?.flush() ?? markdownRef.current,
      focusNow: () => viewRef.current?.focus(),
      syncBaseline: md => apiRef.current?.syncBaseline(md),
      // 光标处插入一段 Markdown（六项打磨：预览视图的「插入相对路径链接」）；编辑器未就绪时忽略
      insertMarkdown: (text: string) => {
        const view = viewRef.current
        if (!view || !text) return
        const { from, to } = view.state.selection
        const tr = view.state.tr.insertText(text, from, to)
        tr.setSelection(TextSelection.create(tr.doc, from + text.length))
        view.dispatch(tr)
        view.focus()
      },
      // T-88：块 Markdown 解析后插入文档末尾（跨文档块移动落点）；未就绪返回 false，绝不静默丢块
      appendBlock: (md: string): boolean => {
        const view = viewRef.current
        const parser = parserRef.current
        if (!view || view.isDestroyed || !parser) return false
        try {
          view.dispatch(view.state.tr.insert(view.state.doc.content.size, parser(md).content).scrollIntoView())
        } catch {
          return false
        }
        view.focus()
        return true
      },
      // T-152：光标处插入待办勾选行（快捷键 new-todo 与命令面板同入口）
      insertTodo,
    }),
    [insertTodo],
  )

  // 已知标题变化 → 已解析 / 未解析样式随之更新
  useEffect(() => setWikiTitles(notes.map(n => n.title)), [notes])

  // 大纲跳转：`nova:goto-heading`（detail = 标题文本）→ 滚动到该标题并短暂高亮；
  // 标签跳转：`nova:goto-tag`（detail = 「#标签」）→ 滚动到标签所在行并尽量居中
  useEffect(() => {
    const onGoto = (e: Event) => apiRef.current?.gotoHeading((e as CustomEvent<string>).detail)
    const onGotoTag = (e: Event) => apiRef.current?.gotoTag((e as CustomEvent<string>).detail)
    const onGotoTerm = (e: Event) => {
      const d = (e as CustomEvent<{ path: string; term: string }>).detail
      if (d.path !== docPathRef.current) return
      // gotoTerm 返回是否真的尝试过：没就绪（正在创建）时留着 pendingGoto 给 create() 完成回调消费
      if (apiRef.current?.gotoTerm(d.term)) pendingGoto = null
    }
    window.addEventListener('nova:goto-heading', onGoto)
    window.addEventListener('nova:goto-tag', onGotoTag)
    window.addEventListener('nova:goto-term', onGotoTerm)
    return () => {
      window.removeEventListener('nova:goto-heading', onGoto)
      window.removeEventListener('nova:goto-tag', onGotoTag)
      window.removeEventListener('nova:goto-term', onGotoTerm)
    }
  }, [])

  /**
   * 滚动高亮：当前标题 = 顶边已越过滚动容器上沿（留 24px）的最后一个标题，
   * 广播为 `nova:active-heading`（detail = { index, text }），OutlineFloat 悬浮大纲据此高亮。
   * scroll 不冒泡，用捕获阶段一次接到任意祖先容器的滚动。
   */
  const reportRef = useRef<() => void>(() => {})
  useEffect(() => {
    let frame = 0
    let last = -2
    const compute = () => {
      frame = 0
      const root = rootRef.current
      if (!root) return
      const headings = root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)
      let index = -1
      if (headings.length) {
        const scroller = scrollParent(root)
        const top = (scroller ? scroller.getBoundingClientRect().top : 0) + ACTIVE_HEADING_OFFSET
        headings.forEach((h, i) => {
          if (h.getBoundingClientRect().top <= top) index = i
        })
        index = Math.max(index, 0)
      }
      if (index === last) return
      last = index
      window.dispatchEvent(
        new CustomEvent('nova:active-heading', { detail: { index, text: headings[index]?.textContent ?? '' } }),
      )
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(compute)
    }
    // 编辑器重建后强制重报一次：序号可能没变，但已经是另一篇文档
    reportRef.current = () => {
      last = -2
      schedule()
    }
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      cancelAnimationFrame(frame)
      reportRef.current = () => {}
    }
  }, [])

  const closeSug = useCallback(() => setSug(null), [])

  /**
   * 删除光标前 n 个字符并把 text 插到原处（PM 事务）：wiki-hide 装饰会把文本切成多个 DOM span，
   * execCommand 的插入点会被骗到 ]] 之前（双链光标 N2）；走文档坐标的事务插入，
   * 并显式把选区放到插入文本末尾之后 —— 之后继续输入的文字落在链接外。
   * `parse` 为 true 时经解析器入节点（md 链接必须如此：纯文本里的 `(...)` 会被序列化转义括号，
   * 落盘不可解析；wiki 双链保持纯文本——胶囊是装饰，源码即原文）。
   */
  const replaceBefore = useCallback((n: number, text: string, parse = false) => {
    const view = viewRef.current
    if (!view) return
    const { from, to, cursorAfter } = wikiInsertRange(view.state.selection.from, n, text)
    if (!parse) {
      const tr = view.state.tr.insertText(text, from, to)
      tr.setSelection(TextSelection.create(tr.doc, cursorAfter))
      view.dispatch(tr)
      view.focus()
      return
    }
    const parser = parserRef.current
    if (!parser) return
    const parsed = parser(text)
    const tr = view.state.tr.replaceRange(from, to, Slice.maxOpen(parsed.content))
    tr.setSelection(TextSelection.create(tr.doc, from + parsed.textContent.length))
    view.dispatch(tr)
    view.focus()
  }, [])

  const choose = useCallback(
    (item: { title: string }) => {
      const s = sugRef.current
      if (!s) return
      // 双链书写格式（ADR-058 验收 4）：按设置产出 [[ ]] 或 [文字](目标.md)；解析双格式兼容
      replaceBefore(s.query.length + 2, formatLinkInsert(item.title, s.alias, linkFormatRef.current), linkFormatRef.current === 'md')
      setSug(null)
    },
    [replaceBefore],
  )

  const chooseCreate = useCallback(async () => {
    const s = sugRef.current
    if (!s || !s.createTitle) return
    replaceBefore(s.query.length + 2, formatLinkInsert(s.createTitle, '', linkFormatRef.current), linkFormatRef.current === 'md')
    setSug(null)
    const created = await onCreateRef.current?.(s.createTitle)
    if (created) onOpenRef.current?.(created)
  }, [replaceBefore])

  // [[ 触发检测：光标所在文本节点向前扫描
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const detect = () => {
      const sel = window.getSelection()
      const node = sel?.anchorNode
      if (!sel || !sel.rangeCount || !node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) {
        setSug(prev => (prev ? null : prev))
        return
      }
      const text = node.textContent ?? ''
      const off = sel.anchorOffset
      const m = text.slice(0, off).match(/\[\[([^\]\n]*)$/)
      if (!m) {
        setSug(prev => (prev ? null : prev))
        return
      }
      const query = m[1]
      const [target, alias] = query.split('|')
      const trimmed = target.trim()
      const items = rankNotes(notesRef.current, trimmed, SUG_LIMIT)
      // 列表里有同名标题（或标题本身不含查询词，命中来自路径）时显示目录，避免同名笔记无法区分
      const seen = new Set<string>()
      const dup = new Set<string>()
      for (const it of items) {
        if (seen.has(it.title)) dup.add(it.title)
        seen.add(it.title)
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      setSug(prev => ({
        query,
        alias: alias ?? '',
        items: items.map(it => ({
          title: it.title,
          // 空串 = 不展示目录
          dir: it.dir && (dup.has(it.title) || !it.title.toLowerCase().includes(trimmed.toLowerCase())) ? it.dir : '',
        })),
        createTitle: items.length === 0 && trimmed ? trimmed : '',
        idx: prev && prev.query === query ? Math.min(prev.idx, Math.max(0, items.length - 1)) : 0,
        x: rect.left,
        y: rect.bottom,
      }))
    }
    const onKey = (e: KeyboardEvent) => {
      // 中文输入法合成期间的按键不拦截（Enter 是确认候选词，不是选补全）
      if (e.isComposing || e.keyCode === 229) return
      const s = sugRef.current
      if (!s) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        const max = s.items.length + (s.createTitle ? 1 : 0) - 1
        setSug(p => p && { ...p, idx: Math.min(p.idx + 1, Math.max(0, max)) })
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSug(p => p && { ...p, idx: Math.max(p.idx - 1, 0) })
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const picked = s.idx < s.items.length ? s.items[s.idx] : null
        if (picked) choose(picked)
        else if (s.createTitle) chooseCreate()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        closeSug()
      }
    }
    const onInput = () => {
      // 全角括号识别（N3）：中文输入法下敲 [[ 出来的是【【，定稿后自动换成 [[，随后走既有前扫。
      // 转换必须在 PM 把 DOM 变更同步进 state 之后（MutationObserver 是微任务，input 事件里
      // view.state 还没变），所以推迟到宏任务；IME 合成期不动（还没定稿）
      const view = viewRef.current
      if (view && !view.composing) {
        setTimeout(() => {
          const v = viewRef.current
          // 期间可能切文档销毁了实例；view 已被卸载就不再动
          if (!v || v.isDestroyed) return
          const ranges: [number, number][] = []
          v.state.doc.descendants((node, pos, parent) => {
            if (!node.isText || !node.text || !parent) return
            if (parent.type.name === 'code_block' || node.marks.some(m => m.type.name === 'inlineCode')) return
            for (const [a, b] of findFullwidthDouble(node.text)) ranges.push([pos + a, pos + b])
          })
          if (!ranges.length) return
          const tr = v.state.tr
          // 倒序替换：位置都是原文档坐标，先改后面的不挪动前面的
          for (let i = ranges.length - 1; i >= 0; i--) tr.insertText('[[', ranges[i][0], ranges[i][1])
          v.dispatch(tr)
          // 换出的 [[ 接既有前扫：重新给出双链建议（选区经事务映射，仍在插入点之后）
          detect()
        }, 0)
      }
      detect()
    }
    const onClick = (e: MouseEvent) => {
      closeSug()
      // 网页链接出口（链接路由 PRD §0.7）：编辑器里的 http(s) 锚一律经 openLink 单口（Shift 反转口子），
      // 应用内零导航；库内 .md 链接不在此拦截（走 editorWiki 胶囊链路）
      const anchor = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (anchor && /^https?:\/\//i.test(anchor.getAttribute('href') ?? '')) {
        e.preventDefault()
        void openLink(anchor.getAttribute('href')!, getState().settings, e.shiftKey)
        return
      }
      // 图片工具条（ADR-058 / 波 C 菜单）：点击图片弹出（data: 图无文件可操作，不出）；点空白处收起
      const img = (e.target as HTMLElement | null)?.closest?.('img')
      const view = viewRef.current
      if (!img || !view || view.isDestroyed || !view.dom.contains(img)) {
        setImgBar(null)
        setPathEdit(null)
        return
      }
      const pos = view.posAtDOM(img, 0)
      const $p = view.state.doc.resolve(pos)
      let node = $p.nodeAfter
      if (!node || !(node.type.name === 'image' || node.type.name === 'image-block')) node = $p.parent
      if (!node || !(node.type.name === 'image' || node.type.name === 'image-block')) {
        setImgBar(null)
        return
      }
      const src = String(node.attrs.src ?? '')
      const rel = decodeAssetUrl(src)
      if (rel === src && !isRelativeImageSrc(src)) {
        setImgBar(null)
        return
      }
      const rect = img.getBoundingClientRect()
      setImgBar({ pos, size: node.nodeSize, rel, src, x: rect.left, y: rect.top, w: rect.width, h: rect.height, img: img as HTMLImageElement })
    }
    root.addEventListener('input', onInput)
    root.addEventListener('keydown', onKey, true)
    root.addEventListener('click', onClick)
    return () => {
      root.removeEventListener('input', onInput)
      root.removeEventListener('keydown', onKey, true)
      root.removeEventListener('click', onClick)
    }
  }, [choose, closeSug, chooseCreate])

  // ---------- ADR-058 图片管线：粘贴落盘 / 工具条动作 / 宽度拖拽 ----------

  /** 粘贴图片落盘（ADR-058 波 C + T-48）：local 档写设置的图片存储目录（内容哈希去重）；picgo 档经官方 PicGo 插件上传图床并回链 */
  useEffect(() => {
    const rootEl = rootRef.current
    if (!rootEl) return
    const onPaste = (e: ClipboardEvent) => {
      const vault = vaultRootRef.current
      if (!vault) return
      const file = [...(e.clipboardData?.files ?? [])].find(f => f.type.startsWith('image/'))
      if (!file) return
      e.preventDefault()
      if (pastePolicyRef.current === 'picgo') {
        const upload = picgoUploader()
        if (!upload) {
          // 装配层未注册（理论不可达，bundled 常驻）：保持历史行为——提示即止，不落盘
          onToastRef.current?.('PicGo 图床由官方插件提供，本版本暂未开放。')
          return
        }
        void upload(file)
          .then(url => insertMarkdownNodes(imageUrlMarkdown(url)))
          .catch(err => onToastRef.current?.(err instanceof Error ? err.message : String(err)))
        return
      }
      void fileToDataUrl(file)
        .then(url => backend.saveAttachment(vault, file.name || 'image.png', url.slice(url.indexOf(',') + 1)))
        .then(rel => insertMarkdownNodes(`![](${rel})`))
        .catch(err => onToastRef.current?.(`图片保存失败：${err instanceof Error ? err.message : String(err)}`))
    }
    rootEl.addEventListener('paste', onPaste)
    return () => rootEl.removeEventListener('paste', onPaste)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertMarkdownNodes])

  /** 工具条删除（ADR-058 验收 4）：他篇仍引用 → 仅移除本处节点并提示；无引用 → 按删除方式落盘 + 移除节点 */
  const removeImage = useCallback(async () => {
    const bar = imgBar
    if (!bar) return
    setImgBar(null)
    const vault = vaultRootRef.current
    let refs: number
    try {
      refs = await backend.attachmentRefCount(vault, bar.rel, docPathRef.current)
    } catch {
      // 病类 B（docs/error-handling.md）：引用数读取失败绝不能当 0 引用真删（静默产生悬空引用）——失败即中止保留文件
      onToastRef.current?.('无法确认图片引用数，已保留文件。')
      return
    }
    const removeNode = () => {
      if (!viewRef.current || viewRef.current.isDestroyed) return
      viewRef.current.dispatch(viewRef.current.state.tr.delete(bar.pos, bar.pos + bar.size))
    }
    if (refs > 0) {
      removeNode()
      onToastRef.current?.('该图片仍被其他笔记引用，已仅移除本处引用并保留文件。')
      return
    }
    try {
      if (deleteModeRef.current === 'permanent') await backend.deletePermanent(vault, bar.rel)
      else await backend.trashPath(vault, bar.rel)
      removeNode()
    } catch (err) {
      onToastRef.current?.(`删除失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [imgBar])

  /** 宽度拖拽收尾：节点替换为 `<img src width>` 内联 HTML（序列化原样落盘，ADR-058 字段表） */
  const finishDrag = useCallback(() => {
    const d = dragRef.current
    dragRef.current = null
    const view = viewRef.current
    if (!d || !view || view.isDestroyed) return
    const node = view.state.doc.nodeAt(d.bar.pos)
    const htmlType = view.state.schema.nodes.html
    if (!node || !htmlType) return
    const value = `<img src="${d.bar.src}" width="${Math.round(Math.min(Math.max(d.width, 48), 1280))}">`
    const htmlNode = htmlType.create({ value })
    // image-block 是块级节点：内联 html 节点包进段落承载；行内 image 原位替换
    const frag = node.type.name === 'image-block' ? view.state.schema.nodes.paragraph.create(null, htmlNode) : htmlNode
    view.dispatch(view.state.tr.replaceWith(d.bar.pos, d.bar.pos + node.nodeSize, frag))
    setImgBar(null)
  }, [])

  /** 把 pos 处的图片引用改指到新库内相对路径（「修改路径」与「替换」共用；工具条只对 image/image-block 弹出） */
  const repointImage = useCallback((pos: number, rel: string) => {
    const view = viewRef.current
    if (!view || view.isDestroyed) return
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { src: rel }))
  }, [])

  /** 工具条「替换」（波 C 语义）：选新图 → 写图片存储目录新文件（内容哈希命名）→ 本处引用改指向。
   *  他篇引用与旧文件不受影响（内容寻址不可变，旧图仍在原处） */
  const onReplacePicked = useCallback(async (file: File | null) => {
    const pos = replacePosRef.current
    if (!file || pos === null) return
    const vault = vaultRootRef.current
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result))
        r.onerror = () => reject(r.error ?? new Error('读取文件失败'))
        r.readAsDataURL(file)
      })
      const rel = await backend.saveAttachment(vault, file.name || 'image.png', url.slice(url.indexOf(',') + 1))
      repointImage(pos, rel)
      setImgBar(null)
    } catch (err) {
      onToastRef.current?.(`图片替换失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [repointImage])

  // 用 layout effect：清理与 props 变化在同一个同步提交里完成，切路径的瞬间 `destroyed`
  // 就已置位，不给迟到的定时器 / 失焦留下上报窗口。
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    let destroyed = false
    let ready = false
    let pending = false
    /** 本实例上报过序列化失败：恢复成功的那一次要通知 store 解除拦截 */
    let errReported = false
    let timer = 0
    // 基线取「创建后立即序列化」的结果而不是 markdown 入参：Crepe 会规范化源码
    //（* → -、补尾部空行等），拿入参当基线会在未编辑时把规范化结果写回磁盘。
    let last = markdown
    // frontmatter（ADR-047）：Crepe 不认识 YAML 头（`---` 会按主题分裂解析），剥下来由编辑器原样回挂，
    // 属性的呈现与编辑走文档面板；序列化结果 = 原 head + 正文序列化，Markdown 仍是事实来源
    const { head, body } = splitFrontmatter(markdown)
    const crepe = new Crepe({
      root,
      defaultValue: body,
      featureConfigs: {
        placeholder: { text: '开始输入，或输入 / 唤起指令' },
        // 代码块语言列表（PRD s19-1）：显式传入完整语言清单（@codemirror/language-data），选中即高亮
        'code-mirror': { languages: cmLanguages },
        // 块手柄「+」菜单加「插入模板」（T-120⑤c 编辑器入口）：crepe 默认组先建、config.buildMenu
        // 后跑（追加不覆盖），与命令面板同一实现（store.insertTemplateAtCursor）
        'block-edit': {
          // 手柄水平钳回编辑器列（DEFECT-D1 根因修）：crepe 用 floating-ui「left + offset」把手柄钉在
          // 内容左缘外侧，窄窗时落入文件树列被遮挡（不溢出视口故 flip 不触发）。仅当默认落点越过
          // 列容器（data-nova-content-col，App 列2 内容行）左缘 +8 时收紧 offset，其余恒 16
          //（修 D1-R 宽窗回归：root 贴内容不贴列，不能当锚）。窄窗 gutter(24) < 手柄宽时几何上必然
          // 与行首内容重叠，命中面由 editor.css 分层兜底（包裹层穿透、图标本体可点）。
          blockHandle: {
            getOffset: ({ active, blockDom }) => {
              const col = root.closest('[data-nova-content-col]')
              if (!col) return 16
              const blockLeft = active.el.getBoundingClientRect().left
              const handleWidth = blockDom.getBoundingClientRect().width
              const colLeft = col.getBoundingClientRect().left + 8
              const atDefault = blockLeft - 16 - handleWidth
              return atDefault >= colLeft ? 16 : blockLeft - colLeft - handleWidth
            },
          },
          buildMenu: builder => {
            const g = builder.addGroup('nova-insert', '插入')
            g.addItem('nova-template', {
              icon: ICON_TEMPLATE,
              label: '插入模板',
              onRun: () => void insertTemplateAtCursor(),
            })
          },
        },
        toolbar: {
          buildToolbar: builder => {
            // 内置的「Ask AI」走 Crepe 自己的弹层，接不到 Nova 的本地模型：移除，换成 Nova 的动作
            const fn = builder.getGroup('function')
            fn.group.items = fn.group.items.filter(i => i.key !== 'ai')
            const fmt = builder.addGroup('nova-format', '格式')
            fmt.addItem('nova-palette', {
              icon: ICON_PALETTE,
              label: '文字颜色与高亮',
              active: () => false,
              onRun: ctx => paletteRef.current(ctx.get(editorViewCtx)),
            })
            for (const a of ['center', 'right'] as const) {
              fmt.addItem(`nova-align-${a}`, {
                icon: ALIGN_ICONS[a],
                label: a === 'center' ? '居中' : '右对齐',
                active: () => false,
                onRun: ctx => alignRef.current(a, ctx.get(editorViewCtx)),
              })
            }
            const { addItem: addAi } = builder.addGroup('nova-ai', 'AI 写作')
            for (const a of AI_ACTIONS) {
              addAi(`nova-${a.kind}`, {
                icon: a.icon,
                label: a.label,
                active: () => false,
                onRun: ctx => aiRunRef.current(a.kind, ctx.get(editorViewCtx)),
              })
            }
          },
        },
      },
    })

    const serialize = () => {
      // ADR-058：nova-asset URL 是编辑器内的渲染形态，落盘前统一还原为库内相对路径（Markdown 仍是事实来源）
      const md = head + stripAssetUrls(crepe.getMarkdown().replace(ESCAPED_BRACKETS, '$1').replace(RATIO_ALT, '![]'))
      // 回归检查注入口，仅开发构建（回归检查由 Vite 开发服务器提供，DEV 为 true）：
      // 测试在此抛异常即可模拟序列化失败（Crepe 实例的 getMarkdown 是实例字段，原型替换拦不到）。
      // 生产构建里这行整体移除，发布版序列化路径上不残留任何可挂的钩子
      if (import.meta.env.DEV) window.__novaSerializeHook?.(md)
      return md
    }

    /** 立即序列化并上报；与上次上报值相同（未编辑）则不调用 onChange */
    const flush = (): string => {
      if (!ready || destroyed) return last
      window.clearTimeout(timer)
      pending = false
      let raw: string
      try {
        raw = serialize()
      } catch (err) {
        // 序列化失败绝不静默吞掉改动：保留 pending 按原退避重试，错误打到控制台，
        // 并上报 store 置「保存失败」（横幅 + 状态栏 + 切换拦截），不让状态栏继续显示「已保存」
        pending = true
        timer = window.setTimeout(flush, REPORT_INTERVAL * 4)
        console.error('[editor] 序列化失败，稍后重试', err)
        errReported = true
        onSerializeErrorRef.current?.(err)
        return last
      }
      // 序列化之后必须再判一次：编辑器可能在这次调度与执行之间被销毁
      if (!destroyed) {
        if (raw !== last) {
          last = raw
          onChangeRef.current(raw)
        }
        // 报过错之后首次成功：通知 store 解除拦截。内容没变（如撤销了触发格式）时
        // onChange 不会发，这条通道是唯一的解除机会
        if (errReported) {
          errReported = false
          onSerializeOkRef.current?.()
        }
      }
      return raw
    }
    const schedule = () => {
      if (pending || !ready) return
      pending = true
      timer = window.setTimeout(flush, REPORT_INTERVAL)
    }

    // per-tab UI 状态②（T-128）：光标/选区偏移随选区事务防抖记录（滚动由 App 的滚动容器记录）。
    // 恢复在装载完成处（create().then），这里只记。键 = 库根|路径（本 effect 里的 root 是 DOM 容器，
    // 库根走 vaultRootRef）
    const saveSel = () => {
      const v = viewRef.current
      if (!ready || !v || !vaultRootRef.current) return
      tabUiSave(vaultRootRef.current, path, { anchor: v.state.selection.anchor, head: v.state.selection.head })
    }
    // 拖柄拖动（Crepe BlockService → PM 原生 BlockDrag）：dropCursor 画出落点插入指示
    const dropCursorPlugin = $prose(() => dropCursor())
    // T-88：别篇文档拖来的块落进本编辑器时不走 PM 原生跨视图复制插入——块移动写盘与 AI 写盘
    // 同一红线（Diff 预览 + 确认），改派确认浮层（nova:block-drop → App）；同文档释放仍交 PM 原生重排
    const blockDropGate = $prose(
      () =>
        new Plugin({
          props: {
            handleDrop: (_view, event) => {
              const payload = decodeBlockDrag(event.dataTransfer?.getData(BLOCK_MIME) ?? null)
              if (!payload || payload.path === docPathRef.current) return false
              event.preventDefault()
              window.dispatchEvent(new CustomEvent('nova:block-drop', { detail: { targetPath: docPathRef.current, blockMd: payload.md } }))
              return true
            },
          },
        }),
    )
    // T-88 拖起会话：Crepe BlockService 在手柄上的 dragstart 先跑（设 view.dragging、text/plain 与
    // view.dom[data-dragging]），这里的 document 冒泡监听随后补写 Nova 负载（源路径 + 块 Markdown）。
    // 源块半透明不挂 JS：NodeSelection 本身让 PM 给块 DOM 加 ProseMirror-selectednode 且跨重绘保持，
    // 配合 data-dragging 用纯 CSS 表达（见 index.css）。手柄挂在编辑器 root 内，root.contains 判定来源实例。
    const onBlockDragStart = (e: DragEvent) => {
      const view = viewRef.current
      const root = rootRef.current
      if (!view || view.isDestroyed || !root || !e.dataTransfer) return
      const target = e.target instanceof Element ? e.target : null
      const handle = target?.closest('.milkdown-block-handle')
      if (!handle || !root.contains(handle)) return
      const dragging = view.dragging as { slice?: Slice; node?: { node: PmNode; from: number } } | null
      if (!dragging?.slice) return
      const blockNode = view.state.schema.topNodeType.create(null, dragging.node ? dragging.node.node : dragging.slice.content)
      try {
        const md = serializerRef.current?.(blockNode)
        if (md?.trim()) e.dataTransfer.setData(BLOCK_MIME, encodeBlockDrag({ path: docPathRef.current, md }))
      } catch {
        // 序列化失败：只剩 PM 原生 text/plain，跨文档释放落空；文档内重排不受影响
      }
    }
    document.addEventListener('dragstart', onBlockDragStart)
    // 块手柄吃点击的根因修（AC4 光标恢复实证）：窄窗钳制（getOffset）把手柄盖进行首 ~44px，
    // 手柄是 draggable Vue 浮层——PM 收不到 mousedown，段落开头点不进光标，记录/恢复随之错位。
    // 手柄自己的 mousedown 还会先派发一个退化 NodeSelection 并重排浮层，click 的 target 因此
    // 可能已不在手柄上（实测：mousedown 与 mouseup 的目标分流到共同祖先）——所以 mousedown
    // 捕获阶段只记「点过手柄 + 坐标」，click 到来时按坐标补落 PM 光标，不依赖 click 的 target。
    // 纯点击的终态恒为「点击处光标」；真实拖动不受影响（拖动后浏览器不派发 click，dragstart
    // 照常，T-88/T-120 复用）。「+」键点击照常开菜单，光标同段落，语义一致。
    let handlePress: { x: number; y: number } | null = null
    const onHandleMouseDown = (e: MouseEvent) => {
      const root = rootRef.current
      const target = e.target instanceof Element ? e.target : null
      const handle = target?.closest('.milkdown-block-handle')
      handlePress = handle && root && root.contains(handle) ? { x: e.clientX, y: e.clientY } : null
    }
    const onHandleClickThrough = () => {
      const press = handlePress
      handlePress = null
      const view = viewRef.current
      if (!press || !view || view.isDestroyed || destroyed) return
      // 点落在手柄按钮上，posAtCoords 的命中测试会被 pe:auto 的按钮截住解析不到正文：
      // 解析瞬间把整棵手柄子树设为 visibility:hidden（命中测试连子元素一起跳过），解析完即还原
      const handleEl = rootRef.current?.querySelector('.milkdown-block-handle') as HTMLElement | null
      const prevVis = handleEl?.style.visibility ?? ''
      if (handleEl) handleEl.style.visibility = 'hidden'
      let at: { pos: number; inside: number } | null = null
      try {
        at = view.posAtCoords({ left: press.x, top: press.y })
      } finally {
        if (handleEl) handleEl.style.visibility = prevVis
      }
      if (!at) return
      try {
        // 点落在手柄按钮宿主附近时 pos 可能不在文本上：near 钳回最近的可落光标位
        const $pos = view.state.doc.resolve(Math.max(0, Math.min(at.pos, view.state.doc.content.size)))
        view.dispatch(view.state.tr.setSelection(TextSelection.near($pos)))
        view.focus()
      } catch {
        // 坐标解析落在文档结构之外（罕见）：这次点击不落光标，交回默认行为
      }
    }
    rootRef.current?.addEventListener('mousedown', onHandleMouseDown, true)
    rootRef.current?.addEventListener('click', onHandleClickThrough)
    // 只订阅真实的文档变化（docChanged 事务）；失焦时立即序列化
    const changeTracker = $prose(
      () =>
        new Plugin({
          key: CHANGE_KEY,
          props: {
            handleDOMEvents: {
              blur: () => {
                flush()
                return false
              },
            },
          },
          // 不保存状态，只为在事务进入文档时拿到 docChanged / selectionSet 通知
          state: {
            init: () => null,
            apply: tr => {
              if (tr.selectionSet) saveSel()
              if (tr.docChanged) schedule()
              return null
            },
          },
        }),
    )
    // ADR-058：Milkdown 自带 upload 插件会把粘贴的图片文件用 blob URL 直插文档（落盘不可复现），
    // 置空它的 uploader——粘贴图片统一走 Nova 的管线（落盘 attachments/ 后按相对路径插入）
    crepe.editor.config(ctx => ctx.update(uploadConfig.key, prev => ({ ...prev, uploader: async () => [] })))
    crepe.editor.config(novaFormatConfig).use(novaHtmlImg).use(wikiDecorations).use(calloutDecorations).use(tocDecorations).use(footnoteJumpDecorations).use(mermaidDecorations).use(findDecorations).use(changeTracker).use(normalizeImages).use(novaFormat).use(dropCursorPlugin).use(blockDropGate)
    root.appendChild(Object.assign(document.createElement('style'), { textContent: novaFormatCss }))
    // T-42 对话框内实时预览：对话框是 Crepe 的 Vue 组件（悬浮层 / node view），装饰机制够不到，
    // DOM 级注入随开关实时生效；换文档重建时随本 effect 一并摘除
    const detachDialogPreview = attachDialogPreview(root, {
      enabled: () => {
        return dialogPreviewRef.current
      },
      // 库内相对图 → nova-asset URL（与正文渲染同一管线），其余原样
      resolveSrc: src => (isRelativeImageSrc(src) ? toAssetUrl(src) : src),
    })

    const gotoHeading = (text: string) => {
      if (!ready || destroyed) return
      const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
      // trim 匹配 + 同名标题取光标之后的第一个（匹配语义在 lib/jumpHeading.ts，有单测）
      const pos = findHeadingPos(view.state.doc, text, view.state.selection.head)
      if (pos === null) return
      // 选中标题（光标落到那里）；滚动必须显式走 DOM——PM 事务的 scrollIntoView 以「编辑器持有
      // 焦点」为前提（DOMSelState.active 门），点大纲/面板按钮把焦点带走后它会被静默跳过（打磨六波 2 根因）
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)))
      const dom = view.nodeDOM(pos - 1) as HTMLElement | null
      const el = (dom?.firstElementChild as HTMLElement | null) ?? dom
      el?.scrollIntoView({ block: 'center' })
      // 闪烁指示走 Web Animations API：挂在元素上的临时 class 会被 PM 的 DOMObserver 当外来
      // 变更重绘抹掉（class 加了即刻消失，真机实测），动画不碰 DOM 属性，PM 不动它
      if (el?.animate) {
        const color = getComputedStyle(document.documentElement).getPropertyValue('--nova-color-editor-selection').trim() || '#4c66c9'
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.animate([{ backgroundColor: color }, { backgroundColor: 'transparent' }], { duration: reduce ? 1 : 1200, easing: 'ease-out' })
      }
    }

    /** 标签跳转：第一个含该「#标签」文本的段落，滚动到垂直居中并短暂高亮（动画口径与 gotoHeading 一致） */
    const gotoTag = (needle: string) => {
      if (!ready || destroyed) return
      const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
      let hit: number | null = null
      view.state.doc.descendants((node, pos) => {
        if (hit !== null || !node.isTextblock) return false
        if (node.textContent.includes(needle)) hit = pos
        return false
      })
      if (hit === null) return
      const dom = view.nodeDOM(hit) as HTMLElement | null
      const el = (dom?.firstElementChild as HTMLElement | null) ?? dom
      if (!el) return
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (el.animate) {
        const color = getComputedStyle(document.documentElement).getPropertyValue('--nova-color-editor-selection').trim() || '#4c66c9'
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.animate([{ backgroundColor: color }, { backgroundColor: 'transparent' }], { duration: reduce ? 1 : 1200, easing: 'ease-out' })
      }
    }

    /** 搜索命中定位（SRCH-FULL-02）：文档文本节点里找该词的首处（大小写不敏感），
     *  选中命中区间并滚到居中（滚动/闪烁口径与 gotoTag 一致；滚动显式走 DOM，同 gotoHeading 的注） */
    const gotoTerm = (term: string): boolean => {
      if (!ready || destroyed || !term) return false
      const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
      // 闭包内赋值 TS 追踪不到，包一层 IIFE 在返回值处拿真实类型
      const found = ((): { from: number; to: number } | null => {
        let out: { from: number; to: number } | null = null
        view.state.doc.descendants((node, pos) => {
          if (out || !node.isText || !node.text) return
          out = findMatches(node.text, term, pos)[0] ?? null
        })
        return out
      })()
      if (!found) return true // 已尝试（文档里没有该词，比如只在 frontmatter/标题命中）：不再重试
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, found.from, found.to)))
      const dom = view.domAtPos(found.from)
      const el = (dom.node instanceof Element ? dom.node : dom.node.parentElement) as HTMLElement | null
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      if (el?.animate) {
        const color = getComputedStyle(document.documentElement).getPropertyValue('--nova-color-editor-selection').trim() || '#4c66c9'
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.animate([{ backgroundColor: color }, { backgroundColor: 'transparent' }], { duration: reduce ? 1 : 1200, easing: 'ease-out' })
      }
      return true
    }

    apiRef.current = { flush, syncBaseline: md => { last = md }, gotoHeading, gotoTag, gotoTerm }
    crepe
      .create()
      .then(() => {
        if (destroyed) {
          crepe.destroy().catch(() => {})
          return
        }
        last = serialize()
        ready = true
        reportRef.current()
        // 从目录、搜索、反链、新建过来的：焦点落到正文。否则焦点会留在原来的按钮上，
        // 接着敲的字进不了编辑器，按 Enter 还会再触发一次那个按钮
        viewRef.current = crepe.editor.action(ctx => ctx.get(editorViewCtx))
        parserRef.current = crepe.editor.action(ctx => ctx.get(parserCtx))
        serializerRef.current = crepe.editor.action(ctx => ctx.get(serializerCtx))
        // 先落焦点再恢复光标（AC4 根因②）：focus() 会让浏览器把 DOM 光标插到文首并异步派发
        // selectionchange——恢复 dispatch 若在其后，PM 的 DOM→state 同步读到「文首 caret」就把
        // 恢复结果覆写成 {1,1}（画出来的选区一闪即逝、记录跟着被冲掉）。先 focus 让浏览器的
        // caret 写入发生在恢复 dispatch 之前，PM 画出的恢复选区即 DOM 终态，异步事件读到一致值
        if (autoFocusRef.current) viewRef.current.focus()
        // per-tab UI 状态②：恢复这篇自己的光标/选区（保存的是文档坐标，按当前文档钳回边界）
        const savedUi = vaultRootRef.current ? tabUiOf(vaultRootRef.current, path) : null
        const view0 = viewRef.current
        if (savedUi && view0 && savedUi.anchor >= 0) {
          const size = view0.state.doc.content.size
          try {
            view0.dispatch(
              view0.state.tr.setSelection(
                TextSelection.create(view0.state.doc, Math.min(savedUi.anchor, size), Math.min(Math.max(savedUi.head, 0), size)),
              ),
            )
          } catch {
            // 保存的偏移落在新文档结构之外：按默认光标装载，不拦装载
          }
        }
        // 视图按文档路径登记查找键（per-tab②）：本篇自己的查找态立即生效（装饰/统计/浮层跟进）
        if (viewRef.current) registerFindView(viewRef.current, path)
        // 胶囊点击 → 按标题打开目标笔记（A2：按视图登记，多窗格互不串线；注销随 forgetWikiView）。
        // 必须在 viewRef 赋值之后：handler 以视图为键，装早了会静默不注册（双链点击失效的根因）
        if (viewRef.current) setWikiOpenHandler(viewRef.current, name => onOpenTitleRef.current?.(name))
        // ADR-058：装载即归一一次（既有 `![](img.png)` 老文档打开就渲染，不等首次编辑）
        viewRef.current.dispatch(viewRef.current.state.tr.setMeta(ASSET_KEY, 'init'))
        // 搜索跳转（SRCH-FULL-02）：openPath 先于本回调落定的意图在这里消费
        if (pendingGoto && pendingGoto.path === path) {
          const hit = pendingGoto
          pendingGoto = null
          gotoTerm(hit.term)
        }
      })
      .catch(err => console.error('Crepe 初始化失败', err))

    return () => {
      destroyed = true
      apiRef.current = null
      // T-88 拖起会话：摘掉 document 级监听
      document.removeEventListener('dragstart', onBlockDragStart)
      rootRef.current?.removeEventListener('mousedown', onHandleMouseDown, true)
      rootRef.current?.removeEventListener('click', onHandleClickThrough)
      // 先取视图注销查找登记，再清引用（验收打回①：先置空的话 forgetFindView 恒拿不到视图）
      const view = viewRef.current
      viewRef.current = null
      parserRef.current = null
      serializerRef.current = null
      window.clearTimeout(timer)
      // 查找高亮不在这里清（per-tab②）：切签时本篇的查找态留着切回恢复，装饰随视图销毁自然消失；
      // 关浮层时的统一清除在 App 的 DocFind onClose（editorFind.clearFind）
      detachDialogPreview()
      if (ready) forgetWikiView(crepe.editor.action(ctx => ctx.get(editorViewCtx)))
      if (view) forgetFindView(view)
      crepe.destroy().catch(() => {})
    }
    // markdown 只在重建时读取一次；上报走事件，不依赖它
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, rebuildKey])

  // ---------- AI 写作：选中文字后 Crepe 工具条上的「总结 / 改写 / 扩写」 ----------

  /** 选中的那一段：同一段里选中的文字连同格式（Markdown）一起交给模型；跨段或序列化失败时退回纯文本 */
  const selectionText = (view: EditorView): { from: number; to: number; text: string; plain: string } => {
    const { from, to, $from, $to } = view.state.selection
    const plain = view.state.doc.textBetween(from, to, '\n')
    try {
      const serializer = serializerRef.current
      if (serializer && $from.sameParent($to) && $from.parent.isTextblock) {
        const text = serializer($from.parent.type.create(null, view.state.doc.slice(from, to).content)).trimEnd()
        if (text.trim()) return { from, to, text, plain }
      }
    } catch {
      // 序列化这条选区失败（选区跨在半开的节点上等）：用纯文本
    }
    return { from, to, text: plain, plain }
  }

  /** 选区光标的视口坐标（调色板 / 对话输入框的定位锚点） */
  function coordsFor(view: EditorView): { x: number; y: number } {
    const { head } = view.state.selection
    const r = view.coordsAtPos(head)
    return { x: Math.max(8, Math.min(r.left, window.innerWidth - 260)), y: Math.max(8, r.bottom + 8) }
  }

  paletteRef.current = view => {
    const { from, to } = view.state.selection
    if (from === to) return
    const at = coordsFor(view)
    // 两行色板比旧单行高：贴近窗口下沿时上收，不给 popover 留被裁的口子
    setPalette(p => (p ? null : { x: at.x, y: Math.min(at.y, window.innerHeight - 116) }))
  }

  /** 应用 / 取消 字色与高亮：同色再点一次 = 清除；换色 = 覆盖 */
  function applySpanFormat(kind: 'color' | 'highlight', color: string): void {
    const view = viewRef.current
    setPalette(null)
    if (!view) return
    const { from, to } = view.state.selection
    if (from === to) return
    const markType = view.state.schema.marks[kind === 'color' ? 'novaColor' : 'novaHighlight']
    let found: string | null = null
    view.state.doc.nodesBetween(from, to, node => {
      if (found !== null) return false
      const m = node.marks.find(m => m.type === markType)
      if (m) found = m.attrs.color as string
      return found === null
    })
    const tr = view.state.tr
    if (found !== null) tr.removeMark(from, to, markType)
    if (found !== color) tr.addMark(from, to, markType.create({ color }))
    if (tr.docChanged) view.dispatch(tr)
  }

  alignRef.current = (align, view) => {
    const parent = view.state.selection.$from.parent
    // 同对齐再点一次 = 还原为普通段落
    const revert = parent.type.name === 'novaAlign' && parent.attrs.align === align
    const type = revert ? view.state.schema.nodes.paragraph : view.state.schema.nodes.novaAlign
    const { from, to } = view.state.selection
    view.dispatch(view.state.tr.setBlockType(from, to, type, revert ? undefined : { align }))
    view.focus()
  }

  /** 一次只有一个 AI 动作在跑；运行中再次点击工具条直接忽略 */
  const aiBusyRef = useRef(false)
  const [aiBusy, setAiBusy] = useState<{ x: number; y: number; text: string } | null>(null)

  const runAi = async (kind: AiWriteKind, viewArg?: EditorView, instruction?: string) => {
    const view = viewArg ?? viewRef.current
    if (!view || aiBusyRef.current) return
    const selection = selectionText(view)
    if (!selection.text.trim()) return
    if (kind === 'custom' && !instruction?.trim()) return
    aiSelection.current = selection
    // 胶囊收起为进度态（⑥b）：收起选区让 Crepe 工具条退场，品牌进度胶囊接管
    aiBusyRef.current = true
    const at = coordsFor(view)
    setAiBusy({ x: at.x, y: at.y, text: aiProgressText(kind) })
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(selection.to), 1)))
    try {
      const next = (await onAiWriteRef.current?.(kind, selection.text, instruction)) ?? null
      // 取消或原样返回都不动文档
      if (next !== null && next !== selection.text) applyAi(next)
    } catch {
      // 失败路径由 onAiWrite 的实现（App 层 DiffView / 提示）呈现
    } finally {
      aiBusyRef.current = false
      setAiBusy(null)
    }
  }
  aiRunRef.current = (kind, view) => {
    if (kind === 'custom') {
      // 「对话」：在工具条下方展开输入框，输入完再执行
      setAiInput({ x: view ? coordsFor(view).x : 100, y: view ? coordsFor(view).y : 100 })
      return
    }
    void runAi(kind, view)
  }

  /** 用确认后的文字替换当初选中的那一段。经 ProseMirror 事务完成：可以撤销，也会走正常的变更上报 */
  const applyAi = (next: string) => {
    const view = viewRef.current
    const parser = parserRef.current
    const selection = aiSelection.current
    if (!view || !parser || !selection) return
    let { from, to } = selection
    // 等待确认的这段时间里文档可能被改过：原位置已经不是那段文字时，按内容重新找
    if (view.state.doc.textBetween(from, to, '\n') !== selection.plain) {
      const found = findText(view, selection.plain)
      if (!found) return
      from = found.from
      to = found.to
    }
    view.dispatch(view.state.tr.replaceRange(from, to, Slice.maxOpen(parser(next).content)))
    view.focus()
  }

  return (
    <div className="relative">
      <div ref={rootRef} className="crepe-wrap" />
      {palette && (
        <div
          ref={paletteBoxRef}
          role="dialog"
          aria-label="文字颜色与高亮"
          className="nova-fade-in fixed z-95 flex flex-col gap-1.5 rounded-lg border border-line bg-panel p-2 shadow-card"
          style={{ left: palette.x, top: palette.y }}
        >
          <div role="group" aria-label="文字颜色" className="flex items-center gap-1.5">
            {COLOR_PRESETS.map(c => (
              <button
                key={`c-${c}`}
                type="button"
                aria-label={c}
                onMouseDown={e => {
                  e.preventDefault()
                  applySpanFormat('color', c)
                }}
                className="h-6 w-6 rounded-full border border-line transition-transform duration-(--nova-duration-fast) ease-standard hover:scale-110"
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
          <div role="group" aria-label="背景高亮" className="flex items-center gap-1.5">
            {HIGHLIGHT_PRESETS.map(c => (
              <button
                key={`h-${c}`}
                type="button"
                aria-label={c}
                onMouseDown={e => {
                  e.preventDefault()
                  applySpanFormat('highlight', c)
                }}
                className="h-6 w-6 rounded-full border border-line transition-transform duration-(--nova-duration-fast) ease-standard hover:scale-110"
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </div>
      )}
      {aiBusy && (
        <div
          role="status"
          className="nova-fade-in fixed z-95 flex items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1.5 text-caption text-muted shadow-card"
          style={{ left: aiBusy.x, top: aiBusy.y }}
        >
          <BrandMark size={12} className="text-brand" />
          {aiBusy.text}
        </div>
      )}
      {aiInput && (
        <div
          data-nova-float-input
          className="nova-fade-in fixed z-95 w-64 overflow-hidden rounded-lg border border-line bg-panel shadow-card"
          style={{ left: aiInput.x, top: aiInput.y }}
        >
          <input
            autoFocus
            placeholder="输入指令，Enter 让 AI 改写选中文字"
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') {
                e.preventDefault()
                const v = e.currentTarget.value
                setAiInput(null)
                void runAi('custom', undefined, v)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setAiInput(null)
              }
            }}
            className="h-8 w-full border-none bg-transparent px-2.5 text-small text-ink outline-none placeholder:text-faint"
          />
        </div>
      )}
      {pathEdit && (
        <div
          data-nova-float-input
          className="nova-fade-in fixed z-95 w-64 overflow-hidden rounded-lg border border-line bg-panel shadow-card"
          style={{ left: pathEdit.x, top: pathEdit.y }}
        >
          <input
            autoFocus
            spellCheck={false}
            aria-label="修改图片引用路径"
            placeholder="库内相对路径，如 images/pic.png"
            value={pathEdit.value}
            onChange={e => setPathEdit(d => d && { ...d, value: e.target.value })}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') {
                e.preventDefault()
                const v = e.currentTarget.value.trim()
                setPathEdit(null)
                setImgBar(null)
                if (v) repointImage(pathEdit.pos, v)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setPathEdit(null)
              }
            }}
            className="h-8 w-full border-none bg-transparent px-2.5 text-small text-ink outline-none placeholder:text-faint"
          />
        </div>
      )}
      {imgBar && (
        <>
          {/* 图片菜单（ADR-058 验收 4 + 波 C 四项）：修改路径 / 替换 / 定位当前位置 / 在系统中显示 / 复制相对路径 / 删除 */}
          <div
            role="toolbar"
            aria-label="图片工具"
            className="nova-fade-in fixed z-95 flex items-center gap-0.5 rounded-md border border-line bg-panel p-1 shadow-card"
            style={{ left: Math.max(8, imgBar.x), top: Math.max(8, imgBar.y - 40) }}
          >
            <button
              type="button"
              className="flex h-7 items-center rounded-xs px-2 text-caption text-ink hover:bg-line-soft"
              onClick={() => {
                setPathEdit({ pos: imgBar.pos, value: imgBar.rel, x: Math.max(8, imgBar.x), y: Math.max(8, imgBar.y - 76) })
                setImgBar(null)
              }}
            >
              修改路径
            </button>
            <button
              type="button"
              className="flex h-7 items-center gap-1 rounded-xs px-2 text-caption text-ink hover:bg-line-soft"
              onClick={() => {
                replacePosRef.current = imgBar.pos
                replaceInputRef.current?.click()
              }}
            >
              替换
            </button>
            <button
              type="button"
              className="flex h-7 items-center rounded-xs px-2 text-caption text-ink hover:bg-line-soft"
              onClick={() => {
                // 文件树定位该图（复用 nova:reveal-path 通道，带 detail path = 引用路径本身）
                window.dispatchEvent(new CustomEvent('nova:reveal-path', { detail: { path: imgBar.rel } }))
                setImgBar(null)
              }}
            >
              定位当前位置
            </button>
            <button
              type="button"
              className="flex h-7 items-center rounded-xs px-2 text-caption text-ink hover:bg-line-soft"
              onClick={() => {
                void backend.revealInExplorer(vaultRootRef.current, imgBar.rel)
                setImgBar(null)
              }}
            >
              在系统中显示
            </button>
            <button
              type="button"
              className="flex h-7 items-center rounded-xs px-2 text-caption text-ink hover:bg-line-soft"
              onClick={() => {
                void navigator.clipboard.writeText(imgBar.rel).then(
                  () => onToastRef.current?.('已复制相对路径'),
                  () => onToastRef.current?.('复制失败，请重试'),
                )
                setImgBar(null)
              }}
            >
              复制相对路径
            </button>
            <button
              type="button"
              className="flex h-7 items-center rounded-xs px-2 text-caption text-danger hover:bg-line-soft"
              onClick={() => void removeImage()}
            >
              删除
            </button>
          </div>
          {/* 宽度拖拽手柄（图片右缘竖条）：拖动实时改宽，松手落成 <img src width> 内联 HTML */}
          <div
            role="slider"
            aria-label="拖拽调整图片宽度"
            aria-valuemin={48}
            aria-valuemax={1280}
            aria-valuenow={Math.round(imgBar.w)}
            className="fixed z-95 w-2 cursor-ew-resize rounded-full bg-accent/60 hover:bg-accent"
            style={{ left: imgBar.x + imgBar.w - 3, top: imgBar.y, height: imgBar.h }}
            onPointerDown={e => {
              e.preventDefault()
              e.currentTarget.setPointerCapture(e.pointerId)
              dragRef.current = { startX: e.clientX, startW: imgBar.w, width: imgBar.w, img: imgBar.img, bar: { pos: imgBar.pos, src: imgBar.src } }
            }}
            onPointerMove={e => {
              const d = dragRef.current
              if (!d) return
              d.width = Math.min(Math.max(d.startW + (e.clientX - d.startX), 48), 1280)
              d.img.style.width = `${d.width}px`
            }}
            onPointerUp={() => finishDrag()}
            onPointerCancel={() => {
              dragRef.current = null
              setImgBar(null)
            }}
          />
        </>
      )}
      {/* 替换的隐藏文件入口（工具条「替换」触发；不渲染对话框，选择后走 onReplacePicked） */}
      <input ref={replaceInputRef} type="file" accept="image/*" className="hidden" onChange={e => void onReplacePicked(e.target.files?.[0] ?? null)} />
      {sug && (sug.items.length > 0 || sug.createTitle) && (
        <div
          className="fixed z-90 w-60 overflow-hidden rounded-lg border border-line bg-panel shadow-card"
          style={{ left: Math.max(8, sug.x), top: sug.y + 6 }}
        >
          {sug.items.map((t, i) => (
            <button
              key={`${t.title}·${t.dir}·${i}`}
              onMouseDown={e => {
                e.preventDefault()
                choose(t)
              }}
              onMouseEnter={() => setSug(p => (p ? { ...p, idx: i } : p))}
              className={`block w-full px-3 py-1.5 text-left ${
                i === sug.idx ? 'bg-accent-soft text-accent-ink' : 'text-ink'
              }`}
            >
              <span className="block truncate text-body">{t.title}</span>
              {t.dir && <span className="mt-0.5 block truncate text-caption text-faint">{t.dir}</span>}
            </button>
          ))}
          {sug.createTitle && (
            <button
              onMouseDown={e => {
                e.preventDefault()
                chooseCreate()
              }}
              className="block w-full truncate px-3 py-1.5 text-left text-body text-accent-ink"
            >
              ＋ 新建「{sug.createTitle}」
            </button>
          )}
          <div className="border-t border-line-soft px-3 py-1 text-caption text-faint">
            ↑↓ 选择 · Enter/Tab 插入 · Esc 关闭
          </div>
        </div>
      )}
      {annoPin && !annoDraft && (
        <button
          type="button"
          aria-label="批注选中文字"
          title="批注（Ctrl+Shift+M）"
          onMouseDown={e => e.preventDefault()}
          onClick={() => setAnnoDraft({ quote: annoPin.quote })}
          className="nova-fade-in fixed z-90 flex h-7 w-7 items-center justify-center rounded-full border border-line bg-panel text-muted shadow-card transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
          style={{ left: annoPin.x, top: annoPin.y }}
        >
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.5 3.5h11v7.5h-5.5L5.5 13v-2H2.5z" />
          </svg>
        </button>
      )}
      <NoteAnnotations path={path} draft={annoDraft} onDraftClose={closeAnnoDraft} />
    </div>
  )
})
