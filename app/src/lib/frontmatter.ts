/**
 * frontmatter 纯函数（ADR-047）：编辑器剥离 / 回挂、属性面板解析与写回。
 * Markdown 是事实来源，编辑器与面板都只是投影；识别口径与 Rust `index::frontmatter_of` 同界——
 * 只在文件开头识别，收栏为第一个 `---` / `...` 行。拿不准的一律按「无 / 非标准」降级，不改写。
 */

export interface SplitFrontmatter {
  /** `---\n…\n---\n`（含收栏行及其换行）；无 frontmatter 时为空串 */
  head: string
  /** frontmatter 内的 YAML 文本（不含围栏行）；无 frontmatter 时为 null */
  yaml: string | null
  /** 正文（frontmatter 之后的部分） */
  body: string
}

/** 首行恰为 `---` 时取到第一个收栏行（`---` / `...`）为止 */
export function splitFrontmatter(content: string): SplitFrontmatter {
  const fm = leadingFrontmatter(content)
  if (!fm) return { head: '', yaml: null, body: content }
  return { head: content.slice(0, fm.end), yaml: content.slice(fm.start, fm.stop), body: content.slice(fm.end) }
}

/** 返回 frontmatter 的 yaml 起止与整段结束下标；不是完整 frontmatter 返回 null */
function leadingFrontmatter(content: string): { start: number; stop: number; end: number } | null {
  const nl = content.indexOf('\n')
  if (nl < 0 || content.slice(0, nl).trim() !== '---') return null
  const start = nl + 1
  let at = start
  while (at <= content.length) {
    const next = content.indexOf('\n', at)
    const lineEnd = next < 0 ? content.length : next
    const line = content.slice(at, lineEnd).trim()
    if (line === '---' || line === '...') {
      return { start, stop: at > start ? at - 1 : at, end: next < 0 ? content.length : next + 1 }
    }
    if (next < 0) return null // 没有收栏行：不是完整 frontmatter
    at = next + 1
  }
  return null
}

/** 这些形态交给 YAML 引擎语义处理，行级解析不猜：块标记、行内集合、锚点、残留注释、首尾空白、歧义冒号 */
const RISKY_VALUE = /^\s|^[-?:,[\]{}#&*!|>'"%@`]|:\s|:\s*$|[ \t]#|\s$/

export type Props = [key: string, value: string][]

const KEY_LINE = /^([^\s:#][^:]*?):(?:[ \t]+(.*))?$/
const LIST_ITEM = /^[ \t]*-(?:[ \t]+(.*))?$/

/** `"a\"b"` / `'it''s'` 形态的标量：剥引号并反转义；不匹配返回 null */
function unquote(value: string): string | null {
  const q = value[0]
  if (value.length < 2 || (q !== '"' && q !== "'") || value[value.length - 1] !== q) return null
  const inner = value.slice(1, -1)
  if (q === '"') return /(^|[^\\])\\[^"\\]/.test(inner) ? null : inner.replace(/\\(["\\])/g, '$1')
  return inner.includes("''") ? null : inner.replace(/''/g, "'")
}

/** 值以这些字符开头或含注释结构时写回加双引号，保证仍是合法 YAML 标量 */
function needsQuote(value: string): boolean {
  return RISKY_VALUE.test(value)
}

const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/**
 * 行级解析键值属性（`tags` 归索引器 / 标签面板，这里跳过）。返回 null = 非标准 YAML：
 * 存在裸行、深层嵌套、行内集合、块标记等，写回会破坏原文，宁可不投影（面板只读）。
 * 注释按 YAML 口径剥离（写回即丢失，ADR-047 已接受）。
 */
export function parseProps(yaml: string): Props | null {
  const props: Props = []
  let listKey: string | null = null
  for (const raw of yaml.split('\n')) {
    if (!raw.trim()) {
      listKey = null
      continue
    }
    const list = raw.match(LIST_ITEM)
    if (list) {
      if (listKey === 'tags') continue // tags 的列表项归索引器
      if (!listKey) return null // 列表项不挂在任何键下
      const item = (list[1] ?? '').trim()
      if (RISKY_VALUE.test(item)) return null
      const cur = props[props.length - 1]
      if (!cur || cur[0] !== listKey) return null
      cur[1] = cur[1] ? `${cur[1]} ${item}` : item
      continue
    }
    const m = raw.match(KEY_LINE)
    if (!m) return null
    const key = m[1].trim()
    if (!key) return null
    if (key === 'tags') {
      // 标签不是属性；tags 的列表项跟着跳过
      listKey = m[2] ? null : key
      continue
    }
    let value = (m[2] ?? '').trim()
    const un = unquote(value)
    if (un !== null) {
      value = un.trim()
    } else {
      const comment = value.match(/[ \t]#/)
      if (comment) value = value.slice(0, comment.index).trimEnd()
      if (RISKY_VALUE.test(value)) return null
    }
    listKey = (m[2] ?? '') === '' ? key : null
    const dup = props.findIndex(([k]) => k === key)
    if (dup >= 0) props[dup][1] = value
    else props.push([key, value])
  }
  return props
}

const VALID_KEY = /^[^\s:#][^:]*$/

/**
 * tags 按标签语义拆分（CONTEXT.md / 真机狗粮 P2）：中英文逗号都拆、去首尾空白、去空项与重复；
 * 整个值已是行内列表形态（`[a, b]`）时先剥括号再拆，避免把「[a」「b]」当成标签。
 */
function splitTags(value: string): string[] {
  const inner = value.trim().replace(/^\[(.*)\]$/s, '$1')
  const out: string[] = []
  for (const raw of inner.split(/[,，]/)) {
    const tag = raw.trim()
    if (tag && !out.includes(tag)) out.push(tag)
  }
  return out
}

/** 行内列表项的 YAML 安全写法：标签字符集（字母/数字/下划线/连字符/斜杠）外的值加双引号 */
const TAG_PLAIN = /^[\p{L}\p{N}_/-]+$/u
const quoteTag = (t: string) => `"${t.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** tags 写成行内列表（裸标量 `tags: 甲,乙` 会被索引侧记成一个标签）：`tags: [甲, 乙]` */
function emitTags(lines: string[], key: string, value: string): void {
  const tags = splitTags(value)
  lines.push(`${key}: [${tags.map(t => (TAG_PLAIN.test(t) ? t : quoteTag(t))).join(', ')}]`)
}

/**
 * 用属性面板的当前值重写 frontmatter：原有键保持原顺序原位替换，面板新增的键追加在最后；
 * `tags`（含其列表项）原样保留，其余面板没给出的键按删除处理。无 frontmatter 时在开头插入一个。
 * 现有 frontmatter 非标准（parseProps 为 null）时返回 null，调用方不得改写。
 */
export function applyFrontmatter(content: string, props: Props): string | null {
  const { yaml, body } = splitFrontmatter(content)
  if (yaml !== null && parseProps(yaml) === null) return null

  const rewritten = new Map<string, string>()
  for (const [k, v] of props) {
    const key = k.trim()
    if (VALID_KEY.test(key)) rewritten.set(key, v)
  }
  const lines: string[] = []
  const emit = (key: string, value: string) => lines.push(value === '' ? `${key}:` : `${key}: ${needsQuote(value) ? quote(value) : value}`)

  // 原键按原顺序：面板给过的用面板值（其旧列表项随之丢弃）；`tags` 归标签面板、不进面板行，
  // 原样保留（含列表项与空行）——面板里删掉的行就是删除意图，其余原键不保留
  let dropping = false
  for (const raw of yaml !== null ? yaml.split('\n') : []) {
    const m = raw.match(KEY_LINE)
    if (m) {
      const key = m[1].trim()
      if (rewritten.has(key)) {
        if (key === 'tags') emitTags(lines, key, rewritten.get(key)!)
        else emit(key, rewritten.get(key)!)
        rewritten.delete(key)
        dropping = true
      } else if (key === 'tags') {
        lines.push(raw)
        dropping = false
      } else {
        // 面板删掉的键：整块移除，其列表项也不再保留
        dropping = true
      }
      continue
    }
    if (!raw.trim() || LIST_ITEM.test(raw)) {
      if (!dropping) lines.push(raw)
      continue
    }
  }
  // 面板新增的键
  for (const [key, v] of rewritten) {
    if (key === 'tags') emitTags(lines, key, v)
    else emit(key, v)
  }
  const block = lines.some(l => l.trim()) ? `---\n${lines.join('\n').replace(/\n+$/, '')}\n---\n` : ''
  return `${block}${body}`
}
