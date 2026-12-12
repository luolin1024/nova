/** 浏览器演示模式的 `[[ ]]` / 行内 md 链接 / `#标签` 解析器，语义与 Rust 侧 index.rs 对齐 */

import { parseProps, splitFrontmatter } from './frontmatter.ts'
import { encodeMdTarget, safeDecode } from './assets.ts'

const WIKILINK = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g
// ADR-058：行内 md 链接 `[文字](目标)`；`!` 前缀图片不算。http(s)/绝对路径/非 .md 在 mdDemoTarget 里排除
const MD_LINK = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
// 与 Rust 侧 TAG_RE 同一语义（2026-11-27 修订）：# 前面必须是空白（半角/全角空格、Tab）或行首，
// 「今天记下#想法」不再算标签；标签到标点为止，「#标签，后面还是正文」不能把后半句吞进标签
const TAG_RE = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu

/** 双链书写格式（设置 link_format）：补全与内链插入的产出形状；解析永远双格式兼容 */
export type LinkFormat = 'wiki' | 'md'

/**
 * 按设置格式产出一条内链文本（ADR-058 验收 4）：
 * wiki → `[[目标]]` / `[[目标|别名]]`；md → `[别名或目标](目标.md)`（目标按最小集合百分号编码）。
 */
export function formatLinkInsert(target: string, alias: string, fmt: LinkFormat): string {
  if (fmt === 'md') return `[${alias || target}](${encodeMdTarget(target)}.md)`
  return `[[${target}${alias ? `|${alias}` : ''}]]`
}

/** md 链接目标的库内判定（与 Rust md_link_target 同语义）：百分号解码，排除 http(s)/绝对路径/非 .md */
export function mdDemoTarget(raw: string): string | null {
  const decoded = safeDecode(raw)
  const lower = decoded.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://') || /^[a-z][a-z0-9+.-]*:/.test(lower)) return null
  const path = decoded.split('#')[0] ?? ''
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes(':')) return null
  if (path.split('/').some(seg => seg === '' || seg.startsWith('.'))) return null
  return /\.md$/i.test(path) ? path.slice(0, -3) + decoded.slice(path.length) : null
}

export interface ParsedDemo {
  title: string
  links: string[]
  tags: string[]
}

/** 与 Rust 侧 mask_non_prose 同语义：frontmatter、围栏代码块、行内代码里的双链与标签不参与识别 */
function stripNonProse(content: string): string {
  const lines = content.split('\n')
  const out: string[] = []
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1] ?? ''
    if (fence) {
      if (open.startsWith(fence)) fence = ''
      out.push('')
      continue
    }
    if (open) {
      fence = open
      out.push('')
      continue
    }
    // 首个 --- 行开启 frontmatter，到 --- / ... 收口
    if (i === 0 && line.trim() === '---') {
      let j = 1
      for (; j < lines.length; j++) {
        const t = lines[j].trim()
        if (t === '---' || t === '...') break
      }
      for (let k = 0; k <= Math.min(j, lines.length - 1); k++) out.push('')
      i = Math.min(j, lines.length - 1)
      continue
    }
    // 行内代码：成对反引号串整段抹掉
    out.push(line.replace(/`+[^`]*`+/g, ' '))
  }
  return out.join('\n')
}

/** frontmatter `tags:`（行内 `[甲,乙]`、列表 `- 甲`、裸标量三种写法），与 Rust collect_fm_tags 同语义 */
function frontmatterTags(content: string): string[] {
  const { yaml } = splitFrontmatter(content)
  if (!yaml) return []
  const tags: string[] = []
  const push = (t: string) => {
    if (t && !/^\p{N}+$/u.test(t) && !tags.includes(t)) tags.push(t)
  }
  let inTags = false
  for (const raw of yaml.split('\n')) {
    const m = raw.match(/^([^\s:#][^:]*?):(?:[ \t]+(.*))?$/)
    if (m) {
      inTags = m[1].trim() === 'tags'
      if (inTags) {
        const v = (m[2] ?? '').trim().replace(/^\[/, '').replace(/\]$/, '')
        for (const part of v.split(',')) push(part.trim().replace(/^["']|["']$/g, ''))
      }
      continue
    }
    if (inTags) push(raw.match(/^[ \t]*-[ \t]*(.*)$/)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '')
  }
  return tags
}

export function parseDemo(rel: string, content: string): ParsedDemo {
  // 标题 = 文件名去扩展名（Obsidian 标准，与 Rust title_of 一致）
  const title = rel.split('/').pop()?.replace(/\.md$/i, '') ?? rel
  const prose = stripNonProse(content)
  const links: string[] = []
  const wikiRanges: [number, number][] = []
  for (const m of prose.matchAll(WIKILINK)) {
    wikiRanges.push([m.index ?? 0, (m.index ?? 0) + m[0].length])
    const target = (m[1] ?? '').trim()
    if (target && !links.includes(target)) links.push(target)
  }
  const tags: string[] = []
  const mdRanges: [number, number][] = []
  for (const m of prose.matchAll(MD_LINK)) {
    if (m[1]) continue
    const from = m.index ?? 0
    mdRanges.push([from, from + m[0].length])
    const target = mdDemoTarget(m[3] ?? '')
    if (target && !links.some(t => t.split('#')[0] === target.split('#')[0])) links.push(target)
  }
  for (const m of prose.matchAll(TAG_RE)) {
    // `[[目标#标题]]` 里的 # 是标题锚点，不是标签（Obsidian 同语义）；md 链接锚点同理
    const at = (m.index ?? 0) + (m[0].indexOf('#') || 0)
    if (wikiRanges.some(([a, b]) => at >= a && at < b) || mdRanges.some(([a, b]) => at >= a && at < b)) continue
    const tag = (m[1] ?? '').trim()
    // Obsidian 语义：纯数字不是标签（#123 不算，#12a 算）
    if (tag && !/^\p{N}+$/u.test(tag) && !tags.includes(tag)) tags.push(tag)
  }
  // ADR-047：frontmatter tags 计入标签（行内与列表两种写法），与 Rust parse_note 同语义
  for (const t of frontmatterTags(content)) if (!tags.includes(t)) tags.push(t)
  return { title, links, tags }
}

export interface DemoSource {
  path: string
  title: string
  content: string
}

export interface DemoInfo {
  backlinks: { path: string; title: string }[]
  forward: ({ path: string; title: string } & { dangling?: boolean })[]
  tags: string[]
  props: [string, string][]
}

/** 对全库做两段式链接解析后，取指定笔记的双链信息 */
export function computeInfo(all: DemoSource[], activePath: string): DemoInfo {
  const parsed = all.map(n => ({ ...n, ...parseDemo(n.path, n.content) }))
  const byPath = new Map(parsed.map(n => [n.path, n]))
  const byStem = new Map(parsed.map(n => [n.path.replace(/\.md$/i, '').split('/').pop()!, n] as const))
  const byTitle = new Map(parsed.map(n => [n.title, n] as const))
  const resolve = (target: string): DemoSource | undefined => {
    const t = target.trim()
    return byPath.get(t) ?? byStem.get(t) ?? byTitle.get(t)
  }
  const active = byPath.get(activePath) ?? parsed.find(n => n.path === activePath)
  if (!active) return { backlinks: [], forward: [], tags: [], props: [] }
  const backlinks: { path: string; title: string }[] = []
  const forward: DemoInfo['forward'] = []
  // 同一篇笔记用不同写法指向同一目标只算一条（与 Rust get_note_info 的去重一致）
  const push = (into: { path: string; title: string }[], n: DemoSource) => {
    if (!into.some(x => x.path === n.path)) into.push({ path: n.path, title: n.title })
  }
  for (const n of parsed) {
    for (const target of n.links) {
      const dst = resolve(target)
      if (!dst) {
        // 悬空链接（与 Rust get_note_info 同语义）：目标不存在，按文本展示，点击可重建
        if (n.path === activePath && !forward.some(x => x.path === target)) {
          forward.push({ path: target, title: target, dangling: true })
        }
        continue
      }
      if (dst.path === n.path) continue
      if (dst.path === activePath) push(backlinks, n)
      if (n.path === activePath) push(forward, dst)
    }
  }
  // 属性：与 Rust note_info 同口径，从原文 frontmatter 现场解析；非标准 YAML 降级为一条纯文本属性
  const { yaml } = splitFrontmatter(active.content)
  const props: [string, string][] = yaml ? (parseProps(yaml) ?? [['frontmatter', yaml.trim()]]) : []
  return { backlinks, forward, tags: parseDemo(activePath, active.content).tags, props }
}
