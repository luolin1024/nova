/**
 * 非 md 可见类型（六项打磨 2026-12-06）的纯逻辑：预览类别判定、
 * 与「插入相对路径链接」的 markdown 链接组装。索引/搜索/图谱/双链仍 md-only，
 * 这里只服务文件树展示与点击预览；类型清单的权威在设置（Rust sanitize）。
 */

/** 可见类型枚举（与 settings.rs VISIBLE_TYPES 一致；pptx 不做） */
export const VISIBLE_TYPE_KEYS = ['image', 'pdf', 'txt', 'docx', 'xlsx'] as const
export type VisibleTypeKey = (typeof VISIBLE_TYPE_KEYS)[number]

/** 每类覆盖的扩展名（小写；与 vault.rs visible_exts 一致） */
const EXTS: Record<VisibleTypeKey, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'],
  pdf: ['pdf'],
  txt: ['txt'],
  docx: ['docx'],
  xlsx: ['xlsx'],
}

/** 设置里「文件树显示的文件类型」的界面标签与说明 */
export const VISIBLE_TYPE_LABELS: { key: VisibleTypeKey; label: string }[] = [
  { key: 'image', label: '图片' },
  { key: 'pdf', label: 'PDF' },
  { key: 'txt', label: 'TXT' },
  { key: 'docx', label: 'Word（docx）' },
  { key: 'xlsx', label: '表格（xlsx）' },
]

export const extOf = (name: string): string => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '')

/** 路径的预览类别；null = 不是启用的可见类型（md 也返回 null——走编辑器） */
export function previewKind(path: string, visibleTypes: string[] | undefined): VisibleTypeKey | null {
  const ext = extOf(path)
  if (!ext || ext === 'md') return null
  const types = visibleTypes?.length ? visibleTypes : ['image', 'pdf', 'txt']
  for (const t of types) {
    const exts = EXTS[t as VisibleTypeKey]
    if (exts?.some(e => e === ext)) return t as VisibleTypeKey
  }
  return null
}

/** 预览标题 = 文件名去扩展名（与树一致） */
export const previewTitle = (path: string): string => {
  const name = path.split('/').pop() ?? path
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(0, i) : name
}

/**
 * 「插入相对路径链接」：markdown 链接 `[名称](相对路径)`，相对当前笔记所在目录（不做 [[嵌入]]）。
 * `fromDir` 为空（笔记在库根）时目标相对路径即树内路径。
 */
export function relativeMarkdownLink(fromDir: string, targetPath: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const dir = norm(fromDir)
  const target = norm(targetPath)
  const fromParts = dir ? dir.split('/') : []
  const toParts = target.split('/')
  let i = 0
  while (i < fromParts.length && i < toParts.length - 1 && fromParts[i] === toParts[i]) i++
  const rel = [...fromParts.slice(i).map(() => '..'), ...toParts.slice(i)].join('/')
  return `[${previewTitle(targetPath)}](${rel})`
}
