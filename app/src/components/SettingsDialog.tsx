import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { aiListModelsCoded, backend, isTauri, onAiModelEvent, type AiConnection, type AiModelEntry, type AiModelEvent, type AiStatus, type AppSettings, type DetectedLocal } from '../lib/backend'
import { aiConfigChanged, cls, installReadyUpdate, reindexAi, setUpdateReady, useStore } from '../lib/store'
import { AI_TABS, SETTINGS_GROUPS, type AiTabKey, type GroupKey } from '../lib/settingsGroups'
import { telemetry, type AiTestResult } from '../lib/telemetry'
import { PluginSettings } from './PluginSettings'
import { McpSection } from './settings/MCPSection'
import { SkillsSection } from './settings/SkillsSection'
import { TrashSection } from './TrashSection'
import { AiSection, DETECTED_APP_LABELS, RESEARCH_EMPTY, ResearchSearchSection, toPatch, type ModelDl, type ResearchDraft } from './settings/AiSection'
import { AgentsSection } from './settings/AgentsSection'
import { VISIBLE_TYPE_LABELS } from '../lib/fileTypes'
import { AccountSection } from './settings/AccountSection'
import { CloudSyncSection } from './settings/CloudSyncSection'
import { EditorSection } from './settings/EditorSection'
import { ShortcutsSection } from './settings/ShortcutsSection'
import { getAppVersion } from '../lib/backend'
import { GroupTitle, Later, Row, Segmented, folderError, inputClass } from './settings/shared'

interface Props {
  open: boolean
  settings: AppSettings
  onClose(): void
  /** 只传改动的字段，其余设置不会被这里的旧值覆盖 */
  onSave(patch: Partial<AppSettings>): Promise<void>
  /** 打开时先落在哪个分组（B12 状态栏「同步失败」角标直达云同步区）；缺省 = 外观 */
  initialGroup?: GroupKey
  /** AI 组打开时的初始页签（T-128 深链：AI 面板失败卡 [去配置] 直达智能体配置/研究搜索，key 不变）；
   *  仅初始指定，页签态不持久化（settingsGroups 口径不变）；缺省 = 第一签 */
  initialAiTab?: AiTabKey
  /** 当前库根（skills 交互重做：技能节的库级 .pi/.agent 目录发现需要它） */
  root: string | null
}

type Draft = Pick<AppSettings, 'journal_folder' | 'pages_folder' | 'projects_folder' | 'journal_template' | 'templates_folder' | 'image_dir' | 'theme'>

const THEMES: { key: AppSettings['theme']; text: string }[] = [
  { key: 'light', text: '浅色' },
  { key: 'dark', text: '深色' },
  { key: 'system', text: '跟随系统' },
]

const pick = (s: AppSettings): Draft => ({
  journal_folder: s.journal_folder,
  pages_folder: s.pages_folder,
  projects_folder: s.projects_folder ?? 'projects',
  journal_template: s.journal_template ?? null,
  templates_folder: s.templates_folder ?? 'templates',
  image_dir: s.image_dir,
  theme: s.theme,
})

/** 模板两行的库内相对路径校验（T-118⑥，与 folderError 同口径但允许留空 = 未配置/默认）：
 *  kind=file 额外要求 .md 后缀（日志模板必须是文件），kind=dir 只查路径形状 */
const templateError = (v: string, kind: 'file' | 'dir'): string | null => {
  const t = v.trim()
  if (t === '') return null
  if (/[\\:]/.test(t)) return '不能包含反斜杠或盘符'
  if (t.split('/').some(seg => seg === '..')) return '不能包含 ..'
  return kind === 'file' && !/\.md$/i.test(t) ? '需指向库内 .md 文件' : null
}

/**
 * 设置（2026-12-10 Q4=A 曾为内容区全页覆盖层；2026-12-11 负责人反馈高分屏下行左右拉满太宽，改有界弹窗：max-w-5xl 居中 + bg-overlay 遮罩；Esc / 关闭钮返回原界面）。
 * 内部沿用设计波 2026-12-03 双栏（打磨五波 2026-12-04 重组）：左列分组目录（窄列、选中高亮）+ 右列内容滚动，类 VSCode。
 * 目录清单 = lib/settingsGroups（单测锁定完整性）；内容沿用 `settings/` 子组件：
 * 智能体 = AiSection（nova-pi 配置 → AgentsSection 小节 → 向量模型，T-129② 换序）+ McpSection + SkillsSection（顶栏四页签）、
 * 账号=AccountSection + CloudSyncSection（登录门在组内给引导）、插件=PluginSettings、
 * 编辑器=EditorSection、快捷键=ShortcutsSection、回收站=TrashSection（文件与链接内，网页展望一并在此）。
 */
export function SettingsDialog({ open, settings, onClose, onSave, initialGroup, initialAiTab, root }: Props) {
  const [group, setGroup] = useState<GroupKey>('appearance')
  const account = useStore().account // 云同步目录项按登录态给引导（登录态经 store 动作实时更新）
  const updateAuto = useStore().updateAuto // T-169 自动下载后台态（进度/就绪/失败行）
  const [draft, setDraft] = useState<Draft>(() => pick(settings))
  /** 连接与模型条目草稿（保存随 settings.ai_connections/ai_models 整对象落盘）；凭据/模型分离 T-109 */
  const [connections, setConnections] = useState<AiConnection[]>([])
  const [entries, setEntries] = useState<AiModelEntry[]>([])
  const [activeChatId, setActiveChatId] = useState('')
  const [activeEmbedId, setActiveEmbedId] = useState<string | null>(null)
  /** 各连接的 Key 草稿（id → 输入值；留空 = 保持钥匙串现值，永不进设置文件） */
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({})
  /** 展开的连接（模型条目清单）/ 正在编辑凭据的连接 / 正在行内编辑的条目；默认展开活跃连接 */
  const [openConn, setOpenConn] = useState<string | null>(null)
  const [credConn, setCredConn] = useState<string | null>(null)
  const [openModel, setOpenModel] = useState<string | null>(null)
  /** 处于「再点一次确认清除 Key」态的连接 */
  const [clearArm, setClearArm] = useState<string | null>(null)
  /** W1 研究搜索的草稿（Key 留空 = 保持钥匙串现值）；随 AI 状态一起读入 */
  const [research, setResearch] = useState<ResearchDraft>(RESEARCH_EMPTY)
  const [researchMsg, setResearchMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null)
  const [models, setModels] = useState<string[]>([])
  const [aiMsg, setAiMsg] = useState<{ ok: boolean; text: string } | null>(null)
  /** 内置向量模型（ADR-048）：就绪状态与下载进度。只在用户点按钮时下载，永不自动 */
  const [localModel, setLocalModel] = useState<{ downloaded: boolean; bytes: number } | null>(null)
  const [modelDl, setModelDl] = useState<ModelDl>({ phase: 'idle', received: 0, total: 0, message: null })
  const [wasOpen, setWasOpen] = useState(false)
  /** AI 组顶栏页签（六项打磨）：不持久化，每次打开默认第一签 */
  const [aiTab, setAiTab] = useState<AiTabKey>('models')
  const [saving, setSaving] = useState(false)
  /** 自动更新（条 18）：手动检查的状态机。检查失败（无发布产物 404 / 网络不通）按「已是最新」静默容错 */
  // 版本唯一事实源：运行中 exe 的版本（getAppVersion），不再读 app/package.json
  const [appVer, setAppVer] = useState('')
  useEffect(() => { void getAppVersion().then(setAppVer) }, [])
  const [update, setUpdate] = useState<{ phase: 'idle' | 'checking' | 'installing'; found: { rid: number; version: string } | null; note: string | null }>({
    phase: 'idle',
    found: null,
    note: null,
  })
  const openerRef = useRef<HTMLElement | null>(null)
  const base = useId()
  // 打开的那一刻用当前设置覆盖草稿（渲染期调整，避免多一次提交）
  if (open && !wasOpen) {
    setWasOpen(true)
    setDraft(pick(settings))
    setGroup(initialGroup ?? 'appearance')
    setAiTab(initialAiTab ?? 'models')
    setAiMsg(null)
    setModelDl({ phase: 'idle', received: 0, total: 0, message: null })
    // AI 草稿取当前设置（连接/条目/活跃条目）；默认展开活跃对话条目所在的连接
    setConnections(settings.ai_connections)
    setEntries(settings.ai_models)
    setActiveChatId(settings.active_chat_model_id)
    setActiveEmbedId(settings.active_embed_model_id)
    setOpenConn(settings.ai_models.find(m => m.id === settings.active_chat_model_id)?.connection_id ?? settings.ai_connections[0]?.id ?? null)
    setCredConn(null)
    setOpenModel(null)
    setClearArm(null)
  } else if (!open && wasOpen) {
    setWasOpen(false)
  }

  // 打开时读 AI 现状与内置向量模型状态；模型列表由「测试连接」刷新
  useEffect(() => {
    if (!open) return
    setAiMsg(null)
    void (async () => {
      const st = await backend.aiStatus().catch(() => null)
      if (!st) return
      setAiStatus(st)
      setResearch(d => ({
        ...d,
        engines: st.research.engines,
        searxng_url: st.research.searxng_url,
        max_sub_questions: st.research.max_sub_questions,
        max_sources: st.research.max_sources,
      }))
    })()
    void backend
      .aiLocalModelStatus()
      .then(s => setLocalModel({ downloaded: s.downloaded, bytes: s.total_bytes }))
      .catch(() => {})
    let unlisten: (() => void) | null = null
    let disposed = false
    void onAiModelEvent((p: AiModelEvent) => {
      if (p.state === 'downloading') setModelDl({ phase: 'downloading', received: p.received, total: p.total, message: null })
      else if (p.state === 'done') {
        setModelDl(d => ({ ...d, phase: 'idle', received: p.total, total: p.total }))
        setLocalModel({ downloaded: true, bytes: p.total })
      } else if (p.state === 'error') {
        setModelDl(d => ({ ...d, phase: 'error', message: p.message ?? '下载失败，可重试' }))
      }
    }).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [open])

  /** 一键下载内置向量模型；完成后自动开始语义索引 */
  const downloadLocalModel = async () => {
    if (!localModel) return
    setModelDl({ phase: 'downloading', received: 0, total: localModel.bytes, message: null })
    try {
      const s = await backend.aiLocalModelDownload()
      setLocalModel({ downloaded: s.downloaded, bytes: s.total_bytes })
      setModelDl({ phase: 'idle', received: s.total_bytes, total: s.total_bytes, message: null })
      aiConfigChanged()
      void reindexAi()
    } catch (e) {
      setModelDl(d => ({ ...d, phase: 'error', message: e instanceof Error ? e.message : String(e) }))
    }
  }

  /** T-129②：删除已下载的内置向量模型（⋯菜单两步确认后）：删两文件 + 状态复位（下载按钮恢复）；向量切片保留，缺模型时按既有引导重下 */
  const deleteLocalModel = async () => {
    try {
      const s = await backend.aiLocalModelDelete()
      setLocalModel({ downloaded: s.downloaded, bytes: s.total_bytes })
      setModelDl({ phase: 'idle', received: 0, total: 0, message: null })
      aiConfigChanged()
    } catch (e) {
      setModelDl({ phase: 'error', received: 0, total: 0, message: e instanceof Error ? e.message : String(e) })
    }
  }

  /** 设置「关于」的手动检查更新（条 18）：null/失败都归「已是最新」，不弹错 */
  const checkUpdateNow = async () => {
    setUpdate({ phase: 'checking', found: null, note: null })
    try {
      const u = await backend.checkUpdate()
      setUpdateReady(u)
      setUpdate(u ? { phase: 'idle', found: u, note: null } : { phase: 'idle', found: null, note: '已是最新' })
    } catch {
      setUpdateReady(null)
      setUpdate({ phase: 'idle', found: null, note: '已是最新' })
    }
  }
  /** 有新版：下载安装（与 chrome 下载钮共用 store 在途态）；Windows 静默安装完成后需重启生效 */
  const installUpdateNow = async () => {
    const found = update.found
    if (!found) return
    setUpdate(d => ({ ...d, phase: 'installing' }))
    setUpdateReady(found)
    const ok = await installReadyUpdate()
    setUpdate(ok ? { phase: 'idle', found: null, note: '安装完成，重启 Nova 后生效' } : { phase: 'idle', found: null, note: null })
  }

  // 关闭时把焦点还给触发设置的按钮
  useEffect(() => {
    if (!open) return
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => openerRef.current?.focus()
  }, [open])

  // V2 漏斗（03 §4）：进入 AI 对接分组记一次 ai_config_opened
  useEffect(() => {
    if (open && group === 'ai') telemetry.aiConfigOpened()
  }, [open, group])

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  /** 按连接直测（草稿端点/协议优先，模型 = 该连接首个 chat 条目的草稿；Key 只用于这一次请求，不落盘） */
  const testConnection = async (connectionId: string) => {
    if (!isTauri) {
      setAiMsg({ ok: false, text: 'AI 只在桌面版可用，浏览器预览连不到模型服务' })
      return
    }
    const conn = connections.find(c => c.id === connectionId)
    if (!conn) return
    setAiMsg({ ok: true, text: '测试中…' })
    try {
      const key = (keyDrafts[connectionId] ?? '').trim()
      const chat = entries.find(m => m.kind === 'chat' && m.connection_id === connectionId)
      const r = await aiListModelsCoded({
        connection_id: connectionId,
        base_url: conn.base_url.trim(),
        chat_model: chat?.model.trim() ?? '',
        api_protocol: conn.api_protocol,
        ...(key ? { api_key: key } : {}),
      })
      setModels(r.models)
      // V2 漏斗：测试结果按 err_code 枚举上报（不含 URL / Key / 错误原文）
      const result: AiTestResult = r.ok ? 'ok' : ((r.code as AiTestResult | null) ?? 'conn')
      telemetry.aiConfigTest(result)
      setAiMsg(r.ok ? { ok: true, text: `连接成功，服务上有 ${r.models.length} 个模型` } : { ok: false, text: r.error ?? '连接失败：检查地址与网络后重试' })
    } catch (e) {
      telemetry.aiConfigTest('conn')
      setAiMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    }
  }

  /** 清除已保存的 Key：点一下进入确认态，再点一次才真的清除 */
  const clearKey = async (connectionId: string) => {
    if (clearArm !== connectionId) {
      setClearArm(connectionId)
      return
    }
    setClearArm(null)
    try {
      const st = await backend.aiSetConfig({ connection_id: connectionId, clear_api_key: true })
      setAiStatus(st)
      setKeyDrafts(d => ({ ...d, [connectionId]: '' }))
      aiConfigChanged()
      window.dispatchEvent(new Event('nova:ai-config-changed'))
      setAiMsg({ ok: true, text: '已清除该连接保存的 API Key' })
    } catch (e) {
      setAiMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
    }
  }

  // ---------- 连接与模型条目的草稿操作（凭据/模型分离 T-109） ----------

  const patchConnection = (id: string, patch: Partial<AiConnection>) => setConnections(list => list.map(c => (c.id === id ? { ...c, ...patch } : c)))
  const patchEntry = (id: string, patch: Partial<AiModelEntry>) => setEntries(list => list.map(m => (m.id === id ? { ...m, ...patch } : m)))
  const addConnection = () => {
    const id = `c${Date.now().toString(36)}`
    setConnections(list => [...list, { id, name: `连接 ${list.length + 1}`, base_url: '', api_protocol: 'openai' }])
    setOpenConn(id)
    setCredConn(id) // 新连接直接展开凭据编辑（端点/Key 是第一步）
  }
  const addModel = (connectionId: string) => {
    const id = `m${Date.now().toString(36)}`
    setEntries(list => [...list, { id, connection_id: connectionId, kind: 'chat', model: '', thinking: 'off', ctx_limit: 0 }])
    setOpenModel(id)
    if (!activeChatId) setActiveChatId(id) // 首个对话条目自动成为默认（上手零额外步骤）
  }
  const addEmbed = () => {
    const id = `e${Date.now().toString(36)}`
    setEntries(list => [...list, { id, connection_id: connections[0]?.id ?? '', kind: 'embed', model: '', thinking: 'off', ctx_limit: 0 }])
    setOpenModel(id)
  }
  const deleteConnection = (id: string) => {
    setConnections(list => list.filter(c => c.id !== id))
    setEntries(list => list.filter(m => m.connection_id !== id))
    if (entries.find(m => m.id === activeChatId)?.connection_id === id) {
      setActiveChatId(entries.find(m => m.kind === 'chat' && m.connection_id !== id)?.id ?? '')
    }
    if (entries.find(m => m.id === activeEmbedId)?.connection_id === id) setActiveEmbedId(null)
    if (openConn === id) setOpenConn(null)
    if (credConn === id) setCredConn(null)
    if (clearArm === id) setClearArm(null)
  }
  const deleteEntry = (id: string) => {
    setEntries(list => list.filter(m => m.id !== id))
    if (activeChatId === id) setActiveChatId(entries.find(m => m.kind === 'chat' && m.id !== id)?.id ?? '')
    if (activeEmbedId === id) setActiveEmbedId(null)
    if (openModel === id) setOpenModel(null)
  }

  /** T-118⑤ 一键导入检测到的本机模型服务：建连接（loopback 免 Key）+ 每个模型一条对话条目，随「保存」落盘 */
  const importDetected = (d: DetectedLocal) => {
    const cid = `c${Date.now().toString(36)}`
    const stamp = Date.now().toString(36)
    setConnections(list => [...list, { id: cid, name: `本机 ${DETECTED_APP_LABELS[d.app] ?? d.app}`, base_url: d.base_url, api_protocol: 'openai' }])
    const added = d.models.map((m, i) => ({ id: `m${stamp}${i}`, connection_id: cid, kind: 'chat' as const, model: m, thinking: 'off' as const, ctx_limit: 0 }))
    setEntries(list => [...list, ...added])
    if (added.length > 0 && !activeChatId) setActiveChatId(added[0].id) // 首个导入条目自动成为默认（与手动加模型同口径）
    setOpenConn(cid)
    setAiMsg({ ok: true, text: '已导入本机服务：点「保存」后生效' })
  }

  const save = async () => {
    setSaving(true)
    try {
      await onSave({
        journal_folder: draft.journal_folder.trim().replace(/^\/+|\/+$/g, ''),
        pages_folder: draft.pages_folder.trim().replace(/^\/+|\/+$/g, ''),
        projects_folder: (draft.projects_folder ?? '').trim().replace(/^\/+|\/+$/g, ''),
        journal_template: (draft.journal_template ?? '').trim().replace(/^\/+|\/+$/g, '') || null,
        templates_folder: (draft.templates_folder ?? '').trim().replace(/^\/+|\/+$/g, ''),
        image_dir: draft.image_dir.trim().replace(/^\/+|\/+$/g, ''),
        theme: draft.theme,
        // 连接与条目随整对象落盘；Key 不在其中（见下，钥匙串按连接 alias 分存）
        ai_connections: connections,
        ai_models: entries,
        active_chat_model_id: activeChatId,
        active_embed_model_id: activeEmbedId,
      })
      try {
        // 非空的 Key 草稿按连接写钥匙串（留空 = 保持现值）；读回最新状态喂给各子区
        for (const [id, key] of Object.entries(keyDrafts)) {
          const k = key.trim()
          if (k) await backend.aiSetConfig({ connection_id: id, api_key: k })
        }
        const st = await backend.aiStatus()
        setAiStatus(st)
        setKeyDrafts({})
        aiConfigChanged()
        telemetry.aiConfigSaved(st.base_url) // V2 漏斗：保存成功（provider 按保存后的地址归出）
        window.dispatchEvent(new Event('nova:ai-config-changed')) // AIPanel 即时刷新连接态（引导条/发送门）
      } catch (e) {
        setAiMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
        return // AI 配置没保存成功，别关窗，让人看见错误
      }
      // W1 研究搜索段随「保存」一起落盘；Key 三态（留空 = 保持现值）
      try {
        const st = await backend.researchSetConfig(toPatch(research))
        setAiStatus(s => (s ? { ...s, research: st } : s))
        setResearch(d => ({ ...d, tavily_key: '', brave_key: '' }))
        setResearchMsg(null)
        window.dispatchEvent(new Event('nova:ai-config-changed'))
      } catch (e) {
        setResearchMsg({ ok: false, text: e instanceof Error ? e.message : String(e) })
        return // 研究配置没保存成功，别关窗
      }
      onClose()
    } finally {
      setSaving(false)
    }
  }

  if (!open) return null

  const journalError = folderError(draft.journal_folder)
  const pagesError = folderError(draft.pages_folder)
  // 项目文件夹（T-162）：留空 = 回默认 projects（Rust sanitize_projects_folder 同口径），非空走同款形状校验
  const projectsError = (draft.projects_folder ?? '').trim() === '' ? null : folderError(draft.projects_folder ?? '')
  const imgDirError = folderError(draft.image_dir)
  const journalTplError = templateError(draft.journal_template ?? '', 'file')
  const tplDirError = templateError(draft.templates_folder ?? '', 'dir')

  return (
    <>
    {/* 有界弹窗：inset-0 + margin:auto + 定宽定高 = 两轴居中；前置兄弟层即遮罩 */}
    <div aria-hidden="true" className="fixed inset-0 z-(--nova-z-modal) bg-overlay" />
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${base}-title`}
      onKeyDown={onKey}
      className="nova-fade-in fixed inset-0 z-(--nova-z-modal) m-auto flex h-[min(88vh,760px)] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-line bg-paper shadow-overlay"
    >
      <div className="flex flex-none items-center justify-between border-b border-line-soft px-5 py-3">
        <h2 id={`${base}-title`} className="text-title font-semibold text-ink">
          设置
        </h2>
        <button
          type="button"
          aria-label="关闭"
          title="关闭"
          onClick={onClose}
          className="flex h-6 w-6 items-center justify-center rounded-xs text-muted hover:bg-line-soft hover:text-ink"
        >
          <svg className="nova-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="设置分组" className="w-33 flex-none overflow-y-auto border-r border-line-soft bg-paper-deep p-1.5">
          {SETTINGS_GROUPS.map(g => (
            <button
              key={g.key}
              type="button"
              aria-current={group === g.key ? 'true' : undefined}
              onClick={() => setGroup(g.key)}
              className={cls(
                'flex h-8 w-full items-center rounded-md px-2.5 text-left text-body transition-colors duration-(--nova-duration-fast) ease-standard',
                group === g.key ? 'bg-accent-soft font-medium text-accent-ink' : 'text-muted hover:bg-line-soft hover:text-ink',
              )}
            >
              {g.label}
            </button>
          ))}
        </nav>

        <div className="mx-auto w-full max-w-3xl overflow-y-auto px-5 pb-4">
          {group === 'appearance' && (
            <>
              <GroupTitle>外观</GroupTitle>
              <Row label="主题" labelledBy={`${base}-theme`} hint="深色不是反色：画布近黑偏冷灰，文字偏暖灰">
                <Segmented
                  labelledBy={`${base}-theme`}
                  options={THEMES}
                  value={draft.theme}
                  onChange={theme => setDraft(d => ({ ...d, theme: theme as AppSettings['theme'] }))}
                />
              </Row>
            </>
          )}


          {group === 'editor' && (
            <>
              <GroupTitle>编辑器</GroupTitle>
              <EditorSection
                base={base}
                showPropsTop={settings.show_props_top}
                onShowPropsTop={checked => void onSave({ show_props_top: checked })}
                dialogPreview={settings.editor_dialog_preview}
                onDialogPreview={checked => void onSave({ editor_dialog_preview: checked })}
                fontSize={settings.editor_font_size}
                onFontSize={px => void onSave({ editor_font_size: px })}
                lineHeight={settings.editor_line_height}
                onLineHeight={x => void onSave({ editor_line_height: x })}
                fontFamily={settings.editor_font_family}
                onFontFamily={v => void onSave({ editor_font_family: v })}
              />
            </>
          )}

          {group === 'ai' && (
            <>
              {/* 六项打磨 2026-12-06：四子节改顶栏页签（内容组件原样挂载，零重写）；页签态不持久化 */}
              <div role="tablist" aria-label="智能体设置页签" className="mb-3 flex gap-1 border-b border-line-soft">
                {AI_TABS.map(t => (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={aiTab === t.key}
                    onClick={() => setAiTab(t.key)}
                    className={cls(
                      '-mb-px rounded-t-md border-b-2 px-3 py-1.5 text-small transition-colors duration-(--nova-duration-fast) ease-standard',
                      aiTab === t.key ? 'border-accent font-medium text-accent-ink' : 'border-transparent text-muted hover:text-ink',
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              {aiTab === 'models' && (
                <>
                <AiSection
                  base={base}
                  connections={connections}
                  entries={entries}
                  activeChatId={activeChatId}
                  activeEmbedId={activeEmbedId}
                  hasKey={Object.fromEntries((aiStatus?.connections ?? []).map(c => [c.id, c.has_key]))}
                  keyDrafts={keyDrafts}
                  setKeyDraft={(id, v) => setKeyDrafts(d => ({ ...d, [id]: v }))}
                  openConn={openConn}
                  setOpenConn={setOpenConn}
                  credConn={credConn}
                  setCredConn={setCredConn}
                  openModel={openModel}
                  setOpenModel={setOpenModel}
                  clearArm={clearArm}
                  onPatchConnection={patchConnection}
                  onPatchEntry={patchEntry}
                  onAddConnection={() => addConnection()}
                  onAddModel={addModel}
                  onAddEmbed={() => addEmbed()}
                  onDeleteConnection={id => void deleteConnection(id)}
                  onDeleteEntry={id => void deleteEntry(id)}
                  onSetActiveChat={setActiveChatId}
                  onSetActiveEmbed={setActiveEmbedId}
                  onClearKey={id => void clearKey(id)}
                  detectedLocal={aiStatus?.detected_local ?? null}
                  onImportDetected={importDetected}
                  suggestions={models}
                  aiMsg={aiMsg}
                  modelDl={modelDl}
                  localModel={localModel}
                  onTest={id => void testConnection(id)}
                  onDownloadLocalModel={() => void downloadLocalModel()}
                  onDeleteLocalModel={() => void deleteLocalModel()}
                  /* T-129②：智能体小节（扫描/重扫/启停/默认运行时/pi-sdk 回落说明）——nova-pi 配置之后、向量模型之前 */
                  between={<AgentsSection base={base} settings={settings} onSave={onSave} />}
                />
                </>
              )}
              {aiTab === 'research' && (
                <ResearchSearchSection
                  base={base}
                  draft={research}
                  setDraft={setResearch}
                  status={aiStatus?.research ?? null}
                  msg={researchMsg}
                  setMsg={setResearchMsg}
                />
              )}
              {aiTab === 'mcp' && <McpSection />}
              {aiTab === 'skills' && <SkillsSection root={root} />}
            </>
          )}

          {group === 'account' && (
            <>
              <GroupTitle>账号</GroupTitle>
              <AccountSection base={base} />
              {/* 云同步并入账号组（打磨五波 2026-12-04）：入口、开关与冲突处理都在这一组 */}
              <div className="mt-2 border-t border-line-soft pt-2">
                <GroupTitle>云同步</GroupTitle>
                {account.state === 'logged_in' ? (
                  <CloudSyncSection base={base} />
                ) : (
                  <Later>
                    云同步需先登录：在上方注册或登录后即可开启。登录只解锁云服务（同步与分享），
                    编辑、搜索、图谱与自带 Key 的 AI 永远无需登录。
                  </Later>
                )}
              </div>
            </>
          )}

          {group === 'plugins' && (
            <>
              <PluginSettings />
            </>
          )}

          {group === 'files' && (
            <>
              <GroupTitle>文件与链接</GroupTitle>
              <Row label="日志文件夹" labelledBy={`${base}-journal`} hint="日志（YYYY-MM-DD.md）存放的文件夹">
                <input
                  id={`${base}-journal`}
                  aria-invalid={!!journalError}
                  aria-describedby={journalError ? `${base}-journal-error` : undefined}
                  spellCheck={false}
                  value={draft.journal_folder}
                  onChange={e => setDraft(d => ({ ...d, journal_folder: e.target.value }))}
                  className={cls(inputClass, journalError && 'border-danger')}
                />
                {journalError && (
                  <p id={`${base}-journal-error`} role="alert" className="mt-1 text-caption text-danger">
                    {journalError}
                  </p>
                )}
              </Row>
              <Row label="笔记文件夹" labelledBy={`${base}-pages`} hint="新建笔记默认存放的文件夹">
                <input
                  id={`${base}-pages`}
                  aria-invalid={!!pagesError}
                  aria-describedby={pagesError ? `${base}-pages-error` : undefined}
                  spellCheck={false}
                  value={draft.pages_folder}
                  onChange={e => setDraft(d => ({ ...d, pages_folder: e.target.value }))}
                  className={cls(inputClass, pagesError && 'border-danger')}
                />
                {pagesError && (
                  <p id={`${base}-pages-error`} role="alert" className="mt-1 text-caption text-danger">
                    {pagesError}
                  </p>
                )}
              </Row>
              {/* T-118⑥：模板两行（T-120 消费 journal_template/templates_folder 落日志创建与模板插入） */}
              <Row label="日志模板" labelledBy={`${base}-journaltpl`} hint="日志（YYYY-MM-DD.md）创建时套用的库内 Markdown 模板（相对路径，如 templates/daily.md）；留空 = 未配置">
                <input
                  id={`${base}-journaltpl`}
                  aria-invalid={!!journalTplError}
                  aria-describedby={journalTplError ? `${base}-journaltpl-error` : undefined}
                  spellCheck={false}
                  value={draft.journal_template ?? ''}
                  onChange={e => setDraft(d => ({ ...d, journal_template: e.target.value }))}
                  placeholder="templates/daily.md"
                  className={cls(inputClass, journalTplError && 'border-danger')}
                />
                {journalTplError && (
                  <p id={`${base}-journaltpl-error`} role="alert" className="mt-1 text-caption text-danger">
                    {journalTplError}
                  </p>
                )}
              </Row>
              <Row label="模板文件夹" labelledBy={`${base}-tpldir`} hint="插入模板 / 新建笔记选模板读取的库内文件夹（相对路径）；清空保存 = 回到默认 templates">
                <input
                  id={`${base}-tpldir`}
                  aria-invalid={!!tplDirError}
                  aria-describedby={tplDirError ? `${base}-tpldir-error` : undefined}
                  spellCheck={false}
                  value={draft.templates_folder}
                  onChange={e => setDraft(d => ({ ...d, templates_folder: e.target.value }))}
                  placeholder="templates"
                  className={cls(inputClass, tplDirError && 'border-danger')}
                />
                {tplDirError && (
                  <p id={`${base}-tpldir-error`} role="alert" className="mt-1 text-caption text-danger">
                    {tplDirError}
                  </p>
                )}
              </Row>
              <Row label="项目文件夹" labelledBy={`${base}-projects`} hint="项目卡（<名称>.md）存放的库内文件夹（相对路径）；留空保存 = 回到默认 projects">
                <input
                  id={`${base}-projects`}
                  aria-invalid={!!projectsError}
                  aria-describedby={projectsError ? `${base}-projects-error` : undefined}
                  spellCheck={false}
                  value={draft.projects_folder}
                  onChange={e => setDraft(d => ({ ...d, projects_folder: e.target.value }))}
                  placeholder="projects"
                  className={cls(inputClass, projectsError && 'border-danger')}
                />
                {projectsError && (
                  <p id={`${base}-projects-error`} role="alert" className="mt-1 text-caption text-danger">
                    {projectsError}
                  </p>
                )}
              </Row>
              <Row label="双链解析" labelledBy={`${base}-wikilink`} hint="[[目标]] 按文件名解析，正文 H1 也可作为目标；别名只影响展示">
                <span className="text-caption text-faint">按设计固定</span>
              </Row>
              {/* ADR-058：双链书写格式——只影响补全/内链插入产出，解析永远双格式兼容 */}
              <Row label="双链书写格式" labelledBy={`${base}-linkfmt`} hint="新建链接（[[ 补全与插入）的产出格式；两种写法任何时候都能解析与跳转，改名重写各自保持原语法">
                <Segmented
                  labelledBy={`${base}-linkfmt`}
                  options={[
                    { key: 'wiki', text: '[[Wiki]]' },
                    { key: 'md', text: '[MD 链接]' },
                  ]}
                  value={settings.link_format ?? 'wiki'}
                  onChange={key => void onSave({ link_format: key as 'wiki' | 'md' })}
                />
              </Row>
              {/* 链接路由（工作模式重构 PRD §0.7 / REBUILD-PLAN v2 阶段 1；缺省应用内浏览器标签）：系统浏览器或应用内浏览器标签 */}
              <Row label="网页打开方式" labelledBy={`${base}-openlinks`} hint="新装缺省为应用内浏览器标签；库内引用永远在应用内打开。应用内浏览器标签 = 真 Chromium 视口（登录态/SPA/下载全可用），可一键「存入知识库」；Shift+点击临时反转两档">
                <Segmented
                  labelledBy={`${base}-openlinks`}
                  options={[
                    { key: 'browser', text: '应用内浏览器标签' },
                    { key: 'system', text: '系统浏览器' },
                  ]}
                  value={settings.open_links_in === 'system' ? 'system' : 'browser'}
                  onChange={key => void onSave({ open_links_in: key as 'system' | 'browser' })}
                />
              </Row>
              {/* ADR-058（2026-12-09 修订）+ T-48：内联档撤除；picgo 档经官方 PicGo 插件上传图床并回链（插件停用时粘贴给出启用指引） */}
              <Row label="粘贴图片策略" labelledBy={`${base}-paste`} hint="粘贴/拖入图片写入下方图片存储目录（按内容哈希命名去重），正文只保存引用路径；选 PicGo 图床则经官方插件上传到你配置的床并回链（需在 设置 → 插件 启用 PicGo，本机 PicGo 服务运行中）">
                <Segmented
                  labelledBy={`${base}-paste`}
                  options={[
                    { key: 'local', text: '本地目录' },
                    { key: 'picgo', text: 'PicGo 图床', title: '需在 设置 → 插件 启用 PicGo，并保持本机 PicGo 服务运行' },
                  ]}
                  value={settings.paste_image_policy ?? 'local'}
                  onChange={key => void onSave({ paste_image_policy: key as 'local' | 'picgo' })}
                />
              </Row>
              {/* 波 C：图片存储目录——粘贴/替换落盘的库内相对目录，缺省 attachments（存量引用零迁移） */}
              <Row label="图片存储目录" labelledBy={`${base}-imgdir`} hint="粘贴/拖入/替换图片落盘的库内文件夹；改成 images 等自建目录后，新图片写新目录，已有引用不受影响">
                <input
                  id={`${base}-imgdir`}
                  aria-invalid={!!imgDirError}
                  aria-describedby={imgDirError ? `${base}-imgdir-error` : undefined}
                  spellCheck={false}
                  value={draft.image_dir}
                  onChange={e => setDraft(d => ({ ...d, image_dir: e.target.value }))}
                  className={cls(inputClass, imgDirError && 'border-danger')}
                />
                {imgDirError && (
                  <p id={`${base}-imgdir-error`} role="alert" className="mt-1 text-caption text-danger">
                    {imgDirError}
                  </p>
                )}
              </Row>
              {/* 六项打磨 2026-12-06：文件树可见类型 + 删除方式 / 二次确认（回收站邻位） */}
              <Row label="文件树显示的文件类型" labelledBy={`${base}-visible`} hint="勾选后文件树展示并可点击预览（图片/PDF/TXT/Word/表格）；索引、搜索、图谱与双链仍只收 Markdown">
                <div aria-labelledby={`${base}-visible`} className="flex flex-wrap gap-x-4 gap-y-1">
                  {VISIBLE_TYPE_LABELS.map(o => (
                    <label key={o.key} className="flex items-center gap-1.5 text-caption text-ink">
                      <input
                        type="checkbox"
                        checked={(settings.visible_types ?? []).includes(o.key)}
                        onChange={e => {
                          const cur = settings.visible_types ?? []
                          void onSave({ visible_types: e.target.checked ? [...cur, o.key] : cur.filter(t => t !== o.key) })
                        }}
                        className="accent-(--nova-color-accent-default)"
                      />
                      {o.label}
                    </label>
                  ))}
                </div>
              </Row>
              <Row label="删除方式" labelledBy={`${base}-delmode`} hint="进回收站 = 移入库内 .trash 可在应用内还原；永久删除 = 移入系统回收站（Windows，可系统还原），不进应用回收站">
                <Segmented
                  labelledBy={`${base}-delmode`}
                  options={[
                    { key: 'trash', text: '进回收站' },
                    { key: 'permanent', text: '永久删除' },
                  ]}
                  value={settings.delete_mode ?? 'trash'}
                  onChange={key => void onSave({ delete_mode: key as 'trash' | 'permanent' })}
                />
              </Row>
              <Row label="删除二次确认" labelledBy={`${base}-delconfirm`} hint="开启 = 删除前弹确认卡；关闭 = 单击删除立即生效（文件树内 Del=按删除方式，Shift+Del=永久删除）">
                <Segmented
                  labelledBy={`${base}-delconfirm`}
                  options={[
                    { key: 'on', text: '开启' },
                    { key: 'off', text: '关闭' },
                  ]}
                  value={(settings.delete_confirm ?? true) ? 'on' : 'off'}
                  onChange={key => void onSave({ delete_confirm: key === 'on' })}
                />
              </Row>
              <TrashSection />
            </>
          )}

          {group === 'shortcuts' && (
            <>
              <GroupTitle>快捷键</GroupTitle>
              <ShortcutsSection overrides={settings.shortcuts} onSave={onSave} />
            </>
          )}

          {group === 'about' && (
            <>
              <GroupTitle>关于</GroupTitle>
              {/* 条 18 关于瘦身：数据说明段删去，只留一句应用说明 */}
              <div className="py-3 text-small leading-relaxed text-muted">
                Nova 是本地优先的双链 AI 知识库：笔记就是纯 Markdown 文件夹，数据永远在你自己的库里。
              </div>
              <Row label="版本" labelledBy={`${base}-ver`} hint="Nova · 本地优先的双链 AI 知识库">
                <span className="text-body text-ink tabular-nums">{appVer ? `v${appVer}` : '…'}</span>
              </Row>
              <Row label="自动更新" labelledBy={`${base}-update`} hint="开启后应用常驻期间每天 08:00 自动检查新版本（开机错过该时刻则启动时补查一次；端点 = GitHub Releases / Gitee 镜像，latest.yml）；检查不到发布或网络不通时按「已是最新」处理，零打扰。手动检查立即生效">
                <div className="flex items-center gap-2">
                  <Segmented
                    labelledBy={`${base}-update`}
                    options={[
                      { key: 'off', text: '关闭' },
                      { key: 'on', text: '开启' },
                    ]}
                    value={(settings.auto_update ?? true) ? 'on' : 'off'}
                    onChange={key => void onSave({ auto_update: key === 'on' })}
                  />
                  <button
                    type="button"
                    onClick={() => void checkUpdateNow()}
                    disabled={update.phase !== 'idle'}
                    aria-busy={update.phase !== 'idle'}
                    className="rounded-sm border border-line bg-panel px-2.5 py-1 text-caption text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink disabled:opacity-45"
                  >
                    {update.phase === 'checking' ? '检查中…' : update.phase === 'installing' ? '下载安装中…' : '检查更新'}
                  </button>
                </div>
              </Row>
              <Row label="自动安装" labelledBy={`${base}-updinst`} hint="开启后发现的更新自动后台下载，下载完成后退出 Nova 时静默安装并自动拉起新版本（不中断当前会话）；关闭则仅提示新版本，下载安装改走手动流程。下载失败会在下次检查时自动重试">
                {/* UiuxW8 P3：与「自动更新」行同宽（w-28），不再被 Row 控件区拉满 */}
                <div className="w-28">
                <Segmented
                  labelledBy={`${base}-updinst`}
                  options={[
                    { key: 'off', text: '关闭' },
                    { key: 'on', text: '开启' },
                  ]}
                  value={(settings.auto_update_install ?? true) ? 'on' : 'off'}
                  onChange={key => void onSave({ auto_update_install: key === 'on' })}
                />
                </div>
              </Row>
              <Row label="更新源" labelledBy={`${base}-updsrc`} hint="更新检查与安装包下载源：GitHub Releases（默认官方源）/ 国内镜像 Gitee（与官方源同版本号同步发布），网络不畅时选它">
                <Segmented
                  labelledBy={`${base}-updsrc`}
                  options={[
                    { key: 'github', text: 'GitHub' },
                    { key: 'gitee', text: '国内镜像' },
                  ]}
                  value={settings.update_source ?? 'github'}
                  onChange={key => void onSave({ update_source: key as 'github' | 'gitee' })}
                />
              </Row>
              {update.found && (
                <div className="flex items-center gap-3 py-1.5 text-small text-ink">
                  <span>
                    发现新版本 <span className="font-medium">v{update.found.version}</span>{appVer ? `（当前 v${appVer}）` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => void installUpdateNow()}
                    className="rounded-sm bg-accent-solid px-2.5 py-1 text-caption font-medium text-inverse hover:bg-accent-hover"
                  >
                    下载并安装
                  </button>
                </div>
              )}
              {/* T-169 自动下载后台态（main 每日检查/下载广播的投影） */}
              {updateAuto.phase === 'downloading' && (
                <div className="py-1 text-small text-muted">新版本 v{updateAuto.version} 后台下载中 {updateAuto.percent}%</div>
              )}
              {updateAuto.phase === 'downloaded' && (
                <div className="py-1 text-small text-muted">新版本 v{updateAuto.version} 已下载完成，退出 Nova 时自动安装</div>
              )}
              {updateAuto.phase === 'failed' && <div className="py-1 text-small text-muted">自动下载失败，将在下次检查时自动重试</div>}
              {update.note && <div className="py-1 text-small text-muted">{update.note}</div>}
            </>
          )}
        </div>
      </div>

      <div className="flex flex-none justify-end gap-2 border-t border-line-soft px-5 py-3">
        <button
          type="button"
          onClick={onClose}
          className="rounded-sm border border-line bg-panel px-3.5 py-1.5 text-body font-medium text-ink transition-colors duration-(--nova-duration-fast) ease-standard hover:border-accent hover:text-accent-ink"
        >
          取消
        </button>
        <button
          type="button"
          disabled={!!journalError || !!pagesError || !!journalTplError || !!tplDirError || !!imgDirError || saving}
          aria-busy={saving}
          onClick={() => void save()}
          className="rounded-sm bg-accent-solid px-3.5 py-1.5 text-body font-medium text-inverse transition-colors duration-(--nova-duration-fast) ease-standard hover:bg-accent-hover disabled:opacity-45"
        >
          保存
        </button>
      </div>
    </div>
    </>
  )
}
