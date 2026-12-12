/**
 * 命令面板查询的纯逻辑（C8②③）：多条件过滤与逐词高亮。
 * - 条件：沿既有前缀风格新增 `tag:xx`（只看含标签 xx 的笔记）与 `path:xx`（路径含 xx），
 *   可与任意文字组合、可叠加（多条件 AND）；`-词` 为排除词（后端 FTS 令牌级 NOT）；
 *   `"短语"` 引号原样保留（短语语义在后端 FTS5）；`>` `[[` `#` `?` 前缀语义不变。
 * - 高亮：后端把查询分词（OR），命中不一定连续，逐词在标题与摘要里标亮。
 */

export interface Conditions {
  /** tag: 前缀收集到的标签（AND） */
  tags: string[]
  /** path: 前缀收集到的路径片段（AND，子串大小写不敏感） */
  paths: string[]
  /** -前缀收集到的排除词（AND NOT；正文级在后端 FTS，清单上按标题/路径尽力过滤） */
  excl: string[]
  /** 去掉条件记号后的搜索词（引号原样保留） */
  text: string
}

const COND_RE = /^(tag|path):(.+)$/i

/** 面板查询解析：先取 `>` `[[` `#` `?` 类型前缀，再从剩余部分提取 tag:/path:/-排除 条件 */
export function parseQuery(query: string): { prefix: string; cond: Conditions } {
  const q = query.trim()
  const prefix = ['[[', '>', '#', '?'].find(p => q.startsWith(p)) ?? ''
  const tags: string[] = []
  const paths: string[] = []
  const excl: string[] = []
  const words: string[] = []
  for (const token of q.slice(prefix.length).trim().split(/\s+/).filter(Boolean)) {
    if (token.length > 1 && token.startsWith('-')) {
      excl.push(token.slice(1))
      continue
    }
    const m = COND_RE.exec(token)
    if (m?.[1] === 'tag') tags.push(m[2])
    else if (m?.[1] === 'path') paths.push(m[2])
    else words.push(token)
  }
  return { prefix, cond: { tags, paths, excl, text: words.join(' ') } }
}

/**
 * 按条件过滤带路径的结果。tagSets[tag] 缺失（还没查到或标签不存在）按空集处理，
 * 过滤词不参与「新建笔记」之类的文字匹配由调用方保证。
 */
export function filterByConditions<T extends { path: string }>(hits: T[], cond: Conditions, tagSets: Record<string, Set<string>>): T[] {
  for (const tag of cond.tags) {
    const set = tagSets[tag]
    if (!set) return []
    hits = hits.filter(h => set.has(h.path))
  }
  for (const p of cond.paths) {
    const needle = p.toLowerCase()
    hits = hits.filter(h => h.path.toLowerCase().includes(needle))
  }
  for (const e of cond.excl) {
    const needle = e.toLowerCase()
    hits = hits.filter(h => {
      if (h.path.toLowerCase().includes(needle)) return false
      if ('title' in h && typeof h.title === 'string' && h.title.toLowerCase().includes(needle)) return false
      return true
    })
  }
  return hits
}

/** 多条件下没有搜索词也算有效查询（只按条件过滤） */
export const hasConditions = (cond: Conditions): boolean => cond.tags.length > 0 || cond.paths.length > 0 || cond.excl.length > 0

/** 命中区间（半开）：逐词找最早的命中处，重叠跳过；查询为空返回空 */
export function tokenSpans(text: string, tokens: string[]): [number, number][] {
  const out: [number, number][] = []
  const lower = text.toLowerCase()
  let from = 0
  for (;;) {
    let best: [number, number] | null = null
    for (const t of tokens) {
      const token = t.toLowerCase()
      if (!token) continue
      const at = lower.indexOf(token, from)
      if (at >= 0 && (best === null || at < best[0])) best = [at, at + token.length]
    }
    if (!best) break
    out.push(best)
    from = best[1]
  }
  return out
}

/** 高亮用的查询词：按空白拆；连续中文按二字滑窗拆（后端分词器对 CJK 也按短词命中，整串常找不到） */
export function queryTokens(query: string): string[] {
  const out: string[] = []
  for (const word of query.trim().split(/\s+/).filter(Boolean)) {
    const cjk = /^\p{Script=Han}+$/u.test(word)
    if (!cjk || word.length <= 2) {
      out.push(word)
      continue
    }
    for (let i = 0; i + 2 <= word.length; i++) out.push(word.slice(i, i + 2))
  }
  return out
}
