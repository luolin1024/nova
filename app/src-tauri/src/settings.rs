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
    /// 崩溃报告上传（MemCrashDiag 上报缺口）：opt-in 默认关；实际出网还需遥测同意门放行
    /// （crash.rs 双门 fail-closed）。本地 crash 日志不受此开关影响（本地优先，明细只落本地）。
    pub crash_report: bool,
    /// AI 模型档案（多模型档案制 2026-12-09）：至少一条；active_profile_id 必指向现存档案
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
    /// 图谱缓存预热（容量门③遗留）：索引收口后后台预热 top 图缓存，首次打开图谱即命中。默认开
    pub graph_prewarm: bool,
}


/// 一个 AI 模型档案（多模型档案制 2026-12-09）：端点 + 模型三件套 + 思考深度 + 上下文上限。
/// Key 不在这里——按档案 id（alias）分存系统钥匙串（`ai/mod.rs`）；旧单配置经 read_file
/// 的迁移落成首个档案（id 固定 `default`，旧 Key 走钥匙串 fallback，见 ai::key_for_profile）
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

/// 一份标签条布局：与前端 `lib/tabLayout.ts` 的落盘形状一致（`backend.ts` 的 `TabLayout`）
#[derive(TS, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TabLayout {
    pub tabs: Vec<String>,
    pub active: Option<String>,
    pub split: Vec<String>,
    pub split_active: Option<String>,
}

/// bundled 官方插件 id（ADR-056：Projects/Automation/Learning 三件；与前端 `lib/pluginRegistry.ts` 目录一致）
pub const OFFICIAL_PLUGIN_IDS: [&str; 3] = ["official.projects", "official.automation", "official.learning"];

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
            last_doc: HashMap::new(),
            sidebar_width: 272.0,
            panel_width: 304.0,
            show_props_top: false,
            shortcuts: HashMap::new(),
            version_stars: HashMap::new(),
            favorites: HashMap::new(),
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
            crash_report: false,
            ai_profiles: Vec::new(),
            active_profile_id: "default".to_string(),
            editor_font_size: 17.0,
            editor_line_height: 1.85,
            editor_font_family: String::new(),
            editor_dialog_preview: false,
            auto_update: true,
            update_source: "github".to_string(),
            graph_prewarm: true,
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
        self.journal_folder = sanitize_folder(&self.journal_folder, DEFAULT_JOURNAL_FOLDER);
        self.pages_folder = sanitize_folder(&self.pages_folder, DEFAULT_PAGES_FOLDER);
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
        // AI 档案（多模型档案制）：字段修剪、思考深度枚举、上下文上限夹取、id 去重补位、
        // 名字兜底；空清单 = 旧配置或首装，回落一条空档案（端点由用户在设置里填）
        let mut seen_ids = std::collections::HashSet::new();
        for (i, p) in self.ai_profiles.iter_mut().enumerate() {
            p.id = p.id.trim().to_string();
            if p.id.is_empty() || !seen_ids.insert(p.id.clone()) {
                p.id = format!("p{}", i + 1);
                seen_ids.insert(p.id.clone());
            }
            p.name = p.name.trim().to_string();
            if p.name.is_empty() {
                p.name = format!("模型 {}", i + 1);
            }
            p.base_url = p.base_url.trim().to_string();
            p.chat_model = p.chat_model.trim().to_string();
            p.embed_model = p.embed_model.trim().to_string();
            if !matches!(p.thinking.as_str(), "off" | "low" | "mid" | "high") {
                p.thinking = "off".to_string();
            }
            if !matches!(p.api_protocol.as_str(), "openai" | "anthropic") {
                p.api_protocol = "openai".to_string();
            }
            p.ctx_limit = p.ctx_limit.clamp(0, 400_000);
        }
        if self.ai_profiles.is_empty() {
            self.ai_profiles.push(AiProfile { id: "default".to_string(), name: "默认".to_string(), ..AiProfile::default() });
        }
        if !self.ai_profiles.iter().any(|p| p.id == self.active_profile_id) {
            self.active_profile_id = self.ai_profiles[0].id.clone();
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


}

impl AiProfile {
    /// 档案 → 请求协议（sanitize 后恒为枚举内值；缺省 openai）
    pub(crate) fn protocol(&self) -> crate::ai::provider::ApiProtocol {
        match self.api_protocol.as_str() {
            "anthropic" => crate::ai::provider::ApiProtocol::Anthropic,
            _ => crate::ai::provider::ApiProtocol::Openai,
        }
    }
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
/// 保留（offline 与 research 段仍由 `ai::*` 命令读写），模型三件套自此以档案为准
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
    // 档案删除 → 钥匙串随档清 Key（多模型档案制）：按差集清，失败不拦保存
    let removed: Vec<String> = persisted
        .ai_profiles
        .iter()
        .filter(|p| !settings.ai_profiles.iter().any(|q| q.id == p.id))
        .map(|p| p.id.clone())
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
        assert_eq!(parse(serde_json::json!({})), AppSettings::default().sanitize(), "空对象 = 全默认（sanitize 兜底一条空档案）");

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

    /// 档案制 sanitize：空清单兜底一条空档案、active 回落首档、思考深度/协议/上限夹取
    #[test]
    fn ai_profiles_sanitize_defaults_and_fall_back() {
        let s = parse(serde_json::json!({}));
        assert_eq!(s.ai_profiles.len(), 1, "空清单兜底一条空档案（首装形态）");
        assert_eq!(s.ai_profiles[0].id, "default");
        assert_eq!(s.active_profile_id, "default");

        let s = parse(serde_json::json!({
            "ai_profiles": [
                { "id": "a", "name": "主力", "base_url": " https://api.x.com ", "chat_model": " m ", "thinking": "high", "ctx_limit": 4294967295u64 },
                { "id": "", "thinking": "boost" },
                { "id": "a", "name": "重号" }
            ],
            "active_profile_id": "gone"
        }));
        assert_eq!(s.ai_profiles.len(), 3, "重号不改条数，id 去重靠补位");
        assert_eq!((s.ai_profiles[0].base_url.as_str(), s.ai_profiles[0].chat_model.as_str()), ("https://api.x.com", "m"), "字段修剪");
        assert_eq!((s.ai_profiles[0].thinking.as_str(), s.ai_profiles[0].ctx_limit), ("high", 400_000), "思考深度枚举 + 上限夹取");
        assert_eq!(s.ai_profiles[1].id, "p2", "空 id 按位补号");
        assert_eq!((s.ai_profiles[1].thinking.as_str(), s.ai_profiles[1].ctx_limit), ("off", 0), "非法思考深度回落 off，缺省上限 0 = 不裁剪");
        assert_eq!(s.ai_profiles[1].name, "模型 2", "空名字按位兜底");
        assert_eq!(s.ai_profiles[2].id, "p3", "重号 id 顺延补位");
        assert_eq!(s.active_profile_id, "a", "指向不存在的档案回落首档");

        let s = parse(serde_json::json!({ "editor_font_size": 99.0, "editor_line_height": 0.5, "editor_font_family": "  Georgia  " }));
        assert_eq!((s.editor_font_size, s.editor_line_height), (28.0, 1.2), "编辑器偏好越界夹回");
        assert_eq!(s.editor_font_family, "Georgia", "字体族只去首尾空白");
        let text = serde_json::to_string(&AppSettings::default()).unwrap();
        assert!(text.contains("\"ai_profiles\":[]") && text.contains("\"editor_font_size\":17.0"), "档案与编辑器偏好随整对象读写序列化");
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
