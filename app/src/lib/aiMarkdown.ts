/**
 * AI 消息 Markdown → 白名单 AST（打磨七波 3/4）。渲染纯前端，不用 Milkdown（太重）。
 *
 * 管线：marked.lexer → sanitizeMd → Block[]，React 侧（components/AiMarkdown.tsx）把 AST
 * 渲染成元素。**输出树就是安全边界**：AI 回答属不可信内容，这里只保留白名单 token 类型，
 * 原始 HTML（html/tag）整块丢弃、非 http/https 的链接降级为纯文本——全程不产生 HTML 字符串，
 * React 文本子节点天然转义，等价于 W4 分享页 ammonia 在前端的白名单清洗。
 * `[[双链]]` 只在普通文本 run 里识别（行内码 / 代码块 / 链接文字内不转），解析成独立 wiki run。
 */

import { lexer, type Token, type Tokens } from 'marked'

/** 与 editorWiki.ts / lib/links.ts 同一语义：[[目标#段落|别名]] */
const WIKI = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'em' | 'strong' | 'del'; children: Inline[] }
  | { t: 'code'; text: string }
  | { t: 'link'; url: string; children: Inline[] }
  | { t: 'br' }
  | { t: 'wiki'; target: string; anchor: string | null; alias: string | null }

export interface ListItem {
  /** 任务列表项：true/false = 勾选态；null = 普通项 */
  task: boolean | null
  blocks: Block[]
}

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'h'; level: number; children: Inline[] }
  | { t: 'code'; lang: string | null; text: string }
  | { t: 'quote'; blocks: Block[] }
  | { t: 'list'; ordered: boolean; items: ListItem[] }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' }

/** 仅 http/https 可点（防 javascript:/data: 注入），其余降级为纯文本 */
export function safeHref(url: string): string | null {
  return /^https?:\/\/\S+$/i.test(url.trim()) ? url.trim() : null
}

/** 把一段普通文本里的 `[[双链]]` 拆成 text / wiki run；不成对的 `[[` 原样保留（纯文本不误伤） */
export function splitWiki(text: string): Inline[] {
  const out: Inline[] = []
  let last = 0
  WIKI.lastIndex = 0
  for (const m of text.matchAll(WIKI)) {
    if (m.index > last) out.push({ t: 'text', text: text.slice(last, m.index) })
    const raw = m[1]
    const hash = raw.indexOf('#')
    const target = (hash >= 0 ? raw.slice(0, hash) : raw).trim()
    // 目标为空（如 [[#段落]]）不是双链：原文保留
    if (!target) {
      out.push({ t: 'text', text: m[0] })
    } else {
      const anchor = hash >= 0 ? raw.slice(hash + 1).trim() : null
      out.push({ t: 'wiki', target, anchor: anchor || null, alias: m[2]?.trim() ?? null })
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ t: 'text', text: text.slice(last) })
  return out
}

function inline(tokens: Token[], inLink: boolean): Inline[] {
  const out: Inline[] = []
  const pushText = (text: string) => {
    if (!text) return
    // 链接文字里不再识别双链（嵌套可点元素）——普通文本 run 才拆 wiki
    const runs = inLink ? [{ t: 'text', text } as Inline] : splitWiki(text)
    for (const r of runs) {
      const prev = out.at(-1)
      // 相邻纯文本合并，AST 更小、断句测试更直观
      if (r.t === 'text' && prev?.t === 'text') prev.text += r.text
      else out.push(r)
    }
  }
  for (const tk of tokens) {
    switch (tk.type) {
      case 'text': {
        const text = tk as Tokens.Text
        // 带 tokens 的 text token（列表项正文）：.text 是含标记的原文，只递归子 token，否则内容重复
        if (Array.isArray(text.tokens) && text.tokens.length > 0) out.push(...inline(text.tokens, inLink))
        else pushText(text.text)
        break
      }
      case 'escape':
        pushText((tk as Tokens.Escape).text)
        break
      case 'em':
      case 'strong':
      case 'del':
        out.push({ t: tk.type, children: inline((tk as Tokens.Em).tokens, inLink) })
        break
      case 'codespan':
        out.push({ t: 'code', text: (tk as Tokens.Codespan).text })
        break
      case 'br':
        out.push({ t: 'br' })
        break
      case 'link': {
        const link = tk as Tokens.Link
        const children = inline(link.tokens, true)
        const url = safeHref(link.href)
        if (url) out.push({ t: 'link', url, children })
        else pushText(link.text || link.href) // javascript: 等危险方案 → 降级纯文本
        break
      }
      case 'image':
        // 图片不渲染：AI 给出的地址会外发加载（隐私），保留 alt 文本
        pushText((tk as Tokens.Image).text)
        break
      case 'html':
      case 'tag':
        // 原始 HTML 一律不渲染（防注入的核心一条）
        break
      default:
        break
    }
  }
  return out
}

function cell(tokens: Token[]): Inline[] {
  return inline(tokens, false)
}

function blocks(tokens: Token[]): Block[] {
  const out: Block[] = []
  for (const tk of tokens) {
    switch (tk.type) {
      case 'paragraph':
        out.push({ t: 'p', children: inline((tk as Tokens.Paragraph).tokens, false) })
        break
      case 'heading':
        out.push({ t: 'h', level: Math.min(6, Math.max(1, (tk as Tokens.Heading).depth)), children: inline((tk as Tokens.Heading).tokens, false) })
        break
      case 'code':
        out.push({ t: 'code', lang: (tk as Tokens.Code).lang?.trim() || null, text: (tk as Tokens.Code).text })
        break
      case 'blockquote':
        out.push({ t: 'quote', blocks: blocks((tk as Tokens.Blockquote).tokens) })
        break
      case 'list': {
        const list = tk as Tokens.List
        out.push({
          t: 'list',
          ordered: list.ordered,
          items: list.items.map(item => {
            // 任务复选框是 item.tokens 开头的 checkbox token：剥出来记状态，正文走子块
            const rest = item.task && item.tokens[0]?.type === 'checkbox' ? item.tokens.slice(1) : item.tokens
            return { task: item.task ? Boolean(item.checked) : null, blocks: blocks(rest) }
          }),
        })
        break
      }
      case 'table': {
        const table = tk as Tokens.Table
        out.push({
          t: 'table',
          head: table.header.map(h => cell(h.tokens)),
          rows: table.rows.map(row => row.map(c => cell(c.tokens))),
        })
        break
      }
      case 'hr':
        out.push({ t: 'hr' })
        break
      case 'space':
      case 'html':
      case 'def':
        // 空隙与原始 HTML / 链接定义不产生内容
        break
      default:
        break
    }
  }
  return out
}

/** 纯管线入口：Markdown 文本 → 白名单 AST（同输入同输出，node --test 可测）。
 *  MemCrashDiag ⑤：有界 FIFO 缓存——流式期间 AIPanel 每帧对全部历史消息重解析是 O(n²)，
 *  命中即复用同一 AST（渲染侧只读）；流式中的末条消息每 delta 内容都变、天然不命中。 */
const MD_CACHE_MAX = 256
const mdCache = new Map<string, Block[]>()

export function sanitizeMd(markdown: string): Block[] {
  const hit = mdCache.get(markdown)
  if (hit) return hit
  const ast = blocks(lexer(markdown, { async: false, gfm: true }) as Token[])
  if (mdCache.size >= MD_CACHE_MAX) mdCache.delete(mdCache.keys().next().value!)
  mdCache.set(markdown, ast)
  return ast
}

/** 双链 run 的显示文本：别名优先，否则「目标(#段落)」 */
export function wikiLabel(run: { target: string; anchor: string | null; alias: string | null }): string {
  return run.alias || (run.anchor ? `${run.target}#${run.anchor}` : run.target)
}
