/**
 * 嵌入式浏览器标签（REBUILD-PLAN v2 阶段 1 / R2 裁定）纯逻辑。
 * 伪标签路径（web:{url}）工具、标签条显示名、「存入知识库」落盘序列化。
 * 提取管线 = 活页 DOM 注入 Readability+Turndown（主进程 browser.ts），这里只管落库格式。
 */

/** 伪标签路径前缀：标签只承载笔记，web:* 是会话态伪标签（tab_layout 还原时按非笔记键摘除） */
export const WEB_PREFIX = 'web:'

export const isWebPath = (path: string): boolean => path.startsWith(WEB_PREFIX)
export const webUrl = (path: string): string => path.slice(WEB_PREFIX.length)

/** 标签条/面包屑的伪标签显示名：去协议，host + 路径原样 */
export const webLabel = (url: string): string => url.replace(/^https?:\/\//i, '')

/** 一个浏览器标签的会话态（主进程 web://state 事件驱动的镜像；key = 主进程视图句柄） */
export interface WebTabState {
  key: string
  url: string
  loading: boolean
  title: string
  canBack: boolean
  canForward: boolean
  /** 划线模式开关（阶段 2）：主进程事实源镜像（web://state.annotOn） */
  annotOn?: boolean
}

/** 划线注解（阶段 2）：与 desktop/src/main/annotations.ts 存储子集对应（跨进程各持一份形状） */
export interface WebAnnoItem {
  id: string
  quote: string
  color: string
  createdAt: string
  note?: string
}

/** 划线清单（popover / 入库数据面）：rendered=最近还原定位数，missed=DOM 变化失效静默跳过数 */
export interface WebAnnoList {
  url: string
  title: string
  anchor: string
  annotations: WebAnnoItem[]
  rendered: number
  missed: number
}

/** 「存入知识库」落盘格式：frontmatter 带 source 与抓取时间 + H1 标题 + Markdown 正文（落库根目录） */
export function pageMarkdown(title: string, source: string, md: string, fetchedAt: string): string {
  return `---\nsource: ${source}\nfetched: ${fetchedAt}\n---\n\n# ${title}\n\n${md}\n`
}

/** 「划线入库」落盘格式：frontmatter 带 source/抓取时间/锚点文件引用 + H1 + 逐条引用块（含可选批注）+ 来源行 */
export function annotationsMarkdown(title: string, source: string, annos: WebAnnoItem[], anchorRef: string, fetchedAt: string): string {
  const blocks = annos
    .map(a => `> ${a.quote.replace(/\n/g, '\n> ')}${a.note ? `\n>\n> 批注：${a.note.replace(/\n/g, '\n> ')}` : ''}`)
    .join('\n\n')
  return `---\nsource: ${source}\nfetched: ${fetchedAt}\nanchors: ${anchorRef}\n---\n\n# ${title}\n\n${blocks}\n\n来源：[${title}](${source})\n`
}
/** 存库文件名 = 页面标题清洗（非法字符转空格、80 字截断、重名避让由 store 负责） */
export function pageFileName(title: string): string {
  return (title.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || '未命名网页').slice(0, 80).trim()
}
