// 斜杠内置命令注册表（ChatReview PRD 2026-12-07）：/fork /compact /btw 与技能共存，命令优先。
// 本文件是纯逻辑（注册表、解析优先级、上下文装配、批注反馈指令），UI 在 AIPanel / DiffView / RunPanel。

import { resolveSlash, type SkillView } from './skills'
import { PI_SDK } from './agentTasks'

export type BuiltinCommandId = 'fork' | 'compact' | 'btw'

/** 内置命令注册表的一条（PRD 字段表 SLASH_COMMANDS：描述与参数提示供 `/` 菜单「命令」组置顶展示） */
export interface SlashCommand {
  name: BuiltinCommandId
  kind: 'builtin'
  /** 菜单里的一行描述 */
  description: string
  /** 参数提示 */
  hint: string
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'fork', kind: 'builtin', description: '分叉新会话：克隆当前会话并切换，原会话保留', hint: '/fork（无需参数）' },
  { name: 'compact', kind: 'builtin', description: '压缩上下文：摘要替代此前消息的上下文，原消息保留可回看', hint: '/compact（无需参数）' },
  { name: 'btw', kind: 'builtin', description: '旁注快问：浮层里临时提问，默认不落库，可收进会话', hint: '/btw 问题' },
]

/** 当前会话可用的内置命令（T-119）：外部智能体自管上下文，/compact 不注册（Nova 无 CLI 侧摘要通道）；
 *  /fork 保留——外部会话分叉 = 新外部会话。nova-pi 全量 */
export function slashCommandsFor(runtime: string): SlashCommand[] {
  return runtime === PI_SDK ? SLASH_COMMANDS : SLASH_COMMANDS.filter(c => c.name !== 'compact')
}

/** 会话流里的一条消息（store.aiMessages；role='summary' 是 /compact 的压缩摘要卡，
 *  role='cli' 是历史库遗留的降级展示轮【CLI 转交已撤，PRD §8.3】，两者都落库为独立角色） */
export interface ChatFlowMsg {
  role: 'user' | 'assistant' | 'summary' | 'cli'
  content: string
}

/**
 * 上下文装配（PRD §4.3）：无 summary 原样全量；有 summary 只取「最后一条 summary + 其后消息」，
 * 被压缩的原文不再进 prompt（落库全保留可回看，仅装配变化）。Pi 通道历史只认 user/assistant，
 * summary 由调用方按 historyRoleOf / historyContentOf 归位。
 */
export function chatContextMessages<T extends ChatFlowMsg>(messages: T[]): T[] {
  let at = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'summary') {
      at = i
      break
    }
  }
  return at < 0 ? messages : messages.slice(at)
}

/** 历史装配时 summary 归位为 user 角色（它是给模型的背景资料，不是新问题）；
 *  遗留 cli 轮降级为普通回答 */
export function historyRoleOf(m: ChatFlowMsg): 'user' | 'assistant' {
  return m.role === 'assistant' || m.role === 'cli' ? 'assistant' : 'user'
}

const SUMMARY_TAG = '[前文摘要]'

/** summary 在历史里的注入形态；普通消息原样 */
export function historyContentOf(m: ChatFlowMsg): string {
  return m.role === 'summary' ? `${SUMMARY_TAG}以下是此前对话的压缩摘要：${m.content}` : m.content
}

/** 会话流 → 文本转写的角色标签（compact / btw 提示词共用） */
function whoOf(m: ChatFlowMsg): string {
  switch (m.role) {
    case 'assistant':
      return '助手'
    case 'summary':
      return '摘要'
    case 'cli':
      return '助手'
    default:
      return '用户'
  }
}

/** compact 的摘要生成提示词：被压缩区间全文 + 摘要要求（一次性补全，不经对话通道、不落库） */
export function compactPrompt(messages: ChatFlowMsg[]): string {
  const transcript = messages.map(m => `${whoOf(m)}：${m.content}`).join('\n\n')
  return [
    '请把下面的对话压缩成一份摘要，供后续对话作为唯一上下文使用。',
    '保留：用户的意图与结论、已完成或已商定的事、未决问题与下一步。直接输出摘要正文，不写客套话。',
    '',
    '===对话开始===',
    transcript,
    '===对话结束===',
  ].join('\n')
}

/** /btw 旁注快问的一次性提示词：主对话作背景 + 旁注问题（独立临时上下文，回答默认不落库） */
export function btwPrompt(context: ChatFlowMsg[], question: string): string {
  const transcript = context.map(m => `${whoOf(m)}：${m.content}`).join('\n\n')
  return [
    '以下是目前主对话的上下文，仅作背景参考。',
    '',
    '===主对话===',
    transcript,
    '===主对话结束===',
    '',
    `旁注问题：${question}`,
    '',
    '直接回答旁注问题，不要复述主对话。',
  ].join('\n')
}

/** / 前导解析的结果：builtin 命中（命令优先）之外，原样透传 resolveSlash 的技能解析结果 */
export type SlashResolution =
  | { builtin: BuiltinCommandId; rest: string }
  | { id: string; rest: string }
  | { id: null; token: string; rest: string }
  | null

/**
 * 发送时的前导 `/` 解析（PRD §4.4 / AC s15.8）：先查内置命令注册表再落 resolveSlash 技能解析——
 * 同名技能与命令冲突时命令赢。`/fork 剩余` 的 rest 一并带出（btw 的问题文本用）。
 * runtime（T-119）：外部智能体会话不注册 /compact（键入也不命中内置，落技能解析按未知 /名称 走）
 */
export function resolveSlashCommand(skills: SkillView[], value: string, runtime = PI_SDK): SlashResolution {
  if (!value.startsWith('/')) return null
  const m = /^\/(\S*)(?:\s([\s\S]*))?$/.exec(value)
  if (!m || m[1] === '') return null
  const hit = slashCommandsFor(runtime).find(c => c.name === m[1])
  if (hit) return { builtin: hit.name, rest: (m[2] ?? '').trim() }
  return resolveSlash(skills, value)
}

// ---------- Review 行批注（M2）：批注的收集形态与「反馈给 Agent」的指令组装 ----------

/** DiffView 里的一条行批注（pin；会话内即时反馈语义，不落盘——PRD Non-goal 排除持久共享） */
export interface ReviewNote {
  /** 变更块序号（DiffView 的 change.index，展示与反馈里作「第 N 处」） */
  index: number
  text: string
  /** 被批注的那处改动（原文→新文；反馈指令里给模型定位用） */
  quote: string
}

/**
 * 批注反馈指令（PRD §3 反馈动作；会话场景拼进 follow-up 消息、Run 场景作 follow-up Run 的 goal，
 * 两个场景同构）。含目标（文件/成果）、处序号与批注原文。
 */
export function feedbackPrompt(target: string, notes: ReviewNote[]): string {
  const lines = notes.map(n => `${n.index + 1}. ${n.quote ? `「${n.quote}」处：` : ''}${n.text}`)
  return [
    `请针对「${target}」按以下批注修改：`,
    ...lines,
    '',
    '只改批注涉及的部分，其余保持原样，改完直接给出替换后的完整内容。',
  ].join('\n')
}
