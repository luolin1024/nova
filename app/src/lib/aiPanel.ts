/** 划线胶囊进度文案、显式引用上下文与 AI 坞步骤/拖宽的纯逻辑（打磨六波 2026-12-04） */

/** AI 坞宽度：280–600（沿打磨轮 2 ⑥a 的旧区间），默认 344 */
export const AI_WIDTH = { min: 280, max: 600, def: 344 } as const

/**
 * 拖拽过程中的宽度：区间内跟随指针；超出 min/max 按 0.25 阻尼延续（橡皮筋手感），
 * 形变最多 40px，松手由 commitAiWidth 夹回。
 */
export function rubberAiWidth(raw: number, min: number = AI_WIDTH.min, max: number = AI_WIDTH.max): number {
  if (raw < min) return min + Math.max((raw - min) * 0.25, -40)
  if (raw > max) return max + Math.min((raw - max) * 0.25, 40)
  return raw
}

/** 松手提交：夹回允许区间 */
export function commitAiWidth(raw: number, min: number = AI_WIDTH.min, max: number = AI_WIDTH.max): number {
  return Math.min(max, Math.max(min, raw))
}

/** 划线 AI 动作的进度态文案（点击后胶囊收起，由进度胶囊接管） */
export function aiProgressText(kind: 'summarize' | 'rewrite' | 'expand' | 'custom'): string {
  switch (kind) {
    case 'summarize':
      return '正在总结…'
    case 'rewrite':
      return '正在润色…'
    case 'expand':
      return '正在扩写…'
    case 'custom':
      return 'AI 生成中…'
  }
}

// ---------- AI 产出双模式（打磨六波 6）：详细模式展开工具环步骤，简易模式只显最终答案 ----------

/** 工具环一轮的原始记录（Rust `AiEvent::tool`；参数/结果已在 Rust 侧截成摘要） */
export interface AiStep {
  server: string
  tool: string
  args: string
  ok: boolean
  result: string
}

/** 详细模式里一行步骤的渲染数据形状 */
export interface StepRow {
  /** 「server / tool」 */
  title: string
  /** 失败 = 「失败：<原因>」；成功 = 结果摘要 */
  detail: string
  ok: boolean
}

/** 步骤摘要行截断长度 */
export const STEP_DETAIL_MAX = 240

/** 把工具环记录变成步骤行（详细模式渲染的数据形状）；简易模式不消费这个函数的产物 */
export function stepRows(steps: AiStep[]): StepRow[] {
  return steps.map(s => ({
    // UIUX-C2 建议3：agent 网关注册名是内部术语，用户视角只显工具名
    title: s.server && s.server !== 'agent' ? `${s.server} / ${s.tool}` : s.tool,
    detail: clipStep(s.ok ? s.result : `失败：${s.result}`),
    ok: s.ok,
  }))
}

function clipStep(text: string): string {
  return text.length > STEP_DETAIL_MAX ? `${text.slice(0, STEP_DETAIL_MAX)}…（已截断）` : text
}

/** ai_messages.steps 列（JSON 字符串）→ 步骤记录；损坏或缺省回落空数组（历史消息照常渲染） */
export function parseSteps(raw: string | null | undefined): AiStep[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(s => s && typeof s.tool === 'string') : []
  } catch {
    return []
  }
}

// ---------- 显式引用文档（打磨轮 3 N1）：右键「加入 AI 对话引用」后 ask 附加上下文 ----------

/** 单篇引用文档拼进上下文前截断到这么多字符 */
export const CITE_DOC_TRUNC = 4000

export interface CiteDoc {
  title: string
  content: string
}

/**
 * 把引用文档拼成显式上下文块附在问题后。全文只走独立参数（aiStream 的 citeContext），
 * 在后端组提示词那一刻临时拼进本轮用户消息（ai/mod.rs chat_prompt），发完即弃：
 * 落库与历史重放的是 withCiteMarkers 的紧凑标记，全文不进库、不随重放重发（P2 修复）。
 * 编号口径：引用文档不加 [n] 标号，语义检索的 [n] 通道不动，两者不冲突；文档以「【引用文档：标题】」
 * 分节显式给出，模型按标题引用来源。
 */
export function buildCitationContext(question: string, docs: CiteDoc[]): string {
  if (docs.length === 0) return question
  const block = docs.map(d => `【引用文档：${d.title}】\n${d.content.slice(0, CITE_DOC_TRUNC)}`).join('\n\n')
  return `${question}\n\n以下是用户显式引用的文档内容，回答时优先依据这些材料：\n\n${block}`
}

// ---------- 会话错误行的动作形态（T-128 Q5-R 失败卡）：模型失败等用户选择，研究缺 Key 直达设置 ----------

/**
 * 一条会话错误该带什么动作：
 * - `'model'` = 模型调用失败（中继归因前缀「模型调用失败：<连接名>：」）→ 失败卡 [重试] + [去完善配置]；
 * - `'research'` = 研究搜索缺配置（Rust 引导文案或研究开关文案）→ 失败卡 [去配置] 深链研究搜索子页签；
 * - `null` = 其余会话错误，保持单行文本。
 */
export function errorAction(message: string): 'model' | 'research' | null {
  if (message.startsWith('模型调用失败')) return 'model'
  if (message.includes('搜索密钥') || message.startsWith('已启用的搜索引擎都还没有配置')) return 'research'
  return null
}

/** 落库用的紧凑引用标记：[引用:《标题》]，不含全文 */
const CITE_MARKER = (title: string) => `[引用:《${title.replace(/[《》]/g, '')}》]`
const CITE_MARKER_RE = /\[引用:《([^》]+)》\]/g

/** 落库/展示的用户消息：问题原文 + 紧凑引用标记（全文绝不进这条消息） */
export function withCiteMarkers(question: string, titles: string[]): string {
  if (titles.length === 0) return question
  return question + titles.map(CITE_MARKER).join('')
}

/** 从落库内容拆出引用标记：text = 气泡正文，titles = 还原成 chip 的标题（重载后与实时同构） */
export function splitCiteMarkers(content: string): { text: string; titles: string[] } {
  const titles: string[] = []
  const text = content.replace(CITE_MARKER_RE, (_, t: string) => {
    titles.push(t)
    return ''
  })
  return { text, titles }
}
