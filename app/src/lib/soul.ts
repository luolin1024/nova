// Bots 最小版（T-52 路线 2）的 SOUL.md 纯逻辑：路径口径、唤醒提示词、回答里 memory 围栏
// 的提取、记忆点追加进「## 记忆」节。Bot 的常驻会话复用 ai 会话机制（SOUL.md 每轮经
// systemExtra 注入），记忆落盘走 readNote → Diff 预览确认 → saveNote 哈希链（AI 写盘红线）。

/** Bot 的 SOUL.md 库内相对路径（与 Rust bots::soul_path 同口径） */
export function soulPath(name: string): string {
  return `bots/${name}/SOUL.md`
}

/** 常驻会话的标题前缀（首轮建会话时的 conversationTitle；历史下拉一眼认出 Bot 会话） */
export const BOT_TITLE_PREFIX = 'Bot·'

/**
 * 手动唤醒的一轮提示词：读自己的 SOUL.md（已在 system）→ 自省 → 回应；要长期记住的新信息
 * 用 memory 围栏块输出（每行一条），由 extractMemory 抽出走 Diff 确认落盘。
 */
export function wakePrompt(name: string): string {
  return (
    `【唤醒】你是 ${name}，这是一轮自主运行：回顾你的 SOUL.md（已作为系统提示给你）与本会话，做一次自省——` +
    '记忆里有没有过时的？这轮注意到什么值得长期记住的新信息（偏好、进展、决定）？给出简短的自省与回应。' +
    '若确有要记住的新信息，在回答最后输出一个 memory 围栏块，每行一条，例如：\n```memory\n- 要记住的点\n```\n' +
    '没有就不输出围栏；围栏之外不要罗列记忆内容。'
  )
}

/** 一轮唤醒最多记住的点数（防一轮灌爆记忆节；超出的丢弃） */
const MEMORY_CAP = 10

/**
 * 从回答里抽出 memory 围栏块（```memory … ```）里的行：剥行首列表符、去空行、按首次出现去重；
 * 最多 MEMORY_CAP 条。没有围栏 / 空围栏 = 空数组（本轮没有要记的点）。
 */
export function extractMemory(answer: string): string[] {
  const out: string[] = []
  for (const m of answer.matchAll(/^```memory[ \t]*\n([\s\S]*?)\n?```[ \t]*$/gm)) {
    for (const line of m[1].split('\n')) {
      const point = line.trim().replace(/^[-*+]\s+/, '').trim()
      if (point && !out.includes(point)) out.push(point)
      if (out.length >= MEMORY_CAP) return out
    }
  }
  return out
}

/** 「## 记忆」节标题行（Rust soul_template 同一口径） */
const MEMORY_HEADING = /^##\s*记忆\s*$/

/**
 * 把记忆点追加进 SOUL.md：已有「## 记忆」节就加在该节末尾（下一个标题之前），每行一条
 * `- 点`；没有该节就在文末补节。已在 SOUL.md 里的点跳过；全被跳过或空列表 = 原样返回
 * （无变化就不弹 Diff）。
 */
export function appendMemory(soul: string, points: string[]): string {
  const useful = points.filter(p => p.trim() && !soul.includes(`- ${p.trim()}`)).map(p => `- ${p.trim()}`)
  if (useful.length === 0) return soul
  const lines = soul.split('\n')
  const at = lines.findIndex(l => MEMORY_HEADING.test(l.trim()))
  if (at === -1) {
    let base = soul.replace(/\n+$/, '')
    return `${base}\n\n## 记忆\n\n${useful.join('\n')}\n`
  }
  let end = lines.findIndex((l, i) => i > at && /^#{1,6}\s/.test(l.trim()))
  if (end === -1) end = lines.length
  // 记忆节末尾可能带空行（节与下一节之间的分隔）：插在空行之前，节内保持紧凑
  let insert = end
  while (insert > at + 1 && lines[insert - 1]?.trim() === '') insert -= 1
  lines.splice(insert, 0, ...useful)
  return lines.join('\n')
}
