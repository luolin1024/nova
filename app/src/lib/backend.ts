import { Channel, invoke, listen, type UnlistenFn } from './ipc'
import type { MsgCredDraft } from './msgChannels'
import { demo } from './demo'
import type { Entitlements } from './account'
import { computeInfo, parseDemo } from './links'
import { revealTarget } from './reveal'
import type { McpConfirmEvent, McpServerConfig, McpServerView } from './mcp'
import type { McpScan } from './generated/McpScan'
import type { PluginInfo, PluginManifest } from './plugins/manifest'
import type { SkillsList } from './skills'
import type { SkillsImported } from './generated/SkillsImported'
import type { SkillsScan } from './generated/SkillsScan'
import type { CloudPullResponse, CloudPushResponse, CloudPushRevision, CloudStateResponse } from './sync/cloud'
import type { ShareStatusResp } from './share'
import type { WebAnnoList, WebTabState } from './web'

/** 桌面壳运行时为 true（preload 暴露 window.nova）；浏览器预览时所有命令回退到内存演示库 */
export const isDesktop = 'nova' in window

/** 运行中 exe 的版本（desktop/package.json，app.getVersion()；浏览器预览无运行时，返回空串 → UI 显省略号）。
 * 版本唯一事实源：UI 一律显示这个，不 import 各自 package.json（装 0.1.4 显示 v0.1.0 的教训） */
export const getAppVersion = (): Promise<string> => (isDesktop ? invoke<string>('app_version') : Promise.resolve(''))



// ---------- 类型（与 sidecar 的 serde 结构一一对应，字段 snake_case） ----------

/** 清单项（与 index.rs 的 NoteMeta 对应；ts-rs 生成，勿手改） */
import type { NoteMeta } from './generated/NoteMeta'
export type { NoteMeta }

/** AI 推荐存放位置（W4Rec）：dir = '' 表库根；reasons 恰好两条可读理由 */
export interface LocationSuggest {
  dir: string
  reasons: string[]
}

/** 库内不足此数不出 AI 位置建议（入口隐藏）：与 Rust recommend::MIN_LIBRARY_NOTES 同口径 */
export const MIN_LIBRARY_NOTES = 10

export interface NoteRef {
  path: string
  title: string
  /** true = 悬空链接：目标不存在（已删除或尚未创建）；`path` 是链接目标文本，点击应重建 */
  dangling?: boolean
}

export interface NoteInfo {
  backlinks: NoteRef[]
  forward: NoteRef[]
  tags: string[]
  /** frontmatter 键值属性（ADR-047 属性面板数据源）；非标准 YAML 降级为一条 `frontmatter` 纯文本属性 */
  props: [string, string][]
}

export interface TagCount {
  tag: string
  count: number
}

export interface TagNotes {
  tag: string
  notes: NoteRef[]
}

export interface SearchHit {
  path: string
  title: string
  snippet: string
  score: number
  /** 命中词在正文里的首处字符偏移（SRCH-FULL-02 定位用；正文没命中 = 0） */
  offset: number
  /** 首处命中的查询词原样（没有正文命中 = 空串，只跳笔记不定位） */
  term: string
}

export interface GraphNode {
  id: number
  path: string
  title: string
  group: string
  /** true = 悬空链接的假节点：目标不存在，`id` 为负数，`path` 是目标文本，点击应重建 */
  dangling?: boolean
  /** 文件 mtime（毫秒）；悬空假节点为 0（T-63 时间轴生长） */
  mtime: number
  /** 库内标签；悬空假节点为空（T-63 标签筛选） */
  tags: string[]
}

export interface GraphEdge {
  src: number
  dst: number
}

export interface GraphData {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/** 局部图谱（get_local_graph）：以某篇笔记为中心的子图，omitted = 因超出上限没画出来的邻居数 */
export interface LocalGraphData {
  nodes: GraphNode[]
  edges: GraphEdge[]
  omitted: number
}

export interface VersionInfo {
  id: number
  kind: string
  created_at: number
  chars: number
}

export interface TreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  children?: TreeNode[]
}

export interface OpenResult {
  /** 库内笔记数（容量门：清单不随 open 回传，走 list_notes 分页 + get_tree 游标按需拉取） */
  notes: number
  /** 交给后台索引的文件数；进度见 `vault-index-progress` 事件 */
  indexing: number
  /** 磁盘清单的最新一篇（首次索引未完时库里还没有行，开库兜底标签靠它）；扫描在途时为 null */
  latest: NoteMeta | null
  /** 容量门④：增量/全量扫描转后台单飞在途；完成发 `vault-scan-done` 真值摘要，索引照发进度事件 */
  scan_in_progress?: boolean
  /** 旧五表 → 项目卡迁移失败原因（PRD §8：数据保留，重启自动重试）；空 = 无迁移或成功 */
  migration_error?: string

}

export interface SyncResult {
  /** 清单增量：新增 / 变化 / touch 的清单项（后台索引未完时标题=文件名） */
  upserted: NoteMeta[]
  /** 已消失的路径（外部删除） */
  removed: string[]
}

export interface ReadResult {
  content: string
  /** 读到时文件内容的 blake3；保存时原样传回做冲突检测 */
  hash: string
  /** 读到时的文件 mtime（毫秒）与字节数：同步扫描核对「清单→读取」间隙是否被改过（B2） */
  mtime: number
  size: number
}

export interface SaveResult {
  /** 保存后文件内容的 blake3 */
  hash: string
  /** true = 文件在读取之后被外部改过，本次未写盘，`current` 为磁盘现状 */
  conflict: boolean
  current: string | null
}

/** Bots 最小版（T-52）清单里的一条（Rust bots::BotInfo） */
export interface BotInfo {
  name: string
  active: boolean
  /** 唤醒频率登记（本版只登记不调度，manual = 只手动唤醒） */
  frequency: string
  /** 常驻会话 id（ai_conversations.id）；还没开过会话为 0 */
  conversation_id: number
}

export interface AppSettings {
  recent_vaults: string[]
  last_vault: string | null
  /** 文档组织模式：日志流 / 知识库 */
  mode: 'journal' | 'vault'
  /** 主题：浅色 / 深色 / 跟随系统 */
  theme: 'light' | 'dark' | 'system'
  journal_folder: string
  pages_folder: string
  /** 项目卡文件夹（T-162 PRD §3.1）：项目卡（<名>.md）存放的库内相对目录；留空/非法 = Rust 侧回落 projects */
  projects_folder?: string
  /** 日志模板（T-118⑥，T-120 消费）：日志创建时套用的库内 .md 模板相对路径；null = 未配置 */
  journal_template?: string | null
  /** 模板文件夹（T-118⑥，T-120 消费）：插入模板/新建选模板读取的库内相对目录；缺省 templates */
  templates_folder?: string
  /** 各知识库上次打开的文档：root → path */
  last_doc: Record<string, string>
  sidebar_width: number
  panel_width: number
  /** 在文档顶部显示属性（打磨轮 2 ②）：开启时 frontmatter chips 呈现在正文最上方，默认关 */
  show_props_top: boolean
  /** 快捷键自定义（C7）：命令 id → 键位串（'Ctrl+Shift+F' 形态）；缺失的 id 用默认键位 */
  shortcuts: Record<string, string>
  /** 重要版本标记（C8④）：`${root}|${path}` → 加星标的版本 id；版本被清理后残留 id 无害 */
  version_stars: Record<string, number[]>
  /** 收藏（打磨 4 A1）：库根 → 收藏的库内路径（.md 文件） */
  favorites: Record<string, string[]>
  /** 会话已读时间（T-171）：`${root}|${会话id}` → 最近一次打开的 epoch 秒；会话列表绿点（完成后未读）据此判定 */
  ai_read_at: Record<string, number>
  /** 账号域（W3a）：官方云 API 地址（配置常量，占位默认） */
  account: { api_base: string }
  /** AI 坞宽度（打磨六波）：280–600，右栏拖宽随设置落盘 */
  ai_width: number
  /** 删除方式（六项打磨）：trash = 进 .trash（默认）；permanent = 跳过回收站物理删除 */
  delete_mode: 'trash' | 'permanent'
  /** 删除二次确认（与删除方式正交；默认开） */
  delete_confirm: boolean
  /** 文件树可见类型（六项打磨）：{image,pdf,txt,docx,xlsx} 子集，默认 image+pdf+txt；索引/搜索/图谱仍 md-only */
  visible_types: string[]
  /** 官方插件启停（ADR-056 / 33 规范 §4）：插件 id → false = 停用；缺省 = 启用（bundled 默认启用）。落盘只存停用项 */
  official_plugins?: Record<string, boolean>
  /** 双链书写格式（ADR-058）：wiki（默认）/ md。仅影响补全与内链插入产出；解析永远双格式兼容 */
  link_format: 'wiki' | 'md'
  /** 粘贴图片策略（ADR-058；2026-12-09 修订：内联档撤除）：local（默认）/ picgo（本波禁用置灰） */
  paste_image_policy: 'local' | 'picgo'
  /** 图片存储目录（波 C 裁定）：粘贴/拖入图片落盘的库内相对目录，缺省 attachments（存量引用零迁移） */
  image_dir: string
  /** 标签组布局持久化（工作模式重构 PRD §2：布局只含笔记标签）：库根 → 标签条布局。
   *  恢复遇已删笔记与遗留 convid 键静默摘除（store.restoreLayout）。缺省 = 旧设置文件（回退 last_doc 行为） */
  tab_layout?: Record<string, TabLayout>
  /** 知识库列1 面板（PRD §1）：files/log/star（组织轴两端 + 星标）；搜索改全局弹窗后不再是列1 面板，
   *  旧落盘 search 值由后端 sanitize 回落 files。files 态才显示文件树五小图标工具条 */
  left_pane: 'files' | 'log' | 'star'
  /** 网页打开方式（链接路由 PRD §0.7 / REBUILD-PLAN v2 阶段 1）：system（系统浏览器）/ browser（应用内浏览器标签，默认）；openLink 消费 */
  open_links_in: 'system' | 'browser'
  /** 崩溃报告上传（MemCrashDiag 上报缺口）：opt-in 默认关；出网还需遥测同意门放行（Rust 双门 fail-closed）。
   *  本地 crash 日志不受此开关影响。缺省 = 旧设置文件（回 false） */
  /** AI 连接（凭据/模型分离 T-109）：端点凭据层，一条连接挂 N 模型条目；Key 按连接 id 在钥匙串 */
  ai_connections: AiConnection[]
  /** 模型条目：chat（对话）/ embed（向量），各挂一条连接 */
  ai_models: AiModelEntry[]
  /** 活跃对话模型条目 id（后端 sanitize 保证有效；无 chat 条目 = 空） */
  active_chat_model_id: string
  /** 活跃向量模型条目 id；null = 用内置本地向量模型 */
  active_embed_model_id: string | null
  /** 编辑器偏好（条 12）：字号 px（12–28，默认 17）、行高倍数（1.2–3.0，默认 1.85）、字体族（空 = 内置栈） */
  editor_font_size: number
  editor_line_height: number
  editor_font_family: string
  /** 对话框内实时预览（T-42）：插入链接/图片对话框输入地址时下方实时渲染。默认关 */
  editor_dialog_preview: boolean
  /** 自动更新（条 18）：默认开；检查失败（404/网络）按「已是最新」静默 */
  auto_update: boolean
  /** 自动安装（T-169）：发现的更新自动后台下载，完成后退出时静默安装并拉起新版。默认开；缺省 = 旧设置文件（回 true） */
  auto_update_install?: boolean
  /** 更新源（2026-12-11）：github（默认）/ gitee 国内镜像；Electron 壳按它动态切更新 feed，缺省 = 旧设置文件（回 github） */
  update_source?: 'github' | 'gitee'
  /** 系统 agent 扫描结果（T-114）：agent_scan 写入；缺省 = 旧设置文件（视为未扫描） */
  agents_found?: AgentFound[]
  /** 启用的系统 agent id（后端 sanitize 保证 ⊆ agents_found）；空 = 全走内置 pi */
  agents_enabled?: string[]
  /** 默认运行时；null = 内置 pi-sdk */
  agent_default_runtime?: string | null
  /** 消息通道（T-107）：用户自配的 IM 机器人档案；凭据在钥匙串（msg-key:<id>），不进设置文件 */
  channels?: ChannelConfig[]
  /** 消息归档（T-163）：每轮渠道对话按 peer 转录进库根 消息/ 下的 md。默认关 */
  messaging_archive_enabled?: boolean
}

/** 一条消息通道档案（与 Rust ChannelConfig 一一对应） */
export interface ChannelConfig {
  id: string
  /** feishu / qq / wecom（T-163 收敛后三类；mp/wxpersonal 为遗留标注位） */
  kind: string
  name: string
  enabled: boolean
  created_at: number
  last_active_at: number | null
}

/** 通道视图行（msg_channels 投影；永不回显凭据明文） */
export interface MsgChannelView {
  id: string
  kind: string
  kind_label: string
  name: string
  enabled: boolean
  created_at: number
  last_active_at: number | null
  configured: boolean
  status: string
}

/** 入站会话列表行（msg_inbound_list；LEFT JOIN 会话标题） */
export interface MsgPeerView {
  channel_id: string
  peer: string
  sender: string
  last_at: number
  conversation_id: number
  title: string
  updated_at: number
}

/** 一个本机检测到的系统 agent（T-114 扫描结果行；与 Rust AgentFound 一一对应） */
export interface AgentFound {
  /** CLI 名（pi / codex / claude / omp / opencode） */
  id: string
  /** 展示名（Pi / Codex / Claude Code / omp / OpenCode） */
  name: string
  /** `--version` 短版本号（如 2.1.332） */
  version: string
  /** 可执行文件路径 */
  path: string
}
/** 一条对话模型条目的状态投影（会话切换器与 piRuntime 消费；端点/协议按条目所在连接） */
export interface AiProfile {
  id: string
  name: string
  /** 所在连接名（流协议层失败的归因模板「模型调用失败：<连接名>」用） */
  conn_name: string
  base_url: string
  chat_model: string
  api_protocol: ApiProtocol
  /** 思考深度：off / low / mid / high（对话请求按档透传 reasoning） */
  thinking: 'off' | 'low' | 'mid' | 'high'
  /** 会话历史窗口的字符上限（超限裁旧留新）；0 = 不裁剪 */
  ctx_limit: number
}

/** 一条模型连接（凭据/模型分离 T-109）：端点凭据层；Key 按连接 id 在系统钥匙串，不进配置文件 */
export interface AiConnection {
  id: string
  name: string
  base_url: string
  api_protocol: ApiProtocol
}

/** 一条模型条目（T-109）：挂在某条连接下的一个模型；凭据都在连接上 */
export interface AiModelEntry {
  id: string
  /** 所属连接 id */
  connection_id: string
  /** chat = 对话 / embed = 向量 */
  kind: 'chat' | 'embed'
  model: string
  /** 思考深度（chat 条目随对话请求透传 reasoning） */
  thinking: 'off' | 'low' | 'mid' | 'high'
  /** 会话历史窗口的字符上限（超限裁旧留新）；0 = 不裁剪 */
  ctx_limit: number
}

/** 一条连接的状态投影（设置页凭据层；Key 只给 has_key 布尔） */
export interface AiConnectionStatus {
  id: string
  name: string
  base_url: string
  api_protocol: ApiProtocol
  has_key: boolean
}

/** 本机 OpenAI 兼容端点探测结果（T-118⑤）：base_url 已含 /v1，可直接作连接地址 */
export interface DetectedLocal {
  base_url: string
  /** 端点表标注的应用名：ollama / lmstudio / openai-compatible */
  app: 'ollama' | 'lmstudio' | 'openai-compatible'
  models: string[]
}

/** 思考深度（档案字段与会话级覆盖共用；'default' = 跟随档案） */
export type ThinkingKey = 'default' | 'off' | 'low' | 'mid' | 'high'

/** 一份标签条布局：主列键序 + 活动键 + 右列键序 + 右列活动键（与 store 的 tabs/splitPaths 同构，键见 tabLayout.ts） */
export interface TabLayout {
  tabs: string[]
  active: string | null
  split: string[]
  split_active: string | null
}

/** 模型服务的接口协议（ai.json api_protocol）：openai = OpenAI 兼容端点（默认），anthropic = Anthropic Messages（/v1/messages） */
export type ApiProtocol = 'openai' | 'anthropic'

export interface AiStatus {
  /** 填了对话模型，并且有 Key 或地址是本机（向量模型可选，PRD 字段表） */
  configured: boolean
  base_url: string
  chat_model: string
  embed_model: string
  /** 接口协议（设置页「接口协议」二选一；Pi Runtime 按它选 pi-ai 客户端）= 活跃档案的协议 */
  api_protocol: ApiProtocol
  key_set: boolean
  /** 检测到的本机模型服务（T-118⑤：端点表 11434=Ollama / 1234=LM Studio，GET /v1/models 探测，60s 缓存）；null = 没探测到 */
  detected_local: DetectedLocal | null
  /** 向量功能就绪：配置了远端向量模型，或内置本地模型已下载 */
  embed_ready: boolean
  /** 内置向量模型是否已下载 */
  local_model_downloaded: boolean
  /** 内置模型下载体量（字节），提示「约 24 MB」用 */
  local_model_bytes: number
  /** W1 Research：研究搜索子节的状态（两源 Key 全空 = 研究入口置灰） */
  research: ResearchStatus
  /** 对话模型条目投影（会话切换器与 piRuntime 消费）；顶层 base_url/chat_model/… = 活跃条目的投影 */
  profiles: (AiProfile & { has_key: boolean })[]
  /** 活跃对话条目 id（会话切换器的缺省值） */
  active_profile_id: string
  /** 连接投影（设置页凭据层） */
  connections: AiConnectionStatus[]
}

/** 研究搜索配置状态（设置 → 智能体 → 研究搜索；Key 只在系统钥匙串，这里只有 set 布尔） */
export interface ResearchStatus {
  /** 启用引擎链（顺序 = 优先级；六项打磨 2026-12-06） */
  engines: string[]
  /** SearXNG 实例地址（非机密；设置草稿回填用） */
  searxng_url: string
  tavily_key_set: boolean
  /** 已存 Tavily Key 的前 7 位（诊断用；未存为 null） */
  tavily_key_head: string | null
  brave_key_set: boolean
  /** 已存 Brave Key 的前 7 位（诊断用；未存为 null） */
  brave_key_head: string | null
  max_sub_questions: number
  max_sources: number
}

/** 一次搜索引擎链的返回（链的执行与降级在 Rust；notices = 沿途跳过 / 降级提示） */
export interface ChainSearchResult {
  hits: SourceHit[]
  notices: string[]
  /** 实际命中引擎；空 = 全链失败（error 带 PRD 文案） */
  engine: string
  error: string
}

/** 研究配置的保存补丁（Key 三态：缺省/空白 = 保持现值，显式 clear 才删除） */
export interface ResearchConfigPatch {
  engines?: string[]
  searxng_url?: string
  max_sub_questions?: number
  max_sources?: number
  tavily_key?: string
  brave_key?: string
  clear_tavily_key?: boolean
  clear_brave_key?: boolean
  tavily_base_url?: string
  brave_base_url?: string
}

// ---------- W1 AI Research（PRD docs/prd/2026-12-04-AI-Research-MVP-PRD.md） ----------

export type ResearchState = 'pending' | 'running' | 'waiting_confirmation' | 'completed' | 'failed' | 'cancelled'
export type ResearchStage = 'breakdown' | 'retrieval' | 'report'

export interface SubQuestion {
  text: string
  enabled: boolean
}

/** 来源卡（界面形态；抓取正文只在 Rust 与报告提示词之间往返，不回传） */
export interface SourceCard {
  url: string
  domain: string
  title: string
  snippet: string
  fetched: boolean
  corroborated: boolean
}

export interface ResearchTask {
  id: string
  question: string
  state: ResearchState
  stage: ResearchStage
  provider: string
  sub_questions: SubQuestion[]
  sources: SourceCard[]
  report_draft: string
  saved_path: string
  error: string
  /** 缺信息澄清（T-156 随任务落库，会话域瞬态沿研究状态通道）：发起时落问题、作答时落回答——换挂载面/重启后问题卡可回放 */
  clarify_question: string
  clarify_answer: string
  /** true = 上次应用退出中断（卡片副文案「上次研究任务因应用退出中断。」） */
  interrupted: boolean
  created_at: number
  updated_at: number
  /** 会话归属（T-182）：已落库会话 id；null = 未归属（存量未知行，会话流不渲染，仅坞面可见） */
  conversation_id: number | null
  /** 未落库句柄归属（T-182）：发起时的会话句柄键，落库后由 researchRebind 收编 */
  session_key: string
}

/** 一次搜索的结果（编排器收集成来源卡；抓取后补 body/fetched） */
export interface SourceHit {
  title: string
  url: string
  snippet: string
  domain: string
  /** 抓取到的正文（≤16KB，Rust 截断）；搜索结果本身没有 */
  body?: string
  fetched?: boolean
}

/** AI 配置补丁（凭据/模型分离 T-109）：Key 三态按连接写钥匙串——
 *  connection_id 缺省 = 活跃对话条目所在连接；api_key 缺失/空白 = 保持现值；删除须显式 clear_api_key。
 *  连接与模型条目随 settings.json 整对象保存，不走这里 */
export interface AiConfig {
  connection_id?: string
  /** 只在用户真的输入了 Key 时携带；缺失或空白都保持钥匙串现值。密钥存系统钥匙串，不进配置与日志 */
  api_key?: string
  /** true 时清除该连接钥匙串里已保存的 Key（唯一删除途径） */
  clear_api_key?: boolean
}

export interface AiIndexStatus {
  configured: boolean
  /** 已经有向量的切片数 */
  done: number
  /** 交给后台向量化的切片数 */
  queued: number
}

/** 交给界面的检索命中（与 ai/store.rs 的 ChunkHit 对应；ts-rs 生成，勿手改） */
import type { ChunkHit } from './generated/ChunkHit'
export type { ChunkHit }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 回答里的一条引用；`stale` = 被引用的那一块在回答之后改过了，或已经不存在 */
export interface Cite {
  path: string
  title: string
  heading: string | null
  chunk_id: string
  stale: boolean
}

export interface ConversationInfo {
  id: number
  title: string
  created_at: number
  updated_at: number
  /** 会话级运行时（T-114）：null = 跟随设置默认；值 'pi-sdk' | 系统 agent id */
  runtime: string | null
}

export interface ChatRecord {
  id: number
  /** role='summary' 是 /compact 的压缩摘要卡；role='cli' 是历史库遗留的降级展示轮（CLI 转交已撤，PRD §8.3） */
  role: 'user' | 'assistant' | 'summary' | 'cli'
  content: string
  created_at: number
  cites: Cite[]
  /** assistant 消息的工具环步骤 JSON（'[]' = 无步骤）；步骤展开与摘要行从这里解析 */
  steps: string
}

export type AiEvent =
  | { type: 'retrieved'; hits: ChunkHit[] }
  | { type: 'delta'; text: string }
  | { type: 'done' }
  /** 工具环的一轮（打磨六波 6）：详细模式展开为 Agent 步骤，简易模式不展示 */
  | { type: 'tool'; server: string; tool: string; args: string; ok: boolean; result: string }
  /** 非致命提示（检索失败但对话继续）：界面提醒，不打断回答 */
  | { type: 'notice'; message: string }
  | { type: 'error'; message: string }

export type VaultEventName =
  | 'vault-index-progress'
  | 'vault-index-done'
  | 'vault-fs-changed'
  | 'vault-scan-done'
  | 'ai-index-progress'
  | 'ai-index-error'
  | /** 索引/对账提交了 todos 行变更（T-142 缺陷 A）：任务清单据此在数据变更后再 refetch */ 'todos-changed'

export interface VaultEventPayload {
  root: string
  done?: number
  total?: number
  /** 向量化失败等一次性提示文案 */
  message?: string
  /** `vault-scan-done`：后台扫描完成回的真值摘要首篇（冷库兜底标签落位用） */
  latest?: NoteMeta | null
}

/** 内置向量模型下载进度事件（`ai-model-download`） */
export interface AiModelEvent {
  state: 'downloading' | 'done' | 'error'
  received: number
  total: number
  message?: string | null
}

// ---------- WebDAV 受控网络桥的类型（与 `webdav.rs` 的 serde 结构对应） ----------

/** 远端条目（PROPFIND 解析；mtime 秒） */
export interface DavEntry {
  name: string
  is_dir: boolean
  mtime: number
  size: number
  etag: string | null
}

/** 桥的一次调用；op 与 Rust `DavOp` 的 serde tag 对应 */
export type WebdavOp =
  | { op: 'propfind'; path: string }
  | { op: 'get'; path: string }
  | { op: 'put'; path: string; text: string }
  | { op: 'delete'; path: string }
  | { op: 'mkcol'; path: string }
  | { op: 'set_password'; password: string }
  | { op: 'password_status' }

export type WebdavResult =
  | { kind: 'entries'; entries: DavEntry[] }
  | { kind: 'text'; text: string; mtime: number; etag: string | null }
  | { kind: 'put'; mtime: number; etag: string | null }
  | { kind: 'done' }
  | { kind: 'password_status'; set: boolean }

/** 市场索引里的一条（与 Rust `MarketEntry` 对应） */
export interface MarketEntry {
  name: string
  repo: string
  description: string
  version: string
}

/** MCP 客户端（N3a）的类型与命令封装：权威实现在 `app/core/src/mcp/` */
export type { McpConfirmEvent, McpServerConfig, McpServerView } from './mcp'

/** Skills 本地技能（N3b）：类型权威实现在 `app/core/src/skills.rs` */
export type { SkillView, SkillsList } from './skills'

/** AI 面板徽标（`mcp_status`）：就绪 Server 数与可见工具数 */
export interface McpSummary {
  servers: number
  tools: number
}

// ---------- 项目卡（PRD docs/prd/2026-12-16-项目重设计.md；与 projects.rs 的 serde 结构一一对应） ----------
// 项目 = 一篇 md（projects_folder 下），任务 = 卡内勾选行（@doing/@取消 新标记），
// 文档 = `## 文档` wiki 链接，记录 = `## 记录` 日期行。path 是身份键；md 唯一事实源。

export type ProjectStatus = 'planning' | 'active' | 'paused' | 'done' | 'archived'
export type TaskStatus = 'todo' | 'doing' | 'done' | 'cancelled'
export type Priority = 'low' | 'medium' | 'high'

/** 卡内勾选行（看板上的一条任务） */
export interface CardTask {
  /** md 行号（写回定位；任何写盘后重拉卡片） */
  line: number
  text: string
  state: TaskStatus
  due: string
  important: boolean
  urgent: boolean
  done_at: string
  /** 缩进一层 = 子任务（一层封顶） */
  nested: boolean
  /** 在途派活缓存：'' | '<state>:<agent_task_id>' */
  agent_status: string
}

/** 一张项目卡（md 全量投影） */
export interface ProjectView {
  /** 库内相对路径（身份键） */
  path: string
  name: string
  status: ProjectStatus
  priority: Priority
  start: string
  due: string
  tags: string[]
  /** 关联代码仓库（claude 运行时执行目录；置空即解绑） */
  repo: string
  /** 正文首段（目标 + 描述合一） */
  goal: string
  /** `## 文档` 节的库内路径 */
  docs: string[]
  /** `## 记录` 节行（`yyyy-mm-dd …`，新的在后） */
  records: string[]
  tasks: CardTask[]
}

export interface ProjectPatch {
  name?: string
  goal?: string
  status?: ProjectStatus
  priority?: Priority
  start?: string
  due?: string
  tags?: string[]
  /** 关联仓库目录：非空时目录必须存在；置空即解绑 */
  repo?: string
}

// ---------- Work OS 第一闭环（docs/architecture/work-os.md §F/§G；与 orchestrator.rs 的 serde 结构一一对应） ----------

/** §G 八态链 + 任务书 8.4 的失败/取消/中断 */
export type RunState =
  | 'created'
  | 'planning'
  | 'waiting_approval'
  | 'running'
  | 'verifying'
  | 'waiting_review'
  | 'completed'
  | 'learned'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface PlanStep {
  title: string
  detail: string
}

/** 任务书 Plan 字段全含：目标 / 拆解步骤 / 预期 / 验证 / 风险 */
export interface Plan {
  goal: string
  steps: PlanStep[]
  expected: string
  verify: string
  risks: string
}

/** steps_json 里的一条（kind：plan / tool / deliver / note） */
export interface RunStep {
  ts: number
  kind: string
  label: string
  detail: string
  ok: boolean
}

/** Context 的一条引用（kind：project / task / doc / memory） */
export interface ContextRef {
  kind: string
  key: string
  title: string
}

export interface RunView {
  id: string
  project_id: string
  task_id: string
  goal: string
  runtime: string
  model: string
  state: RunState
  plan: Plan | null
  plan_raw: string
  context_refs: ContextRef[]
  steps: RunStep[]
  output_text: string
  artifact_paths: string[]
  tokens_in: number
  tokens_out: number
  error: string
  review: Record<string, unknown>
  created_at: number
  updated_at: number
  /** 关联的 ai_conversations.id 字符串（V18 列；历史回写，空 = 无关联） */
  conversation_id: string
}

export interface ArtifactView {
  id: string
  run_id: string
  task_id: string
  kind: string
  path: string
  title: string
  created_at: number
}

export interface MemoryView {
  id: string
  run_id: string
  kind: string
  title: string
  body_path: string
  tags: string[]
  confidence: number
  source_refs: string[]
  confirmed_at: number
  created_at: number
}

/** 用户确认的经验卡草稿（确认前零落库，防污染红线） */
export interface MemoryDraft {
  kind?: string
  title: string
  body: string
  tags?: string[]
}

export interface RunPatch {
  append_steps?: RunStep[]
  output_text?: string
  error?: string
  tokens_in?: number
  tokens_out?: number
  state?: string
}

/** Home 视图最小版的三块（§B：进行中 Run / 待确认经验 / 最近成果） */
export interface HomeOverview {
  active_runs: RunView[]
  pending_learning: RunView[]
  recent_artifacts: ArtifactView[]
}

// ---------- Automation MVP（PRD docs/prd/2026-12-07-Automation-MVP-PRD.md；与 automation.rs 的 serde 结构一一对应） ----------

export type WorkflowTriggerKind = 'manual' | 'event' | 'schedule' | 'file' | 'webhook'

export interface WorkflowTriggerDef {
  type: WorkflowTriggerKind
  event_type?: string
  event_filter?: string
  /** 定时触发的调度表达式（`5m`、`1h` 或 cron `分 时 日 月 周`） */
  schedule?: string
  /** 文件触发的路径模式（`notes/*.md`：`*` 不跨段，`**` 跨段） */
  pattern?: string
  /** Webhook 触发的调用令牌（保存时服务端生成回填；调用方经 `x-nova-token` 头携带） */
  token?: string
}

export interface WorkflowNodeDef {
  id: string
  type: string
  params?: Record<string, unknown>
  /** {目标参数: "$nodes.<node_id>.<output_key>"} 引用前序节点输出，或字面量 */
  input_map?: Record<string, string>
  output_key?: string
  on_error?: 'fail' | 'continue'
  retry?: { max_attempts?: number }
  next?: string
  next_false?: string
}

export interface WorkflowDefinition {
  trigger: WorkflowTriggerDef
  nodes: WorkflowNodeDef[]
}

export interface WorkflowView {
  id: string
  name: string
  enabled: boolean
  definition: WorkflowDefinition | null
  created_at: number
  updated_at: number
}

export interface WorkflowPatch {
  name?: string
  enabled?: boolean
  definition?: WorkflowDefinition
}

export type WorkflowRunState = 'created' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface WorkflowRunView {
  id: string
  workflow_id: string
  workflow_name: string
  trigger_kind: WorkflowTriggerKind
  event_id: string
  state: WorkflowRunState
  current_node: string
  error: string
  created_at: number
  updated_at: number
}

/** 触发历史行（automation.rs EventView；events 表倒序投影） */
export interface AutomationEventView {
  id: string
  type: string
  source: string
  timestamp: number
  correlation_id: string
}

export type NodeLogState = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'waiting'

export interface NodeLogView {
  id: string
  run_id: string
  node_id: string
  node_type: string
  state: NodeLogState
  attempt: number
  input: Record<string, unknown>
  output: Record<string, unknown>
  duration_ms: number
  error: string
  created_at: number
  updated_at: number
}

// ---------- 任务清单（工作模式重构 PRD §0.6 / V19） ----------

export interface TodoItem {
  id: number
  /** 来源文档的库内相对路径；存量未收敛行（仅 SQLite）为空串 */
  note_path: string
  /** 来源文档里的行号（0 起）；存量未收敛行为 -1 */
  line: number
  text: string
  done: boolean
  /** `note`（绑定来源文档的行；T-151 起新建任务一律落盘绑定）/ `manual` / `ai`（存量未收敛行） */
  source: 'note' | 'ai' | 'manual'
  /** 截止日 yyyy-mm-dd；无为空串（md 行尾 `@yyyy-mm-dd`） */
  due: string
  /** 重复规则（V30）：'' 不重复 / `daily` / `weekdays` / `weekly:1,3` / `custom:N`（md 行尾 `@规则`；推进在后端 set_state） */
  recurrence: string
  /** 四象限「重要」标记（md 行尾 `@重要`） */
  important: boolean
  /** 四象限「紧急」标记（md 行尾 `@紧急`） */
  urgent: boolean
  /** 提醒时刻 HH:MM（md 行尾 `@HH:MM`，T-153）；空 = 缺省 09:00 */
  remind: string
  /** 完成日 yyyy-mm-dd（md 行尾 `@done:yyyy-mm-dd`，T-152）；未完成为空串 */
  done_at: string
}


// ---------- 浏览器演示回退（内存态） ----------

/** 演示库的勾选行扫描（与 Rust todo::extract 同语义的子集：行号 / 文本 / 完成态 / 截止日） */
function demoTodos(content: string): { line: number; text: string; done: boolean; due: string }[] {
  const out: { line: number; text: string; done: boolean; due: string }[] = []
  let fence: string | null = null
  content.split('\n').forEach((line, i) => {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (open?.startsWith(fence)) fence = null
      return
    }
    if (open) {
      fence = open
      return
    }
    const m = /^\s*(?:[-*+]) \[( |x|X)\] (.*)$/.exec(line)
    if (!m) return
    let text = m[2].trim()
    let due = ''
    const at = text.match(/@(\d{4}-\d{2}-\d{2})(?![\dA-Za-z])/)
    if (at) {
      due = at[1]
      text = text.slice(0, at.index).trimEnd()
    }
    if (text) out.push({ line: i, text, done: m[1] !== ' ', due })
  })
  return out
}

let demoAiTodos: TodoItem[] = []

const DEFAULT_SETTINGS: AppSettings = {
  recent_vaults: [demo.root],
  last_vault: demo.root,
  mode: 'journal',
  theme: 'system',
  journal_folder: 'journal',
  pages_folder: 'pages',
  last_doc: {},
  sidebar_width: 272,
  panel_width: 304,
  show_props_top: false,
  shortcuts: {},
  version_stars: {},
  favorites: {},
  ai_read_at: {},
  account: { api_base: '' },
  ai_width: 344,
  delete_mode: 'trash',
  delete_confirm: true,
  visible_types: ['image', 'pdf', 'txt'],
  link_format: 'wiki',
  paste_image_policy: 'local',
  image_dir: 'attachments',
  left_pane: 'files',
  open_links_in: 'browser',
  ai_connections: [],
  ai_models: [],
  active_chat_model_id: '',
  active_embed_model_id: null,
  editor_font_size: 17,
  editor_line_height: 1.85,
  editor_font_family: '',
  editor_dialog_preview: false,
  auto_update: true,
}

const demoState = {
  settings: { ...DEFAULT_SETTINGS },
  versions: [] as VersionInfo[],
  versionBodies: new Map<number, string>(),
  nextVersionId: 1,
}

/** 演示用的非加密哈希（桌面版用 blake3） */
function fnv(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function demoMeta(n: { path: string; title: string; mtime: number; content: string }): NoteMeta {
  return {
    path: n.path,
    title: n.title,
    size: n.content.length,
    mtime: Math.floor(n.mtime / 1000),
    created_at: Math.floor(n.mtime / 1000),
    updated_at: Math.floor(n.mtime / 1000),
  }
}

function treeOf(paths: string[]): TreeNode[] {
  const root: TreeNode[] = []
  for (const path of paths) {
    const parts = path.split('/')
    let level = root
    let acc = ''
    parts.forEach((name, i) => {
      acc = acc ? `${acc}/${name}` : name
      const kind = i === parts.length - 1 ? 'file' : 'dir'
      let node = level.find(x => x.name === name && x.kind === kind)
      if (!node) {
        node = { name, path: acc, kind, ...(kind === 'dir' ? { children: [] } : {}) }
        level.push(node)
      }
      level = (node.children ??= []) as TreeNode[]
    })
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    nodes.forEach(n => n.children && sort(n.children))
  }
  sort(root)
  return root
}

function localDate(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// ---------- 账号域（W3a / ADR-049）的类型（与 `account.rs` 的 serde 结构对应） ----------

/** 与 account.rs 的 AccountState 对应 */
export interface AccountBackendState {
  state: 'logged_out' | 'logged_in'
  email: string | null
}

export interface AccountDevice {
  id: string
  name: string
  platform: string
  last_active_at: string
  created_at: string
  current: boolean
}

export interface AccountBackendError {
  code: string
  message: string
  /** AUTH_DEVICE_LIMIT 时服务端带回的已绑定设备列表（引导解绑） */
  devices?: AccountDevice[]
}

export interface DeletionInfo {
  status: string
  purge_at: string
}

// ---------- Agent 任务（T-76：与 agent_task.rs 的 serde 结构一一对应） ----------

/** 网关的一步（工具调用：label = 工具名，detail = 参数摘要） */
export interface AgentStep {
  ts: number
  kind: string
  label: string
  detail: string
  ok: boolean
}

/** 任务快照（运行卡与 Diff 确认的全部数据源；state: running | done | failed | killed） */
export interface AgentTaskView {
  id: string
  task: string
  state: string
  /** 产出 Markdown（done 态）；运行中为空 */
  output: string
  steps: AgentStep[]
  /** 变更文件路径（只读白名单下恒空，仅诊断展示） */
  files: string[]
  error: string
  tokens_in: number
  tokens_out: number
  created_at: number
  ended_at: number | null
  /** 本轮 CLI 会话恢复锚（T-119，done 态）：Rust 已落库 ai_conversations.agent_session_id，前端不落盘 */
  agent_session_id: string | null
}

/** `agent-task` 通知行载荷：spawn（T-54 运行坞建卡：带任务文本/库根/起始时刻）→ step（带
 *  step/step_id）→ 终态（带 state；done 另带 output，failed 另带 error） */
export interface AgentTaskEvent {
  task_id: string
  type: 'spawn' | 'step' | 'done' | 'failed' | 'killed'
  /** 事件来源（T-114）：task = 派活卡；chat = 对话级轮次（只进 transcript，运行卡跳过） */
  origin?: 'task' | 'chat'
  /** spawn 专属：任务文本与授权库根（坞停止钮据此带对 root 调 agent_kill） */
  task?: string
  root?: string
  created_at?: number
  step_id?: number
  step?: AgentStep
  state?: string
  output?: string
  error?: string
  /** done 专属（T-119）：本轮提取的 CLI 会话恢复锚（Rust 已对已存在会话落库；新建会话由前端补写） */
  agent_session_id?: string | null
}

// ---------- 命令封装 ----------

/** 客户端翻页页宽 = sidecar 分页上限（dispatch.rs MAX_PAGE）：一页拉满，短页即尽 */
const NOTE_PAGE = 1000

/** 写作流（ai_stream_authed）的并发流键：进程内自增即够（按键路由只要求同方法内不重） */
let writeStreamKeySeq = 1
/** 演示库上次清单（sync 增量的删除对比基线；演示态无真实后端，模块内自记） */
let demoSyncPrev: NoteMeta[] = []


/** 演示库的目录树单层（与 sidecar get_tree 同语义：children 不下发） */
function demoTreeLayer(dir: string): TreeNode[] {
  const layerOf = (nodes: TreeNode[], at: string): TreeNode[] | null => {
    // 库根层 = 顶层清单；此前根层误回第一个目录的 children，浏览器预览里 pages/ 永远不可见
    if (at === '') return nodes.map(({ children: _, ...rest }) => rest)
    for (const n of nodes) {
      if (n.kind === 'dir' && n.path === at) {
        return (n.children ?? []).map(({ children: _, ...rest }) => rest)
      }
      if (n.kind === 'dir') {
        const deep = layerOf(n.children ?? [], at)
        if (deep) return deep
      }
    }
    return null
  }
  return layerOf(treeOf(demo.list().map(n => n.path)), dir) ?? []
}

export const backend = {
  getSettings(): Promise<AppSettings> {
    if (!isDesktop) return Promise.resolve({ ...demoState.settings, last_doc: { ...demoState.settings.last_doc } })
    return invoke<AppSettings>('get_settings')
  },
  /** 待确认崩溃队列（国内口径 T-124）：[{kind,code}]；命令未注册 → 拒绝回落空（无捕获源） */
  telemetryCrashPending(): Promise<{ kind: string; code: string }[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<{ kind: string; code: string }[]>('telemetry_crash_pending').catch(() => [])
  },
  /** 确认结果落盘：send=true 逐条上报（门禁照旧）后清空，false 只清空 */
  telemetryCrashResolve(send: boolean): Promise<{ sent: number }> {
    if (!isDesktop) return Promise.resolve({ sent: 0 })
    return invoke<{ sent: number }>('telemetry_crash_resolve', { send }).catch(() => ({ sent: 0 }))
  },
  setSettings(settings: AppSettings): Promise<AppSettings> {
    if (!isDesktop) {
      demoState.settings = { ...settings }
      return Promise.resolve({ ...settings })
    }
    return invoke<AppSettings>('set_settings', { settings })
  },
  /** 原生文件夹对话框；title 为对话框标题（新建库流程用它提示「可新建文件夹」） */
  pickFolder(title?: string): Promise<string | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<string | null>('pick_folder', { title: title ?? null })
  },
  /** 打开知识库：立即返回摘要（清单计数），解析与索引在后台进行；清单走 listNotes 分页按需拉取 */
  openVault(root: string): Promise<OpenResult> {
    if (!isDesktop) {
      const metas = demo.list().map(demoMeta)
      demoSyncPrev = metas
      return Promise.resolve({ notes: metas.length, indexing: 0, latest: metas[0] ?? null })
    }
    return invoke<OpenResult>('open_vault', { root })
  },
  /** 载入示例库（首启第三选项，`04-sample-library.md`）：复制包内资源到用户目录，返回可打开的路径 */
  loadSampleLibrary(): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('示例库需要桌面版'))
    return invoke<string>('load_sample_library')
  },
  /** 增量同步：stat 比对，只重新索引变化了的文件；返回清单增量（演示库按上次清单自算增删） */
  syncVault(root: string): Promise<SyncResult> {
    if (!isDesktop) {
      const cur = demo.list().map(demoMeta)
      const paths = new Set(cur.map(m => m.path))
      const delta: SyncResult = { upserted: cur, removed: demoSyncPrev.filter(m => !paths.has(m.path)).map(m => m.path) }
      demoSyncPrev = cur
      return Promise.resolve(delta)
    }
    return invoke<SyncResult>('sync_vault', { root })
  },
  /** 全量笔记清单（云同步差分用）：协议无全量端点，客户端按 {limit, offset} 翻页到短页为止 */
  async listNotesAll(root: string): Promise<NoteMeta[]> {
    if (!isDesktop) return this.listNotes(root)
    const out: NoteMeta[] = []
    for (let offset = 0; ; offset += NOTE_PAGE) {
      const page = await this.listNotes(root, NOTE_PAGE, offset)
      out.push(...page)
      if (page.length < NOTE_PAGE) return out
    }
  },
  listNotes(root: string, limit?: number, offset?: number): Promise<NoteMeta[]> {
    if (!isDesktop) return Promise.resolve(demo.list().map(demoMeta))
    return invoke<NoteMeta[]>('list_notes', { root, limit, offset })
  },
  /** 目录树单层游标（铁律无全量端点）：dir 空 = 库根；展开目录时再拉 children */
  getTree(root: string, dir = ''): Promise<TreeNode[]> {
    if (!isDesktop) return Promise.resolve(demoTreeLayer(dir))
    return invoke<TreeNode[]>('get_tree', { root, dir: dir || undefined })
  },
  /** 新建子文件夹（右键菜单）：返回库内相对路径；演示库不追踪空目录，直接返回路径 */
  createDir(root: string, dir: string, name: string): Promise<string> {
    if (!isDesktop) return Promise.resolve(dir ? `${dir}/${name}` : name)
    return invoke<string>('create_dir', { root, dir, name })
  },
  /** journalDate（修订七日期组件）：指定日建日志；缺省今日，既有调用零影响 */
  createNote(root: string, kind: 'page' | 'journal', journalDate?: string): Promise<NoteMeta> {
    if (!isDesktop) {
      const existing = demo.list().map(n => n.path)
      const date = journalDate ?? localDate()
      const path =
        kind === 'journal'
          ? `${demoState.settings.journal_folder}/${date}.md`
          : `${demoState.settings.pages_folder}/未命名${existing.some(p => p === `${demoState.settings.pages_folder}/未命名.md`) ? ' 2' : ''}.md`
      const title = kind === 'journal' ? date : path.split('/').pop()!.replace(/\.md$/, '')
      if (!existing.includes(path)) demo.create(path, `# ${title}\n\n`)
      return Promise.resolve(demoMeta({ path, title, mtime: Date.now(), content: demo.read(path) }))
    }
    return invoke<NoteMeta>('create_note', { root, kind, journalDate })
  },
  /** 某月有日志文件的日期清单（修订七日期组件月历高亮，纯读） */
  journalDates(root: string, year: number, month: number): Promise<string[]> {
    if (!isDesktop) {
      const prefix = `${demoState.settings.journal_folder}/${year}-${String(month).padStart(2, '0')}-`
      return Promise.resolve(
        [...new Set(demo.list().map(n => n.path))]
          .map(p => p.replace(/\.md$/, ''))
          .filter(p => p.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}$/.test(p.split('/').pop() ?? ''))
          .map(p => p.split('/').pop()!)
          .sort(),
      )
    }
    return invoke<string[]>('journal_dates', { root, year, month })
  },
  renamePath(root: string, path: string, newPath: string): Promise<{ rewritten: number }> {
    if (!isDesktop) {
      demo.rename(path, newPath)
      return Promise.resolve({ rewritten: 0 })
    }
    return invoke<{ rewritten: number }>('rename_path', { root, path, newPath })
  },
  trashPath(root: string, path: string): Promise<void> {
    if (!isDesktop) {
      // 演示库没有回收站：直接从清单移除
      demo.trash(path)
      return Promise.resolve()
    }
    return invoke<void>('trash_path', { root, path })
  },
  /** 永久删除（删除方式=permanent）：跳过 .trash 物理删除（六项打磨 2026-12-06） */
  deletePermanent(root: string, path: string): Promise<void> {
    if (!isDesktop) {
      demo.trash(path)
      return Promise.resolve()
    }
    return invoke<void>('delete_permanent_path', { root, path })
  },
  /** 可见类型文件的只读预览通道（base64；20MB 上限在 Rust） */
  readVisibleFile(root: string, path: string): Promise<VisibleFileData> {
    if (!isDesktop) return Promise.reject(new Error('预览需要桌面版'))
    return invoke<VisibleFileData>('read_visible_file', { root, path })
  },
  /**
   * 粘贴图片落盘（ADR-058）：`<image_dir>/<sha256 前 16 hex>.<ext>`（目录 = 设置的图片存储目录），
   * 同名已存在即复用。data 是纯 base64（不带 data: 前缀）。演示模式不支持。
   */
  saveAttachment(root: string, name: string, data: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('粘贴图片需要桌面版'))
    return invoke<string>('save_attachment', { root, name, data })
  },
  /**
   * 自动更新检查（条 17/18）：Rust 端 check_update 命令（debug 构建可用 NOVA_UPDATE_ENDPOINT 覆盖端点
   * 供 E2E 容错验证；release 走更新源 feed 配置）。返回 null = 已是最新；失败（无发布产物 404 /
   * 网络不通）向上抛，调用方须明示「检查失败」（2026-12-18：静默冒充「已是最新」曾误导报障）。
   * 下载安装走插件命令（与 rid 共用资源表）。
   */
  async checkUpdate(): Promise<{ rid: number; version: string } | null> {
    if (!isDesktop) return null
    return invoke('check_update')
  },
  /** 自动检查现状（T-169）：渲染进程挂载时拉一次，补挂载前错过的 nova:update-auto 广播 */
  async updateAutoState(): Promise<{ found: { rid: number; version: string } | null; downloaded: string | null }> {
    if (!isDesktop) return { found: null, downloaded: null }
    return invoke('update_auto_state')
  },
  /** 下载并安装检查到的更新（Windows NSIS 静默安装，完成后按安装器行为收尾）；进度经 Channel 上报 */
  downloadAndInstallUpdate(rid: number, onEvent?: (e: { event: string; data?: unknown }) => void): Promise<void> {
    const channel = new Channel<{ event: string; data?: unknown }>(onEvent)
    return invoke('plugin:updater|download_and_install', { rid, onEvent: channel })
  },
  /** 其他笔记对该附件的引用数（工具条删除的「仅移除本处引用」判定；exclude = 当前笔记路径） */
  attachmentRefCount(root: string, path: string, exclude: string): Promise<number> {
    if (!isDesktop) return Promise.resolve(0)
    return invoke<number>('attachment_ref_count', { root, path, exclude })
  },
  /**
   * 在系统资源管理器中显示（打磨 4 A1）：走 opener 插件的 reveal 单点命令（capabilities 只授
   * `opener:allow-reveal-item-in-dir`，无 open-url / open-path），仅用户右键主动触发。
   * rel 越界（`..`/盘符）在 revealTarget 校验后拒绝。
   */
  async revealInExplorer(root: string, rel: string): Promise<boolean> {
    const abs = revealTarget(root, rel)
    if (!abs || !isDesktop) return false
    // opener 的命令参数是 paths（复数数组）；传 path 单数会报 missing required key paths
    await invoke('plugin:opener|reveal_item_in_dir', { paths: [abs] })
    return true
  },
  // ---------- 嵌入式浏览器标签（REBUILD-PLAN v2 阶段 1；Electron 壳 plugin:browser|* 命令族） ----------
  /** 打开网页标签：主进程建 WebContentsView（persist:web 分区），返回视图句柄 key */
  webOpen(url: string, root: string | null): Promise<{ key: string }> {
    if (!isDesktop) return Promise.resolve({ key: `demo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }) // 浏览器演示回退：伪标签无视图；key 需唯一（openWebTab 按 key 去重）
    return invoke<{ key: string }>('plugin:browser|open', { url, root })
  },
  webActivate(key: string): Promise<void> {
    return invoke('plugin:browser|activate', { key })
  },
  webClose(key: string): Promise<void> {
    return invoke('plugin:browser|close', { key })
  },
  /** 工具栏动作：back / forward / reload / stop */
  webAction(key: string, action: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> {
    return invoke('plugin:browser|action', { key, action })
  },
  /** URL 输入回车跳转 */
  webNavigate(key: string, url: string): Promise<void> {
    return invoke('plugin:browser|navigate', { key, url })
  },
  /** 内容区占位块矩形（CSS px = DIP，主进程直接 setBounds）；全零 = 隐藏 */
  webBounds(x: number, y: number, width: number, height: number): Promise<void> {
    return invoke('plugin:browser|bounds', { x, y, width, height })
  },
  /** 活页 DOM 注入 Readability+Turndown 提取 → {title, md}（「存入知识库」） */
  webExtract(key: string): Promise<{ title: string; md: string }> {
    return invoke<{ title: string; md: string }>('plugin:browser|extract', { key })
  },
  /** 划线清单 popover 打开/关闭：主进程让位视图（原生视图盖在 renderer DOM 之上） */
  webOverlay(on: boolean): Promise<void> {
    return invoke('plugin:browser|overlay', { on })
  },
  /** 划线模式开关（阶段 2）：主进程为事实源，web://state.annotOn 回推纠正 */
  webAnnotMode(key: string, on: boolean, root: string): Promise<void> {
    return invoke('plugin:browser|annot-mode', { key, on, root })
  },
  /** 本页划线清单：存储文档 + 最近还原摘要（rendered/missed） */
  webAnnotList(key: string, root: string): Promise<WebAnnoList> {
    return invoke<WebAnnoList>('plugin:browser|annot-list', { key, root })
  },
  /** 删除一条划线（页内 overlay + 存储同步） */
  webAnnotDelete(key: string, id: string, root: string): Promise<void> {
    return invoke('plugin:browser|annot-del', { key, id, root })
  },
  /** 可选批注（popover 输入框失焦落盘） */
  webAnnotNote(key: string, id: string, note: string, root: string): Promise<void> {
    return invoke('plugin:browser|annot-note', { key, id, note, root })
  },
  /** 清单跳转到划线位置 */
  webAnnotJump(key: string, id: string): Promise<void> {
    return invoke('plugin:browser|annot-jump', { key, id })
  },
  /** 主进程视图状态推送（导航/加载/标题/前进后退可用性 + annotOn + _blank 新标签采纳） */
  onWebState(handler: (state: WebTabState) => void): Promise<UnlistenFn> {
    if (!isDesktop) return Promise.resolve(() => {})
    return listen<WebTabState>('web://state', event => handler(event.payload))
  },
  /** 主进程自开视图的显式采纳（_blank/window.open → 新标签；web://state 只镜像已采纳 key） */
  onWebAdopt(handler: (adopt: { key: string; url: string }) => void): Promise<UnlistenFn> {
    if (!isDesktop) return Promise.resolve(() => {})
    return listen<{ key: string; url: string }>('web://adopt', event => handler(event.payload))
  },
  /** 浏览器侧轻提示（下载完成等），复用全局 toast */
  onWebToast(handler: (text: string) => void): Promise<UnlistenFn> {
    if (!isDesktop) return Promise.resolve(() => {})
    return listen<{ text: string }>('web://toast', event => handler(event.payload.text))
  },
  /** 系统浏览器打开网页链接（打磨七波 4）：opener open-url，仅 http/https，用户显式点击触发 */
  async openExternal(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url) || !isDesktop) return
    await invoke('plugin:opener|open_url', { url })
  },
  /** 悬空链接一键重建：按目标文本新建同名笔记，返回相对路径（入口=芯片/图谱节点点击；F4 从未注册，注释已对齐） */
  recreateNote(root: string, target: string): Promise<string> {
    if (!isDesktop) {
      const path = /\.md$/i.test(target) ? target : `${target}.md`
      demo.create(path, `# ${target.split('/').pop()!.replace(/\.md$/i, '')}\n\n`)
      return Promise.resolve(path)
    }
    return invoke<string>('recreate_note', { root, target })
  },
  /** 来源文件存在性直判（T-142：false = 源删则任务删，勾选转删行通道）：确定性，不解析读盘错误文案。
   *  演示模式无删盘面，恒存在。 */
  noteExists(root: string, path: string): Promise<boolean> {
    if (!isDesktop) return Promise.resolve(true)
    return invoke<boolean>('note_exists', { root, path })
  },
  /** `maxBytes`（MemCrashDiag ⑤）：悬浮预览的 IPC 回传上限，截断在 Rust 侧（read_capped）。
   *  演示模式无 IPC、内容本就在内存里，上限无意义故忽略。 */
  readNote(root: string, path: string, maxBytes?: number): Promise<ReadResult> {
    if (!isDesktop) {
      const content = demo.read(path)
      const meta = demo.list().find(n => n.path === path)
      return Promise.resolve({ content, hash: fnv(content), mtime: Math.floor((meta?.mtime ?? Date.now()) / 1000), size: content.length })
    }
    return invoke<ReadResult>('read_note', { root, path, maxBytes })
  },
  /**
   * `expectedHash` 必填（S3，防丢写）：读取时拿到的 hash 作冲突检测基线，文件被外部改过则返回 conflict 不写盘；
   * 空串 = 新建语义（create_only），目标已存在时拒绝，绝不静默覆盖。
   */
  saveNote(root: string, path: string, content: string, expectedHash: string): Promise<SaveResult> {
    if (!isDesktop) {
      const current = demo.read(path)
      if (!expectedHash) {
        if (demo.list().some(n => n.path === path)) return Promise.reject(new Error(`新建失败，文件已存在：${path}`))
        demo.create(path, content)
        return Promise.resolve({ hash: fnv(content), conflict: false, current: null })
      }
      if (fnv(current) !== expectedHash && current !== content) {
        return Promise.resolve({ hash: fnv(current), conflict: true, current })
      }
      // 新路径（目录树里「新建」、[[ 补全新建）要进演示清单，否则列表与目录树里看不到
      if (demo.list().some(n => n.path === path)) demo.save(path, content)
      else demo.create(path, content)
      return Promise.resolve({ hash: fnv(content), conflict: false, current: null })
    }
    return invoke<SaveResult>('save_note', { root, path, content, expectedHash })
  },
  /** 全文检索：excl = `-排除词`（后端 FTS5 NOT，令牌级）；上限由后端钳制（1..=50） */
  search(root: string, query: string, excl: string[] = []): Promise<SearchHit[]> {
    if (!isDesktop) return Promise.resolve(demoSearch(query, excl))
    return invoke<SearchHit[]>('search', { root, query, excl })
  },
  /** 全库待办（任务清单模式）；演示回退 = 现场扫描演示库的勾选行（AI 项内存数组） */
  todoList(root: string): Promise<TodoItem[]> {
    if (!isDesktop) {
      const noteRows = demo
        .list()
        .flatMap(n =>
          demoTodos(n.content).map((t, i) => ({ id: (n.path + ':' + i) as unknown as number, note_path: n.path, line: t.line, text: t.text, done: t.done, source: 'note' as const, due: t.due, recurrence: '', remind: '', important: false, urgent: false, done_at: '' })),
        )
      return Promise.resolve([...demoAiTodos, ...noteRows])
    }
    return invoke<TodoItem[]>('todo_list', { root })
  },
  /** 编辑任务（T-130③：文本/到期/重复/四象限全字段一次提交；绑定行回写来源 md 行）；演示回退落内存 */
  todoEdit(root: string, id: number, patch: Pick<TodoItem, 'text' | 'due' | 'recurrence' | 'remind' | 'important' | 'urgent'>): Promise<void> {
    if (!isDesktop) {
      const hit = demoAiTodos.find(t => t.id === id)
      if (!hit) return Promise.reject(new Error('任务不存在'))
      Object.assign(hit, patch)
      return Promise.resolve()
    }
    return invoke<void>('todo_edit', { root, id, ...patch })
  },
  /** 新建待办（T-151：一律物理落盘绑定来源文档——缺省当日日志，notePath 指定目标文档）；演示回退落内存数组 */
  todoCreate(root: string, text: string, due: string, notePath?: string): Promise<TodoItem> {
    if (!isDesktop) {
      const item: TodoItem = { id: Date.now(), note_path: '', line: -1, text, done: false, source: 'note', due, recurrence: '', remind: '', important: false, urgent: false, done_at: '' }
      demoAiTodos.push(item)
      return Promise.resolve(item)
    }
    return invoke<TodoItem>('todo_create', { root, text, due, notePath: notePath ?? null })
  },
  /** 勾选切换：绑定行由后端回写来源 md（重复任务在此完成翻转 + due 推进；普通勾选前端走
   *  saveNote 哈希链快路径）；源缺失的行勾选时后端删行（源删则任务删） */
  todoSetState(root: string, id: number, done: boolean): Promise<void> {
    if (!isDesktop) {
      const hit = demoAiTodos.find(t => t.id === id)
      if (!hit) return Promise.reject(new Error('任务不存在'))
      hit.done = done
      return Promise.resolve()
    }
    return invoke<void>('todo_set_state', { root, id, done })
  },
  todoDelete(root: string, id: number): Promise<void> {
    if (!isDesktop) {
      const at = demoAiTodos.findIndex(t => t.id === id)
      if (at < 0) return Promise.reject(new Error('任务不存在'))
      demoAiTodos.splice(at, 1)
      return Promise.resolve()
    }
    return invoke<void>('todo_delete', { root, id })
  },
  getGraph(root: string): Promise<GraphData> {
    if (!isDesktop) return Promise.resolve(demoGraph())
    return invoke<GraphData>('get_graph', { root })
  },
  /**
   * 局部图谱（PRD P1-4）：后端就地裁出以 `path` 为中心、`depth` 跳以内、按全库度数取前 `max` 个邻居的子图，
   * 不再把全库节点与边拉到前端再裁剪（S7⑤）。笔记不在库里返回 null。
   */
  getLocalGraph(root: string, path: string, depth = 2, max = 24): Promise<LocalGraphData | null> {
    if (!isDesktop) {
      const graph = demoGraph()
      const me = graph.nodes.find(n => n.path === path && !n.dangling)
      return Promise.resolve(me ? demoLocalGraph(graph, me.id, depth, max) : null)
    }
    return invoke<LocalGraphData | null>('get_local_graph', { root, path, depth, max })
  },
  getNoteInfo(root: string, path: string): Promise<NoteInfo> {
    if (!isDesktop) return Promise.resolve(computeInfo(demoSources(), path))
    return invoke<NoteInfo>('get_note_info', { root, path })
  },
  getTags(root: string): Promise<TagCount[]> {
    if (!isDesktop) return Promise.resolve(demoTagCounts())
    return invoke<TagCount[]>('get_tags', { root })
  },
  /** 标签 → 笔记全清单（命令面板/属性条用集合判定）：翻页聚合到短页为止 */
  async getTagNotes(root: string, tag: string): Promise<TagNotes> {
    if (!isDesktop) return Promise.resolve({ tag, notes: demoTagIndex()[tag] ?? [] })
    const first = await invoke<TagNotes>('get_tag_notes', { root, tag, limit: NOTE_PAGE, offset: 0 })
    const notes = [...first.notes]
    for (let offset = notes.length; ; ) {
      const page = await invoke<TagNotes>('get_tag_notes', { root, tag, limit: NOTE_PAGE, offset })
      notes.push(...page.notes)
      if (page.notes.length < NOTE_PAGE) return { ...first, notes }
      offset += page.notes.length
    }
  },
  /** 演示模式的「标签 → 笔记」全量索引，供 DocPanel 的 demoTagNotes 使用；桌面版没有对应命令，返回空对象 */
  getTagIndex(): Promise<Record<string, NoteRef[]>> {
    if (!isDesktop) return Promise.resolve(demoTagIndex())
    return Promise.resolve({})
  },
  createVersion(root: string, path: string, kind: string): Promise<void> {
    if (!isDesktop) {
      const content = demo.read(path)
      const id = demoState.nextVersionId++
      demoState.versions.push({ id, kind, created_at: Math.floor(Date.now() / 1000), chars: content.length })
      demoState.versionBodies.set(id, content)
      return Promise.resolve()
    }
    return invoke<void>('create_version', { root, path, kind })
  },
  listVersions(root: string, path: string): Promise<VersionInfo[]> {
    if (!isDesktop) return Promise.resolve([...demoState.versions].sort((a, b) => b.id - a.id))
    return invoke<VersionInfo[]>('list_versions', { root, path })
  },
  readVersion(root: string, path: string, id: number): Promise<string> {
    if (!isDesktop) return Promise.resolve(demoState.versionBodies.get(id) ?? '')
    return invoke<string>('read_version', { root, path, id })
  },
  restoreVersion(root: string, path: string, id: number): Promise<void> {
    if (!isDesktop) {
      demo.save(path, demoState.versionBodies.get(id) ?? '')
      return Promise.resolve()
    }
    return invoke<void>('restore_version', { root, path, id })
  },

  // ---------- AI（M1b：本地模型 / BYOK，OpenAI 兼容端点；不依赖订阅） ----------

  aiStatus(): Promise<AiStatus> {
    if (!isDesktop) {
      return Promise.resolve({ configured: false, base_url: '', chat_model: '', embed_model: '', api_protocol: 'openai', key_set: false, detected_local: null, embed_ready: false, local_model_downloaded: false, local_model_bytes: 0, research: { engines: ['duckduckgo'], searxng_url: '', tavily_key_set: false, tavily_key_head: null, brave_key_set: false, brave_key_head: null, max_sub_questions: 5, max_sources: 10 }, profiles: [], active_profile_id: '', connections: [] })
    }
    return invoke<AiStatus>('ai_status')
  },
  aiSetConfig(config: AiConfig): Promise<AiStatus> {
    if (!isDesktop) return backend.aiStatus()
    return invoke<AiStatus>('ai_set_config', { config })
  },
  /** 拉模型列表（测试连接）。无参 = 活跃对话条目所在连接的已存配置；带端点/模型/Key = 编辑中的草稿直测不落盘 */
  aiListModels(params?: { connection_id?: string; base_url?: string; chat_model?: string; api_protocol?: ApiProtocol; api_key?: string }): Promise<{ ok: boolean; models: string[]; error: string | null }> {
    if (!isDesktop) return Promise.resolve({ ok: false, models: [], error: '浏览器预览不可用' })
    return invoke('ai_list_models', { ...params })
  },
  /** 后台：为尚未生成向量的切片生成向量，进度见 `ai-index-progress`；没配置好时什么都不做 */
  aiIndex(root: string): Promise<AiIndexStatus> {
    if (!isDesktop) return Promise.resolve({ configured: false, done: 0, queued: 0 })
    return invoke<AiIndexStatus>('ai_index_authed', { root })
  },
  /** 混合检索：切片全文 + 向量 + RRF */
  aiRetrieve(root: string, query: string, k?: number): Promise<ChunkHit[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke('ai_retrieve_authed', { root, query, k: k ?? 8 })
  },
  /** AI 推荐存放位置（W4Rec）：本地向量检索相似笔记 → 目录聚合；null = 库太小/无信号（与 Rust recommend::MIN_LIBRARY_NOTES 同口径） */
  recommendLocation(root: string, title?: string, contentHint?: string, exclude?: string): Promise<LocationSuggest | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<LocationSuggest | null>('recommend_location', { root, title, contentHint, exclude })
  },
  /**
   * 流式对话 / 写作。chat 先检索知识库再回答并给出引用，返回它所属的会话 id；
   * write 用于总结、改写、扩写，不检索、不落库。取消后已经收到的内容保留。
   * chat 走 Pi Runtime 通道（ADR-053：Agent Loop 在 WebView，HTTP 经 ai_relay 中继），
   * write 仍走 ai_stream（划线一次性补全，无工具）。
   */
  aiStream(
    root: string,
    kind: 'chat' | 'write',
    messages: ChatMessage[],
    onEvent: (event: AiEvent) => void,
    conversationId?: number | null,
    /** 显式引用文档全文：只在后端组提示词那一刻拼进本轮（发完即弃，不落库、不随重放重发） */
    citeContext?: string,
    /** 本轮选中的技能 id（N3b）：提示词模板注入 system + 工具白名单收窄本轮工具环 */
    skillId?: string | null,
    /** 技能参数（T-61）：表单提交的键值对，进技能提示词模板变量（仅 manifest inputs 声明的生效） */
    skillParams?: Record<string, string> | null,
    /** 本轮引用文档的标题（技能模板的 {{citations}} 变量用） */
    citeTitles?: string[],
    /** 本轮追加的 system 提示（普通对话不传） */
    systemExtra?: string | null,
    /** 新会话的标题覆盖（普通对话不传） */
    conversationTitle?: string | null,
    /** 运行键（会话 id）：取消登记按会话维度隔离，跨会话并行互不串扰 */
    runKey?: number,
    /** 会话级覆盖（条 15 快速切换器）：档案 id + 思考深度；null/'default' = 跟随设置里的活跃档案。
     *  runtime（T-114）：会话运行时（'pi-sdk' | 系统 agent id | null = 跟随默认），随轮落库 */
    aiOverride?: { profileId: string | null; thinking: ThinkingKey; runtime?: string | null },
  ): Promise<number | null> {
    if (!isDesktop) {
      onEvent({ type: 'error', message: 'AI 只在桌面版可用：需要连接模型服务' })
      return Promise.resolve(null)
    }
    if (kind === 'chat') {
      // 动态导入：pi-ai/pi-agent-core 不进主 bundle（体积见交付说明），首轮对话才加载；
      // 模型元数据现读 aiStatus（活跃档案投影 + 档案清单），每轮一次、开销是文件读
      const lastUser = [...messages].reverse().find(m => m.role === 'user')
      if (!lastUser) {
        onEvent({ type: 'error', message: '没有要发送的问题' })
        return Promise.resolve(null)
      }
      const history = messages
        .slice(0, messages.indexOf(lastUser))
        .map(m => ({ role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: m.content }))
      return this.aiStatus().then(st => {
        // 会话级覆盖解析：指定档案存在则整档案生效（端点/模型/协议/思考/上限）；不存在回落活跃档案
        const active = st.profiles.find(p => p.id === st.active_profile_id)
        const picked = aiOverride?.profileId ? st.profiles.find(p => p.id === aiOverride.profileId) ?? active : active
        const thinking = !aiOverride || aiOverride.thinking === 'default' ? picked?.thinking ?? 'off' : aiOverride.thinking
        return import('./piRuntime').then(m =>
          m.chat({
            root,
            question: lastUser.content,
            history,
            conversationId: conversationId ?? null,
            citeContext: citeContext ?? null,
            skillId: skillId ?? null,
            citeTitles: citeTitles ?? [],
            systemExtra: systemExtra ?? null,
            skillParams: skillParams ?? null,
            conversationTitle: conversationTitle ?? null,
            onEvent,
            connName: picked?.conn_name ?? '模型服务',
            runKey: runKey ?? 0,
            chatModel: picked?.chat_model ?? st.chat_model,
            baseUrl: picked?.base_url ?? st.base_url,
            protocol: picked?.api_protocol ?? st.api_protocol,
            profileId: aiOverride?.profileId ?? null,
            // 会话运行时（T-114）：随轮落库（会话列 NULL = 跟随设置默认）
            runtime: aiOverride?.runtime ?? null,
            // 档案思考深度键（off/low/mid/high）→ pi 的 ThinkingLevel（mid = medium）；不静态导入 piRuntime（体积）
            thinking: ({ off: 'off', low: 'low', mid: 'medium', high: 'high' })[thinking] as 'off' | 'low' | 'medium' | 'high',
            ctxLimit: picked?.ctx_limit ?? 0,
          }),
        )
      })
    }
    const channel = new Channel<AiEvent>()
    channel.onmessage = onEvent
    return invoke<number | null>('ai_stream_authed', {
      root,
      kind,
      messages,
      onEvent: channel,
      // 并发流键（缺口①）：sidecar 通知 payload 原样回带，壳按键路由到本请求的 Channel
      streamKey: writeStreamKeySeq++,
      conversationId: conversationId ?? null,
      citeContext: citeContext ?? null,
      skillId: skillId ?? null,
      citeTitles: citeTitles ?? null,
    })
  },
  /** 停止一个会话的这轮回答（runKey = 会话 id）：abort 该会话的 Pi Agent，中继流经 signal 级联取消。
   *  其余会话的运行不受影响（PRD 2026-12-08：运行态按会话隔离）。取消后已收到的内容照常落库（AI-09） */
  aiCancelChat(runKey: number): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return import('./piRuntime').then(m => m.cancelChat(runKey))
  },

  // ---------- T-52 Bots：登记表在 Rust（.nova/bots.json ∪ bots/*/SOUL.md）；SOUL.md 读写走笔记正路 ----------

  /** 某库的 Bot 清单（名字稳定排序） */
  botsList(root: string): Promise<BotInfo[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<BotInfo[]>('bots_list', { root })
  },
  /** 新建 Bot：SOUL.md 模板落盘 + 登记；同名已存在即拒绝 */
  botCreate(root: string, name: string, persona: string): Promise<BotInfo> {
    if (!isDesktop) return Promise.reject(new Error('浏览器预览不可用'))
    return invoke<BotInfo>('bot_create', { root, name, persona })
  },
  /** 更新登记（激活 / 频率 / 常驻会话绑定；省略的字段保持原值） */
  botConfig(root: string, name: string, patch: { active?: boolean; frequency?: string; conversation_id?: number }): Promise<BotInfo> {
    if (!isDesktop) return Promise.reject(new Error('浏览器预览不可用'))
    return invoke<BotInfo>('bot_config', { root, name, ...patch })
  },

  // ---------- W1 AI Research：任务表在 Rust（六态状态机），Key 与 SSRF 闸门都在 Rust ----------

  /** 某库的全部研究任务（最近更新在前）。挂载时先 researchSweep 再拉清单。坞面/全局口径用 */
  researchList(root: string): Promise<ResearchTask[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<ResearchTask[]>('research_list', { root })
  },
  /** 会话视图清单（T-182）：只还归属当前会话/句柄的任务——跨会话泄漏修复的取数面 */
  researchListFor(root: string, conversationId: number | null, sessionKey: number): Promise<ResearchTask[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<ResearchTask[]>('research_list_for', { root, conversationId, sessionKey: String(sessionKey) })
  },
  /** 句柄收编（T-182）：未落库会话落库后，把挂在句柄上的任务改绑新会话 id */
  researchRebind(root: string, sessionKey: number, conversationId: number): Promise<number> {
    if (!isDesktop) return Promise.resolve(0)
    return invoke<number>('research_rebind', { root, sessionKey: String(sessionKey), conversationId })
  },
  /** 发起研究（单实例校验在 Rust：进行中再发起报 PRD 冲突文案；归属随发起落库——T-182） */
  researchCreate(root: string, question: string, provider: string, conversationId: number | null, sessionKey: number): Promise<ResearchTask> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<ResearchTask>('research_create', { root, question, provider, conversationId, sessionKey: String(sessionKey) })
  },
  /** 状态推进 / 数据落库（六态状态机校验在 Rust；命令参数名 task_patch → taskPatch） */
  researchPatch(root: string, id: string, patch: Record<string, unknown>): Promise<ResearchTask> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<ResearchTask>('research_patch', { root, id, taskPatch: patch })
  },
  researchCancel(root: string, id: string): Promise<ResearchTask> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<ResearchTask>('research_cancel', { root, id })
  },
  /** 启动清扫：上次进程留下的 running/waiting_confirmation → failed(interrupted)。返回清扫数 */
  researchSweep(root: string): Promise<number> {
    if (!isDesktop) return Promise.resolve(0)
    return invoke<number>('research_sweep', { root })
  },
  /** 报告落盘（Diff 全确认后唯一写库）：返回库内相对路径 */
  researchSaveReport(root: string, id: string, content: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<string>('research_save_report', { root, id, content })
  },
  /** 一次搜索（引擎链在 Rust：按启用序自动降级，notices 带跳过 / 降级提示） */
  researchSearch(query: string, max?: number): Promise<ChainSearchResult> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<ChainSearchResult>('research_search', { query, max: max ?? null })
  },
  /** 一次网页抓取（SSRF 闸门在 Rust；返回提取后的正文，≤16KB） */
  researchFetch(url: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<string>('research_fetch', { url })
  },
  researchSetConfig(patch: ResearchConfigPatch): Promise<ResearchStatus> {
    if (!isDesktop) return Promise.resolve({ engines: ['duckduckgo'], searxng_url: '', tavily_key_set: false, tavily_key_head: null, brave_key_set: false, brave_key_head: null, max_sub_questions: 5, max_sources: 10 })

    return invoke<ResearchStatus>('research_set_config', { patch })
  },
  /** 测试连接（设置 → 智能体 → 研究搜索）；失败 reject 的是已归类的中文文案 */
  researchTestConnection(engine: string): Promise<number> {
    if (!isDesktop) return Promise.reject(new Error('研究功能需要桌面版'))
    return invoke<number>('research_test_connection', { engine })
  },


  // ---------- 项目卡（PRD 2026-12-16）：path 是身份键；写盘全在 Rust（md 唯一事实源） ----------

  /** 新建项目卡；template = 预置任务清单（三内置模板）逐条追加为勾选行 */
  projectCreate(root: string, name: string, goal = '', priority: Priority = 'medium', template: string[] = []): Promise<ProjectView> {
    return invoke<ProjectView>('project_create', { root, name, goal, priority, template })
  },
  projectList(root: string): Promise<ProjectView[]> {
    return invoke<ProjectView[]>('project_list', { root })
  },
  /** 单卡全量（读 md 文件本体，索引滞后不影响读准） */
  projectGet(root: string, path: string): Promise<ProjectView> {
    return invoke<ProjectView>('project_get', { root, path })
  },
  /** frontmatter / H1 / 首段补丁；状态流转合法时自动追加记录行 */
  projectPatch(root: string, path: string, patch: ProjectPatch): Promise<ProjectView> {
    return invoke<ProjectView>('project_patch', { root, path, patch })
  },
  /** 移除项目 = 卡 md 进回收站（archived 终态的移除；源删则删由索引管线成立） */
  projectDelete(root: string, path: string): Promise<void> {
    return invoke<void>('project_delete', { root, path })
  },
  /** 记录节追加（决策等里程碑） */
  projectAddRecord(root: string, path: string, text: string): Promise<void> {
    return invoke<void>('project_add_record', { root, path, text })
  },
  projectAddDoc(root: string, path: string, doc: string): Promise<ProjectView> {
    return invoke<ProjectView>('project_add_doc', { root, path, doc })
  },
  projectRemoveDoc(root: string, path: string, doc: string): Promise<ProjectView> {
    return invoke<ProjectView>('project_remove_doc', { root, path, doc })
  },
  /** 看板加任务；parentText 非空 = 挂到该父行之后缩进一层 */
  projectTaskAdd(root: string, path: string, title: string, fields: { due?: string; important?: boolean; urgent?: boolean; parent_text?: string } = {}): Promise<ProjectView> {
    return invoke<ProjectView>('project_task_add', { root, path, title, due: fields.due ?? '', important: fields.important ?? false, urgent: fields.urgent ?? false, parent_text: fields.parent_text ?? '' })
  },
  /** 看板拖拽的唯一状态通道：非法流转被 Rust 拒绝，界面把卡片弹回原列 */
  projectTaskSetState(root: string, path: string, line: number, text: string, to: TaskStatus): Promise<ProjectView> {
    return invoke<ProjectView>('project_task_set_state', { root, path, line, text, to })
  },
  projectTaskEdit(root: string, path: string, line: number, text: string, fields: { title: string; due: string; important: boolean; urgent: boolean }): Promise<ProjectView> {
    return invoke<ProjectView>('project_task_edit', { root, path, line, text, title: fields.title, due: fields.due, important: fields.important, urgent: fields.urgent })
  },
  /** 列内排序：行移到 beforeLine 之前；beforeLine < 0 = 节尾 */
  projectTaskMove(root: string, path: string, line: number, text: string, beforeLine: number): Promise<ProjectView> {
    return invoke<ProjectView>('project_task_move', { root, path, line, text, beforeLine })
  },
  projectTaskDelete(root: string, path: string, line: number, text: string): Promise<ProjectView> {
    return invoke<ProjectView>('project_task_delete', { root, path, line, text })
  },
  /** AI 写盘闸门（AC5）：DiffView 确认后的「任务」节文本原样落节 */
  projectTasksWrite(root: string, path: string, body: string): Promise<ProjectView> {
    return invoke<ProjectView>('project_tasks_write', { root, path, body })
  },
  /** 在途派活状态回填缓存列（不进 md，按 (路径, 文本) 重连） */
  projectAgentStatus(root: string, path: string, text: string, status: string): Promise<void> {
    return invoke<void>('project_agent_status', { root, path, text, status })
  },
  /** AI 周报落盘（DiffView 确认后的正文；写 md + 文档节关联 + 记录行） */
  projectSaveSummary(root: string, path: string, content: string): Promise<string> {
    return invoke<string>('project_save_summary', { root, path, content })
  },

  // ---------- Work OS 第一闭环（work-os.md §F/§G）：状态机校验与持久化全在 Rust（orchestrator.rs） ----------

  /** 发起运行（Created）；project_id / task_id 可空，只给任务时项目继承任务归属；runtime 默认 pi。
   *  contextRefs：发起时预置的引用（ChatReview follow-up Run 带行批注 JSON，kind='annotation'） */
  runCreate(root: string, projectId: string | null, taskId: string | null, goal: string, runtime: 'pi' | 'claude' = 'pi', contextRefs: ContextRef[] = []): Promise<RunView> {
    return invoke<RunView>('run_create', { root, projectId, taskId, goal, runtime, contextRefs })
  },
  runGet(root: string, id: string): Promise<RunView | null> {
    return invoke<RunView | null>('run_get', { root, id })
  },
  runList(root: string, projectId: string | null = null, taskId: string | null = null): Promise<RunView[]> {
    return invoke<RunView[]>('run_list', { root, projectId, taskId })
  },
  /** Plan 段全流程（Context 构建 → 一次模型调用 → waiting_approval）；失败运行标 failed */
  runPlan(root: string, id: string): Promise<RunView> {
    return invoke<RunView>('run_plan', { root, id })
  },
  /** 确认计划（WaitingApproval → Running）；editedPlan 为用户改过的计划 JSON，改坏了 Rust 拒收 */
  runApprovePlan(root: string, id: string, editedPlan: string | null): Promise<RunView> {
    return invoke<RunView>('run_approve_plan', { root, id, editedPlan })
  },
  runCancel(root: string, id: string): Promise<RunView> {
    return invoke<RunView>('run_cancel', { root, id })
  },
  /** 执行段的增量回写（Pi 工具环每次工具调用 append 一次 steps；结束回写 output 与 token 数） */
  runPatchSteps(root: string, id: string, patch: RunPatch): Promise<RunView> {
    return invoke<RunView>('run_patch_steps', { root, id, patch })
  },
  /** Claude 执行段（runtime=claude）：阻塞到子进程结束，期间轮询 runGet 看增量步骤 */
  runExecute(root: string, id: string): Promise<RunView> {
    return invoke<RunView>('run_execute', { root, id })
  },
  /** 成果落盘（Verifying → WaitingReview）：沿 research 落盘语义，artifacts 登记 */
  runDeliver(root: string, id: string, title: string, content: string): Promise<RunView> {
    return invoke<RunView>('run_deliver', { root, id, title, content })
  },
  /** 提交反馈（WaitingReview → Completed）；review 原样进 review_json */
  runSubmitReview(root: string, id: string, review: Record<string, unknown>): Promise<RunView> {
    return invoke<RunView>('run_submit_review', { root, id, review })
  },
  /** 经验确认门（Completed → Learned）：确认才落库（md + memories 行），此前零落库 */
  runConfirmMemory(root: string, id: string, memories: MemoryDraft[]): Promise<MemoryView[]> {
    return invoke<MemoryView[]>('run_confirm_memory', { root, id, memories })
  },
  /** 启动清扫：planning / running / verifying → interrupted。返回清扫数 */
  runSweep(root: string): Promise<number> {
    return invoke<number>('run_sweep', { root })
  },
  artifactList(root: string, runId: string | null = null, taskId: string | null = null): Promise<ArtifactView[]> {
    return invoke<ArtifactView[]>('artifact_list', { root, runId, taskId })
  },
  memoryList(root: string, runId: string | null = null): Promise<MemoryView[]> {
    return invoke<MemoryView[]>('memory_list', { root, runId })
  },
  /** Home 视图三块：进行中 Run / 待确认经验 / 最近成果 */
  homeOverview(root: string): Promise<HomeOverview> {
    return invoke<HomeOverview>('home_overview', { root })
  },

  // ---------- Automation MVP（PRD 2026-12-07）：定义校验 / 状态机 / 事件去重全在 Rust（automation.rs） ----------

  workflowCreate(root: string, name: string, definition: WorkflowDefinition): Promise<WorkflowView> {
    return invoke<WorkflowView>('workflow_create', { root, name, definition })
  },
  workflowList(root: string): Promise<WorkflowView[]> {
    return invoke<WorkflowView[]>('workflow_list', { root })
  },
  workflowGet(root: string, id: string): Promise<WorkflowView | null> {
    return invoke<WorkflowView | null>('workflow_get', { root, id })
  },
  workflowPatch(root: string, id: string, patch: WorkflowPatch): Promise<WorkflowView> {
    return invoke<WorkflowView>('workflow_patch', { root, id, patch })
  },
  /** 删除工作流（定义 + 全部运行与节点日志同删，Rust 侧一并清） */
  workflowDelete(root: string, id: string): Promise<true> {
    return invoke<true>('workflow_delete', { root, id })
  },
  /** 手动运行（同步执行完返回；停用的工作流被 Rust 拒绝） */
  workflowRun(root: string, id: string): Promise<WorkflowRunView> {
    return invoke<WorkflowRunView>('workflow_run', { root, id })
  },
  /** 重跑失败 / 中断的运行（自首个未完成节点续跑） */
  workflowRunResume(root: string, runId: string): Promise<WorkflowRunView> {
    return invoke<WorkflowRunView>('workflow_run_resume', { root, runId })
  },
  workflowRunCancel(root: string, runId: string): Promise<WorkflowRunView> {
    return invoke<WorkflowRunView>('workflow_run_cancel', { root, runId })
  },
  /** 审批闸门应答（批准走 next，驳回走 next_false / 取消）；后续节点同步执行完再返回 */
  workflowRunApprove(root: string, runId: string, approved: boolean): Promise<WorkflowRunView> {
    return invoke<WorkflowRunView>('workflow_run_approve', { root, runId, approved })
  },
  workflowRuns(root: string): Promise<WorkflowRunView[]> {
    return invoke<WorkflowRunView[]>('workflow_runs', { root })
  },
  workflowNodeLogs(root: string, runId: string): Promise<NodeLogView[]> {
    return invoke<NodeLogView[]>('workflow_node_logs', { root, runId })
  },
  /** 启动清扫：running → interrupted（审批挂起跨重启保留）。返回清扫数 */
  workflowSweep(root: string): Promise<number> {
    return invoke<number>('workflow_sweep', { root })
  },
  /** 触发历史（events 表倒序，最近 100 条） */
  automationEvents(root: string): Promise<AutomationEventView[]> {
    return invoke<AutomationEventView[]>('automation_events', { root })
  },
  /** T-58 Webhook 调用面（桌面壳 loopback；未就绪 / 非 Electron 壳 reject，UI 据此隐藏入口） */
  automationWebhookInfo(): Promise<{ port: number; url: string }> {
    return invoke<{ port: number; url: string }>('automation_webhook_info')
  },
  /** T-58 触发历史一条事件以相同载荷再触发一次（返回新登记的运行 id） */
  automationEventReplay(root: string, eventId: string): Promise<string[]> {
    return invoke<string[]>('automation_event_replay', { root, eventId })
  },
  /** T-130① 补跑待决清单（视图挂载恢复提示卡）：待决任务 + 名称 */
  automationCatchupPending(root: string): Promise<{ workflow_id: string; name: string }[]> {
    return invoke<{ workflow_id: string; name: string }[]>('automation_catchup_pending', { root })
  },
  /** T-130① 补跑一次（提示卡按钮）：摘待决 + 为目标任务补一条 schedule 运行（登记即转后台执行） */
  automationCatchupRun(root: string, workflowId: string): Promise<string[]> {
    return invoke<string[]>('automation_catchup_run', { root, workflowId })
  },
  /** T-130① 跳过错过的一次到期：摘待决 + 锚点前移（落一条已取消的 schedule 运行） */
  automationCatchupSkip(root: string, workflowId: string): Promise<true> {
    return invoke<true>('automation_catchup_skip', { root, workflowId })
  },
  /** T-130① nova-pi 派发轮的回传（渲染层 pi 工具环跑完 automation 派发的一轮） */
  automationAgentComplete(id: string, ok: boolean, output: string, error: string): Promise<{ resolved: boolean }> {
    return invoke<{ resolved: boolean }>('automation_agent_complete', { id, ok, output, error })
  },

  aiConversations(root: string): Promise<ConversationInfo[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<ConversationInfo[]>('ai_conversations_authed', { root })
  },
  aiMessages(root: string, conversationId: number): Promise<ChatRecord[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<ChatRecord[]>('ai_messages_authed', { root, conversationId })
  },
  aiDeleteConversation(root: string, conversationId: number): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('ai_delete_conversation_authed', { root, conversationId })
  },
  /** /fork（ChatReview PRD §3）：克隆会话（消息/引用/步骤全量）返回新会话 id；原会话保留 */
  aiForkConversation(root: string, conversationId: number): Promise<number> {
    if (!isDesktop) return Promise.reject(new Error('桌面版可用'))
    return invoke<number>('ai_fork_conversation_authed', { root, conversationId })
  },
  /** /compact（ChatReview PRD §3）：前端生成摘要后落库为 role='summary' 行（原消息全保留） */
  aiCompactConversation(root: string, conversationId: number, summary: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('桌面版可用'))
    return invoke<void>('ai_compact_conversation_authed', { root, conversationId, summary })
  },
  /** 会话改标题（PRD 可顺带项） */
  aiRenameConversation(root: string, conversationId: number, title: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('桌面版可用'))
    return invoke<void>('ai_rename_conversation_authed', { root, conversationId, title })
  },
  /** 删除会话里的一条消息（裁定补充节 3：旁注收进轮可删） */
  aiDeleteMessage(root: string, conversationId: number, messageId: number): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('ai_delete_message_authed', { root, conversationId, messageId })
  },
  /**
   * 一轮问答的直接落库（复用 ai_chat_save 命令）：/btw 收进会话用（hits 空、不传 steps/runtime）；
   * T-114 agent 轮末也直走这里（无引用，带 steps 与会话运行时）。Pi 通道轮末由 piRuntime 的 save 走。
   * 返回会话 id（新会话时是新建的 id）。
   */
  aiChatSave(root: string, payload: { question: string; answer: string; conversationId: number | null; runtime?: string | null; steps?: { server: string; tool: string; args: string; ok: boolean; result: string }[] }): Promise<number | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<number | null>('ai_chat_save_authed', {
      save: { root, question: payload.question, answer: payload.answer, hits: [], steps: payload.steps ?? [], conversation_id: payload.conversationId, runtime: payload.runtime ?? null },
    })
  },

  /** 内置向量模型（ADR-048）：是否已下载 + 下载体量 */
  aiLocalModelStatus(): Promise<{ downloaded: boolean; total_bytes: number }> {
    if (!isDesktop) return Promise.resolve({ downloaded: false, total_bytes: 0 })
    return invoke('ai_local_model_status')
  },
  /**
   * 一键下载内置向量模型（约 24 MB）。只在用户显式确认后调用——应用启动与日常使用永不自动下载（ADR-048）。
   * 进度经 `ai-model-download` 事件回传；返回即完成，失败时抛错。
   */
  aiLocalModelDownload(): Promise<{ downloaded: boolean; total_bytes: number }> {
    if (!isDesktop) return Promise.reject(new Error('内置向量模型下载需要桌面版'))
    return invoke('ai_local_model_download')
  },

  /** 删除已下载的内置向量模型两文件（设置页 ⋯ 菜单两步确认后，T-129②）；返回删后状态（downloaded=false） */
  aiLocalModelDelete(): Promise<{ downloaded: boolean; total_bytes: number }> {
    if (!isDesktop) return Promise.reject(new Error('内置向量模型删除需要桌面版'))
    return invoke('ai_local_model_delete')
  },

  // ---------- 插件系统 v0（ADR-052）：安装/卸载/启停 + 按插件 id 隔离的设置存储 ----------

  /** 来源选择对话框：文件夹 / zip（原生对话框，路径不出 WebView 之外） */
  pluginPickFolder(): Promise<string | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<string | null>('plugin_pick_folder')
  },
  pluginPickZip(): Promise<string | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<string | null>('plugin_pick_zip')
  },
  pluginList(): Promise<PluginInfo[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<PluginInfo[]>('plugin_list')
  },
  /** 安装 = 本地导入（目录或 zip）。Rust 侧做清单校验；安装后默认停用，启用走授权 UI */
  pluginInstall(path: string): Promise<PluginManifest> {
    if (!isDesktop) return Promise.reject(new Error('插件安装需要桌面版'))
    return invoke<PluginManifest>('plugin_install', { path })
  },
  pluginUninstall(id: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('plugin_uninstall', { id })
  },
  pluginSetEnabled(id: string, enabled: boolean): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('plugin_set_enabled', { id, enabled })
  },
  pluginStorageGet(id: string, key: string): Promise<unknown> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<unknown>('plugin_storage_get', { id, key })
  },
  pluginStorageSet(id: string, key: string, value: unknown): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('plugin_storage_set', { id, key, value })
  },
  /** 同步账本等宿主内部数据（不经插件桥，插件碰不到这里） */
  pluginDataGet(id: string): Promise<unknown> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<unknown>('plugin_data_get', { id })
  },
  pluginDataSet(id: string, extra: unknown): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('plugin_data_set', { id, extra })
  },
  /** 市场 = GitHub 索引仅展示（Rust 侧拉取，配置常量 URL；本期不做在线装） */
  pluginMarketList(): Promise<MarketEntry[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<MarketEntry[]>('plugin_market_list')
  },
  pluginOpenRepo(url: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('plugin_open_repo', { url })
  },
  /** 随应用分发的可安装包清单（resources/plugins-available；installed = 同 id 已装） */
  pluginAvailableList(): Promise<PluginAvailable[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<PluginAvailable[]>('plugin_available_list')
  },
  /** 从随包资源安装（复用 install_from_dir 校验链；装后默认停用，启用走授权 UI） */
  pluginInstallFromResources(id: string): Promise<PluginManifest> {
    if (!isDesktop) return Promise.reject(new Error('插件安装需要桌面版'))
    return invoke<PluginManifest>('plugin_install_from_resources', { id })
  },

  // ---------- 账号（W3a / ADR-049）：全部 HTTP 在 Rust 侧执行，WebView 不发跨域请求 ----------

  /** 注册成功返回 email_verified（生产态 false → 前端出邮箱验证面板；dev 恒 true） */
  accountRegister(email: string, password: string): Promise<{ email_verified: boolean }> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<{ email_verified: boolean }>('account_register', { email, password })
  },
  /** 登录成功返回 logged_in 态；失败 reject 的是 AccountBackendError（设备超限带 devices） */
  accountLogin(email: string, password: string): Promise<AccountBackendState> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<AccountBackendState>('account_login', { email, password })
  },
  /** 本地登出不被服务端可用性阻塞（ADR-042）：断网也返回 logged_out */
  accountLogout(): Promise<AccountBackendState> {
    if (!isDesktop) return Promise.resolve({ state: 'logged_out', email: null })
    return invoke<AccountBackendState>('account_logout')
  },
  /** 刷新轮换；无令牌或已失效 reject NEED_RELOGIN（设置页静默恢复会话用） */
  accountRefresh(): Promise<AccountBackendState> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_RELOGIN', message: '登录已失效，请重新登录' })
    return invoke<AccountBackendState>('account_refresh')
  },
  accountDevices(): Promise<AccountDevice[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<AccountDevice[]>('account_devices')
  },
  /** 解绑设备，返回解绑后的设备列表 */
  accountUnbind(deviceId: string): Promise<AccountDevice[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<AccountDevice[]>('account_unbind', { deviceId })
  },
  /** 申请注销 → pending_deletion + purge_at（7 天冷静期，可撤销；本地库不受影响） */
  accountDelete(): Promise<DeletionInfo> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<DeletionInfo>('account_delete_account')
  },
  accountCancelDelete(): Promise<AccountBackendState> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<AccountBackendState>('account_cancel_delete')
  },
  /** 纯本地读会话状态，不发网络请求 */
  accountGetState(): Promise<AccountBackendState> {
    if (!isDesktop) return Promise.resolve({ state: 'logged_out', email: null })
    return invoke<AccountBackendState>('account_get_state')
  },
  /** 权益查询（GET /v1/entitlements，Rust 侧 authed_call）；失败 reject（静默 -- 的封装在 lib/account.ts） */
  accountEntitlements(): Promise<Entitlements> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<Entitlements>('account_entitlements')
  },
  /** 免登录解绑·验证码请求（409 设备超限死锁出口；6 位码 10 分钟，dev 态打服务端控制台） */
  accountUnbindRequest(email: string, deviceId: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<void>('account_unbind_request', { email, deviceId })
  },
  accountUnbindConfirm(email: string, deviceId: string, code: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<void>('account_unbind_confirm', { email, deviceId, code })
  },
  /** 密码找回·请求令牌（1 小时有效；服务端响应固定文案不泄露注册状态） */
  accountRecoverRequest(email: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<void>('account_recover_request', { email })
  },
  accountRecoverConfirm(token: string, newPassword: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<void>('account_recover_confirm', { token, newPassword })
  },
  /** 邮箱验证令牌核销（生产态注册流程） */
  accountVerifyEmail(token: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('账号功能需要桌面版'))
    return invoke<void>('account_verify_email', { token })
  },

  // ---------- WebDAV 受控网络桥（ADR-052）：网络 I/O 全在 Rust 侧 ----------

  webdavExec(config: { base_url: string; username: string }, op: WebdavOp): Promise<WebdavResult> {
    if (!isDesktop) return Promise.reject(new Error('WebDAV 同步需要桌面版'))
    return invoke<WebdavResult>('webdav_exec', { config, op })
  },

  // ---- 沙箱插件受控网络桥（ADR-062）：宿主 Rust 代执行，插件零直连（CSP connect-src 'none' 保持） ----

  /** 信息中心抓取（hub_exec：https 限定 + 内网拒绝 + 10MiB/30s 帽） */
  hubExec(url: string): Promise<{ status: number; body: string }> {
    if (!isDesktop) return Promise.reject(new Error('信息中心拉取需要桌面版'))
    return invoke('hub_exec', { url })
  },
  /** PicGo 受控桥（picgo_exec：仅本机 127.0.0.1；heartbeat / upload） */
  picgoExec(config: { server: string }, op: { op: 'heartbeat' } | { op: 'upload'; data_url: string }): Promise<{ status: number; body: string }> {
    if (!isDesktop) return Promise.reject(new Error('PicGo 上传需要桌面版'))
    return invoke('picgo_exec', { config, op })
  },

  // ---------- 官方云同步（W3c / ADR-050）：HTTP 全在 Rust 侧（authed_call 复用），未登录报需登录 ----------

  /** 批量推送（≤100/批）；200 与 409 都返回逐项结果（409 = 批内含 CAS 冲突） */
  cloudSyncPush(root: string, revisions: CloudPushRevision[], idempotencyKey: string): Promise<CloudPushResponse> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke<CloudPushResponse>('cloud_sync_push', { root, revisions, idempotencyKey })
  },
  cloudSyncPull(root: string, cursor?: string): Promise<CloudPullResponse> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke<CloudPullResponse>('cloud_sync_pull', { root, cursor: cursor ?? null })
  },
  cloudSyncState(root: string): Promise<CloudStateResponse> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke<CloudStateResponse>('cloud_sync_state', { root })
  },
  cloudBlobPut(root: string, blobId: string, content: string): Promise<unknown> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke('cloud_blob_put', { root, blobId, content })
  },
  cloudBlobGet(root: string, blobId: string): Promise<string> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke<string>('cloud_blob_get', { root, blobId })
  },
  /** 本库同步账本（`<root>/.nova/cloud-sync.json`）；没有则 null。本地数据：离线可用 */
  cloudLedgerGet(root: string): Promise<unknown> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<unknown>('cloud_ledger_get', { root })
  },
  cloudLedgerSet(root: string, value: unknown): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('cloud_ledger_set', { root, value })
  },
  // ---- 整库同步的文件面（T-121）：非 md 附件经 Rust 直读/直写，不经 JS 文本 IPC ----

  /** 非 md 清单：库根递归 stat（点段/SKIP_DIRS/符号链接外全部文件；.md 由引擎忽略走文本路径） */
  cloudListFiles(root: string): Promise<{ path: string; mtime: number; size: number }[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke('cloud_list_files', { root })
  },
  /** 非 md 内容哈希（Rust blake3 直读文件）+ 字节数 */
  cloudFileHash(root: string, path: string): Promise<{ hash: string; size: number }> {
    if (!isDesktop) return Promise.reject(new Error('云同步需要桌面版'))
    return invoke('cloud_file_hash', { root, path })
  },
  /** 非 md 上传：Rust 直读文件字节 PUT（>100MiB 预检拒绝在 Rust 侧兜底） */
  cloudBlobPutFile(root: string, path: string, blobId: string): Promise<unknown> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke('cloud_blob_put_file', { root, path, blobId })
  },
  /** 非 md 下载：字节直落目标文件（LWW 覆盖语义；原子写） */
  cloudBlobGetToFile(root: string, blobId: string, path: string): Promise<void> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '云同步需要登录：请先在设置中登录账号。' })
    return invoke('cloud_blob_get_to_file', { root, blobId, path })
  },

  // ---------- 分享链接（W4 / ADR-051）：HTTP 全在 Rust 侧，未登录报需登录 ----------

  /** 创建分享（服务端同 path 幂等：已有 active 链接返回同一 id） */
  shareCreate(root: string, path: string): Promise<{ id: string; path: string; status: 'active' }> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '分享需要登录：请先在设置中登录账号。' })
    return invoke('share_create', { root, path })
  },
  /** 查当前 path 的 active 分享（无则 id 为 null） */
  shareStatus(root: string, path: string): Promise<ShareStatusResp> {
    if (!isDesktop) return Promise.resolve({ id: null })
    return invoke<ShareStatusResp>('share_status', { root, path })
  },
  /** 撤销分享（active→revoked 终态不可逆；PRD 文案「该分享链接已撤销。」在面板提示） */
  shareRevoke(root: string, shareId: string): Promise<{ id: string; status: 'revoked' }> {
    if (!isDesktop) return Promise.reject({ code: 'NEED_LOGIN', message: '分享需要登录：请先在设置中登录账号。' })
    return invoke('share_revoke', { root, shareId })
  },

  // ---------- MCP 客户端（N3a / 14 号 §4）：Server 管理、授权与写确认 ----------

  mcpList(): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<McpServerView[]>('mcp_list_servers')
  },
  /** 新增或更新（按 name）；enabled 时保存后自动（重）连接 */
  mcpSaveServer(server: McpServerConfig): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.reject(new Error('MCP 客户端需要桌面版'))
    return invoke<McpServerView[]>('mcp_save_server', { server })
  },
  mcpRemoveServer(name: string): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<McpServerView[]>('mcp_remove_server', { name })
  },
  mcpSetEnabled(name: string, enabled: boolean): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<McpServerView[]>('mcp_set_enabled', { name, enabled })
  },
  /** 失败/降级后的一键重连 */
  mcpConnect(name: string): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<McpServerView[]>('mcp_connect', { name })
  },
  /** 每工具授权：`read` / `write` / `deny`（缺失 = 默认拒绝） */
  mcpSetToolGrant(server: string, tool: string, grant: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('mcp_set_tool_grant', { server, tool, grant })
  },
  /** 写确认弹窗的应答；返回 false = 请求已不在等（超时或已应答） */
  mcpConfirm(requestId: number, approved: boolean, denyForever: boolean): Promise<boolean> {
    if (!isDesktop) return Promise.resolve(false)
    return invoke<boolean>('mcp_confirm', { requestId, approved, denyForever })
  },
  mcpStatus(): Promise<McpSummary> {
    if (!isDesktop) return Promise.resolve({ servers: 0, tools: 0 })
    return invoke<McpSummary>('mcp_status')
  },

  // ---------- MCP 商店（T-129）：外部配置扫描 + 一键导入（凭据 Rust 端直读，不回显明文） ----------

  /** 外部 MCP 配置扫描（~/.claude.json 的 mcpServers + ~/.codex/config.toml 的 mcp_servers） */
  mcpScanExternal(): Promise<McpScan> {
    if (!isDesktop) return Promise.resolve({ candidates: [], errors: [] })
    return invoke<McpScan>('mcp_scan_external')
  },
  /** 导入一条（同名已存在 = 更新连接参数，保留本地授权与启停）；返回刷新后的 Server 列表 */
  mcpImportExternal(source: string, name: string): Promise<McpServerView[]> {
    if (!isDesktop) return Promise.reject(new Error('MCP 导入需要桌面版'))
    return invoke<McpServerView[]>('mcp_import_external', { source, name })
  },

  // ---------- Skills 本地技能（N3b / 14 号 §9 + ADR-052）：文件夹导入、启停、删除 ----------

  /** 来源选择对话框：文件夹（含 SKILL.md 与 manifest.json） */
  skillsPickFolder(): Promise<string | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<string | null>('skills_pick_folder')
  },
  /** 全源技能清单（root = 当前库根：库级 .pi/.agent 目录发现；null = 只回全局与 skills/） */
  skillsList(root?: string | null): Promise<SkillsList> {
    if (!isDesktop) return Promise.resolve({ skills: [], errors: [] })
    return invoke<SkillsList>('skills_list', { root: root ?? null })
  },
  /** 跨库技能同步（T-61）：全局已启用的用户技能复制进 <root>/.nova/skills/（已有副本不覆盖），返回新同步 id */
  skillsSyncVault(root: string): Promise<string[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<string[]>('skills_sync_vault', { root })
  },
  /** 安装 = 本地文件夹导入；安装后即启用（面板可直接选到） */
  skillsInstall(path: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('技能安装需要桌面版'))
    return invoke<void>('skills_install', { path })
  },
  skillsSetEnabled(id: string, enabled: boolean): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('skills_set_enabled', { id, enabled })
  },
  skillsUninstall(id: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('skills_uninstall', { id })
  },

  // ---------- 技能新增/编辑（T-110 copy-on-edit）：编辑落 <库>/.nova/skills/ 用户副本 ----------

  /** 点「编辑」：内置/已装技能 → 库级用户副本（已有副本直接返回同一路径，幂等），返回副本目录 */
  skillsEditCopy(root: string, id: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('技能编辑需要桌面版'))
    return invoke<string>('skills_edit_copy', { root, id })
  },
  /** 副本内文件清单（相对路径，SKILL.md / manifest.json / prompts/*） */
  skillsFiles(root: string, id: string): Promise<string[]> {
    if (!isDesktop) return Promise.reject(new Error('技能编辑需要桌面版'))
    return invoke<string[]>('skills_files', { root, id })
  },
  skillsReadFile(root: string, id: string, rel: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('技能编辑需要桌面版'))
    return invoke<string>('skills_read_file', { root, id, rel })
  },
  /** 保存副本内文件：SKILL.md 缺 frontmatter/name 时 Rust 拒绝（reject，不落盘） */
  skillsWriteFile(root: string, id: string, rel: string, content: string): Promise<void> {
    if (!isDesktop) return Promise.reject(new Error('技能编辑需要桌面版'))
    return invoke<void>('skills_write_file', { root, id, rel, content })
  },
  /** 新建技能：模板骨架落 <库>/.nova/skills/<新id>，返回新 id */
  skillsNew(root: string, name: string, description: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('技能新建需要桌面版'))
    return invoke<string>('skills_new', { root, name, description })
  },
  /** 弃用副本跟新版：删库级副本，load 回落内置/原版 */
  skillsDiscardCopy(root: string, id: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('skills_discard_copy', { root, id })
  },
  /** 内置包版本是否高于库级副本（「有新版」徽标） */
  skillsNewerVersion(root: string, id: string): Promise<boolean> {
    if (!isDesktop) return Promise.resolve(false)
    return invoke<boolean>('skills_newer_version', { root, id })
  },

  // ---------- 技能商店（T-129）：外部技能目录扫描 + 一键导入 ----------

  /** 外部技能扫描（~/.claude/skills、~/.agents/skills、~/.codex/skills；候选不含正文） */
  skillsScanExternal(): Promise<SkillsScan> {
    if (!isDesktop) return Promise.resolve({ candidates: [], errors: [] })
    return invoke<SkillsScan>('skills_scan_external')
  },
  /** 批量导入（单导传一项）：重复导入 = 整目录覆盖更新；返回新导入 id 与逐条失败文案 */
  skillsImport(paths: string[]): Promise<SkillsImported> {
    if (!isDesktop) return Promise.resolve({ imported: [], errors: [] })
    return invoke<SkillsImported>('skills_import', { paths })
  },

  // ---------- 回收站（B11）：.trash 的列出 / 恢复 / 彻底删除 / 清空 ----------

  /** 列出回收站全部条目（.trash 内相对路径；mtime 秒 = 删除时保留的最后修改时间） */
  trashList(root: string): Promise<TrashEntry[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke<TrashEntry[]>('trash_list', { root })
  },
  /** 恢复到原相对路径；目标重名自动追加「 2」，返回实际落点 */
  trashRestore(root: string, path: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('回收站在桌面版可用'))
    return invoke<string>('trash_restore', { root, path })
  },
  /** 彻底删除单条（不可逆；调用方负责二次确认） */
  trashPurge(root: string, path: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('trash_purge', { root, path })
  },
  /** 清空回收站，返回删除的条目数 */
  trashClear(root: string): Promise<number> {
    if (!isDesktop) return Promise.resolve(0)
    return invoke<number>('trash_clear', { root })
  },
  // ---------- Agent 任务（T-76：派活给 claude/codex CLI，只读白名单；产物经 Diff 确认后唯一落盘） ----------

  /** 发起任务：登记 running 立即返回快照；步骤/终态走 `agent-task` 通知行（onAgentTask）。
   *  runtime 缺省 claude（T-56：codex 未安装由 agent_detect 先行置灰）。超时缺省 Rust 侧 600 看门狗。
   *  origin：task = 派活卡（缺省）；chat = T-114 对话级轮次（事件只进 transcript）。
   *  conversationId（T-119，chat 轮）：会话 id——外部运行时由 Rust 据此读写恢复锚（连续会话） */
  agentSpawn(root: string, task: string, timeoutSecs?: number, runtime = 'claude', origin: 'task' | 'chat' = 'task', conversationId?: number | null): Promise<AgentTaskView> {
    if (!isDesktop) return Promise.reject(new Error('派活功能需要桌面版'))
    return invoke<AgentTaskView>('agent_spawn', { root, task, timeoutSecs: timeoutSecs ?? null, runtime, origin, conversationId: conversationId ?? null })
  },
  /** 适配器可用性探测（CLI --version 退出码）：派活卡据此把未安装的适配器置灰并提示 */
  async agentDetect(runtime: string): Promise<{ runtime: string; ok: boolean; message: string }> {
    if (!isDesktop) return { runtime, ok: false, message: '适配器探测需要桌面版' }
    return invoke('agent_detect', { runtime })
  },
  /** 系统 agent 扫描（T-114）：并发探测 `--version`（1.5s 超时），结果落 settings 后回传。
   *  首扫默认全启用、系统 pi 在场则默认运行时 = pi；重扫保留既有启停 */
  agentScan(): Promise<{ found: AgentFound[]; enabled: string[]; default: string | null }> {
    if (!isDesktop) return Promise.resolve({ found: [], enabled: [], default: null })
    return invoke('agent_scan')
  },
  /** 会话级运行时（T-114）：切换即存；null = 跟随设置默认 */
  aiConversationRuntime(root: string, conversationId: number, runtime: string | null): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke('ai_conversation_runtime_authed', { root, conversationId, runtime })
  },
  /** 会话的外部 agent 恢复锚（T-119）：agentSessionId 在场 = 回写；缺省 = 查询现值。
   *  首轮新会话（spawn 时 id 未落库）由前端在 aiChatSave 建会话后补写本轮锚 */
  aiConversationAgentSession(root: string, conversationId: number, agentSessionId?: string | null): Promise<string | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<string | null>('ai_conversation_agent_session', { root, conversationId, agentSessionId: agentSessionId ?? null })
  },

  // ---------- 消息通道（T-107 A1）：渠道档案与凭据面；凭据永不回显 ----------

  /** 通道清单（含连接状态投影；configured 只报有无，不回显凭据明文） */
  msgChannels(): Promise<{ channels: MsgChannelView[] }> {
    if (!isDesktop) return Promise.resolve({ channels: [] })
    return invoke('msg_channels')
  },
  /** 新增/更新通道档案；credentials 在场才写钥匙串（省略 = 保留已存凭据），不完整凭据后端按渠道口径拒绝（wecom 三件 / 其余两件） */
  msgChannelUpsert(channel: Partial<ChannelConfig> & { kind: string }, credentials?: Partial<MsgCredDraft>): Promise<{ channels: MsgChannelView[] }> {
    if (!isDesktop) return Promise.reject(new Error('消息通道需要桌面版'))
    return invoke('msg_channel_upsert', { channel, credentials: credentials ?? null })
  },
  /** 删除通道：连接线程停止 + 钥匙串随档清 */
  msgChannelDelete(id: string): Promise<{ channels: MsgChannelView[] }> {
    if (!isDesktop) return Promise.resolve({ channels: [] })
    return invoke('msg_channel_delete', { id })
  },
  /** 测试连接：一次轻量凭据校验往返（不建长连接），结果 {ok, message} */
  msgChannelTest(id: string): Promise<{ ok: boolean; message: string }> {
    if (!isDesktop) return Promise.resolve({ ok: false, message: '测试连接需要桌面版' })
    return invoke('msg_channel_test', { id })
  },
  /** 启停通道：立即对账连接线程（停用 = 断开；启用 = 无凭据则零网络等待） */
  msgChannelToggle(id: string, enabled: boolean): Promise<{ channels: MsgChannelView[] }> {
    if (!isDesktop) return Promise.resolve({ channels: [] })
    return invoke('msg_channel_toggle', { id, enabled })
  },
  /** 入站会话列表（消息通道视图）：按最近消息排序，分页 */
  msgInboundList(root: string, limit = 50, offset = 0): Promise<MsgPeerView[]> {
    if (!isDesktop) return Promise.resolve([])
    return invoke('msg_inbound_list', { root, limit, offset })
  },
  /** 入站认领（多窗口去重）：true = 由本窗口负责跑 AI 环 */
  msgInboundClaim(root: string, eventId: string): Promise<boolean> {
    if (!isDesktop) return Promise.resolve(false)
    return invoke<{ claimed: boolean }>("msg_inbound_claim", { root, eventId }).then(r => r.claimed)
  },
  /** 回复发回渠道（AI 环收尾；载荷只有回复文本本身） */
  msgReply(root: string, channelId: string, conversationId: number, text: string): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke('msg_reply', { root, channelId, conversationId, text })
  },
  /** 任务快照（未知 id 回 null）：重挂载恢复 / 事件迟到的兜底查询 */
  agentStatus(root: string, id: string): Promise<AgentTaskView | null> {
    if (!isDesktop) return Promise.resolve(null)
    return invoke<AgentTaskView | null>('agent_status', { root, id })
  },
  /** 停止任务：杀子进程；终态由 Rust 执行线程统一收口为 killed。返回是否确有运行中的子进程被停 */
  agentKill(root: string, id: string): Promise<boolean> {
    if (!isDesktop) return Promise.resolve(false)
    return invoke<boolean>('agent_kill', { root, id })
  },
  /** 产物落盘（DiffView 全确认后的唯一写盘通道）：返回库内相对路径 */
  agentSaveResult(root: string, title: string, content: string): Promise<string> {
    if (!isDesktop) return Promise.reject(new Error('派活功能需要桌面版'))
    return invoke<string>('agent_save_result', { root, title, content })
  },

  /** 反馈提交（T-106）：入本地 outbox 即回，离线由 Rust 侧定时自动补送 */
  /** 提交反馈：联系方式选填（T-117），空串 = 载荷不含该字段 */
  feedbackSubmit(content: string, contactName = '', contactEmail = ''): Promise<void> {
    if (!isDesktop) return Promise.resolve()
    return invoke<void>('feedback_submit', { content, contactName, contactEmail })
  },
}

/** 可见类型文件预览数据（与 vault.rs 的 VisibleFile 对应；data = base64） */
export interface VisibleFileData {
  name: string
  kind: 'image' | 'pdf' | 'txt' | 'docx' | 'xlsx'
  mime: string
  size: number
  data: string
}

/** 回收站条目（与 vault.rs 的 TrashEntry 对应；ts-rs 生成，勿手改） */
import type { TrashEntry } from './generated/TrashEntry'
export type { TrashEntry }

/** 订阅内置向量模型的下载进度事件；非桌面版返回空的退订函数 */
export function onAiModelEvent(handler: (payload: AiModelEvent) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<AiModelEvent>('ai-model-download', event => handler(event.payload))
}

/** 订阅知识库事件；非桌面版返回空的退订函数 */
export function onVaultEvent(name: VaultEventName, handler: (payload: VaultEventPayload) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<VaultEventPayload>(name, event => handler(event.payload))
}

/** 入站渠道消息事件（`msg-inbound`，T-107）：负载只带会话与来源信息，AI 环由前端现有管线跑 */
export interface MsgInboundEvent {
  root: string
  channel_id: string
  channel_name: string
  kind: string
  peer: string
  sender: string
  text: string
  /** 渠道侧消息 id：认领去重键（同会话第二条消息靠它重新认领） */
  event_id: string
  conversation_id: number
  /** 会话 runtime 列值（null = 跟随设置默认；前端 resolveRuntime 解析） */
  runtime: string | null
}

/** 订阅入站渠道消息；非桌面版返回空的退订函数 */
export function onMsgInbound(handler: (payload: MsgInboundEvent) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<MsgInboundEvent>('msg-inbound', event => handler(event.payload))
}

/** 写类 MCP 调用的确认弹窗事件（`mcp-confirm`）；批准/拒绝经 `backend.mcpConfirm` 应答 */
export function onMcpConfirm(handler: (payload: McpConfirmEvent) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<McpConfirmEvent>('mcp-confirm', event => handler(event.payload))
}

/** MCP Server 状态机变化（`mcp-state`）：设置页刷新徽章用 */
export function onMcpState(handler: (payload: { name: string; state: string; detail?: string }) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<{ name: string; state: string; detail?: string }>('mcp-state', event => handler(event.payload))
}

/** 自动更新事件（T-169 `nova:update-auto`，main 每日检查/自动下载广播）：启动提示与设置页更新行消费 */
export interface UpdateAutoEvent {
  phase: 'found' | 'downloading' | 'progress' | 'downloaded' | 'failed'
  version?: string
  rid?: number
  percent?: number
}

/** 订阅自动更新事件 */
export function onUpdateAuto(handler: (payload: UpdateAutoEvent) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<UpdateAutoEvent>('nova:update-auto', event => handler(event.payload))
}

/** 技能清单变化（`skills-changed`，装/停/卸后 Rust 广播）：AI 坞 `/` 补全面板即时重建 */
export function onSkillsChanged(handler: () => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen('skills-changed', () => handler())
}


/** Automation 事件推送（`automation-event`：事件入库 / 运行状态变化），自动化视图据此刷新 */
export function onAutomationEvent(handler: (payload: { root: string; type?: string }) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<{ root: string; type?: string }>('automation-event', event => handler(event.payload))
}
/** T-130① 补跑提示卡（`automation-catchup`：启动扫描发现应用关闭期间错过的定时任务） */
export function onAutomationCatchup(handler: (payload: { root: string; workflow_id: string; name: string }) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<{ root: string; workflow_id: string; name: string }>('automation-catchup', event => handler(event.payload))
}

/** T-130① nova-pi 派发请求（`workflow-agent-request`：automation 的 agent_execute 节点交
 * 前端 piRuntime 工具环执行一轮；automationAgent.ts 的全局驱动据此接活） */
export function onAutomationAgentRequest(handler: (payload: { id: string; root: string; goal: string; thinking?: string }) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<{ id: string; root: string; goal: string; thinking?: string }>('workflow-agent-request', event => handler(event.payload))
}

/** Agent 任务事件（`agent-task`：步骤流 + 终态收口），派活运行卡据此实时推进 */
export function onAgentTask(handler: (payload: AgentTaskEvent) => void): Promise<UnlistenFn> {
  if (!isDesktop) return Promise.resolve(() => {})
  return listen<AgentTaskEvent>('agent-task', event => handler(event.payload))
}

/** 浏览器演示回退：内存搜索（子串匹配 + 截断 snippet；-排除词按标题/正文剔除） */
function demoSearch(query: string, excl: string[] = []): SearchHit[] {
  const q = query.trim().replace(/"/g, '').toLowerCase()
  if (!q) return []
  const ex = excl.map(e => e.trim().toLowerCase()).filter(Boolean)
  const out: SearchHit[] = []
  for (const n of demo.list()) {
    const body = demo.read(n.path)
    const lower = body.toLowerCase()
    const title = n.title.toLowerCase()
    const i = lower.indexOf(q)
    if ((i >= 0 || title.includes(q)) && !ex.some(e => lower.includes(e) || title.includes(e))) {
      const snippet = i >= 0 ? body.slice(Math.max(0, i - 20), i + 70) : body.slice(0, 70)
      out.push({ path: n.path, title: n.title, snippet, score: 0, offset: Math.max(0, i), term: i >= 0 ? body.slice(i, i + q.length) : '' })
    }
    if (out.length >= 20) break
  }
  return out
}

/** 浏览器演示回退：从演示笔记解析节点与边 */
function demoGraph(): GraphData {
  const notes = demo.list()
  const idByPath = new Map<string, number>()
  const nodes: GraphNode[] = notes.map((n, i) => {
    idByPath.set(n.path, i + 1)
    return {
      id: i + 1,
      path: n.path,
      title: n.title,
      group: n.path.split('/')[0] ?? '',
      // 秒（与 Rust notes.mtime 同单位）；标签取正文行内 #标签，与 index::TAG_RE 同语义
      mtime: Math.round(n.mtime / 1000),
      tags: [...new Set([...demo.read(n.path).matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)].map(m => m[1]).filter(t => !/^\d+$/.test(t)))],
    }
  })
  const edges: GraphEdge[] = []
  const seen = new Set<string>()
  const danglingIds = new Map<string, number>()
  notes.forEach(n => {
    const src = idByPath.get(n.path)!
    for (const m of demo.read(n.path).matchAll(/\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]/g)) {
      const target = m[1].trim()
      const dstPath =
        notes.find(x => x.title === target)?.path ?? notes.find(x => x.path === target)?.path
      const dst = dstPath
        ? idByPath.get(dstPath)!
        : (() => {
            // 悬空链接：目标不存在，假节点（负 id）与 Rust get_graph 同语义
            let id = danglingIds.get(target)
            if (id === undefined) {
              id = -danglingIds.size - 1
              danglingIds.set(target, id)
              nodes.push({ id, path: target, title: target, group: '', dangling: true, mtime: 0, tags: [] })
            }
            return id
          })()
      const key = [src, dst].sort((a, b) => a - b).join('-')
      if (seen.has(key) || src === dst) continue
      seen.add(key)
      edges.push({ src, dst })
    }
  })
  return { nodes, edges }
}

/** 演示笔记的正文快照，供 links.ts 的解析器使用（与 Rust get_note_info 同语义） */
function demoSources(): { path: string; title: string; content: string }[] {
  return demo.list().map(n => ({ path: n.path, title: n.title, content: demo.read(n.path) }))
}

/** 演示模式的局部图谱裁剪（与 Rust get_local_graph 同语义）：BFS 取 depth 跳、同层按全库度数、上限 max */
function demoLocalGraph(graph: GraphData, meId: number, depth: number, max: number): LocalGraphData {
  const adj = new Map<number, number[]>()
  const degree = new Map<number, number>()
  const push = (a: number, b: number) => {
    const list = adj.get(a) ?? []
    if (!adj.has(a)) adj.set(a, list)
    list.push(b)
    degree.set(a, (degree.get(a) ?? 0) + 1)
  }
  for (const e of graph.edges) {
    push(e.src, e.dst)
    push(e.dst, e.src)
  }
  const neighbors = (id: number) => {
    const seen = new Set<number>()
    const out: number[] = []
    for (const n of adj.get(id) ?? []) if (!seen.has(n)) (seen.add(n), out.push(n))
    return out
  }
  let frontier = [meId]
  const near = new Set<number>([meId])
  const ranked: number[] = []
  for (let d = 0; d < depth; d++) {
    const next: number[] = []
    for (const id of frontier) {
      const ns = neighbors(id).filter(x => !near.has(x) && x !== meId)
      ns.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0))
      for (const n of ns) {
        if (near.has(n)) continue
        near.add(n)
        ranked.push(n)
        next.push(n)
      }
    }
    frontier = next
  }
  const ids = new Set<number>(ranked.slice(0, max))
  ids.add(meId)
  return {
    nodes: graph.nodes.filter(n => ids.has(n.id)),
    edges: graph.edges.filter(e => ids.has(e.src) && ids.has(e.dst)),
    omitted: Math.max(0, near.size - 1 - (ids.size - 1)),
  }
}

/** 浏览器演示回退：标签 → 含该标签的笔记 */
function demoTagIndex(): Record<string, NoteRef[]> {
  const index: Record<string, NoteRef[]> = {}
  for (const n of demo.list()) {
    for (const tag of parseDemo(n.path, demo.read(n.path)).tags) {
      ;(index[tag] ??= []).push({ path: n.path, title: n.title })
    }
  }
  return index
}

/** 浏览器演示回退：全库标签计数（含该标签的笔记数） */
function demoTagCounts(): TagCount[] {
  return Object.entries(demoTagIndex())
    .map(([tag, notes]) => ({ tag, count: notes.length }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

// ---------- B5（S18）追加：语义检索的取消标记。只追加函数，上方既有行不动 ----------

let semanticGen = 0

/**
 * 带取消标记的语义检索：结果返回时若已有更新的查询（或 aiRetrieveCancel 被调过），
 * 改抛 'cancelled'，过期结果不会交给调用方。配合 lib/semantic.ts 的单飞门使用。
 */
export function aiRetrieveCancellable(root: string, query: string, k?: number): Promise<ChunkHit[]> {
  const gen = ++semanticGen
  return backend.aiRetrieve(root, query, k).then(
    r => {
      if (gen !== semanticGen) throw new Error('cancelled')
      return r
    },
    e => {
      if (gen !== semanticGen) throw new Error('cancelled')
      throw e
    },
  )
}

/** 取消在途的语义检索：作废其结果（关闭面板 / 换库时调用），请求本身照常完成但结果被丢弃 */
export function aiRetrieveCancel(): void {
  semanticGen++
}

/**
 * 追加（B3 / V2 漏斗）：带 err_code 的模型列表测试，与 `backend.aiListModels` 调同一命令，
 * 多回一个 `code` 冻结枚举（ai_config_test 埋点用；不含 URL、Key 与错误原文）。
 */
export function aiListModelsCoded(params?: { connection_id?: string; base_url?: string; chat_model?: string; api_protocol?: ApiProtocol; api_key?: string }): Promise<{ ok: boolean; models: string[]; error: string | null; code: string | null }> {
  if (!isDesktop) return Promise.resolve({ ok: false, models: [], error: '浏览器预览不可用', code: null })
  return invoke('ai_list_models', { ...params })
}
/** 沙箱可安装包（T-121 ④d：resources/plugins-available 里的一份，装后从清单消失） */
export interface PluginAvailable {
  id: string
  name: string
  version: string
  description: string
  installed: boolean
}
