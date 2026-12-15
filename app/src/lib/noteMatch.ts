/** 笔记标题/路径的模糊匹配（Obsidian 式排序）。`[[` 补全（MarkdownEditor）与 AI 面板 `@` 引用共用一套口径。 */

/** 补全候选的一篇笔记：标题、库内路径、最近编辑时间（排序用） */
export interface NoteRef {
  title: string
  path: string
  mtime: number
}

/** q 是否按顺序出现在 t 里（跳字模糊匹配，空串算命中） */
export function isSubsequence(q: string, t: string): boolean {
  let i = 0
  for (const ch of t) {
    if (ch === q[i] && i < q.length) i++
    if (i === q.length) return true
  }
  return i === q.length
}

/**
 * Obsidian 式补全排序：空查询按最近编辑；否则精确 > 标题前缀 > 标题包含 > 路径包含 > 跳字，
 * 同级按最近编辑。目录名用于同名笔记的消歧展示。中文直接子串匹配，输入中文可命中。
 */
export function rankNotes(notes: NoteRef[], q: string, limit: number): { title: string; dir: string; path: string }[] {
  const pick = (n: NoteRef) => {
    const slash = n.path.lastIndexOf('/')
    return { title: n.title, dir: slash < 0 ? '' : n.path.slice(0, slash), path: n.path }
  }
  if (q === '') {
    return [...notes].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)).slice(0, limit).map(pick)
  }
  const ql = q.toLowerCase()
  const scored: { n: NoteRef; s: number }[] = []
  for (const n of notes) {
    const t = n.title.toLowerCase()
    const s = t === ql ? 0 : t.startsWith(ql) ? 1 : t.includes(ql) ? 2 : n.path.toLowerCase().includes(ql) ? 3 : isSubsequence(ql, t) ? 4 : -1
    if (s >= 0) scored.push({ n, s })
  }
  return scored
    .sort((a, b) => a.s - b.s || b.n.mtime - a.n.mtime || a.n.path.localeCompare(b.n.path))
    .slice(0, limit)
    .map(({ n }) => pick(n))
}

// ---------- 目录模糊匹配（「移动到」输入卡，T-120②） ----------

/**
 * 目录相对路径的模糊排序：与 rankNotes 同五级口径——精确 > 前缀 > 包含 > 路径段 > 跳字，
 * 大小写不敏感、中文直接子串；精确/前缀/包含先看末段目录名，再看整条相对路径。
 * 同级按路径字典序；空查询 = 全部按字典序（浏览模式）。limit 截断。
 */
export function rankDirs(paths: string[], q: string, limit: number): string[] {
  if (q === '') return [...paths].sort((a, b) => a.localeCompare(b)).slice(0, limit)
  const ql = q.toLowerCase()
  const scored: { p: string; s: number }[] = []
  for (const p of paths) {
    const pl = p.toLowerCase()
    const nl = (p.split('/').pop() ?? p).toLowerCase()
    const s =
      nl === ql || pl === ql ? 0
      : nl.startsWith(ql) || pl.startsWith(ql) ? 1
      : nl.includes(ql) ? 2
      : pl.includes(ql) ? 3
      : isSubsequence(ql, nl) || isSubsequence(ql, pl) ? 4
      : -1
    if (s >= 0) scored.push({ p, s })
  }
  return scored
    .sort((a, b) => a.s - b.s || a.p.localeCompare(b.p))
    .slice(0, limit)
    .map(({ p }) => p)
}

// ---------- AI 面板的 @ 引用解析（N3b） ----------

/** 输入框里待补全的 `@token`：start = '@' 的下标，caret = 光标位置（token 一直延伸到 caret） */
export interface MentionToken {
  start: number
  caret: number
  query: string
}

/** @ 之后的查询词最多取这么长：再长就不是在打补全了 */
const MENTION_MAX = 50

/**
 * 光标在 caret 时是否正打着 `@关键词`：从 caret 往前扫，@ 必须在行首或空白之后
 * （`mail@example.com` 不触发），token 中途不能有空白（`@甲 乙` 只认到「甲」为止才算有效）。
 * 不在打 @ 补全时返回 null。
 */
export function parseMentionToken(value: string, caret: number): MentionToken | null {
  if (caret <= 0 || caret > value.length) return null
  for (let i = caret - 1; i >= 0; i--) {
    const ch = value[i]
    if (/\s/.test(ch)) return null
    if (ch === '@') {
      const boundary = i === 0 || /\s/.test(value[i - 1])
      if (!boundary) return null
      const query = value.slice(i + 1, caret)
      if (query.length > MENTION_MAX) return null
      return { start: i, caret, query }
    }
  }
  return null
}

/** 选中候选后删掉输入框里打了一半的 `@关键词`（连 @ 一起删），返回新文本与光标应落的位置 */
export function removeMention(value: string, token: MentionToken): { value: string; caret: number } {
  const next = value.slice(0, token.start) + value.slice(token.caret)
  return { value: next, caret: token.start }
}
