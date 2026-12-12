/**
 * 技能编排工作流（T-61）前端纯函数面：定义/运行类型 + 参数模板解析 + 向导校验。
 * 引擎在 Rust（orchestrator.rs 的 wf_* 族，库内 .nova/workflows/<名>.json + <名>.runs.json）；
 * resolveTemplate 与 Rust wf_resolve 同语义（{{prev.output}} / {{<as 名>}} → 值，
 * 未知占位原样保留，注入超上限截断），向导参数模板预览用。
 */

export interface WfStepDef {
  skill: string
  /** 参数模板：值可引用 {{prev.output}} 或前面步骤的命名输出 {{<as 名>}} */
  params: Record<string, string>
  /** 本步输出命名（输出映射）；空 = 只有下一步拿得到 {{prev.output}} */
  as?: string
}

export interface WorkflowDef {
  name: string
  description: string
  /** 执行通道：claude / codex CLI（只读工具面）；缺省 claude */
  runtime: string
  steps: WfStepDef[]
}

export type WfStepState = 'pending' | 'running' | 'done' | 'failed'

export interface WfStepRec {
  skill: string
  state: WfStepState
  output: string
  error: string
  ms: number
  /** 工具步骤实时透传（仅事件流里出现，不落盘） */
  note?: string
}

export type WfRunState = 'running' | 'done' | 'failed' | 'interrupted'

/** 一次运行的历史记录（<名>.runs.json 的数组项，与 Rust WfRunRec 对应） */
export interface WfRunRec {
  id: string
  started_at: number
  finished_at: number
  state: WfRunState
  error: string
  steps: WfStepRec[]
}

/** 工作流清单（skills_workflow_list 的返回，与 Rust WfList 对应） */
export interface WfList {
  items: WorkflowDef[]
  errors: string[]
}

/** 逐步进度事件（workflow-progress）：index < total = 每步；index == total = 运行终态 */
export interface WfProgress {
  root: string
  name: string
  run_id: string
  index: number
  total: number
  state: string
  output: string
  error: string
  note: string
}

/** 注入值字符上限（与 Rust WF_INJECT_CAP 同值同口径） */
export const WF_INJECT_CAP = 20_000
/** 步数上限（与 Rust WF_MAX_STEPS 同值） */
export const WF_MAX_STEPS = 20

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g

/** 参数模板解析：vars 里有的占位替换（超限截断），没有的原样保留 */
export function resolveTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(VAR_RE, (whole, name: string) => {
    const v = vars[name.trim()]
    if (v === undefined) return whole
    const chars = [...v]
    if (chars.length > WF_INJECT_CAP) return chars.slice(0, WF_INJECT_CAP).join('') + '\n…（注入内容过长，已截断）'
    return v
  })
}

/** 名字收紧（与 Rust bots::sanitize_name 同口径）：非空、≤40 字符、禁 / \ 与点开头；不合法回 null */
export function sanitizeName(raw: string): string | null {
  const t = raw.trim()
  if (!t || t.length > 40 || t.startsWith('.') || t.includes('/') || t.includes('\\') || t.includes('\0')) return null
  return t
}

/** 向导即时校验：错误清单（空 = 可保存），口径与 Rust wf_validate 一致 */
export function validateDef(def: WorkflowDef): string[] {
  const errs: string[] = []
  if (!sanitizeName(def.name)) errs.push('名字不能为空、不能包含 / 或 \\、不能以 . 开头（不超过 40 字符）')
  if (def.steps.length === 0) errs.push('至少需要一步')
  if (def.steps.length > WF_MAX_STEPS) errs.push(`步数超过上限（${WF_MAX_STEPS}）`)
  if (def.runtime !== 'claude' && def.runtime !== 'codex') errs.push('执行通道只支持 claude / codex')
  const named = new Set<string>()
  def.steps.forEach((s, i) => {
    if (!s.skill.trim()) errs.push(`第 ${i + 1} 步缺技能`)
    const as = (s.as ?? '').trim()
    if (as) {
      if (!/^[A-Za-z0-9_-]+$/.test(as)) errs.push(`第 ${i + 1} 步的输出名「${as}」只允许字母数字与 -_`)
      else if (named.has(as)) errs.push(`输出名「${as}」重复`)
      else named.add(as)
    }
    for (const k of Object.keys(s.params)) {
      if (!k.trim()) errs.push(`第 ${i + 1} 步有空白参数名`)
    }
  })
  return errs
}

/** 空定义（新建向导起点） */
export function emptyDef(): WorkflowDef {
  return { name: '', description: '', runtime: 'claude', steps: [] }
}
