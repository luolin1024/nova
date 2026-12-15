// T-27 Information Hub 连接器（RSS/GitHub）纯函数核心：
// feed/repo 解析、条目哈希与去重、文件命名与笔记体。运行：node --test src/lib/hub.test.ts
// T-121 ④ 迁沙箱包后：编排 = 宿主桥 hub.pull（PluginPanel deps：hub_exec 抓取 + 本模块 pullSource 落盘），
// 源配置存 plugin_storage（`hub`:`sources`）。

/** 一个订阅源（plugin_storage `hub`:`sources` 的落盘形状） */
export interface HubSource {
  id: string
  kind: 'rss' | 'github'
  /** rss = feed URL；github = owner/repo */
  url: string
  /** 展示名兼落盘目录名（已安全化） */
  name: string
  /** 库内目标目录段（单层，相对库根）；条目落 `<folder>/RSS|GitHub/<name>/` */
  folder: string
  /** 拉取频率（分钟，钳 5..1440） */
  minutes: number
  enabled: boolean
}

/** 一条待入库条目 */
export interface HubItem {
  guid: string
  link: string
  title: string
  /** YYYY-MM-DD 或原始日期串（解析不了就空） */
  date: string
  content: string
}

/** FNV-1a 32 位（去重只要求同一输入稳定同输出，非加密场景） */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** XML/HTML 实体反转义（数字与常用命名；未知实体原样保留） */
export function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = Number(d)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _
    })
    .replace(/&([a-z]+);/gi, (m, n: string) => named[n.toLowerCase()] ?? m)
}

/** 取块内首个 `<tag>…</tag>` 命中：剥 CDATA 包裹、反转义、修空白；没有 = 空串 */
export function tagText(block: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block)
  if (!m) return ''
  return decodeEntities(m[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim())
}

function matchBlocks(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi'))].map(m => m[1]!)
}

/** 解析 RSS 2.0 与 Atom（guid 缺省回落 link，link 缺省回落 <link href>；两项皆空则弃） */
export function parseFeed(xml: string): HubItem[] {
  const blocks = [...matchBlocks(xml, 'item'), ...matchBlocks(xml, 'entry')]
  return blocks
    .map(b => {
      const href = /<link\s[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? ''
      const link = tagText(b, 'link') || href
      const guid = tagText(b, 'guid') || tagText(b, 'id') || link
      const date = tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated')
      const content =
        tagText(b, 'content:encoded') || tagText(b, 'content') || tagText(b, 'description') || tagText(b, 'summary')
      return { guid, link, title: tagText(b, 'title'), date, content }
    })
    .filter(i => i.guid || i.link)
}

/** HTML → 纯文本（RSS description 常是 HTML 片段）：script/style 连块删、块级标签换行、其余标签剥掉 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<\/(p|div|li|h[1-6])\s*>|<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 文件名安全化：Windows 保留字符与控制字符剔除、空白折叠、首尾点空格去掉、截 48 字 */
export function sanitizeTitle(title: string): string {
  const cleaned = title
    .replace(/[\0-\x1f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return cleaned.slice(0, 48).trim() || '无题'
}

/** 条目稳定哈希：guid 优先，缺省 link，再缺省 title（同条目改名/换序不重收） */
export function itemHash(item: Pick<HubItem, 'guid' | 'link' | 'title'>): string {
  return fnv1a(item.guid || item.link || item.title)
}

/** 入库文件名：`<hash8> <标题>.md`（前缀哈希即去重键，标题改了也不重复入库） */
export function fileNameFor(item: Pick<HubItem, 'guid' | 'link' | 'title'>): string {
  return `${itemHash(item)} ${sanitizeTitle(item.title)}.md`
}

/** 目录清单 → 已见哈希集（文件名前缀即哈希；没带前缀的用户笔记不算） */
export function knownHashes(names: string[]): Set<string> {
  const out = new Set<string>()
  for (const n of names) {
    const m = /^([0-9a-f]{8}) /.exec(n)
    if (m) out.add(m[1]!)
  }
  return out
}

/** 去重：只留未见过的条目（同批内部重复也合并） */
export function dedupe(items: HubItem[], known: Set<string>): HubItem[] {
  const seen = new Set(known)
  return items.filter(i => {
    const h = itemHash(i)
    if (seen.has(h)) return false
    seen.add(h)
    return true
  })
}

/** GitHub 源的取数端点（匿名 REST：最近 10 个 release + 20 个开放 issue；repo 形如 owner/repo） */
export function githubEndpoints(repo: string): { releases: string; issues: string } | null {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(repo.trim())
  return m
    ? {
        releases: `https://api.github.com/repos/${m[1]}/${m[2]}/releases?per_page=10`,
        issues: `https://api.github.com/repos/${m[1]}/${m[2]}/issues?per_page=20&state=open`,
      }
    : null
}

/** GitHub releases 响应 → 条目（guid = html_url） */
export function parseGithubReleases(list: unknown): HubItem[] {
  if (!Array.isArray(list)) return []
  return list
    .map((r): HubItem => {
      const o = (r ?? {}) as { tag_name?: string; name?: string; html_url?: string; published_at?: string; body?: string }
      const link = o.html_url ?? ''
      return { guid: link, link, title: o.name || o.tag_name || '', date: (o.published_at ?? '').slice(0, 10), content: o.body ?? '' }
    })
    .filter(i => i.link)
}

/** GitHub issues 响应 → 条目（PR 剔除；guid = html_url） */
export function parseGithubIssues(list: unknown): HubItem[] {
  if (!Array.isArray(list)) return []
  return list.flatMap((i): HubItem[] => {
    const o = (i ?? {}) as { number?: number; title?: string; html_url?: string; created_at?: string; body?: string; pull_request?: unknown }
    if (o.pull_request) return []
    const link = o.html_url ?? ''
    return link ? [{ guid: link, link, title: o.title || `#${o.number ?? '?'}`, date: (o.created_at ?? '').slice(0, 10), content: o.body ?? '' }] : []
  })
}

/** 源 → 条目落盘目录（相对库根） */
export function sourceDir(source: Pick<HubSource, 'kind' | 'name' | 'folder'>): string {
  return `${source.folder}/${source.kind === 'rss' ? 'RSS' : 'GitHub'}/${source.name}`
}
/** 条目 → 笔记 Markdown（frontmatter 键值 + 正文摘要（4000 字截断）+ 原文链接） */
export function noteBody(source: Pick<HubSource, 'kind' | 'name'>, item: HubItem): string {
  const head = [
    '---',
    `source: ${source.kind === 'rss' ? 'RSS' : 'GitHub'} / ${source.name}`,
    ...(item.link ? [`link: ${item.link}`] : []),
    ...(item.date ? [`published: ${item.date}`] : []),
    '---',
    '',
    `# ${item.title}`,
    '',
  ]
  const text = source.kind === 'rss' ? htmlToText(item.content) : item.content.trim()
  const body = text.length > 4000 ? `${text.slice(0, 4000)}\n\n（正文超长已截断）` : text
  const tail = item.link ? ['', `[查看原文](${item.link})`, ''] : ['']
  return [...head, body, ...tail].join('\n')
}

/**
 * 一源的完整拉取编排（T-121 ④b）：网络/磁盘经 io 注入（生产 = hub_exec 受控桥 + 目录树清单 + saveNote），
 * 解析去重命名全是本模块纯函数——官方 Hub 视图迁沙箱包后，宿主侧桥实现继续复用同一份逻辑（node 可测）。
 */
export interface HubPullIo {
  fetch(url: string): Promise<{ status: number; body: string }>
  /** 目标目录现有文件名清单（去重键 = 文件名前缀哈希） */
  listNames(dir: string): Promise<string[]>
  saveNote(path: string, content: string): Promise<void>
}

async function fetchParsed(io: HubPullIo, url: string): Promise<{ status: number; body: string; json: unknown }> {
  const res = await io.fetch(url)
  let json: unknown = null
  try {
    json = JSON.parse(res.body)
  } catch {
    // 非 JSON（RSS XML）保持 null
  }
  return { status: res.status, body: res.body, json }
}

/** 一源的取数与解析：RSS 取 feed；GitHub 并取 releases + issues（非 200 的通道按空处理） */
async function fetchItems(io: HubPullIo, source: HubSource): Promise<HubItem[]> {
  if (source.kind === 'rss') {
    const r = await fetchParsed(io, source.url)
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`)
    return parseFeed(r.body)
  }
  const eps = githubEndpoints(source.url)
  if (!eps) throw new Error('仓库格式应为 owner/repo')
  const [rel, iss] = await Promise.all([fetchParsed(io, eps.releases), fetchParsed(io, eps.issues)])
  return [...(rel.status === 200 ? parseGithubReleases(rel.json) : []), ...(iss.status === 200 ? parseGithubIssues(iss.json) : [])]
}

/** 拉一源：目录清单取已见哈希 → 去重 → 逐条新建落盘；返回新增条数 */
export async function pullSource(source: HubSource, io: HubPullIo): Promise<number> {
  const dir = sourceDir(source)
  const known = knownHashes(await io.listNames(dir))
  const fresh = dedupe(await fetchItems(io, source), known)
  for (const item of fresh) {
    await io.saveNote(`${dir}/${fileNameFor(item)}`, noteBody(source, item))
  }
  return fresh.length
}

/** plugin_storage 读回的形状 → 合法源清单（非法条目丢弃、字段一律修正，不抛） */
export function parseSources(v: unknown): HubSource[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((s): HubSource[] => {
    if (!s || typeof s !== 'object') return []
    const o = s as Record<string, unknown>
    const kind = o.kind === 'github' ? 'github' : o.kind === 'rss' ? 'rss' : null
    const url = typeof o.url === 'string' ? o.url.trim() : ''
    if (!kind || !url) return []
    const minutes =
      typeof o.minutes === 'number' && Number.isFinite(o.minutes) ? Math.min(1440, Math.max(5, Math.round(o.minutes))) : 30
    const folder = sanitizeTitle(typeof o.folder === 'string' && o.folder.trim() ? o.folder : '收集箱')
    const fallbackName =
      kind === 'rss'
        ? (() => {
            try {
              return new URL(url).hostname
            } catch {
              return url
            }
          })()
        : url.replace(/\//g, '-')
    return [
      {
        id: typeof o.id === 'string' && o.id ? o.id : fnv1a(url),
        kind,
        url,
        name: sanitizeTitle(typeof o.name === 'string' && o.name.trim() ? o.name : fallbackName),
        folder,
        minutes,
        enabled: o.enabled !== false,
      },
    ]
  })
}
