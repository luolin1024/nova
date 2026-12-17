import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { backend, onAgentTask, onMcpConfirm, onSkillsChanged, onVaultEvent, type AgentTaskView, type AiStatus, type ChatMessage, type McpConfirmEvent, type NoteMeta, type ResearchTask, type SkillView, type ThinkingKey } from '../lib/backend'
import { aiProviderOf, telemetry } from '../lib/telemetry'
import { openLink } from '../lib/openLink'
import { needsRemoteIndexAsk, remoteIndexAllowed, setRemoteIndexConsent } from '../lib/embedConsent'
import { addCitation, aiConvRows, aiScrollOf, aiScrollSave, aiUpdate, cls, deleteAiConversation, ensureEmbedReady, focusComposer, getState, loadConversationMessages, presentAiSession, refreshAiConversations, setActiveBot, setAiOverride, sync, toast, titleOf, useStore, type AiChatMsg, type AiSession } from '../lib/store'
import { takeAiSend } from '../lib/annotations'
import { agentTitleOf, beginAgentTurn, endAgentTurn, gatewayIdOf, PI_SDK, reduceAgentEvent, resolveRuntime, runtimeBadge, takeAgentFocus } from '../lib/agentTasks'
import { buildCitationContext, errorAction, splitCiteMarkers, stepRows, withCiteMarkers } from '../lib/aiPanel'
import { parseMentionToken, rankNotes, removeMention, type MentionToken } from '../lib/noteMatch'
import { splitFrontmatter } from '../lib/frontmatter'
import { summarizeArgs } from '../lib/mcp'
import { chainLabel, reportTitle, researchAbort, resumeFromStage, runBreakdown, type ResearchRunDeps, type ResearchStep } from '../lib/research'
import type { AiTabKey } from '../lib/settingsGroups'
import { assembleSkillParams, matchesTriggers, RESEARCH_SKILL_ID, slashCandidates, slashQuery, triggerSuggestions, type SlashState } from '../lib/skills'
import { btwPrompt, chatContextMessages, compactPrompt, historyContentOf, historyRoleOf, resolveSlashCommand, slashCommandsFor, type BuiltinCommandId, type SlashCommand } from '../lib/chatCommands'
import { ConvRowStatus } from './ConversationList'
import { AiMarkdown } from './AiMarkdown'
import { DiffView } from './DiffView'
import { FloatCard } from './FloatCard'
import { ResearchCard } from './ResearchCard'
import { BotsView } from './BotsView'
import { appendMemory, extractMemory, soulPath, wakePrompt, BOT_TITLE_PREFIX } from '../lib/soul'
import { sanitizeMd } from '../lib/aiMarkdown'

interface Props {
  root: string | null
  /** 落点表面：dock = 知识库右坞（aside，历史下拉在此）；mode = AI 会话模式整屏（section）。
   *  同一份会话流状态（store 单一活跃会话），只差呈现位置与引用点击的落点（坞交接 vs 当前标签页） */
  surface: 'dock' | 'mode'
  /** 会话键（会话 id）：本组件的一切会话流读写都指向 aiSessions[sessionKey]（按会话隔离） */
  sessionKey: number
  /** 该会话的会话流状态（aiSessionOf 的读数；store 单一事实） */
  session: AiSession
  /** 点击引用：打开那篇笔记，并滚到被引用的那一节（落点由表面决定，App 绑定） */
  onOpen(path: string, heading: string | null): void
  /** 显式引用文档（右键「加入引用」或输入 @ 选择积累）；ask 时把内容附进上下文 */
  citations: string[]
  onRemoveCitation(path: string): void
  /** 库内笔记清单：@ 引用补全的候选来源 */
  metas: NoteMeta[]
  /** 该表面此刻在显示（情境动作 S18 确认 / 补索引只在显示时发生） */
  active: boolean
  /** 打开已有会话 / 新线程（坞历史下拉、/fork 后切换、AI 会话模式列表共用） */
  onOpenConversation(id: number | null): void
  /** 打开设置（T-119：未配置模型的引导条直达 设置 → 智能体 → 智能体配置）；带页签 = 深链
   *  （T-128 Q5-R：失败卡 [去完善配置]/[去配置] 直达智能体配置/研究搜索子页签）；缺省 = 引导条纯提示 */
  onOpenSettings?(tab?: AiTabKey): void
}

const CITED = /\[(\d{1,3})\]/g

/** 回答里引用了哪些编号，按首次出现的顺序 */
function citedNumbers(text: string): number[] {
  const out: number[] = []
  for (const m of text.matchAll(CITED)) {
    const n = Number(m[1])
    if (!out.includes(n)) out.push(n)
  }
  return out
}

/** 双链目标 → 已有笔记路径：标题或文件名（去 .md）匹配，与 store.openByTitle 同口径 */
function resolveWikiTitle(metas: NoteMeta[], target: string): string | null {
  const t = target.trim()
  const stem = (p: string) => (p.split('/').pop() ?? p).replace(/\.md$/i, '')
  const meta = metas.find(m => m.title === t) ?? metas.find(m => stem(m.path) === t)
  return meta?.path ?? null
}

/** @ 引用候选列表的条数上限（与编辑器 [[ 补全一致） */
const MENTION_LIMIT = 10

/** compact 摘要生成的 system 提示（一次性补全，不经对话通道） */
const COMPACT_SYSTEM = '你是对话摘要助手。直接输出摘要正文，不写客套话。'
/** btw 旁注快问的 system 提示 */
const BTW_SYSTEM = '你是知识库里的旁注助手。简短直接地回答，不复述背景。'

/** PRD §5：/fork 的前置不满足时统一给这条文案 */
const FORK_BLOCKED = '当前回合尚未完成，暂不能分叉。等待回复结束后再试。'

/**
 * 对话表面（ChatReview 改造 2026-12-07，对标 Codex；PRD 2026-12-08 双表面同源）：
 * 推理默认折叠（摘要行 + 按需展开）、/fork /compact /btw 内置命令（注册表优先于同名技能）、
 * 会话流状态按会话隔离（store.aiSessions[sessionKey]，坞与各窗格同源呈现活跃会话）。
 * 坞宽度 = 右栏宽（settings.ai_width，280–600 拖宽橡皮筋在 App 的 Splitter）。
 */
export function AIPanel({ root, surface, sessionKey, session, onOpen, citations, onRemoveCitation, metas, active, onOpenConversation, onOpenSettings }: Props) {
  const [status, setStatus] = useState<AiStatus | null>(null)

  // 会话流的可变状态（消息 / 会话 id / 流式 / 命令反馈 / 报错 / 提示）全在 aiSessions[sessionKey]：
  // 同一会话在坞与窗格双挂载时读数一致（同源不分叉）。setter 保持 useState 同名，调用点零改动；
  // 会话还不存在（坞无活跃会话的常驻挂载）时写入直接跳过——会话由 openConversation 创建，表面不凭空造
  const { messages, conversationId, streaming, cmd: aiCmd, error, notice } = session
  const aiConvsError = getState().aiConvsError
  // 会话列表行（T-171 两模式通用）：落库镜像 + 未落库活动会话合并，带运行/未读状态。
  // store 直读：本组件随 App 的 store 订阅逐次重渲染，读数恒新
  const convRows = aiConvRows(root)
  const upd = (fn: (s: AiSession) => AiSession) => {
    if (getState().aiSessions[sessionKey]) aiUpdate(sessionKey, fn)
  }
  const setMessages = (patch: (prev: AiChatMsg[]) => AiChatMsg[]) => upd(s => ({ ...s, messages: patch(s.messages) }))
  const setConversationId = (id: number | null) => upd(s => ({ ...s, conversationId: id }))
  const setStreaming = (streaming: boolean) => upd(s => ({ ...s, streaming }))
  const setCmd = (cmd: AiSession['cmd']) => upd(s => ({ ...s, cmd }))
  const setError = (error: string | null) => upd(s => ({ ...s, error }))
  const setNotice = (notice: string | null) => upd(s => ({ ...s, notice }))
  const [index, setIndex] = useState<{ done: number; total: number } | null>(null)
  const [listOpen, setListOpen] = useState(false)
  /** 会话列表的行内改标题（可顺带项）：{id, 草稿}；null = 无编辑 */
  const [renaming, setRenaming] = useState<{ id: number; value: string } | null>(null)
  /** S18：非本机向量端点首次建索引前的一次性确认（记着要确认的端点地址） */
  const [indexAsk, setIndexAsk] = useState<string | null>(null)
  /** N3a：已连接的 MCP 工具数（徽标）与待确认的写类调用 */
  const [mcpTools, setMcpTools] = useState(0)
  const [confirm, setConfirm] = useState<McpConfirmEvent | null>(null)
  /** N3b：已启用的技能与本轮显式技能（'' = 不使用；发送即消费，PRD「本轮生效，回答结束即失效」） */
  const [skills, setSkills] = useState<SkillView[]>([])
  const [skill, setSkill] = useState('')
  /** T-61：待发技能参数（参数表单提交后随本轮发送；发送即消费） */
  const [skillParams, setSkillParams] = useState<Record<string, string>>({})
  /** T-61 技能参数卡（FloatCard）：选中的技能声明了 inputs 时先填参数；null = 关闭 */
  const [skillForm, setSkillForm] = useState<{ skill: SkillView; values: Record<string, string> } | null>(null)
  /** skills 交互重做：输入框 `/` 补全面板态（候选含内置命令「命令」组 + 技能组），null = 关闭 */
  const [slash, setSlash] = useState<SlashState | null>(null)
  /** N3b：输入框正在打 @ 引用的补全（候选 + 键盘焦点），null = 关闭 */
  const [mention, setMention] = useState<{ token: MentionToken; items: { title: string; dir: string; path: string }[]; idx: number } | null>(null)
  /** ChatReview：推理细节展开态（每条助手消息一个开关；前端态不入库，默认全折叠） */
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  /** /compact 确认卡：待压缩的消息条数；null = 关闭 */
  const [compactPending, setCompactPending] = useState<number | null>(null)
  /** /btw 旁注卡片（PRD §2：open → asking → answered → closed，关闭即消失不落库） */
  const [btw, setBtw] = useState<{ question: string; answer: string; state: 'open' | 'asking' | 'answered' } | null>(null)
  // ---------- W1 Research（PRD docs/prd/2026-12-04-AI-Research-MVP-PRD.md） ----------
  /** 研究任务（含历史：卡片给重新执行 / 再次研究；最近更新在前） */
  const [researchTasks, setResearchTasks] = useState<ResearchTask[]>([])
  /** 本次会话的编排步骤（卡片内联展示；按任务 id 分组） */
  const [researchSteps, setResearchSteps] = useState<Record<string, ResearchStep[]>>({})
  /** 输入区「研究」开关：激活后发送即建研究任务（拆解 → 检索 → 报告 → 确认落盘） */
  const [researchMode, setResearchMode] = useState(false)
  /** 报告确认的 DiffView（承载任务 id；null = 关闭） */
  const [previewTaskId, setPreviewTaskId] = useState<string | null>(null)
  // ---------- T-76 Agent 派活（入口在会话模式顶部工具条；运行卡按 id 列表化） ----------
  /** 本次表面的派活任务（spawn 快照 + `agent-task` 事件推进；重挂载后由 spawn 事件补建卡——Rust registry 无列表命令） */
  const [agentTasks, setAgentTasks] = useState<AgentTaskView[]>([])
  /** 派活输入卡（FloatCard）：任务描述 + 适配器（T-56 下拉，缺省 claude）+ 可选超时秒数；null = 关闭 */
  const [agentForm, setAgentForm] = useState<{ text: string; timeout: string; runtime: 'claude' | 'codex' } | null>(null)
  /** codex CLI 可用性（T-56：null=探测中；false=未安装 → 选项置灰并提示） */
  const [codexReady, setCodexReady] = useState<boolean | null>(null)
  /** 产物确认的 DiffView（承载任务 id；null = 关闭） */
  const [agentPreviewId, setAgentPreviewId] = useState<string | null>(null)
  /** 运行坞点状态块 → 聚焦的运行卡 id（高亮环，2.5s 退场） */
  const [agentFocus, setAgentFocus] = useState<string | null>(null)
  // ---------- T-52 Bots（切换器在头部 BotsView；一 Bot 一条常驻会话） ----------
  /** 唤醒轮结束后的记忆提案（Diff 确认门的内容）；null = 关闭。before/after 是 SOUL.md 全文，hash 是确认落盘的冲突基线 */
  const [memoryDraft, setMemoryDraft] = useState<{ bot: string; before: string; after: string; hash: string } | null>(null)
  /** 本轮是唤醒轮（挂着的 Bot 名）：轮末抽 memory 围栏提出记忆确认 */
  const wakeBot = useRef<string | null>(null)
  // ---------- T-114 对话级 Agent：设置（启用清单/扫描结果）与进行中的 agent 轮次 task id ----------
  const settings = useStore().settings
  /** 当前会话进行中的 agent 轮次（task id；停止钮据此改杀 CLI 子进程而非 pi 流） */
  const currentAgentTask = useRef<string | null>(null)

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  /** 坞是否在显示（ref 供 effect 读最新值） */
  const activeRef = useRef(active)
  activeRef.current = active
  /** Ctrl+J 在对话目的地 = 聚焦 composer（store.focusComposer 的事件；显示中的表面响应） */
  useComposerFocus(active, inputRef)
  /** 运行中排队的 /compact（PRD §5：toast 排队，回合结束后弹确认卡） */
  const queuedCompact = useRef(false)

  /** 技能清单重建的唯一通道（PRD 裁定 4 / 0m CR①）：挂载换库、vault-fs-changed、设置页改动都汇到这里。
   *  面板候选含被遮蔽条目（enabled 且标 shadowed 的仍列出，标注「被同名覆盖」） */
  const reloadSkills = useCallback((vault: string | null) => {
    const list = () =>
      backend
        .skillsList(vault)
        .then(l => {
          if (alive.current) setSkills(l.skills.filter(s => s.enabled))
        })
        .catch(() => {})
    // T-61 跨库技能同步：切库先把全局已启用的用户技能副本落进 库/.nova/skills/，再按库加载
    if (!vault) {
      list()
      return
    }
    void backend.skillsSyncVault(vault).then(list, list)
  }, [])
  /** 后台补语义索引；进度见 `ai-index-progress` */
  const startIndex = useCallback(async (vault: string) => {
    const queued = await backend.aiIndex(vault).catch(() => null)
    if (!alive.current || !queued) return
    setIndex(queued.queued > 0 ? { done: queued.done, total: queued.done + queued.queued } : null)
  }, [])

  // 挂载或换库：读状态、刷新会话清单镜像。会话流状态按会话隔离在 store，换库清理在 openVault——
  // 多表面挂载（坞 / 目的地窗格 / 右列窗格）各自只是读数，互不清对方的会话
  useEffect(() => {
    alive.current = true
    let cancelled = false
    setError(null)
    setListOpen(false)
    setAgentTasks([])
    void (async () => {
      const st = await backend.aiStatus().catch(() => null)
      if (cancelled) return
      setStatus(st)
      // N3a：已连接的 MCP 工具数（徽标）
      void backend
        .mcpStatus()
        .then(s => {
          if (!cancelled) setMcpTools(s.tools)
        })
        .catch(() => {})
      // N3b：已启用的技能（`/` 唤起；安装与启停在 设置 → 智能体 → 技能）
      reloadSkills(root)
      // weekly 的 ai_mode：配置了对话模型就按端点归出 local / byok（hosted 是平台密钥，M4+）
      telemetry.setAiMode(st?.configured ? (aiProviderOf(st.base_url) ?? 'byok') : 'none')
      // T-119：会话清单不再被「未配置模型」拦住——外部智能体零配置直用，列表/新建/输入恒可用
      if (!root) return
      void refreshAiConversations(root)
    })()
    return () => {
      cancelled = true
      alive.current = false
    }
    // 换库重来一遍，所以只跟 root 走
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root])

  // 设置保存后即时刷新连接态（nova:ai-config-changed 由 SettingsDialog 保存成功广播）：
  // 引导条/发送门否则要重启才更新（FuncTest t5-fail 实证）
  useEffect(() => {
    const onChanged = (): void => {
      void backend
        .aiStatus()
        .then(st => {
          if (alive.current) setStatus(st)
        })
        .catch(() => {})
    }
    window.addEventListener('nova:ai-config-changed', onChanged)
    return () => window.removeEventListener('nova:ai-config-changed', onChanged)
  }, [])

  // 坞打开（或换库时开着）：情境触发（ADR-048）的 S18 确认与补索引只在这里发生——
  // 常驻挂载后若随启动跑，没做过远端索引选择的用户会在启动时被弹确认框
  useEffect(() => {
    if (!active || !root) return
    void (async () => {
      const st = await backend.aiStatus().catch(() => null)
      void refreshAiConversations(root)
      if (!st?.configured) return
      // S18：远端向量模型 + 非本机端点 + 没做过选择 → 先确认；拒绝过则不再自动建
      if (needsRemoteIndexAsk(st)) setIndexAsk(st.base_url)
      else if (remoteIndexAllowed(st)) void startIndex(root)
    })()
  }, [active, root, startIndex])

  // 语义索引进度：后台每向量化一批发一次；失败时停掉进度（界面提示由全局轻提示给）
  useEffect(() => {
    if (!root) return
    let unlisten: (() => void) | null = null
    let disposed = false
    void onVaultEvent('ai-index-progress', p => {
      if (p.done === undefined || p.total === undefined) return
      setIndex(p.done >= p.total ? null : { done: p.done, total: p.total })
    }).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    })
    let unlistenError: (() => void) | null = null
    void onVaultEvent('ai-index-error', () => {
      setIndex(null)
    }).then(stop => {
      if (disposed) stop()
      else unlistenError = stop
    })
    return () => {
      disposed = true
      unlisten?.()
      unlistenError?.()
    }
  }, [root])

  // 新消息到达时滚到底；重挂载（模式整屏切换）先还原会话滚动位（s23.1，PRD §4）：
  // 位置按会话句柄存 store 映射，DOM 节点随表面卸载重建不丢；元素不可见（坞隐藏挂载）时跳过——
  // display:none 下赋值无效也不发 scroll 事件，映射值保持
  const restoredSession = useRef(-1)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (restoredSession.current !== sessionKey) {
      restoredSession.current = sessionKey
      const saved = aiScrollOf(sessionKey)
      if (saved !== null && el.offsetParent) {
        el.scrollTop = saved
        return
      }
    }
    el.scrollTop = el.scrollHeight
  }, [messages, streaming, researchTasks, sessionKey])

  // 表面由隐转显时重放滚动位（s23a）：AIPanel 常驻挂载只切显隐，display:none 期间浏览器把
  // scrollTop 清零，而上方恢复 effect 的依赖追不上显隐——active 翻真即按映射重放
  useEffect(() => {
    if (!active) return
    const el = scrollRef.current
    if (!el || !el.offsetParent) return
    const saved = aiScrollOf(sessionKey)
    if (saved !== null) el.scrollTop = saved
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // ---------- W1 Research ----------
  // 启动清扫（PRD「中断」）：上次进程留下的 running / waiting_confirmation → failed(interrupted)，
  // 卡片由此给出「重新执行」。坞随库挂载（关闭 = 只切显隐），清扫只在真正换进程/换库时发生；
  // 换库卸载时打断在途编排流（已确认的数据都已在库里，重开可续跑）
  useEffect(() => {
    if (!root) {
      setResearchTasks([])
      return
    }
    let cancelled = false
    void (async () => {
      await backend.researchSweep(root).catch(() => {})
      const tasks = await backend.researchList(root).catch(() => [])
      if (!cancelled) setResearchTasks(tasks)
    })()
    return () => {
      cancelled = true
      researchAbort.current?.abort()
      researchAbort.current = null
    }
  }, [root])

  // 设置里改过研究配置（保存/测试）后刷新状态：入口置灰与 provider 跟随最新值
  useEffect(() => {
    if (!active) return
    const refresh = () => {
      void backend
        .aiStatus()
        .then(st => {
          if (alive.current) setStatus(st)
        })
        .catch(() => {})
    }
    window.addEventListener('nova:ai-config-changed', refresh)
    return () => window.removeEventListener('nova:ai-config-changed', refresh)
  }, [active])

  // vault-fs-changed → 技能清单重扫（PRD 裁定 2，防抖：重扫是轻量目录读）：.pi/.agent 目录放入即装、删除即卸，免重启
  useEffect(() => {
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let unlisten: (() => void) | null = null
    let disposed = false
    void onVaultEvent('vault-fs-changed', () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => reloadSkills(root), 500)
    }).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    })
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      unlisten?.()
    }
  }, [root, reloadSkills])

  // 装/停/卸成功后 Rust 广播 skills-changed → 补全面板即时重建（0m CR①，同一刷新通道覆盖设置页与任何调用路径）
  useEffect(() => {
    let unlisten: (() => void) | null = null
    let disposed = false
    void onSkillsChanged(() => reloadSkills(root)).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [root, reloadSkills])

  const updateTask = useCallback((task: ResearchTask) => {
    setResearchTasks(prev => [task, ...prev.filter(t => t.id !== task.id)])
  }, [])

  const pushStep = useCallback((taskId: string, step: ResearchStep) => {
    setResearchSteps(prev => ({ ...prev, [taskId]: [...(prev[taskId] ?? []), step] }))
  }, [])

  /** 编排器的 Rust/模型注入：模型走 Pi 通道（complete），搜索与抓取走 Rust 命令（Key 在 Rust） */
  const researchDeps = useCallback(
    async (task: ResearchTask, signal: AbortSignal, noteMetaList: NoteMeta[]): Promise<ResearchRunDeps> => {
      const st = await backend.aiStatus().catch(() => null)
      if (!st?.configured) throw new Error('还没有配置好模型服务：研究需要对话模型（设置 → 智能体 → 智能体配置）')
      const { complete } = await import('../lib/piRuntime')
      const hooks: ResearchRunDeps['hooks'] = {
        onTask: updateTask,
        onStep: step => pushStep(task.id, step),
        signal,
      }
      return {
        root: root!,
        provider: task.provider,
        maxSources: st.research.max_sources,
        noteTitles: noteMetaList.map(m => m.title),
        complete: (system, prompt) => complete({ system, prompt, chatModel: st.chat_model, baseUrl: st.base_url, protocol: st.api_protocol, signal }),
        search: async query => {
          // 六项打磨：Rust 按启用引擎链自动降级；沿途跳过 / 降级提示进研究步骤，全部失败才抛终局文案
          const r = await backend.researchSearch(query)
          for (const notice of r.notices) hooks.onStep({ label: '搜索引擎链', detail: notice, ok: false })
          if (r.error) throw new Error(r.error)
          return r.hits
        },
        fetchPage: url => backend.researchFetch(url),
        patch: (id, patch) => backend.researchPatch(root!, id, patch),
        hooks,
      }
    },
    [root, updateTask, pushStep],
  )

  /** 跑研究编排（首跑 / failed 重试续跑 / 澄清答后重拆）；取消走 cancelled 终态。
   *  T-146：拆解自主推进（无「确认子问题」入口）；answer = 用户澄清回答，带答案重拆、一轮为限 */
  const runResearch = useCallback(
    (task: ResearchTask, opts: { resume?: boolean; answer?: string } = {}) => {
      const controller = new AbortController()
      researchAbort.current = controller
      void (async () => {
        try {
          const deps = await researchDeps(task, controller.signal, metas)
          if (opts.resume) await resumeFromStage(task, deps)
          else await runBreakdown(task, deps, { answer: opts.answer })
        } catch (e) {
          if (!controller.signal.aborted && alive.current) {
            // 模型服务没配置等启动期失败：按 failed 落库，卡片给重试入口
            const message = e instanceof Error ? e.message : String(e)
            await backend
              .researchPatch(root!, task.id, { state: 'failed', error: message })
              .then(updateTask)
              .catch(() => {})
          } else {
            await backend.researchCancel(root!, task.id).then(updateTask).catch(() => {})
          }
        } finally {
          if (researchAbort.current === controller) researchAbort.current = null
        }
      })()
    },
    [researchDeps, metas, root, updateTask],
  )

  /** 发起研究（研究开关打开后发送即走这里）。引擎链的缺配置在链内跳过（notices），不再整门拦下 */
  const researchAsk = (question: string) => {
    if (!question || !root || streaming || runningTask) return
    setError(null)
    const engines = status?.research.engines ?? ['duckduckgo']
    void backend
      .researchCreate(root, question, engines.join('>'))
      .then(task => {
        updateTask(task)
        setMessages(prev => [...prev, { role: 'user', content: question, cites: [] }])
        runResearch(task)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  // W2：研究开关打开，或选中「知识研究」技能（选中即入研究模式），都算研究模式
  const researchActive = researchMode || skill === RESEARCH_SKILL_ID

  // T-114/T-119：会话运行时的生效值与下拉选项（启用清单 + nova-pi；会话覆盖不在清单里也照显，保真不过滤）。
  // 上移到补全候选之前：/compact 注册随运行时过滤（外部智能体自管上下文）
  const resolvedRuntime = resolveRuntime(session.runtimeOverride, settings)
  const runtimeOptions = [PI_SDK, ...(settings.agents_enabled ?? [])]
  const agentNames = new Map((settings.agents_found ?? []).map(a => [a.id, a.name]))
  /** `/` 补全候选（PRD 裁定 1 + ChatReview 命令组）：内置命令置顶 + 启用技能按优先级序 +
   *  触发词接近建议（T-32，只列 name/description/id 都没沾边的）；子串不分大小写过滤；含遮蔽旁（标注「被同名覆盖」） */
  const commandMatches = slash ? slashCommandsFor(resolvedRuntime).filter(c => c.name.includes(slash.query.toLowerCase()) || c.description.toLowerCase().includes(slash.query.toLowerCase())) : []
  const skillMatches = slash ? slashCandidates(skills, slash.query) : []
  const triggerHits = slash ? triggerSuggestions(skills, slash.query).filter(s => !skillMatches.some(m => m.id === s.id)) : []
  const slashOptions: ({ kind: 'cmd'; cmd: SlashCommand } | { kind: 'skill'; skill: SkillView })[] = [
    ...commandMatches.map(cmd => ({ kind: 'cmd' as const, cmd })),
    ...skillMatches.map(skill => ({ kind: 'skill' as const, skill })),
    ...triggerHits.map(skill => ({ kind: 'skill' as const, skill })),
  ]

  /** ---------- 斜杠内置命令（ChatReview PRD §3） ---------- */

  /** /fork：克隆当前会话并切换；回合运行中或还没有已完成回复时给 PRD 文案 */
  const runFork = () => {
    if (!root) return
    if (streaming || conversationId === null || !messages.some(m => m.role === 'assistant' && m.content)) {
      setError(FORK_BLOCKED)
      setCmd({ name: '/fork', state: 'err', text: '未能分叉' })
      return
    }
    setCmd({ name: '/fork', state: 'run', text: '正在分叉…' })
    void backend
      .aiForkConversation(root, conversationId)
      .then(async newId => {
        await refreshAiConversations(root)
        presentConversation(newId)
        setCmd({ name: '/fork', state: 'ok', text: '已分叉新会话' })
        toast('已分叉新会话')
      })
      .catch(e => setCmd({ name: '/fork', state: 'err', text: e instanceof Error ? e.message : String(e) }))
  }

  /** /compact 入口：运行中排队（PRD §5），否则弹确认卡（「摘要将替换 X 条消息的上下文」） */
  const requestCompact = () => {
    if (streaming) {
      queuedCompact.current = true
      toast('已排队，当前回合结束后自动压缩')
      return
    }
    const count = chatContextMessages(messages).filter(m => m.role !== 'summary').length
    if (!root || conversationId === null || count === 0) {
      setNotice('当前会话还没有可压缩的消息。')
      return
    }
    setCompactPending(count)
  }

  /** 确认压缩：模型生成摘要（一次性补全）→ role='summary' 落库 → 会话流插入摘要卡（原消息全保留） */
  const confirmCompact = () => {
    const count = compactPending
    setCompactPending(null)
    if (!root || conversationId === null || !count) return
    setCmd({ name: '/compact', state: 'run', text: '正在生成摘要…' })
    void (async () => {
      try {
        const st = await backend.aiStatus()
        const { complete } = await import('../lib/piRuntime')
        const ctx = chatContextMessages(messages).filter(m => m.role !== 'summary')
        const summary = (await complete({ system: COMPACT_SYSTEM, prompt: compactPrompt(ctx), chatModel: st.chat_model, baseUrl: st.base_url, protocol: st.api_protocol })).trim()
        if (!summary) throw new Error('模型没有返回摘要')
        await backend.aiCompactConversation(root, conversationId, summary)
        setMessages(prev => [...prev, { role: 'summary', content: summary, cites: [] }])
        setCmd({ name: '/compact', state: 'ok', text: `上下文已压缩（${count} 条消息 → 摘要）` })
      } catch (e) {
        setCmd({ name: '/compact', state: 'err', text: e instanceof Error ? e.message : String(e) })
      }
    })()
  }

  /** /btw：旁注快问（PRD §2，主回合运行中可用）；空会话给 PRD 文案。rest 非空直接问，空则开卡片输入 */
  const runBtw = (question: string) => {
    if (!question) {
      setBtw({ question: '', answer: '', state: 'open' })
      return
    }
    if (messages.length === 0) {
      setError('会话还没有上下文，先发送一条消息再旁注提问。')
      return
    }
    setBtw({ question, answer: '', state: 'asking' })
    void (async () => {
      try {
        const st = await backend.aiStatus()
        const { complete } = await import('../lib/piRuntime')
        const answer = (await complete({ system: BTW_SYSTEM, prompt: btwPrompt(chatContextMessages(messages), question), chatModel: st.chat_model, baseUrl: st.base_url, protocol: st.api_protocol })).trim()
        if (alive.current) setBtw({ question, answer, state: 'answered' })
      } catch (e) {
        if (alive.current) setBtw({ question, answer: `（${e instanceof Error ? e.message : String(e)}）`, state: 'answered' })
      }
    })()
  }

  /** 旁注问答「收进会话」（裁定补充节 3）：作为带「旁注」徽标的独立消息轮落库（可删）；
   *  运行中禁用（防插入流中消息）。线程里的旁注标记是前端态：落库后按内容尾对齐把库 id 回填，
   *  删除按 id 连库一起删（不整段重载，避免把徽标冲掉） */
  const keepBtw = () => {
    if (!root || !btw || btw.state !== 'answered' || streaming) return
    const pair = [
      { role: 'user' as const, content: btw.question, cites: [], btw: true },
      { role: 'assistant' as const, content: btw.answer, cites: [], btw: true },
    ]
    setMessages(prev => [...prev, ...pair])
    setBtw(null)
    let savedAt: number | null = null
    void backend
      .aiChatSave(root, { question: btw.question, answer: btw.answer, conversationId })
      .then(id => {
        savedAt = id ?? conversationId
        if (id !== null && id !== conversationId) {
          setConversationId(id)
          return refreshAiConversations(root)
        }
        return undefined
      })
      .then(() => {
        // 回填库 id（取库里尾部两条按内容对齐；对不上就保持无 id——就地删除仍可用）
        if (!root || savedAt === null) return
        void backend.aiMessages(root, savedAt).then(records => {
          const tail = records.slice(-2)
          setMessages(prev => {
            if (prev.length < 2 || tail.length < 2) return prev
            const lastQ = prev.at(-2)!
            const lastA = prev.at(-1)!
            if (lastQ.content !== tail[0].content || lastA.content !== tail[1].content) return prev
            return [...prev.slice(0, -2), { ...lastQ, id: tail[0].id }, { ...lastA, id: tail[1].id }]
          })
        })
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  /** 旁注轮删除（裁定补充节 3「可删」）：带 id 的从库与线程里都删；只在线程里的（落库失败残留）就地移除 */
  const deleteMessage = (m: AiChatMsg) => {
    setMessages(prev => prev.filter(x => x !== m))
    if (root && m.id !== undefined && conversationId !== null) {
      void backend.aiDeleteMessage(root, conversationId, m.id).catch(() => {})
    }
  }

  /** 命令统一入口（send 的 builtin 分支与 `/` 菜单选中共用） */
  const runCommand = (name: BuiltinCommandId, rest: string) => {
    if (name === 'fork') runFork()
    else if (name === 'compact') requestCompact()
    else runBtw(rest)
  }

  /** 取消研究：abort 在途模型流与抓取，状态机收尾到 cancelled（外部调用不回退） */
  const cancelResearch = (task: ResearchTask) => {
    researchAbort.current?.abort()
    researchAbort.current = null
    void backend.researchCancel(root!, task.id).then(updateTask).catch(() => {})
  }

  /** 回答澄清（T-146/T-156）：回答随任务落库 → 回 running 带答案重拆续跑（一轮为限） */
  const answerClarify = (task: ResearchTask, answer: string) => {
    void backend.researchPatch(root!, task.id, { clarify_answer: answer }).then(updateTask).catch(() => {})
    runResearch(task, { answer })
  }

  /** failed 重试 / interrupted 重新执行：草稿已持久化直达报告确认步，否则自最近阶段续跑 */
  const retryResearch = (task: ResearchTask) => {
    setError(null)
    if (task.report_draft.trim()) {
      void backend
        .researchPatch(root!, task.id, { state: 'running', stage: 'report' })
        .then(t => backend.researchPatch(root!, t.id, { state: 'waiting_confirmation' }))
        .then(updateTask)
        .catch(e => setError(e instanceof Error ? e.message : String(e)))
      return
    }
    runResearch(task, { resume: true })
  }

  /** 终态后再次研究：预填原问题、打开研究开关（completed/cancelled 不可逆，新任务） */
  const againResearch = (task: ResearchTask) => {
    setResearchMode(true)
    if (inputRef.current) {
      inputRef.current.value = task.question
      inputRef.current.focus()
    }
  }

  /** 报告 Diff 全确认 → 专用落盘命令（全流程唯一写库），成功后刷新清单与目录 */
  const saveReport = (task: ResearchTask, content: string) => {
    setPreviewTaskId(null)
    void backend
      .researchSaveReport(root!, task.id, content)
      .then(path => {
        toast(`报告已保存：${path}`)
        void sync()
        return backend.researchList(root!)
      })
      .then(tasks => {
        if (alive.current) setResearchTasks(tasks)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  // ---------- T-76 Agent 派活 ----------

  /** `agent-task` 事件推进运行卡（spawn 事件还会给未在场的实例补建卡：坞/多窗格互不串卡也不丢卡） */
  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onAgentTask(p => setAgentTasks(prev => reduceAgentEvent(prev, p))).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [])

  /** T-56：派活卡打开时探测 codex CLI（未安装 → 选项置灰并提示；探测是 --version，开销可忽略） */
  useEffect(() => {
    if (!agentForm) return
    let dead = false
    void backend
      .agentDetect('codex')
      .then(r => !dead && setCodexReady(r.ok))
      .catch(() => !dead && setCodexReady(false))
    return () => {
      dead = true
    }
  }, [agentForm !== null])

  /** T-54：运行坞点状态块 → 滚动到对应运行卡并亮高亮环（2.5s 退场）；标签页后挂载时认领待聚焦 id */
  useEffect(() => {
    const focusCard = (id: string) => {
      setAgentFocus(id)
      document.getElementById(`agent-card-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      window.setTimeout(() => setAgentFocus(cur => (cur === id ? null : cur)), 2500)
    }
    const on = (e: Event) => focusCard((e as CustomEvent<string>).detail)
    window.addEventListener('nova:focus-agent-task', on)
    const pending = takeAgentFocus()
    if (pending) focusCard(pending)
    return () => window.removeEventListener('nova:focus-agent-task', on)
  }, [])

  /** 派活：登记 running 立即返回快照进卡列表；失败文案走会话错误行 */
  const spawnAgent = () => {
    const form = agentForm
    if (!root || !form || !form.text.trim()) return
    const secs = Number(form.timeout)
    backend
      .agentSpawn(root, form.text, Number.isFinite(secs) && secs > 0 ? secs : undefined, form.runtime)
      .then(v => {
        // spawn 返回与广播事件同 id：去重合并，避免 T-76 遗留的 duplicate-key console 刷屏
        setAgentTasks(prev => (prev.some(t => t.id === v.id) ? prev.map(t => (t.id === v.id ? v : t)) : [...prev, v]))
        setAgentForm(null)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  /** 停止：杀子进程；本地乐观置 killed 防事件迟到时卡在运行中（Rust 收口事件可覆盖，见 reduceAgentEvent） */
  const stopAgent = (id: string) => {
    if (!root) return
    void backend.agentKill(root, id).then(ok => {
      if (ok)
        setAgentTasks(prev =>
          prev.map(t => (t.id === id && t.state === 'running' ? { ...t, state: 'killed', ended_at: Math.floor(Date.now() / 1000) } : t)),
        )
    })
  }

  /** 产物 Diff 全确认 → 专用落盘命令（agent_save_result 唯一写盘），成功后刷新清单与目录 */
  const saveAgentResult = (t: AgentTaskView, content: string) => {
    setAgentPreviewId(null)
    void backend
      .agentSaveResult(root!, agentTitleOf(t.task), content)
      .then(path => {
        toast(`Agent 产物已保存：${path}`)
        void sync()
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  // N3a：写类 MCP 调用的确认弹窗（Rust 侧等待应答，120s 超时视为拒绝）
  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    void onMcpConfirm(p => setConfirm(p)).then(un => {
      if (disposed) un()
      else stop = un
    })
    return () => {
      disposed = true
      stop?.()
    }
  }, [])
  // T-145：回合死亡（出错/取消）时未应答的写确认即退场——运行没了，确认门不再罩住整个界面吞点击
  const streamingPrev = useRef(streaming)
  useEffect(() => {
    if (streamingPrev.current && !streaming) setConfirm(null)
    streamingPrev.current = streaming
  }, [streaming])
  // T-145：确认门随会话走——句柄换绑（切会话 / 句柄被摘后顺移）即全部退场，不跟着面板壳漂移
  useEffect(() => {
    setConfirm(null)
    setIndexAsk(null)
    setPreviewTaskId(null)
    setAgentPreviewId(null)
    setMemoryDraft(null)
    setAgentForm(null)
    setSkillForm(null)
  }, [sessionKey])

  /** 应答写确认；关坞 = 拒绝一次。应答后刷新徽标（永远拒绝会摘掉该工具） */
  const answerConfirm = (approved: boolean, denyForever: boolean) => {
    const p = confirm
    setConfirm(null)
    if (p)
      void backend
        .mcpConfirm(p.request_id, approved, denyForever)
        .catch(() => {})
        .finally(() => {
          void backend
            .mcpStatus()
            .then(s => setMcpTools(s.tools))
            .catch(() => {})
        })
  }

  /** 呈现一个会话（坞历史下拉 / 新线程 / /fork 后切换）：就地清界面态，会话流的装载与呈现归 store
   *  （openConversation：呈现既有句柄或新建；运行中的会话不取消——按会话隔离） */
  const presentConversation = (id: number | null) => {
    setListOpen(false)
    setRenaming(null)
    setExpanded(new Set())
    // 报错是会话维度状态（AiSession.error：切走再切回仍在），这里不再跨会话清错——
    // 否则会先抹掉失败句柄的报错，store.openConversation 的「重开即重试装载」就探测不到了（T-145）
    onOpenConversation(id)
  }

  /** T-145：装载失败的会话重试装载（错误卡按钮；列表重开同一会话走 store.openConversation 同口径） */
  const retryLoad = () => {
    if (!root || conversationId === null || streaming) return
    setError(null)
    loadConversationMessages(sessionKey, root, conversationId)
  }

  // ---------- T-52 Bots：切换 / 唤醒 / 记忆确认 ----------

  /** 选 Bot / 回普通对话：先切到它的常驻会话（没开过 = 新线程），再把 Bot 挂上当前活跃句柄
   *  （openConversation 可能复用旧句柄或新建句柄，先挂后切会挂错键把 Bot 丢掉） */
  const pickBot = (name: string | null, conversation: number) => {
    const target = name && conversation > 0 ? conversation : null
    if (target !== conversationId) presentConversation(target)
    setActiveBot(name)
  }

  /** 手动唤醒（T-52）：一轮自主运行——SOUL.md 经 ask 注入 system，回答末尾的 memory 围栏走 Diff 确认落盘 */
  const wake = () => {
    const name = session.bot
    if (!root || !name || streaming) return
    wakeBot.current = name
    void ask(wakePrompt(name), '', {}, `唤醒 ${name}…`)
  }

  /** 唤醒轮结束：抽回答里的 memory 围栏，对照现 SOUL.md 组装追加提案进 Diff 确认门；没有新点只提示 */
  const proposeMemory = async (name: string) => {
    if (!root) return
    const msgs = getState().aiSessions[sessionKey]?.messages ?? []
    const answer = msgs.at(-1)?.role === 'assistant' ? (msgs.at(-1)?.content ?? '') : ''
    const points = extractMemory(answer)
    if (points.length === 0) {
      setNotice('本轮没有要新增的记忆。')
      return
    }
    try {
      const r = await backend.readNote(root, soulPath(name))
      const after = appendMemory(r.content, points)
      if (after === r.content) {
        setNotice('本轮没有要新增的记忆。')
        return
      }
      setMemoryDraft({ bot: name, before: r.content, after, hash: r.hash })
    } catch (e) {
      setError(`无法读取 SOUL.md：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** 记忆 Diff 全确认 → saveNote 哈希链落盘（SOUL.md 是库内笔记，watcher 自动重索引）；冲突不写 */
  const saveSoulMemory = (draft: { bot: string; hash: string }, content: string) => {
    if (!root) return
    backend
      .saveNote(root, soulPath(draft.bot), content, draft.hash)
      .then(r => {
        if (r.conflict) setError(`SOUL.md 在唤醒期间被修改过，写入已取消；重新唤醒后可再次确认记忆。`)
        else toast(`已写入 ${draft.bot} 的记忆（SOUL.md）`)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }

  const removeConversation = async (id: number) => {
    if (!root) return
    // store 删除：库里的会话与消息删除，其标签（主列与右列）与运行态随之摘除，无半态
    await deleteAiConversation(root, id)
    if (conversationId === id) presentConversation(null)
  }

  /** 会话改标题（PRD 可顺带项）：行内编辑，Enter 保存 / Esc 取消 */
  const renameConversation = (id: number, title: string) => {
    if (!root || !title.trim()) return setRenaming(null)
    void backend
      .aiRenameConversation(root, id, title)
      .then(() => refreshAiConversations(root))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
    setRenaming(null)
  }

  // ---------- T-114 对话级 Agent：系统 agent 会话整轮交 CLI（无检索/技能语义），事件回显 transcript ----------

  /** agent-task Step → ai_messages.steps 行（transcript 的「推理细节」行直接复用既有渲染） */
  // UIUX-C2 打回：详情进 result（stepRows 只渲染 result，args 全界面不显示）——展开才不是空壳
  const stepToAi = (s: { label: string; detail: string; ok: boolean }) => ({ server: 'agent', tool: s.label, args: s.detail, ok: s.ok, result: s.detail })

  /** 一轮系统 agent 对话：claude/codex 经恢复锚续接同一 CLI 会话（T-119；无锚回落单轮），步骤/产出经 agent-task 事件路由进 transcript，
   *  轮末走 aiChatSave 同一落库管线（agent 输出里的写库指令不经这里，写盘红线不变：产物仍走 Diff 确认） */
  const agentAsk = (question: string, runtime: string) => {
    if (!root || streaming) return
    setError(null)
    setNotice(null)
    setStreaming(true)
    const convAtStart = conversationId
    setMessages(prev => [
      ...prev,
      { role: 'user', content: question, cites: [], docs: [] },
      { role: 'assistant', content: '', cites: [], hits: [], steps: [] },
    ])
    const fail = (e: unknown) => {
      setStreaming(false)
      setError(e instanceof Error ? e.message : String(e))
      setMessages(prev => (prev.at(-1)?.content ? prev : prev.slice(0, -1)))
    }
    backend
      .agentSpawn(root, question, undefined, gatewayIdOf(runtime), 'chat', convAtStart)
      .then(tv => {
        currentAgentTask.current = tv.id
        beginAgentTurn(tv.id, e => {
          if (e.task_id !== tv.id) return
          if (!getState().aiSessions[sessionKey]) return
          if (e.type === 'step' && e.step) {
            const step = stepToAi(e.step)
            aiUpdate(sessionKey, s =>
              s.streaming ? { ...s, messages: replaceLast(s.messages, m => ({ ...m, steps: [...(m.steps ?? []), step] })) } : s,
            )
          } else if (e.type === 'done' || e.type === 'failed' || e.type === 'killed') {
            endAgentTurn(tv.id)
            currentAgentTask.current = null
            const output = e.type === 'done' ? (e.output ?? '') : ''
            let steps: AiChatMsg['steps'] = []
            aiUpdate(sessionKey, s => {
              const last = [...s.messages].reverse().find(m => m.role === 'assistant')
              steps = last?.steps ?? []
              return {
                ...s,
                streaming: false,
                error: e.type === 'failed' ? e.error ?? 'Agent 运行失败' : e.type === 'killed' ? 'Agent 任务已停止' : null,
                messages: replaceLast(s.messages, m => ({ ...m, content: output })),
              }
            })
            // 轮末落库沿 pi 通道同一命令（agent 轮无检索：hits 空；失败轮空回答只落问题，语义同 AI-09）
            void backend
              .aiChatSave(root, { question, answer: output, conversationId: convAtStart, runtime, steps })
              .then(id => {
                if (id && id !== convAtStart) {
                  setConversationId(id)
                  void refreshAiConversations(root)
                  // T-119：首轮新建会话在落库后才拿到 id（spawn 时无从预读锚），这里补写本轮恢复锚
                  if (e.agent_session_id) void backend.aiConversationAgentSession(root, id, e.agent_session_id).catch(() => {})
                }
              })
              .catch(err => setError(err instanceof Error ? err.message : String(err)))
          }
        })
      })
      .catch(fail)
  }

  /** 一轮普通对话（显式技能 id 由 send 解析后传入；roundNotice = 本轮的前置提示，PRD 未知 /名称 文案）。
   *  历史按 compact 装配（summary + 其后消息），summary 归位 user 注入 */
  const ask = async (text: string, skillId: string, params: Record<string, string> = {}, roundNotice?: string) => {
    const question = text.trim()
    if (!question || !root || streaming) return
    // T-114：系统 agent 会话整轮交 CLI（技能/检索语义不适用），事件回显 transcript
    const runtime = resolveRuntime(session.runtimeOverride, settings)
    if (runtime !== PI_SDK) {
      agentAsk(question, runtime)
      return
    }
    setSkillParams({}) // T-61：参数随本轮消费（显式技能路径在下一次表单提交时重新填）
    setError(null)
    setNotice(roundNotice ?? null)
    // 情境触发（ADR-048）：首次用到 RAG 且内置向量模型未就绪时，弹一次性下载确认；
    // 拒绝不拦对话——后端拿不到向量会自动降级为纯对话
    await ensureEmbedReady().catch(() => false)
    // 显式引用文档（N1 / P2 修复）：读出正文（frontmatter 不进上下文、单篇截断 4000 字符）。
    // 落库与气泡只存问题原文 + 紧凑标记（withCiteMarkers）；全文走独立参数 citeContext，
    // 由后端组提示词那一刻临时拼进本轮，发完即弃——不进库、不随历史重放重发。
    const docs = await Promise.all(
      citations.map(async p => {
        try {
          const r = await backend.readNote(root, p)
          return { path: p, title: titleOf(p), content: splitFrontmatter(r.content).body }
        } catch {
          // 病类 B：引用读取失败给可见占位而非空正文——AI 与用户都能看出这篇没读到（docs/error-handling.md）
          return { path: p, title: titleOf(p), content: '（引用读取失败）' }
        }
      }),
    )
    const stored = withCiteMarkers(question, docs.map(d => d.title))
    // T-52 Bots：Bot 会话每轮现读 SOUL.md 作为追加 system（人格跟着 Markdown 走；读不到就拦本轮，
    // 不让 Bot 掉人格静默跑）。
    const botName = session.bot
    let botSoul: string | null = null
    if (botName && root) {
      try {
        botSoul = (await backend.readNote(root, soulPath(botName))).content
      } catch (e) {
        setError(`无法读取 ${soulPath(botName)}：${e instanceof Error ? e.message : String(e)}——Bot 会话需要它作为系统提示。`)
        return
      }
    }
    const citeContext = buildCitationContext(question, docs)
    setStreaming(true)
    const history: ChatMessage[] = chatContextMessages(messages).map(m => ({ role: historyRoleOf(m), content: historyContentOf(m) }))
    setMessages(prev => [
      ...prev,
      { role: 'user', content: stored, cites: [], docs: docs.map(({ path, title }) => ({ path, title })) },
      { role: 'assistant', content: '', cites: [], hits: [], steps: [] },
    ])
    const startedAt = Date.now()
    let failed = false
    try {
      const id = await backend.aiStream(
        root,
        'chat',
        [...history, { role: 'user', content: stored }],
        event => {
          // 事件全部写入 aiSessions[sessionKey]（store）：表面卸载/隐藏都不丢流式增量（PRD §0.3 切换不停轮）
          if (event.type === 'retrieved') {
            setMessages(prev => replaceLast(prev, m => ({ ...m, hits: event.hits })))
          } else if (event.type === 'delta') {
            setMessages(prev => replaceLast(prev, m => ({ ...m, content: m.content + event.text })))
          } else if (event.type === 'tool') {
            // 工具环一轮：记录进步骤（折叠态摘要行计数实时更新，展开按钮按需查看）
            const step = { server: event.server, tool: event.tool, args: event.args, ok: event.ok, result: event.result }
            setMessages(prev => replaceLast(prev, m => ({ ...m, steps: [...(m.steps ?? []), step] })))
          } else if (event.type === 'notice') {
            setNotice(event.message)
          } else if (event.type === 'error') {
            failed = true
            setError(event.message)
            // 一点内容都没收到：把那条空回答撤掉
            setMessages(prev => (prev.at(-1)?.content ? prev : prev.slice(0, -1)))
          }
        },
        conversationId,
        citeContext,
        skillId,
        // T-61 技能参数：表单提交的键值对，进技能提示词模板变量（仅声明 inputs 生效）
        params,
        docs.map(d => d.title),
        botSoul,
        botName ? `${BOT_TITLE_PREFIX}${botName}` : null,
        // 运行键 = 会话 id：取消登记按会话维度隔离，跨会话并行互不串扰
        sessionKey,
        // 会话级覆盖（条 15 快速切换器）：档案 id + 思考深度；缺省 = 跟随设置里的活跃档案。
        // runtime（T-114）：pi 轮也随轮落库（'pi-sdk' / null = 跟随默认），切运行时不重置历史
        { profileId: session.modelOverride, thinking: session.thinkingOverride, runtime: session.runtimeOverride },
      )
      if (id !== null && id !== conversationId) {
        setConversationId(id)
        await refreshAiConversations(root)
        // Bot 首轮建了常驻会话：会话 id 绑回登记表（下次选中直达这条会话）
        if (botName) void backend.botConfig(root, botName, { conversation_id: id }).catch(() => {})
      }
    } catch (e) {
      failed = true
      setError(e instanceof Error ? e.message : String(e))
      setMessages(prev => (prev.at(-1)?.content ? prev : prev.slice(0, -1)))
    } finally {
      // M1b 埋点（03 §4 V3）：ai_request{kind:'chat'}；取消不算失败（收到多少留多少）
      telemetry.aiRequest('chat', failed ? 'err' : 'ok', Date.now() - startedAt, { base_url: status?.base_url, chat_model: status?.chat_model })
      setStreaming(false)
      // T-52：唤醒轮收尾——抽回答末尾的 memory 围栏，提出记忆 Diff 确认（失败/取消轮不提）
      if (wakeBot.current) {
        const woke = wakeBot.current
        wakeBot.current = null
        if (!failed) void proposeMemory(woke)
      }
      // 运行中排队的 /compact：回合结束后弹确认卡（PRD §5 排队语义）
      if (queuedCompact.current && !failed) {
        queuedCompact.current = false
        requestCompact()
      }
    }
  }

  /** 输入框变化：光标处正打着 `/技能词`（输入开头，无空白）就给出补全（内置命令「命令」组 + 技能组），
   *  或打着 `@关键词` 就给出库内笔记补全（N3b），否则收起 */
  const onInputChange = () => {
    const el = inputRef.current
    if (!el) return
    const caret = el.selectionStart ?? 0
    const query = slashQuery(el.value, caret)
    if (query !== null) {
      setMention(null)
      setSlash(prev => (prev?.query === query ? prev : { query, idx: 0 }))
      return
    }
    if (slash) setSlash(null)
    const token = parseMentionToken(el.value, caret)
    if (!token) {
      if (mention) setMention(null)
      return
    }
    setMention({ token, items: rankNotes(metas, token.query, MENTION_LIMIT), idx: 0 })
  }

  /** 选中 @ 候选：删掉打了一半的 @词，笔记进显式引用（与右键菜单同一通道，chips 可移除） */
  const pickMention = (path: string) => {
    const el = inputRef.current
    if (el && mention) {
      const next = removeMention(el.value, mention.token)
      el.value = next.value
      el.setSelectionRange(next.caret, next.caret)
    }
    setMention(null)
    if (path) addCitation(path)
    el?.focus()
  }

  /** 选中 `/` 候选：内置命令立即执行（输入清空）；技能剥掉 `/词` 本轮生效——面板 Enter 是选中不是发送，
   *  输入框留下剩余问题文本，用户继续编辑后 Enter 直发（send 里同一语义） */
  const pickSlashOption = (opt: (typeof slashOptions)[number]) => {
    const el = inputRef.current
    if (opt.kind === 'cmd') {
      // 内置命令：整条消费，立即执行
      if (el) el.value = ''
      setSlash(null)
      runCommand(opt.cmd.name, '')
      el?.focus()
      return
    }
    if (el && slash) {
      const caret = el.selectionStart ?? el.value.length
      if (slashQuery(el.value, caret) !== null) {
        el.value = el.value.slice(caret)
        el.setSelectionRange(0, 0)
      }
    }
    setSlash(null)
    selectSkill(opt.skill)
    el?.focus()
  }

  /** 选中技能生效一轮（T-61）：声明了参数的技能先弹参数表单（FloatCard），提交后才挂上 */
  const selectSkill = (s: SkillView) => {
    if (s.inputs.length > 0) setSkillForm({ skill: s, values: {} })
    else setSkill(s.id)
  }

  /** 参数表单提交：技能挂上 + 参数随下一轮发送（ask 消费后清空） */
  const submitSkillForm = () => {
    if (!skillForm) return
    setSkill(skillForm.skill.id)
    setSkillParams(assembleSkillParams(skillForm.skill.inputs, skillForm.values))
    setSkillForm(null)
    inputRef.current?.focus()
  }

  /** 改参数表单某字段的值 */
  const setSkillFormValue = (name: string, value: string) => {
    if (skillForm) setSkillForm({ skill: skillForm.skill, values: { ...skillForm.values, [name]: value } })
  }

  const onInputKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法合成期的 Enter 属于输入法
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    // @ 补全开着：方向键移动、Enter/Tab 选中、Esc 就地收起（不冒泡，避免顺手关掉坞）
    if (mention && mention.items.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const delta = e.key === 'ArrowDown' ? 1 : -1
        setMention({ ...mention, idx: (mention.idx + delta + mention.items.length) % mention.items.length })
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickMention(mention.items[mention.idx]?.path ?? '')
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMention(null)
        return
      }
    }
    // / 补全开着：方向键移动、Enter/Tab 选中（命令立即执行，技能剥前缀生效一轮）、Esc 就地收起（PRD AC1）；
    // 无匹配时 Enter 直发走 send 的未知口径
    if (slash) {
      if (slashOptions.length > 0) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const delta = e.key === 'ArrowDown' ? 1 : -1
          setSlash({ ...slash, idx: (slash.idx + delta + slashOptions.length) % slashOptions.length })
          return
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault()
          const opt = slashOptions[slash.idx]
          if (opt) pickSlashOption(opt)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setSlash(null)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      const value = e.currentTarget.value
      e.currentTarget.value = ''
      setMention(null)
      setSlash(null)
      send(value)
    }
  }

  /** 发送统一入口（Enter 与按钮共用）。优先级（ChatReview PRD §4.4）：内置命令（注册表，先于同名技能）>
   *  `/` 显式技能 > 面板选中的 pending > 触发词 > 普通对话。研究技能（显式/命中/开关）走 W1 流程。
   *  技能本轮生效：发送即消费 pending。/compact 在运行中排队不拦。 */
  const send = (value: string) => {
    if (!value || !root) return
    // 发送门（点击与 Enter 共用此入口）：nova-pi 未配置一律不发出；外部智能体不设门。
    if (needsModelSetup) return
    const parsed = resolveSlashCommand(skills, value, resolvedRuntime)
    if (parsed && 'builtin' in parsed) {
      runCommand(parsed.builtin, parsed.rest)
      return
    }
    if (streaming) return
    if (parsed) {
      if (parsed.id === null) {
        // 未知 /名称：整段原文按普通对话发送（PRD 报错文案表）
        void ask(value, '', {}, `技能「${parsed.token}」不可用，本轮按普通对话发送。`)
        return
      }
      if (parsed.rest === '') {
        // 裸 /名称 直发 = 选中生效一轮（下一轮携带，PRD「直发=选中生效一轮」）；声明参数的技能弹参数表单（T-61）
        const bare = skills.find(s => s.id === parsed.id)
        if (bare) selectSkill(bare)
        else setSkill(parsed.id)
        return
      }
      setSkill('')
      if (parsed.id === RESEARCH_SKILL_ID) researchAsk(parsed.rest)
      else void ask(parsed.rest, parsed.id)
      return
    }
    if (researchActive) {
      setSkill('')
      researchAsk(value)
      return
    }
    if (skill && skill !== RESEARCH_SKILL_ID) {
      // 面板选中的显式技能优先于触发词（`/` 显式 > 触发词）
      setSkill('')
      void ask(value, skill, skillParams)
      return
    }
    const hit = skills.find(s => matchesTriggers(value, s.triggers))
    if (hit && hit.id !== RESEARCH_SKILL_ID) {
      setSkill('')
      void ask(value, hit.id)
      return
    }
    if (hit && researchReady) {
      // 研究技能命中且研究可用：转 W1（PRD AC2）；无 Key 回落普通对话（既有语义）
      setSkill('')
      researchAsk(value)
      return
    }
    void ask(value, '')
  }

  // 批注架「发给 AI」的外发通道（T-53）：nova:ai-send → send，只有显示中的表面应答
  useAiSend(active, send)

  const configured = status?.configured ?? false
  // T-119：模型未配置只拦 nova-pi（外部智能体零配置直用）——此时发送置灰 + 顶部引导条直达设置
  const needsModelSetup = !configured && resolvedRuntime === PI_SDK
  const newChat = () => {
    presentConversation(null)
    focusComposer() // T-145：新对话给可见响应——焦点进输入框（空句柄去重后原地呈现，光标即变化）
  }
  // W1 Research 派生态：同库同时至多 1 条进行中（单实例在 Rust 也校验）；两源 Key 全空 = 入口置灰
  const runningTask = researchTasks.find(t => t.state === 'running' || t.state === 'pending') ?? null
  // 引擎链口径（六项打磨）：DDG 免 key 直用、SearXNG 只需实例地址；全 BYOK 链（tavily/brave）才要求 Key 已配。
  // engines 兜底：状态未带回 / 旧后端缺字段时按默认 DDG 链处理，绝不让入口崩掉
  const researchReady = !!(status?.research.engines ?? ['duckduckgo']).some(e => e === 'duckduckgo' || e === 'searxng' || (e === 'tavily' && status?.research.tavily_key_set) || (e === 'brave' && status?.research.brave_key_set))
  /** 会话错误行的动作形态（T-128 Q5-R 失败卡）：model = 重试+去完善配置 / research = 去配置 / null = 单行文本 */
  const errorKind = error ? errorAction(error) : null
  /** 失败卡 [重试]（Q5-R）：重发最后一条用户消息（旁注轮不算；引用标记剥掉，正文原样重问） */
  const retryLastError = () => {
    const last = [...messages].reverse().find(m => m.role === 'user' && !m.btw)
    if (!last) return
    setError(null)
    send(splitCiteMarkers(last.content).text)
  }
  const previewTask = researchTasks.find(t => t.id === previewTaskId) ?? null
  const agentPreview = agentTasks.find(t => t.id === agentPreviewId) ?? null
  // 根元素按表面分化：坞保持 aside[aria-label="AI 坞"]（E2E 与右栏互斥逻辑的锚点）；
  // 会话窗格（对话目的地中央 / 右列）是 section，不是坞——对话目的地内坞不可见（PRD s20.1）
  const RootTag = (surface === 'dock' ? 'aside' : 'section') as 'aside' | 'section'
  return (
    <>
      {/* N3a：写类 MCP 工具调用的本地确认（14 号 §5.4：确认永远在本地 UI；拒绝/超时都不写入） */}
      {confirm && (
        <div
          className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5"
          onClick={e => {
            // T-145：点遮罩 = 拒绝一次（不写入），确认门绝不吞死背景点击
            if (e.target === e.currentTarget) answerConfirm(false, false)
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="nova-mcp-confirm"
            className="nova-fade-in w-full max-w-100 rounded-lg border border-line bg-panel p-5 shadow-overlay"
          >
            <h2 id="nova-mcp-confirm" className="text-title font-semibold text-ink">
              允许调用写类工具？
            </h2>
            <p className="pt-1 text-caption text-warning">
              {confirm.server} / {confirm.tool} 将修改它所连接服务上的数据。参数先给你过目，确认无误再批准。
            </p>
            <pre className="mt-3 max-h-50 overflow-y-auto rounded-md border border-line bg-paper-deep p-2.5 text-caption leading-relaxed text-muted" aria-label="调用参数">
              {summarizeArgs(confirm.arguments)}
            </pre>
            <div className="flex justify-end gap-2 pt-3">
              <button
                type="button"
                onClick={() => answerConfirm(false, true)}
                className="rounded-sm border border-line bg-panel px-3 py-1.5 text-body font-medium text-danger transition-colors duration-(--nova-duration-fast) ease-standard hover:border-danger"
              >
                永远拒绝该工具
              </button>
              <button
                type="button"
                onClick={() => answerConfirm(false, false)}
                className="rounded-sm border border-line bg-panel px-3 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                拒绝
              </button>
              <button
                type="button"
                onClick={() => answerConfirm(true, false)}
                className="rounded-sm bg-accent-solid px-3 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
              >
                批准一次
              </button>
            </div>
          </div>
        </div>
      )}
      {/* S18：非本机向量端点首次建索引前的一次性确认（写明会发送什么，选择持久化、之后不再问） */}
      {indexAsk && root && (
        <div
          className="fixed inset-0 z-(--nova-z-modal) flex items-center justify-center bg-overlay p-5"
          onClick={e => {
            if (e.target !== e.currentTarget) return
            setRemoteIndexConsent('denied') // T-145：点遮罩 = 暂不建立，同「暂不建立」按钮
            setIndexAsk(null)
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="nova-index-ask"
            className="nova-fade-in w-full max-w-90 rounded-lg border border-line bg-panel p-5 shadow-overlay"
          >
            <h2 id="nova-index-ask" className="text-title font-semibold text-ink">
              建立语义索引
            </h2>
            <div className="py-3 text-small leading-relaxed text-muted">
              <p>
                语义索引会把库内笔记的切片文本（含标题路径）发送到你配置的模型服务（{indexAsk}，非本机地址），
                用于回答引用与语义搜索。确认后应用不再逐次询问；也可以之后随时删除向量或改用本机模型。
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setRemoteIndexConsent('denied')
                  setIndexAsk(null)
                }}
                className="rounded-sm border border-line bg-panel px-3 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
              >
                暂不建立
              </button>
              <button
                type="button"
                onClick={() => {
                  setRemoteIndexConsent('granted')
                  const vault = root
                  setIndexAsk(null)
                  void startIndex(vault)
                }}
                className="rounded-sm bg-accent-solid px-3 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover"
              >
                建立索引
              </button>
            </div>
          </div>
        </div>
      )}
      {/* W1：报告确认闸门（AC13/AC14）——Diff 逐块接受/拒绝，「应用」才走专用落盘命令；
          取消（Esc / 关闭）不落盘，任务停在 waiting_confirmation 可再次预览 */}
      {previewTask && (
        <DiffView
          title={`研究报告 · ${reportTitle(previewTask.question)}`}
          before=""
          after={previewTask.report_draft}
          mode="review"
          onDone={text => {
            if (text === null) setPreviewTaskId(null)
            else saveReport(previewTask, text)
          }}
        />
      )}
      {/* T-76：Agent 产物确认闸门——Diff 逐块接受/拒绝，「应用」才走 agent_save_result 唯一落盘；取消不落盘 */}
      {agentPreview && (
        <DiffView
          title={`Agent 产物 · ${agentTitleOf(agentPreview.task)}`}
          before=""
          after={agentPreview.output}
          mode="review"
          onDone={text => {
            setAgentPreviewId(null)
            if (text !== null) saveAgentResult(agentPreview, text)
          }}
        />
      )}
      {/* T-52：Bot 记忆确认闸门——唤醒轮提出的 SOUL.md 追加经 Diff 逐块接受/拒绝，「应用」才走 saveNote 哈希链；取消不落盘 */}
      {memoryDraft && (
        <DiffView
          title={`记忆写入 · ${memoryDraft.bot} 的 SOUL.md`}
          before={memoryDraft.before}
          after={memoryDraft.after}
          mode="review"
          onDone={text => {
            const draft = memoryDraft
            setMemoryDraft(null)
            if (text !== null) saveSoulMemory(draft, text)
          }}
        />
      )}
      {/* T-76 派活输入卡：任务描述 + 适配器（T-56：claude/codex 下拉）+ 可选超时秒数（缺省 Rust 侧 600 看门狗） */}
      {agentForm && root && (
        <FloatCard labelledBy="agent-spawn-title" onClose={() => setAgentForm(null)}>
          <div className="flex flex-col gap-2 p-3">
            <h3 id="agent-spawn-title" className="text-small font-semibold text-ink">派活给 Agent</h3>
            <textarea
              autoFocus
              rows={5}
              aria-label="任务描述"
              placeholder="描述要交给 Agent 的任务…"
              value={agentForm.text}
              onChange={e => setAgentForm({ ...agentForm, text: e.target.value })}
              className="w-full resize-none rounded-sm border border-line bg-paper p-2 text-small leading-relaxed text-ink outline-none focus:border-accent"
            />
            <label className="flex items-center gap-2 text-caption text-muted">
              适配器
              <select
                aria-label="适配器"
                value={agentForm.runtime}
                onChange={e => setAgentForm({ ...agentForm, runtime: e.target.value as 'claude' | 'codex' })}
                className="rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent"
              >
                <option value="claude">claude</option>
                <option value="codex" disabled={codexReady === false}>
                  {codexReady === false ? 'codex（未安装）' : 'codex'}
                </option>
              </select>
            </label>
            {codexReady === false && (
              <p role="status" className="text-caption text-warning">未检测到 codex CLI：安装并确认在 PATH 后可选。</p>
            )}
            <label className="flex items-center gap-2 text-caption text-muted">
              超时（秒，缺省 600）
              <input
                aria-label="超时秒数"
                inputMode="numeric"
                value={agentForm.timeout}
                onChange={e => setAgentForm({ ...agentForm, timeout: e.target.value.replace(/\D/g, '') })}
                className="w-20 rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setAgentForm(null)} className={ghostButton}>
                取消
              </button>
              <button type="button" disabled={!agentForm.text.trim()} onClick={spawnAgent} className={primaryButton}>
                派活
              </button>
            </div>
            <p className="text-caption text-faint">Agent 以只读模式在库内运行；改动先经 Diff 给你过目，确认后才写入知识库。</p>
          </div>
        </FloatCard>
      )}
      {/* T-61 技能参数卡：`/` 选中声明了 inputs 的技能先填参数，提交后本轮生效 */}
      {skillForm && (
        <FloatCard labelledBy="skill-form-title" onClose={() => setSkillForm(null)}>
          <div className="flex flex-col gap-2 p-3">
            <h3 id="skill-form-title" className="text-small font-semibold text-ink">
              技能参数：{skillForm.skill.name}
            </h3>
            {skillForm.skill.inputs.map(inp => (
              <label key={inp.name} className="flex items-center gap-2 text-caption text-muted">
                <span className="flex-none">{inp.label || inp.name}</span>
                {inp.type === 'textarea' ? (
                  <textarea
                    rows={3}
                    aria-label={inp.label || inp.name}
                    value={skillForm.values[inp.name] ?? ''}
                    onChange={e => setSkillFormValue(inp.name, e.target.value)}
                    className="w-full flex-1 resize-none rounded-sm border border-line bg-paper p-2 text-small leading-relaxed text-ink outline-none focus:border-accent"
                  />
                ) : inp.type === 'boolean' ? (
                  <input
                    type="checkbox"
                    aria-label={inp.label || inp.name}
                    checked={skillForm.values[inp.name] === 'true'}
                    onChange={e => setSkillFormValue(inp.name, String(e.target.checked))}
                    className="accent-(--nova-color-accent-default)"
                  />
                ) : (
                  <input
                    type={inp.type === 'number' ? 'number' : 'text'}
                    aria-label={inp.label || inp.name}
                    value={skillForm.values[inp.name] ?? ''}
                    onChange={e => setSkillFormValue(inp.name, e.target.value)}
                    className="w-full flex-1 rounded-sm border border-line bg-paper px-1.5 py-0.5 text-small text-ink outline-none focus:border-accent"
                  />
                )}
              </label>
            ))}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setSkillForm(null)} className={ghostButton}>
                取消
              </button>
              <button type="button" onClick={submitSkillForm} className={primaryButton}>
                启动技能
              </button>
            </div>
            <p className="text-caption text-faint">参数填入技能提示词的对应变量（{'{{参数名}}'}）；留空按空串处理。</p>
          </div>
        </FloatCard>
      )}
      <RootTag aria-label={surface === 'dock' ? 'AI 坞' : '会话'} className="nova-fade-in relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-paper">
          {/* T-119：整面恒渲染——未配置模型不再整屏占位；仅 nova-pi 运行时置灰发送 + 顶部引导条（下方），
              外部智能体零配置直用。会话首轮落库才创建，列表/新建/输入可用即无死锁 */}
          <>
            {/* UiuxW8 P2：浮层窄宽下切换器行右缘裁切——flex-wrap + min-h 让行可换行增高 */}
            <div data-tauri-drag-region className={cls('relative flex flex-none flex-wrap items-center gap-1 border-b border-line-soft px-3', surface === 'mode' ? 'min-h-10' : 'py-1.5')}>

              <button
                type="button"
                onClick={newChat}
                title="新对话"
                className={cls(ghostButton, 'rounded-sm')}
              >
                ＋ 新对话
              </button>
              {/* T-76 派活入口（会话模式）：任务交 Claude CLI 后台跑，步骤实时回显，产物 Diff 确认后落盘 */}
              {surface === 'mode' && root && (
                <button
                  type="button"
                  title="派活给 Agent：任务后台运行，产物经 Diff 确认后写入知识库"
                  onClick={() => setAgentForm({ text: '', timeout: '', runtime: 'claude' })}
                  className={cls(ghostButton, 'rounded-sm')}
                >
                  派活给 Agent
                </button>
              )}
              {/* T-119 先选智能体：头部下拉 = nova-pi（默认）+ 启用的外部智能体（omp 待接入禁选）；
                  切换即存本会话（ai_conversations.runtime），对话历史不重置。外部运行时不显示任何模型/Key 要求 */}
              {root && (
                <span className="ml-1 flex items-center gap-1">
                  <select
                    aria-label="会话智能体"
                    value={resolvedRuntime}
                    onChange={e => {
                      const rt = e.target.value
                      setAiOverride(sessionKey, { runtimeOverride: rt })
                      if (conversationId) void backend.aiConversationRuntime(root, conversationId, rt).catch(() => {})
                    }}
                    className="h-7 max-w-30 rounded-sm border border-line bg-paper px-1 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint"
                    title="会话智能体（切换即存本会话，历史保留；nova-pi 的模型在 设置 → 智能体 → 智能体配置）"
                  >
                    <option value={PI_SDK}>nova-pi</option>
                    {runtimeOptions.filter(id => id !== PI_SDK).map(id => (
                      <option key={id} value={id} disabled={id === 'omp'}>
                        {id === 'omp' ? `${agentNames.get(id) ?? id}（待接入）` : agentNames.get(id) ?? id}
                      </option>
                    ))}
                    {!runtimeOptions.includes(resolvedRuntime) && <option value={resolvedRuntime}>{agentNames.get(resolvedRuntime) ?? resolvedRuntime}</option>}
                  </select>
                  {/* UIUX-C2 建议6：内置态与下拉同义重复，徽标仅系统 agent 覆盖态出现 */}
                  {runtimeBadge(resolvedRuntime, settings.agents_found) && (
                    <span
                      className="max-w-36 truncate rounded-full border border-line bg-paper-deep px-2 py-0.5 text-caption text-faint"
                      title="当前生效的运行时（会话覆盖 → 设置默认 → nova-pi）"
                    >
                      {runtimeBadge(resolvedRuntime, settings.agents_found)}
                    </span>
                  )}
                </span>
              )}
              {/* 条 15：对话内快速切换器（模型档案 + 思考深度）——会话级覆盖，不写回设置；缺省跟随活跃档案。
                  外部智能体运行时整块隐藏（T-119：不显示任何模型/Key 要求） */}
              {resolvedRuntime === PI_SDK && (status?.profiles.length ?? 0) > 0 && (
                <span className="ml-1 flex items-center gap-1">
                  <select
                    aria-label="对话模型"
                    value={session.modelOverride ?? status?.active_profile_id ?? ''}
                    onChange={e => setAiOverride(sessionKey, { modelOverride: e.target.value || null })}
                    className="h-7 max-w-36 rounded-sm border border-line bg-paper px-1 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint"
                    title="对话模型（会话级覆盖，不写回设置）"
                  >
                    {(status?.profiles ?? []).map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="思考深度"
                    value={session.thinkingOverride}
                    onChange={e => setAiOverride(sessionKey, { thinkingOverride: e.target.value as ThinkingKey })}
                    className="h-7 rounded-sm border border-line bg-paper px-1 text-caption text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint"
                    title="思考深度（会话级覆盖，不写回设置）"
                  >
                    <option value="default">思考：跟随档案</option>
                    <option value="off">思考：关</option>
                    <option value="low">思考：低</option>
                    <option value="mid">思考：中</option>
                    <option value="high">思考：高</option>
                  </select>
                </span>
              )}
              {/* T-52 Bots：切换器 + 唤醒 + 新建（浮卡，避开派活运行卡区域）；普通对话 = 不挂 Bot */}
              {root && <BotsView root={root} bot={session.bot} streaming={streaming} onSelect={pickBot} onWake={wake} onError={msg => setError(msg)} />}
              {streaming && (
                <span aria-label="运行中" className="rounded-sm bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink">
                  运行中
                </span>
              )}
              <span className="ml-auto flex items-center gap-1">
                {/* N3a：MCP 工具徽标——设置 → 智能体 → MCP 里连接与授权 */}
                {mcpTools > 0 && (
                  <span
                    className="flex-none rounded-full border border-line bg-paper-deep px-2 py-0.5 text-caption text-accent-ink"
                    title="已连接并授权的 MCP 工具数；写类工具调用前会逐次确认"
                  >
                    已连 {mcpTools} 个工具
                  </span>
                )}
                {/* 会话下拉是坞专属 */}
                {surface === 'dock' && (
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={listOpen}
                    onClick={() => setListOpen(v => !v)}
                    className="max-w-40 truncate rounded-sm px-2 py-1 text-small text-muted hover:bg-hover hover:text-ink"
                  >
                    {convRows.find(r => r.id === conversationId)?.title ?? '历史对话'}
                    <span className="ml-1 text-faint">{listOpen ? '▴' : '▾'}</span>
                  </button>
                )}
              </span>
              {surface === 'dock' && listOpen && (
                <div
                  role="menu"
                  aria-label="历史对话"
                  className="absolute inset-x-2 top-full z-10 max-h-64 overflow-y-auto rounded-lg border border-line bg-panel p-1 shadow-card"
                >
                  {convRows.length === 0 ? (
                    aiConvsError ? (
                      /* T-145：清单装载失败可见可操作——原因 + 重试，不再恒空没说法 */
                      <div className="px-2 py-1.5">
                        <p role="alert" className="text-small leading-relaxed text-danger">{aiConvsError}</p>
                        <button
                          type="button"
                          onClick={() => void refreshAiConversations(root)}
                          className="mt-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
                        >
                          重试
                        </button>
                      </div>
                    ) : (
                      <p className="px-2 py-1.5 text-small text-faint">还没有历史对话</p>
                    )
                  ) : null}
                  {convRows.map(r => (
                    <div key={r.id !== null ? `c${r.id}` : `k${r.key}`} className="group flex items-center rounded-md hover:bg-line-soft">
                      {r.id !== null && renaming?.id === r.id ? (
                        <input
                          value={renaming.value}
                          aria-label="会话标题"
                          autoFocus
                          onChange={e => setRenaming({ id: r.id!, value: e.target.value })}
                          onKeyDown={e => {
                            if (e.key === 'Enter') renameConversation(r.id!, renaming.value)
                            if (e.key === 'Escape') setRenaming(null)
                          }}
                          className="min-w-0 flex-1 rounded-sm border border-accent bg-paper px-2 py-1 text-small text-ink outline-none"
                        />
                      ) : (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => (r.id !== null ? presentConversation(r.id) : presentAiSession(r.key!))}
                          className={cls('min-w-0 flex-1 truncate px-2 py-1.5 text-left text-small', r.id === conversationId ? 'font-medium text-accent-ink' : 'text-ink')}
                        >
                          {r.title}
                        </button>
                      )}
                      <span className="flex-none px-1"><ConvRowStatus status={r.status} /></span>
                      {r.id !== null && renaming?.id !== r.id && (
                        <>
                          <button
                            type="button"
                            aria-label={`重命名对话：${r.title}`}
                            title="重命名"
                            onClick={() => setRenaming({ id: r.id!, value: r.title })}
                            className="rounded-sm px-1.5 py-1 text-caption text-faint hover:bg-line hover:text-ink"
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            aria-label={`删除对话：${r.title}`}
                            onClick={() => void removeConversation(r.id!)}
                            className="mr-1 rounded-sm px-1.5 py-1 text-caption text-faint hover:bg-line hover:text-danger"
                          >
                            ✕
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* T-119 引导条：仅「未配置模型 + nova-pi 运行时」出现；点击直达 设置 → 智能体 → 智能体配置 */}
            {needsModelSetup && (
              <button
                type="button"
                onClick={() => onOpenSettings?.()}
                title="打开 设置 → 智能体 → 智能体配置"
                className="flex-none border-b border-line-soft bg-warning/10 px-3 py-1.5 text-left text-caption text-warning transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-warning/15"
              >
                还没连接模型服务，去 设置 → 智能体 → 智能体配置
              </button>
            )}
            <div ref={scrollRef} aria-label="会话流" onScroll={e => aiScrollSave(sessionKey, e.currentTarget.scrollTop)} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {messages.length === 0 && (
                <p className="py-6 text-center text-small leading-relaxed text-faint">
                  问点什么。回答会先查知识库，并在句末用 [n] 标注出处。
                </p>
              )}
              {messages.map((m, i) => {
                // 用户消息落库的是「问题原文 + [引用:《标题》] 紧凑标记」（P2 修复）：
                // 气泡只显示正文，标记还原成引用 chip（实时消息带路径可点击，重载消息只有标题）
                const parsed = m.role === 'user' ? splitCiteMarkers(m.content) : { text: m.content, titles: [] }
                const shown = m.role === 'user' ? parsed.text : m.content
                const citeTitles = m.role === 'user' ? (m.docs?.map(d => d.title) ?? parsed.titles) : []
                // 历史库可能存在 role='cli' 落库消息（CLI 转交已撤，PRD §8.3）：降级为普通文本轮
                const isLegacyCli = m.role === 'cli'
                const steps = m.role === 'assistant' || isLegacyCli ? (m.steps ?? []) : []
                const toolCount = new Set(steps.map(s => s.tool)).size
                const open = expanded.has(i)
                if (m.role === 'summary') {
                  // /compact 摘要卡（PRD §3）：插在压缩点，原消息就在上方可回看
                  return (
                    <div key={i} className="mb-3">
                      <div aria-label="压缩摘要" className="rounded-lg border border-accent/40 bg-accent-soft px-3 py-2 text-small leading-relaxed text-accent-ink">
                        <p className="text-caption font-medium">上下文摘要（此前的消息不再进入后续上下文，原文保留在上方可回看）</p>
                        <div className="mt-1 whitespace-pre-wrap text-muted">{shown}</div>
                      </div>
                    </div>
                  )
                }
                const isAssistantSide = m.role === 'assistant' || isLegacyCli
                return (
                  <div key={i} className={cls('mb-3', m.role === 'user' && 'flex justify-end')}>
                    <div className="max-w-full">
                      {/* 旁注收进轮（裁定补充节 3）：带「旁注」徽标，可删；删除连库一起删 */}
                      {m.btw && (
                        <p className="mb-1 flex items-center gap-1.5 text-caption text-faint">
                          <span className="rounded-full border border-accent/40 bg-accent-soft px-1.5 py-0.5 text-accent-ink">旁注</span>
                          收进的旁注问答
                          <button
                            type="button"
                            aria-label="删除旁注"
                            onClick={() => deleteMessage(m)}
                            className="rounded-xs px-1 text-faint hover:text-danger"
                          >
                            ✕
                          </button>
                        </p>
                      )}
                      {/* 折叠态摘要行（PRD §3）：答案上方一行灰色小字，无步骤不显示 */}
                      {isAssistantSide && steps.length > 0 && (
                        <p aria-label="步骤摘要" className="mb-1 text-caption text-faint tabular-nums">
                          {steps.length} 步 · {toolCount} 个工具调用
                        </p>
                      )}
                      {/* 推理细节（展开态）：stepRows 按时序内联渲染，顶部浅分隔线 */}
                      {m.role === 'assistant' && open && steps.length > 0 && (
                        <ol aria-label="工具调用步骤" className="mb-1.5 space-y-1 border-t border-line-soft pt-1.5">
                          {stepRows(steps).map((r, j) => (
                            <li key={j} className="rounded-md border border-line bg-paper-deep px-2 py-1.5 text-caption">
                              <span className={cls('font-medium', r.ok ? 'text-accent-ink' : 'text-warning')}>
                                {r.ok ? '工具' : '工具失败'} · {r.title}
                              </span>
                              <div className="mt-0.5 whitespace-pre-wrap break-all leading-relaxed text-faint">{r.detail}</div>
                            </li>
                          ))}
                        </ol>
                      )}
                      {/* 用户消息保持原文（问题不做 Markdown 渲染）；AI 回答走白名单 Markdown 管线
                          （打磨七波 3/4）：标题/列表/代码块/表格 + 双链 pill 可点 + 外链系统浏览器 */}
                      {m.role === 'user' ? (
                        <div className="whitespace-pre-wrap rounded-lg bg-accent-soft px-3 py-2 text-small leading-relaxed text-ink">
                          {shown}
                        </div>
                      ) : shown || (i === messages.length - 1 && streaming) ? (
                        <div className="rounded-lg bg-panel px-3 py-2 text-small leading-relaxed text-ink">
                          {shown ? (
                            <AiMarkdown
                              blocks={sanitizeMd(shown)}
                              resolveWiki={t => resolveWikiTitle(metas, t)}
                              onOpenWiki={onOpen}
                              onMissingWiki={t => toast(`「${t}」还没有这篇笔记，可先新建同名文档，之后点击即可跳转`)}
                              onExternal={(url, shift) => void openLink(url, getState().settings, shift)}
                            />
                          ) : (
                            '…'
                          )}
                        </div>
                      ) : null}
                      {/* 显式引用来源（N1）：这条提问附上了哪些文档；带路径的可点击打开 */}
                      {m.role === 'user' && citeTitles.length > 0 && (
                        <ul aria-label="引用文档" className="mt-1.5 flex flex-wrap justify-end gap-1.5">
                          {citeTitles.map((t, j) => {
                            const p = m.docs?.[j]?.path
                            return (
                              <li key={j}>
                                {p ? (
                                  <button
                                    type="button"
                                    title={`打开「${p}」`}
                                    onClick={() => onOpen(p, null)}
                                    className="max-w-full truncate rounded-md border border-line bg-panel px-2 py-1 text-caption text-muted transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
                                  >
                                    {t}
                                  </button>
                                ) : (
                                  <span className="max-w-full truncate rounded-md border border-line bg-panel px-2 py-1 text-caption text-muted">
                                    {t}
                                  </span>
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      )}
                      {m.role === 'assistant' && m.content && (
                        <Citations
                          message={m}
                          onOpen={onOpen}
                        />
                      )}
                      {/* 推理细节开关（PRD §3）：气泡底部元信息行，默认折叠，历史消息同样可展开 */}
                      {m.role === 'assistant' && steps.length > 0 && (
                        <button
                          type="button"
                          aria-expanded={open}
                          aria-label={open ? '收起推理' : '展开推理'}
                          onClick={() =>
                            setExpanded(prev => {
                              const next = new Set(prev)
                              if (next.has(i)) next.delete(i)
                              else next.add(i)
                              return next
                            })
                          }
                          className="mt-1 rounded-sm text-caption text-faint transition-colors duration-(--nova-duration-fast) ease-standard hover:text-ink"
                        >
                          {open ? '▾ 收起推理' : '▸ 推理细节'}（{steps.length} 步）
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
              {/* 斜杠内置命令反馈（Codex 式折叠态）：单行命令回显 + 状态点 */}
              {aiCmd && (
                <p aria-label="命令反馈" className="mb-3 flex items-center gap-1.5 text-caption text-muted">
                  <span
                    className={cls(
                      'h-1.5 w-1.5 flex-none rounded-full',
                      aiCmd.state === 'ok' ? 'bg-ok' : aiCmd.state === 'err' ? 'bg-danger' : 'animate-pulse bg-faint',
                    )}
                  />
                  <span className="font-medium">/{aiCmd.name}</span>
                  <span>{aiCmd.text}</span>
                </p>
              )}
              {notice && <p role="status" className="mb-3 text-small text-warning">{notice}</p>}
              {/* 失败卡（T-128 Q5-R）：模型调用失败等用户选择——[重试] 或 [去完善配置]（深链智能体配置子页签）；
                  研究搜索缺配置给 [去配置]（深链研究搜索子页签）；不自动继续；其余错误保持单行文本 */}
              {error && errorKind === 'model' && (
                <div role="alert" aria-label="模型调用失败" className="mb-3 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2">
                  <p className="text-small leading-relaxed text-danger">{error}</p>
                  <div className="mt-2 flex items-center gap-2">
                    <button type="button" onClick={retryLastError} className={ghostButton}>重试</button>
                    <button type="button" onClick={() => onOpenSettings?.('models')} className={ghostButton}>去完善配置</button>
                  </div>
                </div>
              )}
              {error && errorKind === 'research' && (
                <div role="alert" aria-label="研究搜索缺配置" className="mb-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2">
                  <p className="text-small leading-relaxed text-warning">{error}</p>
                  <div className="mt-2">
                    <button type="button" onClick={() => onOpenSettings?.('research')} className={ghostButton}>去配置</button>
                  </div>
                </div>
              )}
              {error && errorKind === null && conversationId !== null && messages.length === 0 && !streaming ? (
                /* T-145：装载失败（transcript 空 + 会话在库）给可操作错误卡——重试装载 */
                <div role="alert" aria-label="会话装载失败" className="mb-3 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2">
                  <p className="text-small leading-relaxed text-danger">{error}</p>
                  <div className="mt-2">
                    <button type="button" onClick={retryLoad} className={ghostButton}>重试装载</button>
                  </div>
                </div>
              ) : (
                error && errorKind === null && <p role="alert" className="mb-3 text-small text-danger">{error}</p>
              )}
              {/* 研究任务卡（W1）：对话流内，按发起先后排；进行中的在最后并自动滚到 */}
              {[...researchTasks]
                .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
                .map(task => (
                  <ResearchCard
                    key={task.id}
                    task={task}
                    steps={researchSteps[task.id] ?? []}
                    busy={runningTask !== null}
                    metas={metas}
                    onOpen={onOpen}
                    onClarify={answer => answerClarify(task, answer)}
                    onPreviewReport={() => setPreviewTaskId(task.id)}
                    onCancel={() => cancelResearch(task)}
                    onRetry={() => retryResearch(task)}
                    onAgain={() => againResearch(task)}
                    onOpenSettings={onOpenSettings}
                  />

                ))}
              {/* Agent 运行卡（T-76）：按 id 列表化（多任务并行）；步骤行随 `agent-task` 实时追加，终态出徽标。
                  卡锚 id + agentFocus 高亮环：全局运行坞点状态块后滚动到这里（T-54） */}
              {agentTasks.map(t => {
                const running = t.state === 'running'
                return (
                  <div
                    key={t.id}
                    id={`agent-card-${t.id}`}
                    className={cls('mb-3 rounded-lg border bg-panel px-3 py-2.5', agentFocus === t.id ? 'border-accent ring-2 ring-accent' : 'border-line')}
                    aria-label={`Agent 任务：${t.task}`}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={cls(
                          'rounded-full border px-2 py-0.5 text-caption',
                          running && 'border-accent text-accent-ink',
                          t.state === 'failed' && 'border-danger text-danger',
                          (t.state === 'done' || t.state === 'killed') && 'border-line text-faint',
                        )}
                      >
                        Agent · {running ? '运行中' : t.state === 'done' ? '已完成' : t.state === 'failed' ? '失败' : '已停止'}
                      </span>
                      <span className="ml-auto flex-none text-caption text-faint tabular-nums">
                        {t.tokens_in > 0 || t.tokens_out > 0 ? `${t.tokens_in} / ${t.tokens_out} tokens` : ''}
                      </span>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap text-small leading-relaxed text-ink">{t.task}</p>
                    {t.error && <p role="alert" className="mt-2 text-small text-danger">{t.error}</p>}
                    {running && (
                      <p role="status" className="mt-2 text-small text-accent-ink">运行中…（已 {t.steps.length} 步）</p>
                    )}
                    {t.steps.length > 0 && (
                      <ol aria-label="Agent 步骤" className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                        {t.steps.map((s, i) => (
                          <li key={i} className="rounded-md border border-line bg-paper-deep px-2 py-1.5 text-caption">
                            <span className={cls('font-medium', s.ok ? 'text-accent-ink' : 'text-warning')}>{s.label}</span>
                            <div className="mt-0.5 whitespace-pre-wrap break-all leading-relaxed text-faint">{s.detail}</div>
                          </li>
                        ))}
                      </ol>
                    )}
                    <div className="mt-2 flex items-center gap-2">
                      {running && (
                        <button type="button" onClick={() => stopAgent(t.id)} className={ghostButton}>停止</button>
                      )}
                      {t.state === 'done' && t.output && (
                        <button type="button" onClick={() => setAgentPreviewId(t.id)} className={primaryButton}>查看结果并保存</button>
                      )}
                      {t.state === 'killed' && <span className="text-caption text-faint">任务已停止，产物未保存。</span>}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* /btw 旁注卡片（PRD §3）：composer 上方浮出，可关闭；回答可「收进会话」确认后落库 */}
            {btw && (
              <div aria-label="旁注快问" className="flex-none border-t border-line-soft bg-paper-deep px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="text-caption font-medium text-accent-ink">旁注快问 · 不落库</span>
                  <button
                    type="button"
                    aria-label="关闭旁注"
                    onClick={() => setBtw(null)}
                    className="ml-auto rounded-sm px-1.5 text-caption text-faint hover:bg-hover hover:text-danger"
                  >
                    ✕
                  </button>
                </div>
                {btw.state === 'open' ? (
                  <div className="mt-1.5 flex gap-2">
                    <input
                      aria-label="旁注问题"
                      autoFocus
                      placeholder="临时问一句（关闭即丢弃）…"
                      onKeyDown={e => {
                        if (e.key === 'Enter' && e.currentTarget.value.trim()) runBtw(e.currentTarget.value.trim())
                      }}
                      className="min-w-0 flex-1 rounded-sm border border-line bg-panel px-2.5 py-1 text-small text-ink outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={e => {
                        const v = (e.currentTarget.previousElementSibling as HTMLInputElement).value.trim()
                        if (v) runBtw(v)
                      }}
                      className={cls(primaryButton, 'flex-none')}
                    >
                      问
                    </button>
                  </div>
                ) : (
                  <div className="mt-1.5">
                    <p className="text-caption text-muted">问：{btw.question}</p>
                    <p className="mt-1 whitespace-pre-wrap text-small leading-relaxed text-ink">
                      {btw.state === 'asking' ? '…' : btw.answer}
                    </p>
                    {btw.state === 'answered' && (
                      <div className="mt-1.5 flex gap-2">
                        <button
                          type="button"
                          disabled={streaming}
                          title={streaming ? '当前回合结束后可收进会话' : '作为普通问答对并入会话并落库'}
                          onClick={keepBtw}
                          className={cls(primaryButton, 'flex-none')}
                        >
                          收进会话
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* /compact 确认卡（PRD §3）：先确认再生成摘要 */}
            {compactPending !== null && (
              <div role="dialog" aria-label="压缩确认" className="absolute inset-0 z-20 flex items-center justify-center bg-ink/30 p-4">
                <div className="w-full max-w-sm rounded-lg border border-line bg-panel p-4 shadow-card">
                  <h3 className="text-small font-semibold text-ink">压缩上下文</h3>
                  <p className="mt-1 text-small leading-relaxed text-muted">
                    摘要将替换 {compactPending} 条消息的上下文；原消息全部保留可回看，只影响后续提问携带的历史。
                  </p>
                  <div className="mt-3 flex justify-end gap-2">
                    <button type="button" onClick={() => setCompactPending(null)} className={ghostButton}>
                      取消
                    </button>
                    <button type="button" onClick={confirmCompact} className={primaryButton}>
                      压缩
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="flex-none border-t border-line-soft p-2">
              {/* 引用文档区（N1）：右键「加入 AI 对话引用」或输入 @ 选择积累的显式引用，ask 时附进上下文；可移除 */}
              {citations.length > 0 && (
                <div aria-label="引用文档" className="mb-1.5 flex flex-wrap items-center gap-1.5">
                  <span className="text-caption text-faint">引用文档</span>
                  {citations.map(p => (
                    <span
                      key={p}
                      title={p}
                      className="flex max-w-full items-center gap-1 rounded-md border border-line bg-panel py-1 pl-2 pr-1 text-caption text-muted"
                    >
                      <span className="max-w-40 truncate">{titleOf(p)}</span>
                      <button
                        type="button"
                        aria-label={`移除引用：${titleOf(p)}`}
                        onClick={() => onRemoveCitation(p)}
                        className="rounded-xs px-1 text-faint hover:bg-line hover:text-danger"
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {/* 技能选择器（N3b）：选中的技能本轮生效——提示词模板注入 + 工具白名单收窄；管理在 设置 → 智能体 → 技能。
                  常驻可见（打磨六波 5）：没有已启用的技能时置灰并指路，不再整行消失 */}
              <div className="mb-1.5 flex items-center gap-1.5">
                {/* W1 研究开关：激活后发送即建研究任务。两源 Key 全空时入口置灰样式、仍可点——
                    点了给失败卡（T-128 Q5-R）：文案 + [去配置] 一击直达 设置 → 智能体 → 研究搜索（验收 1）。
                    技能下拉已移除（skills 交互重做 PRD 裁定 1）：输入 / 唤起补全，管理在 设置 → 智能体 → 技能 */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={researchActive}
                  title={
                    researchReady
                      ? '研究模式：发送即发起研究（拆解 → 检索 → 报告 → 确认落盘）；/knowledge-research 同样生效'
                      : '已启用的搜索引擎都还没有配置：DDG 免 key 可直接用，或在 设置 → 智能体 → 研究搜索 里配 SearXNG 地址 / Tavily / Brave 的 Key。'
                  }
                  onClick={() => {
                    // W2：研究技能选中也会点亮研究——从技能切出研究时一并退回，否则开关看着关不掉
                    const next = !researchActive
                    setResearchMode(next)
                    if (!next && skill === RESEARCH_SKILL_ID) setSkill('')
                    if (!researchReady) {
                      setError('已启用的搜索引擎都还没有配置：DDG 免 key 可直接用，或在 设置 → 智能体 → 研究搜索 里配 SearXNG 地址 / Tavily / Brave 的 Key。')
                    } else {
                      setError(null)
                    }
                  }}
                  className={cls(
                    'flex-none rounded-sm px-1.5 py-0.5 text-caption transition-colors duration-(--nova-duration-fast) ease-standard',
                    researchActive && researchReady ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted hover:bg-hover hover:text-ink',
                    !researchReady && 'text-faint hover:text-faint',
                  )}
                >
                  研究
                </button>
                {skill && (
                  <span
                    className="min-w-0 truncate rounded-sm bg-accent-soft px-1.5 py-0.5 text-caption text-accent-ink"
                    title="本轮显式技能：发送后失效（回答结束即失效，不持久）"
                  >
                    /{skills.find(s => s.id === skill)?.name ?? skill}
                  </span>
                )}
              </div>
              <div className="relative">
                {/* `/` 补全（ChatReview）：「命令」组（fork/compact/btw，置顶）+「技能」组，方向键 + Enter/Tab 选中，
                    Esc 收起；命令选中立即执行，技能选中剥掉 /词 生效一轮 */}
                {slash && (
                  <div
                    role="listbox"
                    aria-label="技能补全"
                    className="absolute bottom-full left-0 z-10 mb-1 max-h-50 w-full overflow-y-auto rounded-md border border-line bg-panel p-1 shadow-card"
                  >
                    {slashOptions.length === 0 && (
                      <p className="px-2 py-1.5 text-small leading-relaxed text-faint">
                        {skills.length === 0
                          ? `没有匹配「${slash.query}」的命令或技能：把含 SKILL.md 的文件夹放进 库/.pi/skills/ 即装即用；或到 设置 → 智能体 → 技能 安装。`
                          : `没有匹配「${slash.query}」的命令或技能。`}
                      </p>
                    )}
                    {commandMatches.length > 0 && <p className="px-2 pt-1 text-caption text-faint">命令</p>}
                    {commandMatches.map(c => {
                      const i = commandMatches.indexOf(c)
                      return (
                        <button
                          key={`cmd-${c.name}`}
                          type="button"
                          role="option"
                          aria-selected={i === slash.idx}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickSlashOption({ kind: 'cmd', cmd: c })
                          }}
                          onMouseEnter={() => setSlash({ ...slash, idx: i })}
                          className={cls(
                            'flex w-full items-baseline gap-1.5 rounded-sm px-2 py-1.5 text-left text-small',
                            i === slash.idx ? 'bg-accent-soft text-accent-ink' : 'text-ink hover:bg-hover',
                          )}
                        >
                          <span className="flex-none font-medium">/{c.name}</span>
                          <span className="min-w-0 flex-1 truncate text-caption">{c.description}</span>
                        </button>
                      )
                    })}
                    {skillMatches.length > 0 && <p className="px-2 pt-1 text-caption text-faint">技能</p>}
                    {skillMatches.map(s => {
                      const i = commandMatches.length + skillMatches.indexOf(s)
                      return (
                        <button
                          key={`${s.origin}/${s.id}`}
                          type="button"
                          role="option"
                          aria-selected={i === slash.idx}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickSlashOption({ kind: 'skill', skill: s })
                          }}
                          onMouseEnter={() => setSlash({ ...slash, idx: i })}
                          className={cls(
                            'flex w-full items-baseline gap-1.5 rounded-sm px-2 py-1.5 text-left text-small',
                            i === slash.idx ? 'bg-accent-soft text-accent-ink' : 'text-ink hover:bg-hover',
                          )}
                        >
                          <span className="flex-none font-medium">/{s.id}</span>
                          <span className="min-w-0 flex-1 truncate text-caption">
                            {s.shadowed ? '被同名覆盖：生效的是更高优先级那份' : s.description}
                          </span>
                        </button>
                      )
                    })}
                    {triggerHits.length > 0 && <p className="px-2 pt-1 text-caption text-faint">触发词</p>}
                    {triggerHits.map(s => {
                      const i = commandMatches.length + skillMatches.length + triggerHits.indexOf(s)
                      return (
                        <button
                          key={`trigger-${s.origin}/${s.id}`}
                          type="button"
                          role="option"
                          aria-selected={i === slash.idx}
                          onMouseDown={e => {
                            e.preventDefault()
                            pickSlashOption({ kind: 'skill', skill: s })
                          }}
                          onMouseEnter={() => setSlash({ ...slash, idx: i })}
                          className={cls(
                            'flex w-full items-baseline gap-1.5 rounded-sm px-2 py-1.5 text-left text-small',
                            i === slash.idx ? 'bg-accent-soft text-accent-ink' : 'text-ink hover:bg-hover',
                          )}
                        >
                          <span className="flex-none font-medium">/{s.id}</span>
                          <span className="min-w-0 flex-1 truncate text-caption">匹配技能 {s.name}——按 Tab 采用</span>
                        </button>
                      )
                    })}
                    <p className="px-2 pt-0.5 pb-1 text-caption text-faint">↑↓ 选择 · Enter 选中 · Esc 关闭</p>
                  </div>
                )}
                {/* @ 引用补全（N3b）：键入 @ 触发，方向键 + Enter/Tab 选中，Esc 就地收起 */}
                {mention && mention.items.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="引用文档补全"
                    className="absolute bottom-full left-0 z-10 mb-1 max-h-50 w-full overflow-y-auto rounded-md border border-line bg-panel p-1 shadow-card"
                  >
                    {mention.items.map((it, i) => (
                      <button
                        key={it.path}
                        type="button"
                        role="option"
                        aria-selected={i === mention.idx}
                        onMouseDown={e => {
                          e.preventDefault()
                          pickMention(it.path)
                        }}
                        onMouseEnter={() => setMention({ ...mention, idx: i })}
                        className={cls(
                          'flex w-full items-baseline gap-1.5 rounded-sm px-2 py-1.5 text-left text-small',
                          i === mention.idx ? 'bg-accent-soft text-accent-ink' : 'text-ink hover:bg-hover',
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate">{it.title}</span>
                        {it.dir && <span className="flex-none truncate text-caption text-faint">{it.dir}</span>}
                      </button>
                    ))}
                    <p className="px-2 pt-0.5 pb-1 text-caption text-faint">↑↓ 选择 · Enter 加入引用 · Esc 关闭</p>
                  </div>
                )}
                <textarea
                  ref={inputRef}
                  rows={3}
                  placeholder={researchActive ? '输入研究问题…  Enter 开始研究（拆解 → 检索 → 报告 → 确认落盘）' : '提问…  输入 / 用命令或技能，@ 引用笔记，Enter 发送'}
                  onKeyDown={onInputKey}
                  onInput={onInputChange}
                  onBlur={() => {
                    setMention(null)
                    setSlash(null)
                  }}
                  className="w-full resize-none rounded-md border border-line bg-panel px-2.5 py-2 text-small leading-relaxed text-ink outline-none transition-colors duration-(--nova-duration-fast) ease-standard hover:border-faint placeholder:text-faint focus:border-accent"
                />
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <span className="text-caption text-faint tabular-nums">
                  {researchActive
                    ? runningTask
                      ? '已有研究任务进行中'
                      : `研究模式 · ${chainLabel(status?.research.engines ?? ['duckduckgo'])}`
                    : index
                      ? `语义索引 ${index.done}/${index.total}`
                      : '语义索引就绪'}
                </span>
                {streaming ? (
                  <button
                    type="button"
                    onClick={() => {
                      // T-114：agent 轮停止 = 杀 CLI 子进程（终态 killed 由 Rust 收口）；pi 轮照旧 abort 流
                      if (currentAgentTask.current && root) void backend.agentKill(root, currentAgentTask.current).catch(() => {})
                      else void backend.aiCancelChat(sessionKey).catch(() => {})
                    }}
                    className={cls(primaryButton, 'ml-auto')}
                  >
                    停止
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={needsModelSetup}
                    title={needsModelSetup ? '还没连接模型服务：先去 设置 → 智能体 → 智能体配置，或切到本机的外部智能体' : undefined}
                    onClick={() => {
                      const el = inputRef.current
                      if (!el) return
                      const value = el.value
                      el.value = ''
                      send(value)
                    }}
                    className={cls(primaryButton, 'ml-auto')}
                  >
                    {researchActive ? '开始研究' : '发送'}
                  </button>
                )}
              </div>
            </div>

          </>
      </RootTag>
    </>
  )
}

/** 坞与窗格的 composer 焦点请求（对话目的地内 Ctrl+J = 聚焦当前会话 composer，PRD §1）：显示中的表面响应 */
export function useComposerFocus(active: boolean, inputRef: RefObject<HTMLTextAreaElement | null>): void {
  useEffect(() => {
    const focus = () => {
      if (active) inputRef.current?.focus()
    }
    window.addEventListener('nova:focus-composer', focus)
    return () => window.removeEventListener('nova:focus-composer', focus)
  }, [active, inputRef])
}

/** 批注架「发给 AI」的程序化外发通道（T-53 文内批注）：消费 lib/annotations 的外发信箱。
 *  每次渲染后「激活即取」：坞 / AI 会话模式 / 专注浮层三处挂载互斥，只有 active 的表面接单；
 *  openAiDock 的 set 必然触发重渲染，刚打开的坞在同一流程内取走外发，不依赖事件监听时序。
 *  ref 保 send 恒为最新闭包（流式拦截 / 技能路由等既有发送语义不变）；回合进行中 send 暂拒，
 *  信箱取走即清空，批注保留在架上可重发 */
export function useAiSend(active: boolean, send: (value: string) => void): void {
  const ref = useRef(send)
  ref.current = send
  useEffect(() => {
    if (!active) return
    const pending = takeAiSend()
    if (pending) ref.current(pending)
  })
}

function replaceLast(list: AiChatMsg[], change: (m: AiChatMsg) => AiChatMsg): AiChatMsg[] {
  if (list.length === 0) return list
  return [...list.slice(0, -1), change(list[list.length - 1])]
}

const primaryButton =
  'rounded-sm bg-accent-solid px-3 py-1.5 text-small font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45'
const ghostButton =
  'rounded-sm border border-line bg-panel px-3 py-1.5 text-small font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45'

/** 回答下面的引用卡片：这次回答检索到的资料（按回答里出现的编号），或历史消息里记下的引用 */
function Citations({ message, onOpen }: { message: AiChatMsg; onOpen: Props['onOpen'] }) {
  const items: { n: number; path: string; title: string; heading: string | null; stale: boolean }[] = []
  if (message.hits) {
    for (const n of citedNumbers(message.content)) {
      const hit = message.hits[n - 1]
      if (hit) items.push({ n, path: hit.path, title: hit.title, heading: hit.heading, stale: false })
    }
  } else {
    message.cites.forEach((c, i) => items.push({ n: i + 1, path: c.path, title: c.title, heading: c.heading, stale: c.stale }))
  }
  if (items.length === 0) return null
  return (
    <ul aria-label="引用" className="mt-1.5 flex flex-wrap gap-1.5">
      {items.map(c => (
        <li key={c.n}>
          <button
            type="button"
            title={c.stale ? '被引用的内容在回答之后改过了' : `打开「${c.path}」`}
            onClick={() => onOpen(c.path, c.heading)}
            className={cls(
              'max-w-full truncate rounded-md border border-line bg-panel px-2 py-1 text-caption transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink',
              c.stale ? 'text-warning' : 'text-muted',
            )}
          >
            [{c.n}] {c.title}
            {c.heading ? ` › ${c.heading.split(' > ').at(-1)}` : ''}
            {c.stale && ' · 已过期'}
          </button>
        </li>
      ))}
    </ul>
  )
}
