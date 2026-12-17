//! 设置：整对象读写一个 JSON 文件。目录取环境变量 `NOVA_HOME`，没有则用 Tauri 配置目录。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use tauri::Manager;

use crate::notes;
use crate::state;
use crate::util::{lock, now_secs, safe_join, Res};

const DEFAULT_MODE: &str = "journal";
const DEFAULT_THEME: &str = "system";
const DEFAULT_JOURNAL_FOLDER: &str = "journal";
const DEFAULT_PAGES_FOLDER: &str = "pages";
/// 项目卡文件夹（T-162 / PRD 2026-12-16）：项目 = 这下面的 md 卡
const DEFAULT_PROJECTS_FOLDER: &str = "projects";
const DEFAULT_TEMPLATES_FOLDER: &str = "templates";
const MAX_RECENT: usize = 10;

/// 读写共用一把锁：`set_settings` 的整对象保存与 `remember_vault` 的读改写不会互相覆盖
static LOCK: Mutex<()> = Mutex::new(());

/// 与 `backend.ts` 的 `AppSettings` 一一对应（snake_case）。缺失字段取默认值。
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// 最近打开的知识库，最近的在前，最多 10 条
    pub recent_vaults: Vec<String>,
    pub last_vault: Option<String>,
    /// 文档组织模式：`journal`（日志流）/ `vault`（知识库）
    pub mode: String,
    /// 主题：`light` / `dark` / `system`
    pub theme: String,
    pub journal_folder: String,
    pub pages_folder: String,
    /// 项目卡文件夹（T-162）：项目卡 md 的落点，识别与列表都扫这里
    pub projects_folder: String,
    /// 日志模板（T-118⑥，T-120 消费）：日志笔记（YYYY-MM-DD.md）创建时套用的库内 .md 模板，
    /// 值为库内相对路径；默认 None，sanitize 空 / 非法值归 None（未配置）
    pub journal_template: Option<String>,
    /// 模板文件夹（T-118⑥，T-120 消费）：插入模板 / 新建笔记选模板扫描的库内相对目录；
    /// 默认 "templates"，sanitize 空 / 非法值回填
    pub templates_folder: String,
    /// 各知识库上次打开的文档：root → path
    pub last_doc: HashMap<String, String>,
    pub sidebar_width: f64,
    pub panel_width: f64,
    /// 在文档顶部显示属性（打磨轮 2 ②）：开启时 frontmatter chips 呈现在正文最上方，默认关
    pub show_props_top: bool,
    /// 快捷键自定义（打磨轮 W4 / `23` §7.2）：命令 id → 键位串；缺失 id 用内置默认
    pub shortcuts: HashMap<String, String>,
    /// 重要版本标记（C8④）：`root|path` → 加星标的版本 id；版本清理后的残留 id 无害
    pub version_stars: HashMap<String, Vec<i64>>,
    /// 收藏（打磨 4 A1）：库根 → 收藏的库内路径（.md 文件）；改名/删除的清理在前端做
    pub favorites: HashMap<String, Vec<String>>,
    /// 会话已读时刻（T-171）：`${root}|${会话id}` → 最近打开的 epoch 秒；前端会话列表「完成未读」绿点判定
    pub ai_read_at: HashMap<String, i64>,
    /// 账号域（W3a / ADR-049）：官方云 API 地址
    pub account: AccountSettings,
    /// MCP 客户端（N3a）：只由 `mcp::*` 命令读写，`set_settings` 的整对象保存原样保留（见 set）
    pub mcp: crate::mcp::McpSettings,
    /// AI 坞宽度（打磨六波 2026-12-04）：280–600，右栏拖宽随设置落盘
    pub ai_width: f64,
    /// 删除方式（六项打磨 2026-12-06）：`trash`（默认，进 .trash 可还原）/ `permanent`（物理删除）
    pub delete_mode: String,
    /// 删除二次确认（六项打磨，与删除方式正交）：默认开；关 + trash = 单击直接进回收站
    pub delete_confirm: bool,
    /// 文件树可见类型（六项打磨）：枚举子集 {image,pdf,txt,docx,xlsx}；只影响树展示与预览，
    /// 索引 / 搜索 / 图谱 / 双链仍 md-only。默认 image + pdf + txt
    pub visible_types: Vec<String>,
    /// 官方插件启停（ADR-056 / 33 规范 §4）：插件 id → false = 停用；缺省 = 启用（bundled 默认启用，
    /// 落盘只存停用项）。官方插件 id 清单见 OFFICIAL_PLUGIN_IDS
    pub official_plugins: HashMap<String, bool>,
    /// 双链书写格式（ADR-058）：`wiki`（默认）/ `md`。仅影响 [[ 补全与内链插入的产出格式；
    /// 解析永远双格式兼容
    pub link_format: String,
    /// 粘贴图片策略（ADR-058 / FEATURES EDIT-MEDIA-01；2026-12-09 修订：「内联」档撤除，只余本地目录引用）：
    /// `local`（默认）/ `picgo`（图床，本波禁用置灰）
    pub paste_image_policy: String,
    /// 图片存储目录（波 C 裁定 2026-12-09）：粘贴/拖入图片落盘的库内相对目录。缺省 `attachments`
    /// （沿 ADR-058 语义，存量引用零迁移）；sanitize_folder 校验，非法回落缺省
    pub image_dir: String,
    /// 标签组布局持久化（对话交互骨架 PRD 2026-12-08）：库根 → 标签条布局（主列/右列键序 + 活动键）。
    /// 会话标签存 `convid/<id>`；键的校验与摘除在前端 restoreLayout（Rust 原样存取）
    pub tab_layout: HashMap<String, TabLayout>,
    /// 知识库列1 面板（PRD §1 字段表）：files/log/star（搜索改全局弹窗后不再是列1 面板，旧值 search 回落 files）；
    /// files 态才显示文件树五小图标工具条
    pub left_pane: String,
    /// 网页打开方式（链接路由 PRD §0.7 / REBUILD-PLAN v2 阶段 1 裁定：阅读视图退役）：
    /// `browser`（默认，应用内浏览器标签）/ `system`（系统浏览器）；openLink 消费。
    /// 旧库存量 `reader` 值随未知值回落 browser（阅读视图已不存在）
    pub open_links_in: String,
    /// AI 连接（凭据/模型分离 T-109）：端点凭据层（base_url + 协议），一条连接挂 N 条模型条目；
    /// Key 按连接 id 分存系统钥匙串（`ai/mod.rs`），不进配置文件
    pub ai_connections: Vec<AiConnection>,
    /// 模型条目：chat（对话）/ embed（向量），各挂一条连接；thinking/ctx_limit 按 chat 条目
    pub ai_models: Vec<AiModelEntry>,
    /// 活跃对话模型条目 id；sanitize 保证指向现存 chat 条目（失效回落首个 chat，无 chat = 空）
    pub active_chat_model_id: String,
    /// 活跃向量模型条目 id；None = 用内置本地向量模型（可空语义）
    pub active_embed_model_id: Option<String>,
    /// 遗留输入（多模型档案制 2026-12-09 → T-109 分离）：只被迁移消费，sanitize 清空后不再落盘
    pub ai_profiles: Vec<AiProfile>,
    pub active_profile_id: String,
    /// 编辑器偏好（条 12）：正文字号 px（12–28，默认 17）、行高倍数（1.2–3.0，默认 1.85）、
    /// 字体族（空 = 内置栈；自定义值原样作 CSS font-family，沿 --nova-* token 应用）
    pub editor_font_size: f64,
    pub editor_line_height: f64,
    pub editor_font_family: String,
    /// 编辑器偏好（T-42）：插入链接 / 图片对话框内输入地址时下方实时渲染预览。默认关
    pub editor_dialog_preview: bool,
    /// 自动更新（条 17/18）：启动静默检查 + 设置「关于」手动检查；下载安装走 tauri-plugin-updater。
    /// 默认开；检查失败（无发布产物 404 / 网络不通）按「已是最新」静默，零弹错
    pub auto_update: bool,
    /// 更新源（2026-12-11）：`github`（默认）/ `gitee`（国内镜像）。Electron 壳按它动态切
    /// electron-updater feed（generic provider，latest.yml 与安装包同 tag 目录）；缺省/未知值回落 github
    pub update_source: String,
    /// 自动安装（T-169）：发现的更新自动后台下载，完成后退出/重启时静默安装并拉起新版。
    /// 默认开；关 = 只检查提示，下载安装走「关于」手动流程
    pub auto_update_install: bool,
    /// 图谱缓存预热（容量门③遗留）：索引收口后后台预热 top 图缓存，首次打开图谱即命中。默认开
    pub graph_prewarm: bool,
    /// 系统 agent 扫描结果（T-114）：agent_scan 命令写入（并发探测 `--version`），重新扫描覆盖
    pub agents_found: Vec<crate::agent_gateway::AgentFound>,
    /// 启用的系统 agent id（sanitize 保证 ⊆ agents_found）；空 = 全走内置 pi
    pub agents_enabled: Vec<String>,
    /// 默认运行时（会话 runtime 列 NULL 时跟随）；None = 内置 pi-sdk。必须在 agents_enabled 里
    pub agent_default_runtime: Option<String>,
    /// 消息通道（T-107）：用户自配的 IM 机器人档案清单；凭据在钥匙串（msg-key:<id>）
    pub channels: Vec<ChannelConfig>,
    /// 消息归档（T-163）：每轮对话按 peer 转录进库根 消息/ 下的 md 笔记。默认关（PRD §4）
    pub messaging_archive_enabled: bool,
}


/// 遗留输入（多模型档案制 2026-12-09 → 凭据/模型分离 T-109）：只在 sanitize 的迁移里消费，
/// 读入即拆成「连接 + chat/embed 条目」并清空（连接 id 沿用档案 id，钥匙串 ai-key:<id> 零迁移）。
/// 旧单配置经 read_file 的迁移落成首个档案（id 固定 `default`，旧 Key 走钥匙串 fallback，
/// 见 ai::key_for_profile）
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub chat_model: String,
    pub embed_model: String,
    /// 接口协议：openai（默认）/ anthropic（字符串 + sanitize 校验——未知值回落 openai，
    /// 不让枚举反序列化炸掉整份 settings.json）
    pub api_protocol: String,
    /// 思考深度：off / low / mid / high（对话请求按档透传 reasoning；供应商不支持时客户端侧降级）
    pub thinking: String,
    /// 会话历史窗口的字符上限（超限裁旧留新，piRuntime::trimHistory）；0 = 不裁剪
    pub ctx_limit: u32,
}

impl Default for AiProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            chat_model: String::new(),
            embed_model: String::new(),
            api_protocol: String::new(),
            thinking: "off".to_string(),
            ctx_limit: 0,
        }
    }
}

/// 一条模型连接（凭据/模型分离 T-109）：端点凭据层——base_url + 接口协议，一条连接挂 N 条
/// 模型条目。Key 不在这里——按连接 id（alias）分存系统钥匙串（`ai/mod.rs`）；旧档案经 sanitize
/// 迁移落成连接（id 沿用档案 id，钥匙串 Key 零迁移）
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiConnection {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// 接口协议：openai（默认）/ anthropic（字符串 + sanitize 校验——未知值回落 openai，
    /// 不让枚举反序列化炸掉整份 settings.json）
    pub api_protocol: String,
}

impl Default for AiConnection {
    fn default() -> Self {
        Self { id: String::new(), name: String::new(), base_url: String::new(), api_protocol: String::new() }
    }
}

/// 一条模型条目（T-109）：挂在某条连接下的一个模型——chat（对话）或 embed（向量）。
/// 凭据都在连接上；thinking/ctx_limit 只有 chat 条目消费
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AiModelEntry {
    pub id: String,
    /// 所属连接 id；sanitize 剔除指向不存在连接的条目
    pub connection_id: String,
    /// chat = 对话 / embed = 向量；未知值回落 chat
    pub kind: String,
    pub model: String,
    /// 思考深度（chat 条目随对话请求透传 reasoning）：off / low / mid / high；未知值回落 off
    pub thinking: String,
    /// 会话历史窗口的字符上限（超限裁旧留新，piRuntime::trimHistory）；0 = 不裁剪
    pub ctx_limit: u32,
}

impl Default for AiModelEntry {
    fn default() -> Self {
        Self {
            id: String::new(),
            connection_id: String::new(),
            kind: "chat".to_string(),
            model: String::new(),
            thinking: "off".to_string(),
            ctx_limit: 0,
        }
    }
}

/// 一份标签条布局：与前端 `lib/tabLayout.ts` 的落盘形状一致（`backend.ts` 的 `TabLayout`）
#[derive(TS, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TabLayout {
    pub tabs: Vec<String>,
    pub active: Option<String>,
    pub split: Vec<String>,
    pub split_active: Option<String>,
}

/// bundled 官方插件 id（ADR-056；与前端 `lib/pluginRegistry.ts` 目录一致；Learning 已移除 T-105）
pub const OFFICIAL_PLUGIN_IDS: [&str; 3] = ["official.projects", "official.automation", "official.messaging"];

/// 一条消息通道（T-107 A1）：用户自配的 IM 机器人凭据档案。凭据（app_id/app_secret）不进
/// 设置文件——按通道 id 分存系统钥匙串（`messaging.rs` 的 `msg-key:<id>` 口径），删除通道时随档清
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChannelConfig {
    pub id: String,
    /// 渠道类型：feishu / qq / wecom（T-163 收敛后三类；mp/wxpersonal 为遗留停用标注位）
    pub kind: String,
    pub name: String,
    pub enabled: bool,
    pub created_at: i64,
    /// 最近一次收到入站消息的时间（后台线程登记；None = 从未）
    pub last_active_at: Option<i64>,
}

impl Default for ChannelConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: "feishu".to_string(),
            name: String::new(),
            enabled: false,
            created_at: 0,
            last_active_at: None,
        }
    }
}

/// 账号域设置。API 地址是配置常量（PRD server.api_base：注入、禁硬编码），占位默认由负责人后续填真值
#[derive(TS, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AccountSettings {
    pub api_base: String,
}

impl Default for AccountSettings {
    fn default() -> Self {
        Self { api_base: crate::account::DEFAULT_API_BASE.to_string() }
    }
}

impl AccountSettings {
    pub fn sanitize(mut self) -> Self {
        self.api_base = self.api_base.trim().trim_end_matches('/').to_string();
        if !self.api_base.starts_with("http://") && !self.api_base.starts_with("https://") {
            self.api_base = crate::account::DEFAULT_API_BASE.to_string();
        }
        self
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            recent_vaults: Vec::new(),
            last_vault: None,
            mode: DEFAULT_MODE.to_string(),
            theme: DEFAULT_THEME.to_string(),
            journal_folder: DEFAULT_JOURNAL_FOLDER.to_string(),
            pages_folder: DEFAULT_PAGES_FOLDER.to_string(),
            projects_folder: DEFAULT_PROJECTS_FOLDER.to_string(),
            journal_template: None,
            templates_folder: DEFAULT_TEMPLATES_FOLDER.to_string(),
            last_doc: HashMap::new(),
            sidebar_width: 272.0,
            panel_width: 304.0,
            show_props_top: false,
            shortcuts: HashMap::new(),
            version_stars: HashMap::new(),
            favorites: HashMap::new(),
            ai_read_at: HashMap::new(),
            account: AccountSettings::default(),
            mcp: crate::mcp::McpSettings::default(),
            ai_width: 344.0,
            delete_mode: "trash".to_string(),
            delete_confirm: true,
            visible_types: vec!["image".to_string(), "pdf".to_string(), "txt".to_string()],
            official_plugins: HashMap::new(),
            link_format: "wiki".to_string(),
            paste_image_policy: "local".to_string(),
            image_dir: crate::attachments::DIR.to_string(),
            tab_layout: HashMap::new(),
            left_pane: "files".to_string(),
            open_links_in: "browser".to_string(),
            ai_connections: Vec::new(),
            ai_models: Vec::new(),
            active_chat_model_id: String::new(),
            active_embed_model_id: None,
            ai_profiles: Vec::new(),
            active_profile_id: "default".to_string(),
            editor_font_size: 17.0,
            editor_line_height: 1.85,
            editor_font_family: String::new(),
            editor_dialog_preview: false,
            auto_update: true,
            update_source: "github".to_string(),
            auto_update_install: true,
            graph_prewarm: true,
            agents_found: Vec::new(),
            agents_enabled: Vec::new(),
            agent_default_runtime: None,
            channels: Vec::new(),
            messaging_archive_enabled: false,
        }
    }
}

/// 文件树可见类型的枚举（PRD 字段表 files.visibleTypes；pptx 不做）
pub const VISIBLE_TYPES: [&str; 5] = ["image", "pdf", "txt", "docx", "xlsx"];

impl AppSettings {
    /// 校验并修正：非法取值回落默认值，宽度夹到允许区间
    pub fn sanitize(mut self) -> Self {
        if self.mode != "vault" {
            self.mode = DEFAULT_MODE.to_string();
        }
        if !matches!(self.theme.as_str(), "light" | "dark") {
            self.theme = DEFAULT_THEME.to_string();
        }
        if self.delete_mode != "permanent" {
            self.delete_mode = "trash".to_string();
        }
        if !matches!(self.link_format.as_str(), "wiki" | "md") {
            self.link_format = "wiki".to_string();
        }
        // 内联档撤除（波 C 2026-12-09）：存量落盘的 base64 回落 local
        if !matches!(self.paste_image_policy.as_str(), "local" | "picgo") {
            self.paste_image_policy = "local".to_string();
        }
        // 列1 面板（PRD §1 字段表）：枚举外取值回落默认
        if !matches!(self.left_pane.as_str(), "files" | "log" | "star") {
            self.left_pane = "files".to_string();
        }
        // 网页打开方式（阶段 1）：browser / system 两值枚举，未知值（含旧库存量 reader）回落默认 browser
        if !matches!(self.open_links_in.as_str(), "system" | "browser") {
            self.open_links_in = "browser".to_string();
        }
        // 更新源：github / gitee 两值枚举，未知值回落默认 github
        if !matches!(self.update_source.as_str(), "github" | "gitee") {
            self.update_source = "github".to_string();
        }
        // 可见类型：只留枚举内、去重保序；空清单回落默认（图片 + pdf + txt）
        self.visible_types.retain(|t| VISIBLE_TYPES.contains(&t.as_str()));
        let mut seen = std::collections::HashSet::new();
        self.visible_types.retain(|t| seen.insert(t.clone()));
        if self.visible_types.is_empty() {
            self.visible_types = AppSettings::default().visible_types;
        }
        // 官方插件启停表（33 规范 §4）：只留已知 id，且只存停用项（缺省 = 启用）
        self.official_plugins.retain(|id, on| OFFICIAL_PLUGIN_IDS.contains(&id.as_str()) && !*on);
        // 系统 agent（T-114）：found 只留已知 id（去重保序、字段修剪）；enabled ⊆ found；
        // 默认运行时必须在 enabled 里，否则回落内置 pi（None）
        {
            let mut seen_agent = std::collections::HashSet::new();
            self.agents_found.retain_mut(|a| {
                a.id = a.id.trim().to_string();
                a.name = a.name.trim().to_string();
                a.version = a.version.trim().to_string();
                a.path = a.path.trim().to_string();
                crate::agent_gateway::AGENT_IDS.contains(&a.id.as_str()) && seen_agent.insert(a.id.clone())
            });
            let found_ids: std::collections::HashSet<&str> = self.agents_found.iter().map(|a| a.id.as_str()).collect();
            let mut seen_en = std::collections::HashSet::new();
            self.agents_enabled.retain(|id| found_ids.contains(id.trim()) && seen_en.insert(id.trim().to_string()));
            if let Some(d) = self.agent_default_runtime.take() {
                if self.agents_enabled.iter().any(|id| id == d.trim()) {
                    self.agent_default_runtime = Some(d.trim().to_string());
                }
            }
        }
        self.journal_folder = sanitize_folder(&self.journal_folder, DEFAULT_JOURNAL_FOLDER);
        self.pages_folder = sanitize_folder(&self.pages_folder, DEFAULT_PAGES_FOLDER);
        self.projects_folder = sanitize_projects_folder(&self.projects_folder);
        // 模板两键（T-118⑥）：严格库内相对路径口径——templates_folder 空 / 非法回填默认；
        // journal_template 空 / 非法 = None（未配置）
        self.templates_folder = sanitize_rel_path(&self.templates_folder).unwrap_or_else(|| DEFAULT_TEMPLATES_FOLDER.to_string());
        self.journal_template = self.journal_template.as_deref().and_then(sanitize_rel_path);
        // 图片存储目录（波 C）：仅接受库内相对路径——绝对路径（/ 或盘符开头）或含 .. 段一律回落，
        // 不走 journal_folder 的宽松口径（老存量 \日志\ 写法不受影响，只收紧 image_dir）
        {
            let raw = self.image_dir.trim().replace('\\', "/");
            let bytes = raw.as_bytes();
            let absolute = raw.starts_with('/') || (bytes.len() >= 2 && bytes[1] == b':');
            let escapes = raw.split('/').any(|seg| seg == "..");
            self.image_dir = if absolute || escapes {
                crate::attachments::DIR.to_string()
            } else {
                sanitize_folder(&self.image_dir, crate::attachments::DIR)
            };
        }
        self.sidebar_width = self.sidebar_width.clamp(200.0, 420.0);
        self.panel_width = self.panel_width.clamp(240.0, 560.0);
        self.ai_width = self.ai_width.clamp(280.0, 600.0);
        self.account = self.account.sanitize();
        self.mcp = self.mcp.sanitize();
        // AI 配置（凭据/模型分离 T-109）：先迁移遗留档案输入（连接 id 沿用档案 id，钥匙串零迁移），
        // 再对连接与条目做修剪校验；迁移后清空 ai_profiles 防重放
        migrate_legacy_profiles(&mut self);
        // 连接：字段修剪、协议枚举、id 去重补位、名字兜底
        let mut seen_conn = std::collections::HashSet::new();
        for (i, c) in self.ai_connections.iter_mut().enumerate() {
            c.id = c.id.trim().to_string();
            if c.id.is_empty() || !seen_conn.insert(c.id.clone()) {
                c.id = format!("c{}", i + 1);
                seen_conn.insert(c.id.clone());
            }
            c.name = c.name.trim().to_string();
            if c.name.is_empty() {
                c.name = format!("连接 {}", i + 1);
            }
            c.base_url = c.base_url.trim().to_string();
            if !matches!(c.api_protocol.as_str(), "openai" | "anthropic") {
                c.api_protocol = "openai".to_string();
            }
        }
        // 条目：connection_id 必须存在（悬空剔除）；字段修剪、kind/thinking 未知值回落、上限夹取、id 去重补位
        let conn_ids: std::collections::HashSet<&str> = self.ai_connections.iter().map(|c| c.id.as_str()).collect();
        self.ai_models.retain(|m| conn_ids.contains(m.connection_id.trim()));
        let mut seen_model = std::collections::HashSet::new();
        for (i, m) in self.ai_models.iter_mut().enumerate() {
            m.id = m.id.trim().to_string();
            if m.id.is_empty() || !seen_model.insert(m.id.clone()) {
                m.id = format!("m{}", i + 1);
                seen_model.insert(m.id.clone());
            }
            m.connection_id = m.connection_id.trim().to_string();
            m.model = m.model.trim().to_string();
            if m.kind != "embed" {
                m.kind = "chat".to_string();
            }
            if !matches!(m.thinking.as_str(), "off" | "low" | "mid" | "high") {
                m.thinking = "off".to_string();
            }
            m.ctx_limit = m.ctx_limit.clamp(0, 400_000);
        }
        // 活跃对话条目必须存在（失效回落首个 chat；没有 chat = 空）；活跃向量条目必须存在（失效回落内置本地）
        if !self.ai_models.iter().any(|m| m.kind == "chat" && m.id == self.active_chat_model_id) {
            self.active_chat_model_id = self.ai_models.iter().find(|m| m.kind == "chat").map(|m| m.id.clone()).unwrap_or_default();
        }
        if self.active_embed_model_id.as_deref().is_some_and(|id| !self.ai_models.iter().any(|m| m.kind == "embed" && m.id == id)) {
            self.active_embed_model_id = None;
        }
        self.ai_profiles.clear();
        // 消息通道（T-107/T-163）：未知渠道剔除；收敛删除的渠道（mp/wxpersonal）停用标注保留
        //（PRD §7：老库残留配置灰显「已停止支持」可删除，不静默删用户数据）；字段修剪、名字兜底、id 去重补位
        self.channels.retain_mut(|c| {
            c.kind = c.kind.trim().to_string();
            crate::messaging::CHANNEL_KINDS.contains(&c.kind.as_str())
                || crate::messaging::LEGACY_KINDS.contains(&c.kind.as_str())
        });
        for c in self.channels.iter_mut() {
            if crate::messaging::LEGACY_KINDS.contains(&c.kind.as_str()) {
                c.enabled = false; // 已停止支持：连接线程永不起（sync_channels 只认 enabled）
            }
        }
        let mut seen_ch = std::collections::HashSet::new();
        for (i, c) in self.channels.iter_mut().enumerate() {
            c.id = c.id.trim().to_string();
            if c.id.is_empty() || !seen_ch.insert(c.id.clone()) {
                let mut n = i + 1;
                while !seen_ch.insert(format!("ch{n}")) {
                    n += 1;
                }
                c.id = format!("ch{n}");
            }
            c.name = c.name.trim().to_string();
            if c.name.is_empty() {
                c.name = crate::messaging::kind_label(&c.kind);
            }
        }
        // 编辑器偏好（条 12）：越界夹回默认区间；字体族只去首尾空白（自定义栈原样信任）
        self.editor_font_size = self.editor_font_size.clamp(12.0, 28.0);
        self.editor_line_height = self.editor_line_height.clamp(1.2, 3.0);
        self.editor_font_family = self.editor_font_family.trim().to_string();
        self
    }
    /// 登记刚打开的知识库：置顶、去重、最多 10 条，并记为上次打开的库
    pub fn remember_vault(&mut self, root: &str) {
        self.recent_vaults.retain(|v| v != root);
        self.recent_vaults.insert(0, root.to_string());
        self.recent_vaults.truncate(MAX_RECENT);
        self.last_vault = Some(root.to_string());
    }

    /// 按 id 找连接
    pub fn connection(&self, id: &str) -> Option<&AiConnection> {
        self.ai_connections.iter().find(|c| c.id == id)
    }

    /// 活跃对话条目及其所在连接（read_file 统一过 sanitize，active_chat_model_id 恒有效）
    pub fn active_chat(&self) -> Option<(&AiConnection, &AiModelEntry)> {
        let m = self.ai_models.iter().find(|m| m.kind == "chat" && m.id == self.active_chat_model_id)?;
        Some((self.connection(&m.connection_id)?, m))
    }

    /// 活跃向量条目及其所在连接；None = 用内置本地向量模型
    pub fn active_embed(&self) -> Option<(&AiConnection, &AiModelEntry)> {
        let m = self.ai_models.iter().find(|m| m.kind == "embed" && self.active_embed_model_id.as_deref() == Some(m.id.as_str()))?;
        Some((self.connection(&m.connection_id)?, m))
    }
}

/// 遗留档案输入的迁移（凭据/模型分离 T-109，sanitize 内调用）：ai_connections 还没有内容而
/// ai_profiles 有值时，每档案拆成「连接（id 沿用档案 id——钥匙串 ai-key:<id> 零迁移）+ chat 条目 +
/// embed 条目（embed_model 空则不建）」；active_profile_id → active_chat_model_id，活跃档案的
/// embed → active_embed_model_id。connections 已有内容时档案是过期输入，直接忽略
fn migrate_legacy_profiles(settings: &mut AppSettings) {
    if !settings.ai_connections.is_empty() || settings.ai_profiles.is_empty() {
        return;
    }
    let profiles = std::mem::take(&mut settings.ai_profiles);
    let mut used = std::collections::HashSet::new();
    for (i, p) in profiles.iter().enumerate() {
        let mut id = p.id.trim().to_string();
        if id.is_empty() || !used.insert(id.clone()) {
            // 空档/撞名沿 p{n} 找真正空位（ReviewWaveB N2：手改文件双 p2 也能各自成连接，sanitize 兜底）
            let mut n = i + 1;
            while !used.insert(format!("p{n}")) {
                n += 1;
            }
            id = format!("p{n}");
        }
        let name = p.name.trim().to_string();
        settings.ai_connections.push(AiConnection {
            id: id.clone(),
            name: if name.is_empty() { format!("连接 {}", i + 1) } else { name },
            base_url: p.base_url.trim().to_string(),
            api_protocol: if matches!(p.api_protocol.as_str(), "openai" | "anthropic") { p.api_protocol.clone() } else { "openai".to_string() },
        });
        settings.ai_models.push(AiModelEntry {
            id: format!("{id}-chat"),
            connection_id: id.clone(),
            kind: "chat".to_string(),
            model: p.chat_model.trim().to_string(),
            thinking: if matches!(p.thinking.as_str(), "off" | "low" | "mid" | "high") { p.thinking.clone() } else { "off".to_string() },
            ctx_limit: p.ctx_limit.clamp(0, 400_000),
        });
        if !p.embed_model.trim().is_empty() {
            settings.ai_models.push(AiModelEntry {
                id: format!("{id}-embed"),
                connection_id: id,
                kind: "embed".to_string(),
                model: p.embed_model.trim().to_string(),
                thinking: "off".to_string(),
                ctx_limit: 0,
            });
        }
    }
    let active = settings.active_profile_id.trim().to_string();
    settings.active_chat_model_id = format!("{active}-chat");
    // 旧活跃档案的向量模型 = 活跃向量条目；未配 = None（内置本地）
    settings.active_embed_model_id = profiles
        .iter()
        .find(|p| p.id.trim() == active)
        .filter(|p| !p.embed_model.trim().is_empty())
        .map(|_| format!("{active}-embed"));
}

impl AiConnection {
    /// 连接 → 请求协议（sanitize 后恒为枚举内值；缺省 openai）
    pub(crate) fn protocol(&self) -> crate::ai::provider::ApiProtocol {
        match self.api_protocol.as_str() {
            "anthropic" => crate::ai::provider::ApiProtocol::Anthropic,
            _ => crate::ai::provider::ApiProtocol::Openai,
        }
    }
}

/// 库内相对路径的严格校验（模板两键 T-118⑥）：绝对路径（/ 或盘符开头）或含 .. 段一律 None——
/// 不走 sanitize_folder 对开头斜杠的宽松剥除；空值也归 None
fn sanitize_rel_path(value: &str) -> Option<String> {
    let raw = value.trim().replace('\\', "/");
    let bytes = raw.as_bytes();
    let absolute = raw.starts_with('/') || (bytes.len() >= 2 && bytes[1] == b':');
    let escapes = raw.split('/').any(|seg| seg == "..");
    if absolute || escapes {
        return None;
    }
    let s = sanitize_folder(&raw, "");
    (!s.is_empty()).then_some(s)
}

/// 项目卡文件夹（T-162）：sanitize_folder 同款校验（PRD §3.1），非法回落 `projects`。
/// 导入/读写两侧共用（projects.rs / 设置页）
pub fn sanitize_projects_folder(value: &str) -> String {
    sanitize_folder(value, DEFAULT_PROJECTS_FOLDER)
}

/// 文件夹设置只接受库内相对路径；不合法时回落默认值
fn sanitize_folder(value: &str, default: &str) -> String {
    let v = value.trim().replace('\\', "/");
    let v = v.trim_matches('/');
    if v.is_empty() || safe_join(Path::new(""), v).is_err() {
        default.to_string()
    } else {
        v.to_string()
    }
}

/// 设置与 AI 配置所在的目录：环境变量 `NOVA_HOME`，没有则用 Tauri 配置目录
pub fn config_dir(handle: &tauri::AppHandle) -> Res<PathBuf> {
    let dir = match std::env::var_os("NOVA_HOME").filter(|v| !v.is_empty()) {
        Some(home) => PathBuf::from(home),
        None => handle.path().app_config_dir().map_err(|e| format!("无法定位配置目录：{e}"))?,
    };
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建配置目录：{e}"))?;
    Ok(dir)
}

fn settings_path(handle: &tauri::AppHandle) -> Res<PathBuf> {
    Ok(config_dir(handle)?.join("settings.json"))
}

fn read_file(path: &Path) -> Res<AppSettings> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(AppSettings::default()),
        Err(e) => return Err(format!("无法读取设置：{e}")),
    };
    match serde_json::from_slice::<AppSettings>(&bytes) {
        Ok(mut settings) => {
            migrate_ai_profiles(&mut settings, path);
            migrate_mcp_env(&mut settings, path);
            decrypt_mcp_env(&mut settings);
            Ok(settings.sanitize())
        }
        Err(e) => {
            // 文件损坏：把原文件挪到一边（不丢用户数据），回落默认值
            let _ = fs::rename(path, path.with_extension(format!("json.corrupt-{}", now_secs())));
            tracing::warn!("settings: {e}");
            Ok(AppSettings::default())
        }
    }
}

/// 旧单配置迁移（多模型档案制 2026-12-09）：settings.json 还没有档案清单时，读同目录 ai.json
/// 的 base_url/chat_model/embed_model/api_protocol 构造首个档案（id `default`）。ai.json 本体
/// 保留（research 段仍由 `ai::*` 命令读写），模型三件套自此以档案为准
fn migrate_ai_profiles(settings: &mut AppSettings, settings_path: &Path) {
    if !settings.ai_profiles.is_empty() {
        return;
    }
    let Ok(bytes) = fs::read(settings_path.with_file_name("ai.json")) else { return };
    let Ok(old) = serde_json::from_slice::<crate::ai::Config>(&bytes) else { return };
    if old.base_url.is_empty() && old.chat_model.is_empty() {
        return;
    }
    settings.ai_profiles.push(AiProfile {
        id: "default".to_string(),
        name: "默认".to_string(),
        base_url: old.base_url,
        chat_model: old.chat_model,
        embed_model: old.embed_model,
        api_protocol: match old.api_protocol {
            crate::ai::provider::ApiProtocol::Anthropic => "anthropic".to_string(),
            _ => "openai".to_string(),
        },
        ..AiProfile::default()
    });
    settings.active_profile_id = "default".to_string();
}

/// MCP stdio 环境变量 DPAPI 迁移（T-20）：读到旧明文值 → 加密后原位写回（一次性，幂等——
/// 已带 `dpapi:v1:` 前缀的值跳过）。写回失败只告警不拦读，下次保存会再补。
fn migrate_mcp_env(settings: &mut AppSettings, settings_path: &Path) {
    if !encrypt_mcp_env(settings) {
        return;
    }
    if let Err(e) = write_file(settings_path, settings) {
        tracing::warn!("mcp env 明文迁移写回失败：{e}");
    }
}

/// 落盘前把 `mcp.servers[].env` 的明文值全部加密；返回是否有变化。
/// 加密失败（DPAPI 异常）保留明文并告警，不拦保存。
fn encrypt_mcp_env(settings: &mut AppSettings) -> bool {
    let mut changed = false;
    for server in &mut settings.mcp.servers {
        for value in server.env.values_mut() {
            if !value.starts_with(crate::util::DPAPI_PREFIX) {
                match crate::util::dpapi_protect(value) {
                    Ok(encrypted) => {
                        *value = encrypted;
                        changed = true;
                    }
                    Err(e) => tracing::warn!("mcp env 加密失败，本轮保留明文：{e}"),
                }
            }
        }
    }
    changed
}

/// 读回后把加密值解密成明文（内存态恒为明文：spawn、快照、前端编辑都拿明文）。
/// 解密失败（换机/换用户）置空并告警：server 起不来时用户重填该值即可。
fn decrypt_mcp_env(settings: &mut AppSettings) {
    for server in &mut settings.mcp.servers {
        for (key, value) in server.env.iter_mut() {
            if value.starts_with(crate::util::DPAPI_PREFIX) {
                match crate::util::dpapi_unprotect(value) {
                    Ok(plain) => *value = plain,
                    Err(e) => {
                        tracing::warn!("mcp env「{key}」解密失败，已置空待重填：{e}");
                        *value = String::new();
                    }
                }
            }
        }
    }
}

/// 目录形态的读取（`ai::Config::load` / `apply_config` / relay 复用；与 load(handle) 同一条
/// read_file/迁移管线）。不加锁：调用方都在 `state::blocking` 线程里，与旧 Config::load 同语义
pub fn load_dir(dir: &Path) -> AppSettings {
    read_file(&dir.join("settings.json")).unwrap_or_default()
}

fn write_file(path: &Path, settings: &AppSettings) -> Res<()> {
    let mut settings = settings.clone();
    encrypt_mcp_env(&mut settings);
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    notes::write_atomic(path, &bytes)
}

pub fn load(handle: &tauri::AppHandle) -> Res<AppSettings> {
    let _guard = lock(&LOCK);
    read_file(&settings_path(handle)?)
}

/// dir 形态的整对象保存（nova-core sidecar）：与 [`set`] 同一管线，路径改为显式目录
pub fn set_dir(dir: &std::path::Path, settings: AppSettings) -> Res<AppSettings> {
    let _guard = lock(&LOCK);
    let path = dir.join("settings.json");
    let mut settings = settings.sanitize();
    // B4 §3：最近库名单是授权来源，只由后端维护——前端整对象保存不得注入新的知识库路径
    let persisted = read_file(&path)?;
    keep_authorized_recent(&mut settings, &persisted);
    // MCP 配置只由 `mcp::*` 命令维护：前端整对象保存原样保留这一段，避免旧前端数据抹掉 Server 列表
    preserve_mcp(&mut settings, &persisted);
    // 消息通道（T-107）同理：只由 msg_channel_* 命令维护，整对象保存不回抹
    preserve_channels(&mut settings, &persisted);
    // 连接删除 → 钥匙串随连清 Key（凭据/模型分离 T-109）：按差集清，失败不拦保存
    let removed: Vec<String> = persisted
        .ai_connections
        .iter()
        .filter(|c| !settings.ai_connections.iter().any(|q| q.id == c.id))
        .map(|c| c.id.clone())
        .collect();
    write_file(&path, &settings)?;
    for id in removed {
        crate::ai::profile_key_clear(&id);
    }
    Ok(settings)
}

/// 整对象保存；返回修正后的设置
pub fn set(handle: &tauri::AppHandle, settings: AppSettings) -> Res<AppSettings> {
    set_dir(&config_dir(handle)?, settings)
}

/// MCP 段的后端权威保留（纯函数，测试直接用）
fn preserve_mcp(incoming: &mut AppSettings, persisted: &AppSettings) {
    incoming.mcp = persisted.mcp.clone();
}

/// 消息通道段的后端权威保留（T-107）：channels 只由 `msg_channel_*` 命令维护（凭据在钥匙串，
/// 通道增删/启停即时生效），前端整对象保存（布局/偏好等）不得抹掉——与 preserve_mcp 同理。
/// 整个保存管线里没有第二条写 channels 的路，直替换即可
fn preserve_channels(incoming: &mut AppSettings, persisted: &AppSettings) {
    incoming.channels = persisted.channels.clone();
}

/// MCP 段的整段读取（`mcp::*` 命令用）；与整对象保存共用一把锁
pub fn load_mcp(handle: &tauri::AppHandle) -> Res<crate::mcp::McpSettings> {
    let _guard = lock(&LOCK);
    Ok(read_file(&settings_path(handle)?)?.mcp)
}

/// MCP 段的整段保存：读出整文件、只替换 mcp 段、原子写回
pub fn save_mcp(handle: &tauri::AppHandle, mcp: &crate::mcp::McpSettings) -> Res<()> {
    let _guard = lock(&LOCK);
    let path = settings_path(handle)?;
    let mut settings = read_file(&path)?;
    settings.mcp = mcp.clone();
    write_file(&path, &settings)
}

/// MCP 段读取的 dir 形态（nova-core sidecar；NOVA_HOME 即配置目录，与 config_dir 的
/// NOVA_HOME 分支同一目录语义）
pub fn load_mcp_dir(home: &Path) -> Res<crate::mcp::McpSettings> {
    let _guard = lock(&LOCK);
    Ok(read_file(&home.join("settings.json"))?.mcp)
}

/// MCP 段保存的 dir 形态：读出整文件、只替换 mcp 段、原子写回
pub fn save_mcp_dir(home: &Path, mcp: &crate::mcp::McpSettings) -> Res<()> {
    let _guard = lock(&LOCK);
    let path = home.join("settings.json");
    let mut settings = read_file(&path)?;
    settings.mcp = mcp.clone();
    write_file(&path, &settings)
}

/// 前端传来的历史只保留已登记的条目：允许重排与删除，不允许新增。
/// `last_vault` 不在保留名单里时回落到已登记的值。
pub fn keep_authorized_recent(incoming: &mut AppSettings, persisted: &AppSettings) {
    incoming.recent_vaults.retain(|v| persisted.recent_vaults.contains(v));
    if incoming.last_vault.as_ref().is_some_and(|v| !incoming.recent_vaults.contains(v)) {
        incoming.last_vault = persisted.last_vault.clone();
    }
}

/// dir 形态的登记（nova-core sidecar）：与 [`remember_vault`] 同一管线
pub fn remember_vault_dir(dir: &std::path::Path, root: &str) -> Res<()> {
    let _guard = lock(&LOCK);
    let path = dir.join("settings.json");
    let mut settings = read_file(&path)?;
    settings.remember_vault(root);
    write_file(&path, &settings)
}

pub fn remember_vault(handle: &tauri::AppHandle, root: &str) -> Res<()> {
    remember_vault_dir(&config_dir(handle)?, root)
}

/// dir 形态的通道档案整段保存（nova-core sidecar / dispatch 的 msg_channel_* 命令用）：
/// 读出整文件、只替换 channels 段、原子写回；upsert 时机不填 created_at/last_active_at 时保留旧值。
/// 已停用的通道被删除时 `removed` 由调用方（messaging.rs）清钥匙串——这里只管设置文件
pub fn save_channels_dir(dir: &std::path::Path, channels: Vec<ChannelConfig>) -> Res<Vec<ChannelConfig>> {
    let _guard = lock(&LOCK);
    let path = dir.join("settings.json");
    let mut settings = read_file(&path)?;
    settings.channels = channels;
    let settings = settings.sanitize();
    write_file(&path, &settings)?;
    Ok(settings.channels)
}

/// 登记通道最近活动时间（messaging.rs 入站线程调用；低频事件，整文件读改写可接受）
pub fn touch_channel_dir(dir: &std::path::Path, channel_id: &str, ts: i64) -> Res<()> {
    let _guard = lock(&LOCK);
    let path = dir.join("settings.json");
    let mut settings = read_file(&path)?;
    if let Some(c) = settings.channels.iter_mut().find(|c| c.id == channel_id) {
        c.last_active_at = Some(ts);
    }
    write_file(&path, &settings)
}

#[tauri::command]
pub async fn get_settings(handle: tauri::AppHandle) -> Result<AppSettings, String> {
    state::blocking(handle.clone(), move |_| load(&handle)).await
}

#[tauri::command]
pub async fn set_settings(handle: tauri::AppHandle, settings: AppSettings) -> Result<AppSettings, String> {
    state::blocking(handle.clone(), move |_| set(&handle, settings)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: serde_json::Value) -> AppSettings {
        serde_json::from_value::<AppSettings>(value).unwrap().sanitize()
    }


    /// T-114：agents_found/enabled/default 的 schema 容错——未知 id 剔除、去重保序、
    /// enabled ⊆ found、默认运行时必须在 enabled 里（失效回落内置 pi = None）
    #[test]
    fn agents_scan_fields_sanitize_to_known_enabled_subset() {
        let mk = |id: &str, v: &str| crate::agent_gateway::AgentFound {
            id: id.into(),
            name: crate::agent_gateway::agent_name(id),
            version: v.into(),
            path: format!("C:\\bin\\{id}.cmd"),
        };
        let mut s = AppSettings::default();
        s.agents_found = vec![mk("claude", "2.1.332"), mk("pi", "2.1"), mk("pi", "2.1"), mk("hack", "1")];
        s.agents_enabled = vec!["pi".into(), " hack ".into(), "pi".into()];
        s.agent_default_runtime = Some("claude".into());
        let s = s.sanitize();
        assert_eq!(s.agents_found.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(), ["claude", "pi"], "未知 id 剔除、去重保序");
        assert_eq!(s.agents_enabled, vec!["pi".to_string()], "enabled ⊆ found 且去重");
        assert_eq!(s.agent_default_runtime, None, "默认运行时不在 enabled 里 → 回落内置 pi");

        let mut s = AppSettings::default();
        s.agents_found = vec![mk("pi", "2.1")];
        s.agents_enabled = vec!["pi".into()];
        s.agent_default_runtime = Some(" pi ".into());
        let s = s.sanitize();
        assert_eq!(s.agent_default_runtime.as_deref(), Some("pi"), "enabled 内的默认运行时保留");
    }

    /// T-107 A1：channels 段的 schema 容错——未知 kind 剔除、字段修剪、名字兜底、id 去重补位
    #[test]
    fn channels_sanitize_keeps_known_kinds_and_dedupes_ids() {
        let mut s = AppSettings::default();
        s.channels = vec![
            ChannelConfig { id: "f1".into(), kind: "feishu".into(), name: "  飞书小助 ".into(), enabled: true, created_at: 7, last_active_at: Some(9) },
            ChannelConfig { id: "bad".into(), kind: "hack".into(), name: "".into(), enabled: true, created_at: 8, last_active_at: None },
            ChannelConfig { id: "".into(), kind: "qq".into(), name: "".into(), enabled: false, created_at: 0, last_active_at: None },
            ChannelConfig { id: "f1".into(), kind: "qq".into(), name: "撞名".into(), enabled: false, created_at: 0, last_active_at: None },
        ];
        let s = s.sanitize();
        assert_eq!(s.channels.len(), 3, "未知 kind 剔除");
        assert_eq!(s.channels[0].name, "飞书小助");
        assert_eq!(s.channels[1].id, "ch2", "空 id 补位避开已占用");
        assert_eq!(s.channels[1].name, "QQ 机器人", "名字兜底用渠道标签");
        assert_eq!(s.channels[2].id, "ch3", "撞名条目补位");
    }

    /// T-163 渠道收敛：mp/wxpersonal 存量配置停用标注保留（PRD §7 不静默删用户数据）
    #[test]
    fn legacy_channels_are_kept_but_disabled() {
        let mut s = AppSettings::default();
        s.channels = vec![
            ChannelConfig { id: "m1".into(), kind: "mp".into(), name: "我的公众号".into(), enabled: true, created_at: 1, last_active_at: None },
            ChannelConfig { id: "x1".into(), kind: "wxpersonal".into(), name: "微我".into(), enabled: true, created_at: 2, last_active_at: Some(3) },
        ];
        let s = s.sanitize();
        assert_eq!(s.channels.len(), 2, "存量渠道保留，不删用户数据");
        assert!(s.channels.iter().all(|c| !c.enabled), "全部停用标注（连接线程永不起）");
        assert_eq!(s.channels[0].name, "我的公众号", "名字不改");
    }

    #[test]
    fn recent_vaults_cannot_gain_entries_through_set() {
        let persisted = AppSettings {
            recent_vaults: vec!["C:\\v1".into()],
            last_vault: Some("C:\\v1".into()),
            ..Default::default()
        };
        let mut incoming = AppSettings {
            recent_vaults: vec!["D:\\evil".into(), "C:\\v1".into()],
            last_vault: Some("D:\\evil".into()),
            ..Default::default()
        };
        keep_authorized_recent(&mut incoming, &persisted);
        assert_eq!(incoming.recent_vaults, vec!["C:\\v1".to_string()]);
        assert_eq!(incoming.last_vault.as_deref(), Some("C:\\v1"));
    }

    #[test]
    fn missing_fields_default_and_invalid_values_fall_back() {
        assert_eq!(parse(serde_json::json!({})), AppSettings::default().sanitize(), "空对象 = 全默认（首装零连接零条目）");

        let s = parse(serde_json::json!({
            "mode": "vault", "theme": "dark", "sidebar_width": 5000.5, "panel_width": 1,
            "journal_folder": "\\Notes\\日志\\", "pages_folder": "../outside"
        }));
        assert_eq!((s.mode.as_str(), s.theme.as_str()), ("vault", "dark"));
        assert_eq!((s.sidebar_width, s.panel_width), (420.0, 240.0), "宽度夹到 200–420 / 240–560");
        assert_eq!(s.journal_folder, "Notes/日志");
        assert_eq!(s.pages_folder, "pages", "库外的文件夹回落默认值");
        assert_eq!(s.recent_vaults, Vec::<String>::new(), "缺失字段补默认值");

        let bad = parse(serde_json::json!({ "mode": "bogus", "theme": "blue", "sidebar_width": 100, "panel_width": 9999 }));
        assert_eq!((bad.mode.as_str(), bad.theme.as_str()), ("journal", "system"));
        assert_eq!((bad.sidebar_width, bad.panel_width), (200.0, 560.0));
    }

    /// 更新源枚举（2026-12-11）：gitee 保留；缺失/未知值回落 github（serde default 同口径）
    #[test]
    fn update_source_enum_fall_back() {
        assert_eq!(parse(serde_json::json!({ "update_source": "gitee" })).update_source, "gitee");
        assert_eq!(parse(serde_json::json!({ "update_source": "oss" })).update_source, "github");
        assert_eq!(AppSettings::default().update_source, "github");
    }

    #[test]
    fn auto_update_install_flags_fall_back() {
        // T-169：缺字段 = 默认全开（存量 settings.json 无 auto_update_install 键也解析成功）
        assert!(AppSettings::default().auto_update_install);
        assert!(parse(serde_json::json!({})).auto_update_install);
        assert!(parse(serde_json::json!({ "auto_update_install": true })).auto_update_install);
        assert!(!parse(serde_json::json!({ "auto_update_install": false })).auto_update_install);
        // 落盘 roundtrip：false 不被 sanitize 归一
        assert!(!parse(serde_json::json!({ "auto_update_install": false })).sanitize().auto_update_install);
    }

    /// 编辑器偏好（条 12）：越界夹回默认区间；随整对象读写序列化（T-109 起含连接/条目字段）
    #[test]
    fn editor_preferences_clamp_and_serialize() {
        let s = parse(serde_json::json!({ "editor_font_size": 99.0, "editor_line_height": 0.5, "editor_font_family": "  Georgia  " }));
        assert_eq!((s.editor_font_size, s.editor_line_height), (28.0, 1.2), "编辑器偏好越界夹回");
        assert_eq!(s.editor_font_family, "Georgia", "字体族只去首尾空白");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"editor_font_size\":17.0"), "编辑器偏好随整对象读写序列化");
        assert!(text.contains("\"ai_connections\":[]") && text.contains("\"ai_models\":[]") && text.contains("\"active_embed_model_id\":null"), "连接与条目随整对象读写序列化");
    }

    /// T-109 凭据/模型分离：连接与条目的 sanitize 容错——悬空条目剔除、未知值回落、id 去重补位、
    /// 活跃条目失效回落；首装零配置（不再兜底空档案，空态由设置页「+连接」引导）
    #[test]
    fn ai_connections_sanitize_defaults_and_fall_back() {
        let s = parse(serde_json::json!({}));
        assert!(s.ai_connections.is_empty() && s.ai_models.is_empty(), "首装零连接零条目");
        assert_eq!(s.active_chat_model_id, "");
        assert_eq!(s.active_embed_model_id, None);

        let s = parse(serde_json::json!({
            "ai_connections": [
                { "id": "a", "name": "主力", "base_url": " https://api.x.com ", "api_protocol": "anthropic" },
                { "id": "", "api_protocol": "grpc" },
                { "id": "a", "name": "重号" }
            ],
            "ai_models": [
                { "id": "m1", "connection_id": "a", "kind": "chat", "model": " m ", "thinking": "high", "ctx_limit": 4294967295u64 },
                { "id": "", "connection_id": "gone", "kind": "chat", "model": "悬空" },
                { "id": "m1", "connection_id": "a", "kind": "bogus", "model": "重号", "thinking": "boost" }
            ],
            "active_chat_model_id": "gone",
            "active_embed_model_id": "nope"
        }));
        assert_eq!(s.ai_connections.len(), 3, "重号不改条数，id 去重靠补位");
        assert_eq!((s.ai_connections[0].base_url.as_str(), s.ai_connections[0].api_protocol.as_str()), ("https://api.x.com", "anthropic"), "字段修剪 + 协议原样");
        assert_eq!((s.ai_connections[1].id.as_str(), s.ai_connections[1].name.as_str(), s.ai_connections[1].api_protocol.as_str()), ("c2", "连接 2", "openai"), "空 id 补位、空名兜底、未知协议回落");
        assert_eq!(s.ai_connections[2].id, "c3", "重号 id 顺延补位");
        assert_eq!(s.ai_models.len(), 2, "connection_id 不存在的条目剔除");
        assert_eq!((s.ai_models[0].model.as_str(), s.ai_models[0].thinking.as_str(), s.ai_models[0].ctx_limit), ("m", "high", 400_000), "字段修剪 + 思考枚举 + 上限夹取");
        assert_eq!((s.ai_models[1].id.as_str(), s.ai_models[1].kind.as_str(), s.ai_models[1].thinking.as_str()), ("m2", "chat", "off"), "重号 id 补位、未知 kind/thinking 回落");
        assert_eq!(s.active_chat_model_id, "m1", "失效活跃回落首个 chat");
        assert_eq!(s.active_embed_model_id, None, "失效活跃向量回落内置本地");
    }

    /// T-109 迁移（sanitize 内）：遗留档案 → 连接 + chat/embed 条目；连接 id 沿用档案 id
    /// （钥匙串 ai-key:<id> 零迁移）；active_profile_id → active_chat_model_id、活跃档案的
    /// embed → active_embed_model_id；迁移后清空 ai_profiles 防重放
    #[test]
    fn legacy_profiles_migrate_to_connection_and_entries() {
        let s = parse(serde_json::json!({
            "ai_profiles": [
                { "id": "qa", "name": "问答", "base_url": " https://api.q.com ", "chat_model": " qwen ", "embed_model": "bge", "api_protocol": "anthropic", "thinking": "mid", "ctx_limit": 500000 },
                { "id": "p2", "name": "纯对话", "base_url": "https://api.p.com", "chat_model": "glm", "embed_model": "" }
            ],
            "active_profile_id": "qa"
        }));
        assert_eq!(s.ai_connections.len(), 2, "两档案 → 两连接");
        assert_eq!(s.ai_models.len(), 3, "chat 条目两条 + embed 条目一条（embed_model 空则不建）");
        let conn = &s.ai_connections[0];
        assert_eq!((conn.id.as_str(), conn.name.as_str(), conn.base_url.as_str(), conn.api_protocol.as_str()), ("qa", "问答", "https://api.q.com", "anthropic"), "连接 id/名字/端点/协议沿档案（钥匙串 ai-key:qa 零迁移）");
        assert_eq!((s.ai_models[0].id.as_str(), s.ai_models[0].connection_id.as_str(), s.ai_models[0].kind.as_str()), ("qa-chat", "qa", "chat"), "chat 条目挂原档案的连接");
        assert_eq!((s.ai_models[0].model.as_str(), s.ai_models[0].thinking.as_str(), s.ai_models[0].ctx_limit), ("qwen", "mid", 400_000), "模型/思考/上限沿档案（夹取）");
        assert_eq!((s.ai_models[1].id.as_str(), s.ai_models[1].kind.as_str(), s.ai_models[1].model.as_str()), ("qa-embed", "embed", "bge"), "embed 条目按档案 embed_model 建");
        assert_eq!((s.ai_models[2].id.as_str(), s.ai_models[2].connection_id.as_str()), ("p2-chat", "p2"), "纯对话档案只有 chat 条目");
        assert_eq!(s.active_chat_model_id, "qa-chat", "活跃档案 → 活跃对话条目");
        assert_eq!(s.active_embed_model_id.as_deref(), Some("qa-embed"), "活跃档案的向量模型 → 活跃向量条目");
        assert!(s.ai_profiles.is_empty(), "迁移后清空遗留输入（防重放）");

        // 二次 sanitize（保存/重启再读）恒等：connections 已在位，档案不再触发迁移
        let again = serde_json::from_str::<AppSettings>(&serde_json::to_string(&s).unwrap()).unwrap().sanitize();
        assert_eq!(again, s, "迁移幂等");
    }
    #[test]
    fn account_api_base_falls_back_to_placeholder_and_trims_slash() {
        let s = parse(serde_json::json!({ "account": { "api_base": " https://api.navo.example.com/ " } }));
        assert_eq!(s.account.api_base, "https://api.navo.example.com");
        let bad = parse(serde_json::json!({ "account": { "api_base": "ftp://x" } }));
        assert_eq!(bad.account.api_base, crate::account::DEFAULT_API_BASE, "非 http(s) 回落占位默认");
        assert_eq!(parse(serde_json::json!({})).account.api_base, crate::account::DEFAULT_API_BASE);
    }

    #[test]
    fn settings_survive_a_json_round_trip() {
        let mut s = AppSettings::default();
        s.recent_vaults = vec!["C:\\v".into()];
        s.last_doc.insert("C:\\v".into(), "a/b.md".into());
        s.shortcuts.insert("graph".into(), "Ctrl+Shift+G".into());
        s.version_stars.insert("C:\\v|a/b.md".into(), vec![3, 7]);
        let text = serde_json::to_string(&s).unwrap();
        assert_eq!(serde_json::from_str::<AppSettings>(&text).unwrap(), s);
        assert!(text.contains("\"theme\":\"system\""));
        assert!(text.contains("\"version_stars\""), "重要版本标记随设置落盘（C8④）");
    }

    #[test]
    fn shortcut_overrides_and_version_stars_default_when_missing() {
        let s = parse(serde_json::json!({}));
        assert_eq!(s.shortcuts, HashMap::new(), "无自定义键位 = 全默认");
        assert_eq!(s.version_stars, HashMap::new());
    }

    /// 六项打磨 2026-12-06：删除方式 / 二次确认 / 可见类型的默认与回落
    #[test]
    fn delete_mode_confirm_and_visible_types_defaults_and_fall_back() {
        let s = parse(serde_json::json!({}));
        assert_eq!((s.delete_mode.as_str(), s.delete_confirm), ("trash", true), "默认进回收站 + 开二次确认");
        assert_eq!(s.visible_types, vec!["image".to_string(), "pdf".to_string(), "txt".to_string()], "默认可见类型");
        let s = parse(serde_json::json!({ "delete_mode": "permanent", "delete_confirm": false, "visible_types": ["xlsx", "bogus", "image", "xlsx"] }));
        assert_eq!((s.delete_mode.as_str(), s.delete_confirm), ("permanent", false));
        assert_eq!(s.visible_types, vec!["xlsx".to_string(), "image".to_string()], "枚举外剔除、去重保序");
        let s = parse(serde_json::json!({ "delete_mode": "shred", "visible_types": [] }));
        assert_eq!(s.delete_mode, "trash", "非法删除方式回落");
        assert_eq!(s.visible_types, vec!["image".to_string(), "pdf".to_string(), "txt".to_string()], "空清单回落默认");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"delete_mode\":\"trash\"") && text.contains("\"visible_types\""), "字段随整对象读写序列化");
    }

    /// 官方插件启停（ADR-056 / 33 规范 §4）：缺省=启用，落盘只存停用项；未知 id 与启用项在 sanitize 剔除
    #[test]
    fn official_plugin_toggles_round_trip_and_keep_only_disabled_known_ids() {
        let s = parse(serde_json::json!({}));
        assert!(s.official_plugins.is_empty(), "缺省全启用（bundled 默认启用）");
        let s = parse(serde_json::json!({
            "official_plugins": { "official.projects": false, "official.nope": false, "official.learning": true }
        }));
        assert_eq!(
            s.official_plugins,
            HashMap::from([("official.projects".to_string(), false)]),
            "未知 id 剔除、启用项不落盘、停用项保留"
        );
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"official_plugins\":{}"), "字段随整对象读写序列化");
    }

    /// ADR-058（2026-12-09 修订）：双链书写格式与粘贴图片策略的默认与回落；内联档撤除后 base64 回落 local；
    /// 图片存储目录缺省 attachments、非法值回落；随整对象读写序列化
    #[test]
    fn link_format_and_paste_policy_defaults_and_fall_back() {
        let s = parse(serde_json::json!({}));
        assert_eq!((s.link_format.as_str(), s.paste_image_policy.as_str()), ("wiki", "local"));
        let s = parse(serde_json::json!({ "link_format": "md", "paste_image_policy": "base64" }));
        assert_eq!((s.link_format.as_str(), s.paste_image_policy.as_str()), ("md", "local"), "内联档撤除回落本地目录");
        let s = parse(serde_json::json!({ "link_format": "html", "paste_image_policy": "ftp" }));
        assert_eq!((s.link_format.as_str(), s.paste_image_policy.as_str()), ("wiki", "local"), "枚举外回落默认");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"link_format\":\"wiki\"") && text.contains("\"paste_image_policy\":\"local\""));
    }

    /// T-118⑥ 模板两键：templates_folder 缺省/非法回填 templates；journal_template 缺省 None、
    /// 只收库内相对路径（绝对路径 / .. 段 / 空值都归未配置）
    #[test]
    fn template_keys_default_and_fall_back() {
        assert_eq!(parse(serde_json::json!({})).templates_folder, "templates", "缺省 templates");
        assert_eq!(parse(serde_json::json!({ "templates_folder": " my/tpl " })).templates_folder, "my/tpl", "合法目录修剪保留");
        assert_eq!(parse(serde_json::json!({ "templates_folder": "/abs" })).templates_folder, "templates", "绝对路径回落");
        assert_eq!(parse(serde_json::json!({ "templates_folder": "..\\逃逸" })).templates_folder, "templates", "越界写法回落");
        assert_eq!(parse(serde_json::json!({})).journal_template, None, "缺省未配置");
        let s = parse(serde_json::json!({ "journal_template": " templates/daily.md " }));
        assert_eq!(s.journal_template.as_deref(), Some("templates/daily.md"), "库内相对路径修剪保留");
        for bad in ["", "  ", "/abs.md", "C:\\tpl.md", "..\\x.md"] {
            assert_eq!(parse(serde_json::json!({ "journal_template": bad })).journal_template, None, "非法值 = 未配置：{bad}");
        }
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"templates_folder\":\"templates\"") && text.contains("\"journal_template\":null"), "随整对象读写序列化");
    }

    /// 波 C：图片存储目录（库内相对路径，非法回落 attachments）与自动更新开关（默认开）
    #[test]
    fn image_dir_and_auto_update_defaults_and_fall_back() {
        assert_eq!(parse(serde_json::json!({})).image_dir, "attachments", "缺省沿 ADR-058 语义");
        assert_eq!(parse(serde_json::json!({ "image_dir": "images" })).image_dir, "images", "合法自定义目录保留");
        assert_eq!(parse(serde_json::json!({ "image_dir": "/abs" })).image_dir, "attachments", "绝对路径回落");
        assert_eq!(parse(serde_json::json!({ "image_dir": "..\\逃逸" })).image_dir, "attachments", "越界写法回落");
        assert!(parse(serde_json::json!({})).auto_update, "自动更新默认开");
        assert!(!parse(serde_json::json!({ "auto_update": false })).auto_update, "显式关闭可落盘");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"image_dir\":\"attachments\"") && text.contains("\"auto_update\":true"), "随整对象读写序列化");
    }

    /// N3a：mcp 段随设置文件往返；前端整对象保存（缺 mcp 字段）经 set() 原样保留磁盘段
    #[test]
    fn mcp_section_round_trips_and_survives_whole_object_saves() {
        let s = parse(serde_json::json!({
            "mcp": { "servers": [
                { "name": "echo", "transport": "stdio", "command": "node", "args": ["x.mjs"], "enabled": true,
                  "allowed_tools": { "echo": "read", "write_note": "write" } }
            ]}
        }));
        assert_eq!(s.mcp.servers.len(), 1);
        assert_eq!(s.mcp.servers[0].allowed_tools["write_note"], "write");
        let text = serde_json::to_string(&s).unwrap();
        assert_eq!(serde_json::from_str::<AppSettings>(&text).unwrap(), s);
        assert!(text.contains("\"allowed_tools\""), "授权随设置落盘");

        // 整对象保存不改 mcp 段：incoming 缺失 → 保留 persisted
        let mut incoming = AppSettings::default();
        keep_authorized_recent(&mut incoming, &s);
        preserve_mcp(&mut incoming, &s);
        assert_eq!(incoming.mcp, s.mcp, "mcp 段只由 mcp::* 命令维护");
    }

    #[test]
    fn props_top_defaults_off_and_survives_round_trip() {
        // 打磨轮 2 ②：默认关；开启后随设置落盘
        assert!(!parse(serde_json::json!({})).show_props_top);
        let s = parse(serde_json::json!({ "show_props_top": true }));
        assert!(s.show_props_top);
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"show_props_top\":false"), "字段随整对象读写序列化");
    }

    #[test]
    fn dialog_preview_defaults_off_and_round_trips() {
        // T-42：默认关；开启后随设置落盘
        assert!(!parse(serde_json::json!({})).editor_dialog_preview);
        let s = parse(serde_json::json!({ "editor_dialog_preview": true }));
        assert!(s.editor_dialog_preview);
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"editor_dialog_preview\":false"), "字段随整对象读写序列化");
    }

    /// 对话交互骨架 PRD 2026-12-08：标签组布局随设置落盘（会话标签存 convid/<id>，Rust 原样存取、
    /// 键的校验与摘除在前端 restoreLayout）；缺省字段 = 旧设置文件，回退 last_doc 行为
    #[test]
    fn tab_layout_round_trips_and_defaults_to_empty() {
        let s = parse(serde_json::json!({}));
        assert!(s.tab_layout.is_empty(), "旧设置文件缺 tab_layout 字段：回退 last_doc 行为");
        let s = parse(serde_json::json!({
            "tab_layout": { "C:/v": { "tabs": ["pages/a.md", "convid/7"], "active": "convid/7", "split": ["pages/b.md"], "split_active": "pages/b.md" } }
        }));
        let layout = &s.tab_layout["C:/v"];
        assert_eq!(layout.tabs, vec!["pages/a.md".to_string(), "convid/7".to_string()]);
        assert_eq!(layout.active.as_deref(), Some("convid/7"));
        assert_eq!(layout.split_active.as_deref(), Some("pages/b.md"));
        let text = serde_json::to_string(&s).unwrap();
        assert_eq!(serde_json::from_str::<AppSettings>(&text).unwrap(), s, "布局随整对象读写往返");
    }

    #[test]
    fn ai_dock_width_clamps_and_round_trips() {
        // 打磨六波 2026-12-04：AI 坞宽度 280–600（越界夹回），随设置落盘。
        // 旧「简易/详细」产出模式开关已随 ChatReview 改造删除：折叠改由消息内「推理细节」承载，
        // 存量 JSON 里的残留键由 serde 缺省忽略（unknown field），整对象保存时不再回写
        assert_eq!(parse(serde_json::json!({})).ai_width, 344.0, "缺省 344");
        let s = parse(serde_json::json!({ "ai_width": 9000.0, "removed_legacy_switch": true }));
        assert_eq!(s.ai_width, 600.0, "宽度夹到上限");
        assert_eq!(parse(serde_json::json!({ "ai_width": 1.0 })).ai_width, 280.0, "宽度夹到下限");
        assert!(parse(serde_json::json!({ "removed_legacy_switch": true })).ai_width == 344.0, "未知残留键被忽略，不炸整份设置");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"ai_width\":344.0"), "宽度随整对象读写序列化");
        assert!(!text.contains("legacy"), "已删字段序列化零残留：{text}");
    }

    /// 链接路由阶段 1：browser 缺省可落盘，system 显式值保留，未知值/旧值 reader 回落 browser
    #[test]
    fn open_links_in_browser_enum_round_trips() {
        assert_eq!(parse(serde_json::json!({})).open_links_in, "browser", "缺省 = 应用内浏览器标签（阶段 1 裁定）");
        assert_eq!(parse(serde_json::json!({ "open_links_in": "system" })).open_links_in, "system", "存量显式 system 不动");
        assert_eq!(parse(serde_json::json!({ "open_links_in": "reader" })).open_links_in, "browser", "旧阅读视图值回落");
        assert_eq!(parse(serde_json::json!({ "open_links_in": "browser" })).open_links_in, "browser", "显式 browser 保留");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"open_links_in\":\"browser\""), "随整对象读写序列化");
    }

    #[test]
    fn remembered_vaults_are_deduped_newest_first_and_capped() {
        let mut s = AppSettings::default();
        for i in 0..12 {
            s.remember_vault(&format!("/v{i}"));
        }
        assert_eq!(s.recent_vaults.len(), MAX_RECENT);
        assert_eq!(s.last_vault.as_deref(), Some("/v11"));

        s.remember_vault("/v3");
        assert_eq!(s.recent_vaults.len(), MAX_RECENT, "重新打开已在列表里的库不增加条数");
        assert_eq!(s.recent_vaults[..2], ["/v3", "/v11"], "刚打开的库置顶");
        assert_eq!(s.last_vault.as_deref(), Some("/v3"));
        assert_eq!(s.recent_vaults.iter().filter(|v| **v == "/v3").count(), 1, "去重");
    }

    /// T-20：env 落盘 DPAPI 加密——save 写入即密文（磁盘无明文），load 回明文（内存态恒明文）；
    /// 旧明文文件读一次就地迁移成密文，再读不再改写（幂等）
    #[cfg(windows)]
    #[test]
    fn mcp_env_is_dpapi_encrypted_on_disk_and_migrated_from_plaintext() {
        let home = crate::util::test_dir("settings-dpapi-env");
        let path = home.join("settings.json");
        let mut settings = AppSettings::default();
        settings.mcp.servers.push(crate::mcp::McpServerConfig {
            name: "echo".into(),
            transport: "stdio".into(),
            command: "node".into(),
            env: HashMap::from([("API_TOKEN".to_string(), "sk-secret-值".to_string())]),
            ..Default::default()
        });

        // 旧明文文件：模拟存量落盘
        fs::write(&path, serde_json::to_vec_pretty(&settings).unwrap()).unwrap();
        assert!(fs::read_to_string(&path).unwrap().contains("sk-secret-值"));

        // 读一次：返回明文可用值；磁盘就地迁移成 dpapi 密文
        let loaded = load_mcp_dir(&home).unwrap();
        assert_eq!(loaded.servers[0].env["API_TOKEN"], "sk-secret-值");
        let disk = fs::read_to_string(&path).unwrap();
        assert!(disk.contains("dpapi:v1:"), "迁移后磁盘必须是密文：{disk}");
        assert!(!disk.contains("sk-secret-值"), "磁盘不得残留明文");

        // 再读：幂等（密文不动），返回值仍是明文
        let before = fs::read_to_string(&path).unwrap();
        let loaded = load_mcp_dir(&home).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), before, "二次读取不再改写");
        assert_eq!(loaded.servers[0].env["API_TOKEN"], "sk-secret-值");

        // save 通道同样落密文：明文进、密文存、读回明文
        let mut to_save = loaded;
        to_save.servers[0].env.insert("NEW_KEY".into(), "v2".into());
        save_mcp_dir(&home, &to_save).unwrap();
        let disk = fs::read_to_string(&path).unwrap();
        assert!(disk.contains("dpapi:v1:") && !disk.contains("\"v2\""), "保存后磁盘全密文：{disk}");
        let loaded = load_mcp_dir(&home).unwrap();
        assert_eq!(loaded.servers[0].env["NEW_KEY"], "v2");
    }
}
