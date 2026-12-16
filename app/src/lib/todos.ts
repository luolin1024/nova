/**
 * 任务清单的纯逻辑（工作模式重构 PRD §0.6）：笔记勾选项的勾选回写。
 * 勾选回写 = 读盘现取内容 → 翻转目标行的勾选标记 → 经 saveNote 哈希链写回
 * （保存落点每次现取，0h F1 教训；重索引后 index.db 的 todos 自动跟上）。
 */

/** Windows 段分隔含反斜杠、盘符冒号段非法（Rust util::bad_segment 同口径）；node 测试环境无 navigator 按 unix */
const IS_WIN = typeof navigator !== 'undefined' && /win/i.test(String(navigator.platform))

/**
 * 库内相对路径形状守卫（Rust util::safe_join 的前端镜像）：true = 后端必拒读（「非法路径」）。
 * 来源笔记行路径空/形状非法 = 来源必失（T-142 源删则任务删）：不发起读盘，勾选直接走删行通道。
 */
export function isIllegalPath(path: string): boolean {
  if (path === '') return true
  if (path.startsWith('/') || path.startsWith('\\')) return true
  let count = 0
  for (const seg of path.split(IS_WIN ? /[\\/]/ : '/')) {
    if (seg === '') continue // Rust components 跳过空段（'a//b.md' 合法）
    if (seg.startsWith('.') || (IS_WIN && seg.includes(':'))) return true
    count += 1
  }
  return count === 0 // 空段全跳 = Rust count==0 拒绝
}

/** 读盘报「来源文件已删」（NotFound）的识别：`os error 2/3` 是 Rust io::Error 的原始码，
 *  跨语言/区域设置稳定（中文 Windows =「系统找不到指定的文件。 (os error 2)」，英文同类）。
 *  命中即源删（T-142 源删则任务删，勾选转删行通道）；其余读盘错误照常报「回写失败」 */
export function isSourceMissing(msg: string): boolean {
  return /os error [23]/.test(msg)
}

/** 翻转第 line 行（0 起）的 `- [ ]` ↔ `- [x]`。T-152：勾上补行尾 `@done:今天` 完成标记、
 * 取消摘除（与后端 set_state 同口径）；既有行尾元数据原样保留。该行不是勾选行（已被外部
 * 改动）返回 null */
export function flipCheckline(content: string, line: number, todayStr: string): string | null {
  const lines = content.split('\n')
  const target = lines[line]
  if (target === undefined) return null
  const flipped = target.replace(/^(\s*(?:[-*+]) \[)( |x|X)(\])(.*)$/, (_, head, mark, bracket, tail) => {
    // 行尾元数据 token 从右往左剥（todo.rs parse_line 同口径）：只在剥得的 run 里摘 @done，
    // 更左侧的 @done（用户正文随想）不动；其余 token 原位保留
    const parts = tail.split(' ')
    const isMeta = (tk: string) =>
      /^@(?:\d{4}-\d{2}-\d{2}|daily|weekdays|weekly:[\d,]+|custom:\d+|\d{2}:\d{2}|重要|紧急|done:\d{4}-\d{2}-\d{2})$/.test(tk)
    let end = parts.length
    while (end > 0 && isMeta(parts[end - 1])) end--
    const body = [...parts.slice(0, end), ...parts.slice(end).filter((tk: string) => !/^@done:\d{4}-\d{2}-\d{2}$/.test(tk))]
      .join(' ')
      .trimEnd()
    return `${head}${mark === ' ' ? 'x' : ' '}${bracket}${body}${mark === ' ' ? ` @done:${todayStr}` : ''}`
  })
  if (flipped === target) return null
  lines[line] = flipped
  return lines.join('\n')
}

// ---------- T-130③：重复规则（UI 层展示与周选择互转；推进在后端 set_state） ----------

const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** 重复规则展示名（行内 chip 与编辑卡同源）；未知串原样回显（后端会拒，前端不静默改写） */
export function recurrenceLabel(r: string): string {
  if (r === 'daily') return '每天'
  if (r === 'weekdays') return '工作日'
  if (r.startsWith('weekly:')) {
    const days = r
      .slice(7)
      .split(',')
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n >= 1 && n <= 7)
      .sort((a, b) => a - b)
    if (days.length === 0) return r
    return `每周${days.map(d => WEEKDAY_NAMES[d - 1].replace('周', '')).join('、')}`
  }
  if (r.startsWith('custom:')) {
    const n = Number(r.slice(7))
    return Number.isInteger(n) && n >= 1 ? `每 ${n} 天` : r
  }
  return r
}

/** 编辑卡周选择（布尔[7]，0=周一）→ `weekly:1,3`（升序）；一个没选 = ''（保存校验兜底） */
export function weeklyRule(days: readonly boolean[]): string {
  const sel = days.map((d, i) => (d ? i + 1 : 0)).filter(n => n > 0)
  return sel.length > 0 ? `weekly:${sel.join(',')}` : ''
}

/** `weekly:1,3` → 布尔[7]；非法 / 非 weekly 串 = 全 false */
export function weeklyDays(rule: string): boolean[] {
  const out = new Array<boolean>(7).fill(false)
  if (!rule.startsWith('weekly:')) return out
  for (const p of rule.slice(7).split(',')) {
    const n = Number(p.trim())
    if (Number.isInteger(n) && n >= 1 && n <= 7) out[n - 1] = true
  }
  return out
}
