/**
 * 文本差异（ADR-021：AI 的写入与版本对比都要先给用户看）。
 * 按句子切开做最长公共子序列，把连续的差异合成一个个可以单独接受或拒绝的修改块。
 * 纯函数，没有依赖：`node --test src/lib/diff.test.ts`。
 */

export type Piece =
  | { kind: 'same'; text: string }
  | { kind: 'change'; index: number; before: string; after: string }

/** 超过这个规模（两边句子的乘积）就不再逐句对齐，整段算一个修改块 */
const MAX_CELLS = 4_000_000

/**
 * 切成「到句末标点为止、连同紧跟的换行」的片段；长句再按逗号切。
 * 换行跟着前一句走，新增的一行才会整个落进同一个修改块。每个字符都落在某一片里，拼回去就是原文
 */
const SENTENCE = /[^。！？!?；;，,、\n]+[。！？!?；;，,、]*\n*|\n+/g

export function sentences(text: string): string[] {
  return text.match(SENTENCE) ?? []
}

/** 最长公共子序列的回溯路径：每个元素是 `'='`（相同）、`'-'`（原文有、新文没有）或 `'+'` */
function align(a: string[], b: string[]): ('=' | '-' | '+')[] {
  const n = a.length
  const m = b.length
  // DP 表按行滚动；另存每行的方向，回溯时用
  const dirs: Uint8Array[] = []
  let prev = new Uint32Array(m + 1)
  for (let i = 1; i <= n; i++) {
    const row = new Uint32Array(m + 1)
    const dir = new Uint8Array(m + 1)
    for (let j = 1; j <= m; j++) {
      if (a[i - 1] === b[j - 1]) {
        row[j] = prev[j - 1] + 1
        dir[j] = 1 // 左上
      } else if (prev[j] >= row[j - 1]) {
        row[j] = prev[j]
        dir[j] = 2 // 上
      } else {
        row[j] = row[j - 1]
        dir[j] = 3 // 左
      }
    }
    dirs.push(dir)
    prev = row
  }
  const ops: ('=' | '-' | '+')[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const d = i > 0 ? dirs[i - 1][j] : 3
    if (i > 0 && j > 0 && d === 1) {
      ops.push('=')
      i--
      j--
    } else if (i > 0 && (j === 0 || d === 2)) {
      ops.push('-')
      i--
    } else {
      ops.push('+')
      j--
    }
  }
  return ops.reverse()
}

export function diffPieces(before: string, after: string): Piece[] {
  if (before === after) {
    return before ? [{ kind: 'same', text: before }] : []
  }
  const a = sentences(before)
  const b = sentences(after)
  if (a.length * b.length > MAX_CELLS) {
    return [{ kind: 'change', index: 0, before, after }]
  }
  const pieces: Piece[] = []
  let same = ''
  let removed = ''
  let added = ''
  let index = 0
  const flushSame = () => {
    if (same) pieces.push({ kind: 'same', text: same })
    same = ''
  }
  // 连续的一删一增属于同一处修改
  const flushChange = () => {
    if (removed || added) pieces.push({ kind: 'change', index: index++, before: removed, after: added })
    removed = ''
    added = ''
  }
  for (const op of align(a, b)) {
    if (op === '=') {
      // 相同的句子两边各消费一个，不能只动一边
      flushChange()
      same += a.shift()!
      b.shift()
    } else if (op === '-') {
      flushSame()
      removed += a.shift()!
    } else {
      flushSame()
      added += b.shift()!
    }
  }
  flushChange()
  flushSame()
  return pieces
}

/** 按每个修改块的决定拼出最终文本：接受用新文，拒绝留原文 */
export function applyPieces(pieces: Piece[], accept: (index: number) => boolean): string {
  let out = ''
  for (const p of pieces) {
    if (p.kind === 'same') out += p.text
    else out += accept(p.index) ? p.after : p.before
  }
  return out
}
