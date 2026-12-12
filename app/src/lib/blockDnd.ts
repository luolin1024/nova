// 运行：node --test src/lib/blockDnd.test.ts
// T-88 跨文档块拖动：纯函数面——拖拽数据编解码、顶层块切分/拼接、追加落点。
// 只做字符串级处理，不依赖 ProseMirror（编辑器侧的节点序列化在 MarkdownEditor 里完成）。

/** 拖拽负载 MIME：编辑器 dragstart 时写入，文件树行 / 标签 / 另一编辑器释放时读取 */
export const BLOCK_MIME = 'application/x-nova-block'

export interface BlockDragPayload {
  /** 源文档库内相对路径（同文档释放交给 PM 原生重排，靠它区分） */
  path: string
  /** 拖动块的 Markdown（整行块，无首尾空行） */
  md: string
}

export function encodeBlockDrag(payload: BlockDragPayload): string {
  return JSON.stringify(payload)
}

/** 非 JSON / 形状不符 / 空内容一律 null：拖拽负载可能被外部程序或旧会话污染 */
export function decodeBlockDrag(data: string | null | undefined): BlockDragPayload | null {
  if (!data) return null
  let v: unknown
  try {
    v = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const { path, md } = v as Record<string, unknown>
  if (typeof path !== 'string' || !path.trim()) return null
  if (typeof md !== 'string' || !md.trim()) return null
  return { path, md }
}

/** 掐掉首尾空行（编辑器序列化产物是整行块） */
function trimBlank(md: string): string {
  return md.replace(/^\n+/, '').replace(/\s+$/, '')
}

/** 切开后的块按 Nova 落盘口径拼回：块间一个空行，文件尾一个换行 */
export function joinBlocks(blocks: string[]): string {
  const clean = blocks.map(trimBlank).filter(Boolean)
  return clean.length ? `${clean.join('\n\n')}\n` : ''
}

/** 块的最后一个非空行是未闭合的 ``` / ~~~ 围栏（把这些行视为围栏体，收栏缺失 = true） */
export function endsWithOpenFence(source: string): boolean {
  const lines = source.split('\n')
  let fence: { ch: string; len: number } | null = null
  for (const line of lines) {
    const m = /^([`~]{3,})/.exec(line)
    if (m) {
      if (fence && m[1][0] === fence.ch && m[1].length >= fence.len) fence = null
      else if (!fence) fence = { ch: m[1][0], len: m[1].length }
    }
  }
  return fence !== null
}

/**
 * 把源 Markdown 按顶层块切开：空行分界；围栏内不分界；列表的缩进续行跨空行归入本块。
 * 服务追加落点保护与预览口径，不追求 CommonMark 全语义——
 * ponytail: 只处理围栏与列表缩进续行两类例外，段落连行等怪源文档切出的块偏多，
 * 影响面只是预览块数，写盘走整块 Markdown，不会切坏数据。
 */
export function splitTopBlocks(source: string): string[] {
  const lines = source.split('\n')
  const out: string[] = []
  let cur: string[] = []
  let fence: { ch: string; len: number } | null = null
  const flush = () => {
    const text = trimBlank(cur.join('\n'))
    if (text) out.push(text)
    cur = []
  }
  for (const line of lines) {
    if (fence) {
      cur.push(line)
      if (new RegExp(`^\\s*\\${fence.ch}{${fence.len},}\\s*$`).test(line)) fence = null
      continue
    }
    const open = /^([`~]{3,})/.exec(line)
    if (open) {
      flush()
      fence = { ch: open[1][0], len: open[1].length }
      cur.push(line)
      continue
    }
    if (/^[ \t]*$/.test(line)) {
      cur.push(line)
      continue
    }
    // 只在「空行之后的非空行」处收口：紧邻的段落行 / 列表项留在本块。
    // 该行缩进且当前块里有列表标记 = 列表续段（松散列表），连空行一起归入本块
    const afterBlank = cur.length > 0 && /^[ \t]*$/.test(cur[cur.length - 1])
    const isListContinuation = afterBlank && /^[ \t]/.test(line) && cur.some(l => /^\s*([-*+]|\d+[.)])\s/.test(l))
    if (afterBlank && !isListContinuation) flush()
    cur.push(line)
  }
  flush()
  return out
}

/**
 * 把块 Markdown 追加到目标文档末尾（T-88 跨文档释放的落点口径 = 文档末尾）：
 * 单空行相接、补文件尾换行；目标尾部有未闭合围栏时先补收栏，防止整块被吞进代码块。
 */
export function appendBlock(targetMd: string, blockMd: string): string {
  const block = trimBlank(blockMd)
  const base = trimBlank(targetMd)
  if (!block) return targetMd
  if (!base) return `${block}\n`
  const guarded = endsWithOpenFence(base) ? `${base}\n\`\`\`` : base
  return `${guarded}\n\n${block}\n`
}
