/**
 * 双链格式批量互转（T-60）：wiki `[[目标|别名]]` ↔ md `[别名](目标.md)` 的纯函数转换。
 * 语义与 lib/links.ts 的解析器对齐：frontmatter、围栏代码块、行内代码不参与转换；
 * md 侧只认库内相对 .md 目标（复用 mdDemoTarget 判定，http / 绝对路径 / 非 .md / 图片排除），
 * 目标编码复用 encodeMdTarget（最小集合百分号编码，往返可还原）。
 */

import { encodeMdTarget } from './assets.ts'
import { mdDemoTarget, type LinkFormat } from './links.ts'

const WIKI = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g
// 与 lib/links.ts MD_LINK 同一语义：`!` 前缀图片不算，目标里带空格的写法走 %20 编码
const MD_LINK = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

/** 保护区间（frontmatter、围栏代码块、行内代码），判定面与 links.ts stripNonProse 一致 */
function protectedRanges(content: string): [number, number][] {
  const out: [number, number][] = []
  const lines = content.split('\n')
  let off = 0
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const len = line.length + 1
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1] ?? ''
    if (fence) {
      if (open.startsWith(fence)) fence = ''
      out.push([off, off + line.length])
      off += len
      continue
    }
    if (open) {
      fence = open
      out.push([off, off + line.length])
      off += len
      continue
    }
    // 首行 `---` 开启 frontmatter，到 `---` / `...` 收口（未收口 = 整篇按 frontmatter 处理）
    if (i === 0 && line.trim() === '---') {
      let j = 1
      for (; j < lines.length; j++) {
        const t = lines[j].trim()
        if (t === '---' || t === '...') break
      }
      const endLine = Math.min(j, lines.length - 1)
      let end = off
      for (let k = i; k <= endLine; k++) end += lines[k].length + 1
      out.push([off, end - 1])
      off = end
      i = endLine
      continue
    }
    // 行内代码：成对反引号串整段跳过
    for (const m of line.matchAll(/`+[^`]*`+/g)) out.push([off + m.index, off + m.index + m[0].length])
    off += len
  }
  return out
}

/** `[[目标|别名]]` → `[别名或目标](编码后的 .md 路径)`；锚点拆出单独编码；空目标与 `[[#锚点]]` 不可逆，跳过 */
function wikiToMdRep(m: RegExpExecArray): string | null {
  const target = (m[1] ?? '').trim()
  if (!target) return null
  const hash = target.indexOf('#')
  const path = hash < 0 ? target : target.slice(0, hash)
  const anchor = hash < 0 ? '' : target.slice(hash + 1)
  if (!path) return null
  const md = `${encodeMdTarget(path)}.md${anchor ? `#${encodeMdTarget(anchor)}` : ''}`
  const label = (m[2] ?? '').trim() || target
  return `[${label}](${md})`
}

/** `[别名](目标.md)` → `[[目标|别名]]`；别名与目标同名省别名；别名带 `|`/`[]` 的 wiki 表达不了，跳过 */
function mdToWikiRep(m: RegExpExecArray): string | null {
  if (m[1]) return null
  const alias = (m[2] ?? '').trim()
  const target = mdDemoTarget(m[3] ?? '')
  if (!target) return null
  if (alias.includes('|') || alias.includes('[') || alias.includes(']')) return null
  const hash = target.indexOf('#')
  const note = hash < 0 ? target : target.slice(0, hash)
  if (!alias || alias === note || alias === target) return `[[${target}]]`
  return `[[${target}|${alias}]]`
}

function transform(content: string, fmt: LinkFormat): { text: string; count: number } {
  const prot = protectedRanges(content)
  const hit = (from: number, to: number) => prot.some(([a, b]) => from < b && to > a)
  const re = fmt === 'md' ? WIKI : MD_LINK
  let out = ''
  let last = 0
  let count = 0
  for (const m of content.matchAll(re)) {
    const from = m.index ?? 0
    const to = from + m[0].length
    if (hit(from, to)) continue
    const rep = fmt === 'md' ? wikiToMdRep(m) : mdToWikiRep(m)
    if (rep === null) continue
    out += content.slice(last, from) + rep
    last = to
    count++
  }
  if (!count) return { text: content, count: 0 }
  return { text: out + content.slice(last), count }
}

/** 整篇正文按目标格式转换双链；没有可转换项时原样返回 */
export function convertLinks(content: string, fmt: LinkFormat): string {
  return transform(content, fmt).text
}

/** 转换将会改动的链接处数（0 = 没有可转换的双链） */
export function countLinks(content: string, fmt: LinkFormat): number {
  return transform(content, fmt).count
}
