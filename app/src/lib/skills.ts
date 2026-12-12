// Skills 本地技能（N3b / 14 号 §9 + skills 交互重做 PRD）前端类型与纯逻辑。权威实现在 app/src-tauri/src/skills.rs。

/** 技能来源（PRD 字段表，只读派生）：同名 id 的优先级依据——vault_pi > vault_agent > vault_nova > global_pi > global_agent > installed/builtin */
export type SkillOrigin = 'builtin' | 'installed' | 'vault_pi' | 'vault_agent' | 'vault_nova' | 'global_pi' | 'global_agent'

/** 设置页的一条技能视图（与 Rust SkillView 对应） */
export interface SkillView {
  /** 安装目录名 */
  id: string
  name: string
  description: string
  triggers: string[]
  version: string
  /** `prompt` / `workflow` / `tool_allowlist`（本期只有 prompt 有运行时效果） */
  entry_type: string
  entry_file: string
  /** 允许调用的 MCP 工具名；运行时与已授权工具取交集 */
  tool_allowlist: string[]
  /** 技能参数声明（T-61 参数配置）：`/` 唤起时弹参数表单（FloatCard） */
  inputs: SkillInput[]
  /** 拼音别名（T-61 `/` 拼音过滤）：SKILL.md frontmatter pinyin 段，如 [beifen, bf] */
  pinyin: string[]
  enabled: boolean
  /** 来源：目录发现（vault_pi/vault_agent/vault_nova/global_pi/global_agent）恒 enabled 且不可停用 */
  origin: SkillOrigin
  /** true = 同名 id 被更高优先级来源遮蔽：面板标注「被同名覆盖」，选中时生效的仍是未遮蔽那份 */
  shadowed: boolean
}

/** 技能参数声明（T-61，与 Rust SkillInput 对应）：manifest inputs 段，`/` 唤起弹表单，值替换模板 {{name}} */
export interface SkillInput {
  /** 模板变量名与表单字段名 */
  name: string
  /** 表单显示名；空 = 用 name */
  label: string
  /** text | textarea | number | boolean */
  type: string
}

/** `skills_list` 的返回：加载失败的目录跳过并汇总 */
export interface SkillsList {
  skills: SkillView[]
  errors: string[]
}

/** AI 面板技能选择器的候选：只列已启用的技能 */
export function enabledSkills(list: SkillsList | null): SkillView[] {
  return (list?.skills ?? []).filter(s => s.enabled)
}

/** W2 内置研究技能（随包 resources/skills/knowledge-research）：选中即入研究模式 */
export const RESEARCH_SKILL_ID = 'knowledge-research'

/**
 * 触发词匹配：问题里出现任一触发词即命中（不分大小写）。
 * 现役用途：未选技能时问题命中任一技能触发词 → 本轮注入该技能；研究技能命中 → 发送转交 W1 研究流程。
 */
export function matchesTriggers(question: string, triggers: string[]): boolean {
  const q = question.toLowerCase()
  return triggers.some(t => t.length > 0 && q.includes(t.toLowerCase()))
}

// ---------- `/` 唤起（skills 交互重做 PRD 裁定 1） ----------

/** `/` 补全面板的输入形态：`/` 后到光标的查询词。null = 面板不开 */
export interface SlashState {
  query: string
  idx: number
}

/**
 * 光标在 caret 时是否正打着 `/技能词`：输入以 / 开头且 `/` 后到光标无空白（`/名称 问题` 已带空格 = 面板关）。
 * 返回查询词（'' = 刚打出 /，列全部），不在打 / 补全时返回 null。
 */
export function slashQuery(value: string, caret: number): string | null {
  if (!value.startsWith('/') || caret <= 0) return null
  const head = value.slice(0, caret)
  return /\s/.test(head.slice(1)) ? null : head.slice(1)
}

/** `/` 候选过滤：启用技能保持优先级序，子串不分大小写匹配 name/description/id/pinyin 别名（T-61） */
export function slashCandidates(skills: SkillView[], query: string): SkillView[] {
  const q = query.trim().toLowerCase()
  if (q === '') return skills.filter(s => s.enabled)
  return skills.filter(
    s =>
      s.enabled &&
      (s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.pinyin.some(a => a.toLowerCase().includes(q))),
  )
}

/** T-61 参数组装：表单值 → 本轮参数表（trim 后非空才收；留空的参数由后端按空串置进模板） */
export function assembleSkillParams(inputs: SkillInput[], values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const inp of inputs) {
    const v = (values[inp.name] ?? '').trim()
    if (v !== '') out[inp.name] = v
  }
  return out
}

/** T-32：触发词接近建议——查询词是某触发词的前缀（正在打）或包含触发词（词已打进输入）即命中。
 *  `/` 面板在 name/description/id 都不沾边时提示「匹配技能 X——按 Tab 采用」（触发词常与 id/名称不同词）。 */
export function triggerSuggestions(skills: SkillView[], query: string): SkillView[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  return skills.filter(s => {
    if (!s.enabled || s.shadowed) return false
    return s.triggers.some(t => {
      const tr = t.trim().toLowerCase()
      return tr.length > 0 && (tr.startsWith(q) || q.includes(tr))
    })
  })
}

/** 发送时的前导 `/技能` 解析（PRD 裁定 1：`/名称 问题` 直发=等价）。
 *  非 `/` 开头或裸 `/` 返回 null；命中启用技能（id 或名称精确匹配）→ { id, rest }；
 *  未知 /名称 → { id: null, token, rest: 整段原文 }（调用方按普通对话发送 + notice）。 */
export function resolveSlash(
  skills: SkillView[],
  value: string,
): { id: string; rest: string } | { id: null; token: string; rest: string } | null {
  if (!value.startsWith('/')) return null
  const m = /^\/(\S*)(?:\s([\s\S]*))?$/.exec(value)
  if (!m || m[1] === '') return null
  const token = m[1]
  const rest = (m[2] ?? '').trim()
  const hit = skills.find(s => s.enabled && !s.shadowed && (s.id === token || s.name.toLowerCase() === token.toLowerCase()))
  if (!hit) return { id: null, token, rest: value }
  return { id: hit.id, rest }
}
