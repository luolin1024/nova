//! 插件系统 v0（ADR-052）：`$NOVA_HOME/plugins/<id>/manifest.json` + JS 入口，
//! 安装（目录/zip）与卸载、按插件 id 隔离的设置存储、`nova-plugin://` 协议给沙箱 iframe 供文件。
//! 桥与权限在 WebView 侧（`lib/plugins/bridge.ts`）；这里只做清单校验、文件摆放与数据落盘。
//!
//! 已知边界（reviewer CR 2026-12-02，本期不改）：全部插件共享同一个 `nova-plugin` 协议
//! origin（同一 WebView 进程内），理论上可经协议同源互读文件。放行第三方插件前需另立
//! 决策（按插件划分协议主机/子域或改走宿主代理读文件），官方插件先行不放宽。

use std::fs;
use std::sync::OnceLock;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::notes;
use crate::settings;
use crate::state;
use crate::util::{lock, Res};

/// 权限清单 v0.1（ADR-052 + ADR-062）：白名单外的桥调用一律拒绝。与 `lib/plugins/manifest.ts` 保持一致。
/// v0.1 新增 net.hub / net.picgo（T-121 沙箱包：信息中心抓取 / PicGo 本机上传，均宿主代执行）。
pub const PERMISSIONS: [&str; 8] = [
    "commands",
    "sidebar",
    "note.read",
    "note.write",
    "settings.storage",
    "sync.webdav",
    "net.hub",
    "net.picgo",
];

/// 官方插件（随包分发，验证权限模型）；不可卸载，只能停用
pub const OFFICIAL_ID: &str = "webdav";

static DATA_LOCK: Mutex<()> = Mutex::new(());

/// 插件清单（`backend.ts` 的 `PluginManifest`）
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    pub entry: String,
    /// 签名留位（ADR-061/T-89）：T-18 市场批起 ed25519 验签；MVP 仅解析携带不验签
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    /// 顶栏视图贡献（T-122）：原样透传，形状校验在展示侧（`manifest.ts` 同一份口径）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contributions: Option<serde_json::Value>,
}

/// 清单校验：字段非空、入口是库内相对路径、权限全部在白名单里（未知权限拒绝安装，PRD/ADR-052）
pub fn parse_manifest(value: &serde_json::Value) -> Res<Manifest> {
    let m: Manifest = serde_json::from_value(value.clone()).map_err(|e| format!("清单格式不合法：{e}"))?;
    if m.name.trim().is_empty() {
        return Err("清单缺少插件名称（name）".into());
    }
    if m.version.trim().is_empty() {
        return Err(format!("清单缺少版本号（version）：{}", m.name));
    }
    if m.entry.trim().is_empty() {
        return Err(format!("清单缺少入口文件（entry）：{}", m.name));
    }
    let entry = Path::new(&m.entry);
    if entry.is_absolute() || m.entry.contains('\\') || entry.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(format!("清单入口必须是插件目录内的相对路径：{}", m.entry));
    }
    for p in &m.permissions {
        if !PERMISSIONS.contains(&p.as_str()) {
            return Err(format!("未知权限「{p}」：允许的权限是 {}", PERMISSIONS.join("、")));
        }
    }
    Ok(m)
}

/// 插件 id：名称转 slug（小写、非 `[a-z0-9-_]` 转 `-`、掐头去尾 `-`）；空则回退 `plugin`
pub fn slug_of(name: &str) -> String {
    let mut s = String::new();
    for c in name.to_lowercase().chars() {
        s.push(if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_' { c } else { '-' });
    }
    let s = s.trim_matches('-').to_string();
    if s.is_empty() { "plugin".into() } else { s }
}

/// 已安装插件的信息（`backend.ts` 的 `PluginInfo`）
#[derive(Clone, Debug, Serialize)]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub permissions: Vec<String>,
    pub entry: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contributions: Option<serde_json::Value>,
    pub enabled: bool,
    pub official: bool,
}

/// 每插件隔离的数据文件：启用状态 + 设置存储 + 同步日志（journal）等自由区
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PluginData {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub storage: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    pub extra: serde_json::Value,
}

pub fn plugins_dir(handle: &tauri::AppHandle) -> Res<PathBuf> {
    let dir = settings::config_dir(handle)?.join("plugins");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建插件目录：{e}"))?;
    Ok(dir)
}

pub fn load_data(dir: &Path, id: &str) -> PluginData {
    fs::read(dir.join(format!("{id}.json")))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_data(dir: &Path, id: &str, data: &PluginData) -> Res<()> {
    let bytes = serde_json::to_vec_pretty(data).map_err(|e| e.to_string())?;
    notes::write_atomic(&dir.join(format!("{id}.json")), &bytes)
}

/// 目录导入：读源目录 `manifest.json`，校验后整目录复制到 `plugins/<id>/`
pub fn install_from_dir(src: &Path, plugins: &Path) -> Res<(String, Manifest)> {
    let raw: serde_json::Value = serde_json::from_slice(
        &fs::read(src.join("manifest.json")).map_err(|_| "所选目录里没有 manifest.json".to_string())?,
    )
    .map_err(|e| format!("manifest.json 不是合法 JSON：{e}"))?;
    let manifest = parse_manifest(&raw)?;
    install_manifest(manifest, &src.to_path_buf(), plugins)
}

fn install_manifest(manifest: Manifest, src: &Path, plugins: &Path) -> Res<(String, Manifest)> {
    let id = slug_of(&manifest.name);
    let dst = plugins.join(&id);
    if dst.exists() {
        return Err(format!("插件「{}」已安装（{id}），请先卸载再安装", manifest.name));
    }
    copy_dir_all(src, &dst).map_err(|e| format!("复制插件文件失败：{e}"))?;
    Ok((id, manifest))
}

// ---------- 可安装包（T-121 ④d，resources/plugins-available）：随应用分发、未装列出、装走 install_from_dir 校验链 ----------

/// 可安装包资源根（`__bootstrap` 装配；缺资源时两命令按「不可用」报错）
static AVAILABLE_SRC: OnceLock<PathBuf> = OnceLock::new();

pub fn set_available_src(path: PathBuf) {
    let _ = AVAILABLE_SRC.set(path);
}

/// 可安装包清单项（`backend.ts` 的 `PluginAvailable`）
#[derive(Clone, Debug, Serialize)]
pub struct AvailableEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub installed: bool,
}

/// 随包可安装清单：resources/plugins-available 下带合法 manifest.json 的目录；installed = 同 id 已装
pub fn available_list(home: &Path) -> Res<Vec<AvailableEntry>> {
    let src = AVAILABLE_SRC.get().ok_or("可安装清单不可用（资源未装配）")?;
    let plugins = home.join("plugins");
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(src) else { return Ok(out) };
    for entry in rd.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(raw) = fs::read(entry.path().join("manifest.json")) else { continue };
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&raw) else { continue };
        let Ok(m) = parse_manifest(&v) else { continue };
        let id = slug_of(&m.name);
        out.push(AvailableEntry {
            installed: plugins.join(&id).join("manifest.json").exists(),
            id,
            name: m.name,
            version: m.version,
            description: v.get("description").and_then(|d| d.as_str()).unwrap_or("").to_string(),
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// 从随包资源安装（复用 install_from_dir 校验链；id 限单段安全名，防拼接穿越）
pub fn install_from_resources(id: &str, home: &Path) -> Res<(String, Manifest)> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") || id.starts_with('.') {
        return Err("插件 id 不合法".into());
    }
    let src = AVAILABLE_SRC
        .get()
        .ok_or("可安装清单不可用（资源未装配）")?
        .join(id);
    if !src.is_dir() {
        return Err(format!("可安装包不存在：{id}"));
    }
    install_from_dir(&src, &home.join("plugins"))
}

/// zip 导入：manifest.json 在压缩包根目录或唯一一级目录里；解压防 zip-slip
pub fn install_from_zip(path: &Path, plugins: &Path) -> Res<(String, Manifest)> {
    let file = fs::File::open(path).map_err(|e| format!("无法读取 zip 文件：{e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("zip 文件损坏：{e}"))?;
    // 定位 manifest.json 与它的前缀（根目录或唯一一级目录）
    let mut prefix = String::new();
    for i in 0..archive.len() {
        let name = archive
            .by_index(i)
            .map_err(|e| format!("无法读取 zip 条目：{e}"))?
            .name()
            .to_string();
        let rel = name.rsplit_once("manifest.json").map(|(p, _)| p.to_string()).unwrap_or_default();
        if name.ends_with("manifest.json") && !name.contains('/') {
            prefix = String::new();
            break;
        }
        if name.ends_with("/manifest.json") {
            if prefix.is_empty() || prefix == rel {
                prefix = rel;
            } else {
                return Err("zip 里有多个 manifest.json，无法确定插件根目录".into());
            }
        }
    }
    if prefix.is_empty() && !archive.file_names().any(|n| n == "manifest.json") {
        return Err("zip 里没有 manifest.json".into());
    }
    // 先读清单并校验，再解压
    let mut raw = String::new();
    {
        let m = archive.by_name(&format!("{prefix}manifest.json")).map_err(|_| "zip 里没有 manifest.json".to_string())?;
        use std::io::Read;
        let mut m = m;
        m.read_to_string(&mut raw).map_err(|e| format!("无法读取 manifest.json：{e}"))?;
    }
    let manifest = parse_manifest(&serde_json::from_str(&raw).map_err(|e| format!("manifest.json 不是合法 JSON：{e}"))?)?;
    let id = slug_of(&manifest.name);
    let dst = plugins.join(&id);
    if dst.exists() {
        return Err(format!("插件「{}」已安装（{id}），请先卸载再安装", manifest.name));
    }
    // 两遍式：先校验全部条目名（zip-slip 一票否决，不落半个文件），再解压
    let mut plan: Vec<(usize, PathBuf)> = Vec::new();
    for i in 0..archive.len() {
        let name = archive.by_index(i).map_err(|e| format!("无法读取 zip 条目：{e}"))?.name().to_string();
        let Some(rel) = name.strip_prefix(&prefix) else { continue };
        if rel.is_empty() || name.ends_with('/') {
            continue;
        }
        let target = safe_under(&dst, rel).map_err(|_| format!("zip 里的路径不合法：{name}"))?;
        plan.push((i, target));
    }
    for (i, target) in plan {
        let mut entry = archive.by_index(i).map_err(|e| format!("无法读取 zip 条目：{e}"))?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{e}"))?;
        }
        let mut out = fs::File::create(&target).map_err(|e| format!("无法写入 {}：{e}", target.display()))?;
        std::io::copy(&mut entry, &mut out).map_err(|e| format!("解压失败：{e}"))?;
    }
    Ok((id, manifest))
}

/// `rel` 必须是普通路径段拼成（拒绝 `..`、绝对路径、盘符、点开头目录）；返回插件目录下的目标路径
fn safe_under(base: &Path, rel: &str) -> Res<PathBuf> {
    let mut full = base.to_path_buf();
    let mut count = 0;
    for c in Path::new(rel).components() {
        let std::path::Component::Normal(seg) = c else {
            return Err(format!("非法路径：{rel}"));
        };
        let name = seg.to_string_lossy();
        if name.starts_with('.') || name.contains(':') {
            return Err(format!("非法路径：{rel}"));
        }
        full.push(seg);
        count += 1;
    }
    if count == 0 {
        return Err(format!("非法路径：{rel}"));
    }
    Ok(full)
}

/// 协议供文件的路径解析：`<id>/<rel>` 必须落在插件目录里（拒绝穿越）
pub fn resolve_plugin_file(plugins: &Path, id: &str, rel: &str) -> Res<PathBuf> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("非法插件 id：{id}"));
    }
    let dir = plugins.join(id);
    if !dir.is_dir() {
        return Err(format!("插件未安装：{id}"));
    }
    match safe_under(&dir, rel) {
        Ok(p) if p.is_file() => Ok(p),
        Ok(p) => Err(format!("文件不存在：{}", p.display())),
        Err(e) => Err(e),
    }
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

pub fn manifest_of(plugins: &Path, id: &str) -> Option<Manifest> {
    let raw = fs::read_to_string(plugins.join(id).join("manifest.json")).ok()?;
    serde_json::from_str::<Manifest>(&raw).ok()
}

/// 官方插件随包分发（dir 形态，阶段 3 sidecar）：缺失时从 Electron 资源目录复制
/// （__bootstrap 传入资源根；幂等，已装即跳过）
pub fn ensure_official_dir(src_root: &Path, home: &Path) {
    let plugins = home.join("plugins");
    if plugins.join(OFFICIAL_ID).join("manifest.json").exists() {
        return;
    }
    let src = src_root.join(OFFICIAL_ID);
    if !src.is_dir() {
        eprintln!("[nova] official-plugins 资源不存在（未随包分发）");
        return;
    }
    let _ = fs::create_dir_all(&plugins);
    if let Err(e) = copy_dir_all(&src, &plugins.join(OFFICIAL_ID)) {
        eprintln!("[nova] 官方插件复制失败：{e}");
    }
}


/// 官方插件随包分发：缺失时从资源目录复制（停用状态，授权走安装时的同一 UI）
pub fn ensure_official(handle: &tauri::AppHandle) {
    let Ok(plugins) = plugins_dir(handle) else { return };
    if plugins.join(OFFICIAL_ID).join("manifest.json").exists() {
        return;
    }
    let src = match handle.path().resource_dir() {
        Ok(dir) => dir.join("official-plugins").join(OFFICIAL_ID),
        Err(_) => return,
    };
    if !src.is_dir() {
        eprintln!("[nova] official-plugins 资源不存在（开发构建缺 target/<profile>/official-plugins）");
        return;
    }
    if let Err(e) = copy_dir_all(&src, &plugins.join(OFFICIAL_ID)) {
        eprintln!("[nova] 官方插件复制失败：{e}");
    }
}

pub fn list_dir(home: &Path) -> Res<Vec<PluginInfo>> {

    let plugins = home.join("plugins");
    let data_dir = home.join("plugin-data");
    let mut out = Vec::new();
    for entry in fs::read_dir(&plugins).map_err(|e| format!("无法读取插件目录：{e}"))? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        let Some(m) = manifest_of(&plugins, &id) else { continue };
        let enabled = load_data(&data_dir, &id).enabled;
        out.push(PluginInfo {
            official: id == OFFICIAL_ID,
            id,
            name: m.name,
            version: m.version,
            permissions: m.permissions,
            entry: m.entry,
            contributions: m.contributions,
            enabled,
        });
    }
    out.sort_by(|a, b| b.official.cmp(&a.official).then(a.name.cmp(&b.name)));
    Ok(out)
}

pub fn uninstall(home: &Path, id: &str) -> Res<()> {
    if id == OFFICIAL_ID {
        return Err("官方插件不可卸载，可停用".into());
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("非法插件 id：{id}"));
    }
    let plugins = home.join("plugins");
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    fs::remove_dir_all(plugins.join(id)).map_err(|e| format!("卸载失败：{e}"))?;
    match fs::remove_file(data_dir.join(format!("{id}.json"))) {
        Ok(()) | Err(_) => Ok(()),
    }
}

pub fn set_enabled(home: &Path, id: &str, enabled: bool) -> Res<()> {
    let plugins = home.join("plugins");
    if manifest_of(&plugins, id).is_none() {
        return Err(format!("插件未安装：{id}"));
    }
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    let mut data = load_data(&data_dir, id);
    data.enabled = enabled;
    save_data(&data_dir, id, &data)
}

pub fn storage_get(home: &Path, id: &str, key: &str) -> Res<Option<serde_json::Value>> {
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    Ok(load_data(&data_dir, id).storage.get(key).cloned())
}

pub fn storage_set(home: &Path, id: &str, key: &str, value: serde_json::Value) -> Res<()> {
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    let mut data = load_data(&data_dir, id);
    data.storage.insert(key.to_string(), value);
    save_data(&data_dir, id, &data)
}

pub fn extra_get(home: &Path, id: &str) -> Res<serde_json::Value> {
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    Ok(load_data(&data_dir, id).extra)
}

pub fn extra_set(home: &Path, id: &str, extra: serde_json::Value) -> Res<()> {
    let data_dir = home.join("plugin-data");
    let _guard = lock(&DATA_LOCK);
    let mut data = load_data(&data_dir, id);
    data.extra = extra;
    save_data(&data_dir, id, &data)
}

// ---------- `nova-plugin://` 协议：给沙箱 iframe 供桥客户端、入口文档与插件文件 ----------

/// 桥客户端（宿主注入，插件经 `window.__nova.request(method, params)` 调桥、监听 `nova-event` 收事件）
pub const BRIDGE_JS: &str = r#"(function () {
  var seq = 0
  var pending = new Map()
  window.__nova = {
    request: function (method, params) {
      return new Promise(function (resolve, reject) {
        var id = ++seq
        pending.set(id, { resolve: resolve, reject: reject })
        parent.postMessage({ nova: 'rpc', id: id, method: method, params: params }, '*')
      })
    },
  }
  window.addEventListener('message', function (e) {
    var m = e.data
    if (!m || typeof m !== 'object') return
    if (m.nova === 'event') {
      window.dispatchEvent(new CustomEvent('nova-event', { detail: m }))
      return
    }
    if (m.nova !== 'rpc-result') return
    var p = pending.get(m.id)
    if (!p) return
    pending.delete(m.id)
    if (m.ok) p.resolve(m.result)
    else p.reject(new Error(m.error || '插件桥调用失败'))
  })
  parent.postMessage({ nova: 'ready' }, '*')
})()
"#;

/// 入口文档：先加载桥客户端，再加载插件入口（都在沙箱 iframe 里跑）
fn entry_doc(id: &str, entry: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{id}</title></head><body>\
         <script src=\"/__bridge.js\"></script><script src=\"/{id}/{entry}\"></script></body></html>"
    )
}

fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "css" => "text/css",
        "html" => "text/html",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// 请求路径 → 响应体与类型。`/__bridge.js` 是桥客户端，`/<id>/` 是入口文档，其余按插件目录里的文件供。
pub fn serve(plugins: &Path, path: &str, manifest_of: impl Fn(&str) -> Option<Manifest>) -> Res<(Vec<u8>, &'static str)> {
    if path == "/__bridge.js" {
        return Ok((BRIDGE_JS.as_bytes().to_vec(), "text/javascript"));
    }
    let rel = path.trim_start_matches('/');
    let (id, rest) = rel.split_once('/').unwrap_or((rel, ""));
    let rest = rest.trim_start_matches('/');
    if id.is_empty() {
        return Err("插件路径不合法：应为 /<插件id>/<文件>".into());
    }
    if rest.is_empty() {
        let m = manifest_of(id).ok_or_else(|| format!("插件未安装：{id}"))?;
        return Ok((entry_doc(id, &m.entry).into_bytes(), "text/html"));
    }
    let file = resolve_plugin_file(plugins, id, rest)?;
    let bytes = fs::read(&file).map_err(|e| format!("无法读取插件文件：{e}"))?;
    Ok((bytes, mime_of(&file)))
}

/// 插件文档的 CSP（reviewer 2026-12-02 修复①）：默认全禁、网络零直连——connect-src 'none'，
/// 插件 JS 一律不得直连外网，I/O 只能经宿主桥且须有权限；脚本与样式只认本协议主机。
/// 不用 'self'：沙箱 iframe 是 opaque origin，'self' 的匹配不可靠，直接写协议主机。
/// 两种 URL 形式都放（Windows 是 http://nova-plugin.localhost，macOS/Linux 是 nova-plugin://）。
pub const PLUGIN_CSP: &str = "default-src 'none'; connect-src 'none'; script-src http://nova-plugin.localhost nova-plugin:; style-src http://nova-plugin.localhost nova-plugin:; img-src 'none'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";

/// 协议的完整响应（lib.rs 注册回调直接用）：错误一律 404，头里带 CSP
pub struct PluginHttpResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub csp: &'static str,
    pub body: Vec<u8>,
}

pub fn respond(plugins: &Path, path: &str, manifest_of: impl Fn(&str) -> Option<Manifest>) -> PluginHttpResponse {
    match serve(plugins, path, manifest_of) {
        Ok((body, content_type)) => PluginHttpResponse { status: 200, content_type, csp: PLUGIN_CSP, body },
        Err(message) => PluginHttpResponse {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            csp: PLUGIN_CSP,
            body: message.into_bytes(),
        },
    }
}

// ---------- 市场（ADR-052）：GitHub 索引仅展示 + 跳转仓库，本期不做在线装 ----------

/// 市场索引地址：配置常量（占位默认，负责人后续填真值；索引是静态 JSON，本期不做在线安装）
pub const MARKET_INDEX_URL: &str = "https://raw.githubusercontent.com/nova-app/plugins/main/index.json";

/// 索引里的一条（`backend.ts` 的 `MarketEntry`）
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MarketEntry {
    pub name: String,
    pub repo: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
}

pub fn market_list() -> Res<Vec<MarketEntry>> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(15)).user_agent("Nova-Market").build();
    let response = agent.get(MARKET_INDEX_URL).call().map_err(|e| format!("市场索引拉取失败：{e}"))?;
    if response.status() != 200 {
        return Err(format!("市场索引拉取失败（HTTP {}）", response.status()));
    }
    let text = response.into_string().map_err(|e| format!("读取市场索引失败：{e}"))?;
    serde_json::from_str::<Vec<MarketEntry>>(&text).map_err(|e| format!("市场索引格式不合法：{e}"))
}

/// 跳转 GitHub 仓库：只认 https://github.com/ 且不含引号、空白与控制字符（防注入），原生浏览器打开
pub fn open_repo(url: &str) -> Res<()> {
    validate_repo_url(url)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .raw_arg("/C")
            .raw_arg(format!("start \"\" \"{}\"", url))
            .spawn()
            .map_err(|e| format!("无法打开浏览器：{e}"))?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open").arg(url).spawn().map_err(|e| format!("无法打开浏览器：{e}"))?;
    }
    Ok(())
}

/// 仓库链接校验（与打开动作分离，便于单测不真开浏览器）
fn validate_repo_url(url: &str) -> Res<()> {
    let ok_prefix = url.starts_with("https://github.com/");
    let ok_chars = !url.is_empty() && url.chars().all(|c| c.is_ascii_alphanumeric() || "-._~:?#[]@!$'()*+,;=%&/".contains(c));
    if !ok_prefix || !ok_chars {
        return Err("只支持打开 github.com 的仓库链接".into());
    }
    Ok(())
}

// ---------- 命令 ----------

/// 插件来源选择对话框：文件夹。系统对话框必须在主线程（同 `vault::pick_folder`），
/// 不登记 open_vault 凭据——插件目录不是知识库。
#[tauri::command]
pub fn plugin_pick_folder(_handle: tauri::AppHandle) -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择插件文件夹（内含 manifest.json）")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

/// 插件来源选择对话框：zip 包
#[tauri::command]
pub fn plugin_pick_zip(_handle: tauri::AppHandle) -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择插件 zip 包")
        .add_filter("插件包", &["zip"])
        .pick_file()
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn plugin_list(handle: tauri::AppHandle) -> Result<Vec<PluginInfo>, String> {
    state::blocking(handle.clone(), move |_| list_dir(&crate::settings::config_dir(&handle)?)).await
}

/// 市场索引（Rust 侧拉取：WebView 的 CSP 不放开外部域名，W1 无此需要）
#[tauri::command]
pub async fn plugin_market_list() -> Result<Vec<MarketEntry>, String> {
    tauri::async_runtime::spawn_blocking(market_list)
        .await
        .unwrap_or_else(|e| Err(format!("内部错误：{e}")))
}

#[tauri::command]
pub async fn plugin_open_repo(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_repo(&url))
        .await
        .unwrap_or_else(|e| Err(format!("内部错误：{e}")))
}

/// 安装 = 本地导入（目录或 zip，路径来自原生对话框）。返回清单供授权 UI 展示；安装后默认停用。
#[tauri::command]
pub async fn plugin_install(handle: tauri::AppHandle, path: String) -> Result<Manifest, String> {
    state::blocking(handle.clone(), move |_| {
        let plugins = plugins_dir(&handle)?;
        let src = PathBuf::from(&path);
        if src.is_dir() {
            install_from_dir(&src, &plugins)
        } else if src.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("zip")).unwrap_or(false) {
            install_from_zip(&src, &plugins)
        } else {
            Err("请选择插件目录或 .zip 文件".into())
        }
        .map(|(id, m)| {
            let _ = set_enabled(&plugins, &id, false);
            m
        })
    })
    .await
}

#[tauri::command]
pub async fn plugin_uninstall(handle: tauri::AppHandle, id: String) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| uninstall(&crate::settings::config_dir(&handle)?, &id)).await
}

#[tauri::command]
pub async fn plugin_set_enabled(handle: tauri::AppHandle, id: String, enabled: bool) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| set_enabled(&crate::settings::config_dir(&handle)?, &id, enabled)).await
}

#[tauri::command]
pub async fn plugin_storage_get(handle: tauri::AppHandle, id: String, key: String) -> Result<Option<serde_json::Value>, String> {
    state::blocking(handle.clone(), move |_| storage_get(&crate::settings::config_dir(&handle)?, &id, &key)).await
}

#[tauri::command]
pub async fn plugin_storage_set(handle: tauri::AppHandle, id: String, key: String, value: serde_json::Value) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| storage_set(&crate::settings::config_dir(&handle)?, &id, &key, value)).await
}

#[tauri::command]
pub async fn plugin_data_get(handle: tauri::AppHandle, id: String) -> Result<serde_json::Value, String> {
    state::blocking(handle.clone(), move |_| extra_get(&crate::settings::config_dir(&handle)?, &id)).await
}

#[tauri::command]
pub async fn plugin_data_set(handle: tauri::AppHandle, id: String, extra: serde_json::Value) -> Result<(), String> {
    state::blocking(handle.clone(), move |_| extra_set(&crate::settings::config_dir(&handle)?, &id, extra)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    fn manifest_json(name: &str, perms: &[&str], entry: &str) -> serde_json::Value {
        serde_json::json!({ "name": name, "version": "1.0.0", "permissions": perms, "entry": entry })
    }

    #[test]
    fn manifest_validation_accepts_known_permissions_and_rejects_unknown() {
        let m = parse_manifest(&manifest_json("测试插件", &["commands", "sidebar", "note.read", "note.write", "settings.storage", "sync.webdav"], "entry.js")).unwrap();
        assert_eq!(m.permissions.len(), 6);
        assert_eq!(m.name, "测试插件");

        for (value, why) in [
            (manifest_json("", &[], "e.js"), "空名称"),
            (manifest_json("x", &[], ""), "空入口"),
            (serde_json::json!({"name": "x", "version": "", "permissions": [], "entry": "e.js"}), "空版本"),
            (manifest_json("x", &["no-such-perm"], "e.js"), "未知权限"),
            (manifest_json("x", &[], "../outside.js"), "入口穿越"),
            (manifest_json("x", &[], "/abs.js"), "绝对路径入口"),
            (manifest_json("x", &[], "sub\\win.js"), "反斜杠入口"),
            (serde_json::json!({"name": "x", "version": "1", "permissions": "commands", "entry": "e.js"}), "权限不是数组"),
        ] {
            assert!(parse_manifest(&value).is_err(), "{why} 应被拒绝");
        }
    }

    #[test]
    fn parse_manifest_signature_field_reserved_for_market() {
        let mut v = manifest_json("Sig Plugin", &["note.read"], "entry.js");
        v["signature"] = serde_json::json!("b64sig");
        assert_eq!(parse_manifest(&v).unwrap().signature.as_deref(), Some("b64sig"));
        // 存量清单无签名字段 → None，解析行为不变（ADR-061：MVP 不验签）
        let m = parse_manifest(&manifest_json("Plain", &["note.read"], "entry.js")).unwrap();
        assert_eq!(m.signature, None);
    }

    #[test]
    fn parse_manifest_contributions_passthrough() {
        let mut v = manifest_json("Hub", &["sidebar"], "entry.js");
        v["contributions"] = serde_json::json!({ "views": [{ "id": "hub", "title": "信息中心" }] });
        assert!(parse_manifest(&v).unwrap().contributions.is_some(), "贡献声明透传（T-122，形状由前端校验）");
        // 存量清单无该字段 → None，解析行为不变
        let m = parse_manifest(&manifest_json("Plain", &["sidebar"], "entry.js")).unwrap();
        assert_eq!(m.contributions, None);
    }

    #[test]
    fn slug_keeps_ascii_words_and_falls_back_on_cjk_only() {
        assert_eq!(slug_of("WebDAV 同步"), "webdav");
        assert_eq!(slug_of("My_Plugin-2"), "my_plugin-2");
        assert_eq!(slug_of("纯中文"), "plugin");
        assert_eq!(slug_of("--"), "plugin");
    }

    #[test]
    fn available_list_and_install_from_resources_roundtrip() {
        let dir = test_dir("avail-resources");
        let src = dir.join("res").join("hub");
        fs::create_dir_all(&src).unwrap();
        fs::write(
            src.join("manifest.json"),
            r#"{"name":"Hub","version":"1.0.0","description":"信息中心","permissions":["sidebar","settings.storage","net.hub"],"entry":"entry.js"}"#,
        )
        .unwrap();
        fs::write(src.join("entry.js"), ";").unwrap();
        let home = dir.join("home");
        fs::create_dir_all(&home).unwrap();
        set_available_src(dir.join("res"));
        let list = available_list(&home).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "hub");
        assert!(!list[0].installed);
        assert_eq!(list[0].description, "信息中心");
        let (id, m) = install_from_resources("hub", &home).unwrap();
        assert_eq!(id, "hub");
        assert_eq!(m.name, "Hub");
        assert!(home.join("plugins").join("hub").join("entry.js").exists(), "整目录复制进位");
        let list2 = available_list(&home).unwrap();
        assert!(list2[0].installed, "装后清单标已装");
        assert!(install_from_resources("hub", &home).is_err(), "重复安装拒");
        assert!(install_from_resources("../escape", &home).is_err(), "id 穿越拒");
    }

    #[test]
    fn net_permissions_whitelisted_others_rejected() {
        let ok = serde_json::json!({"name":"Hub","version":"1.0.0","permissions":["net.hub"],"entry":"entry.js"});
        assert!(parse_manifest(&ok).is_ok(), "net.hub 在 v0.1 白名单");
        let bad = serde_json::json!({"name":"Hub","version":"1.0.0","permissions":["net.any"],"entry":"entry.js"});
        assert!(parse_manifest(&bad).is_err(), "未知权限仍拒");
    }

    #[test]
    fn install_from_dir_copies_tree_and_fills_id() {
        let dir = test_dir("plugin-install-dir");
        let src = dir.join("src");
        fs::create_dir_all(src.join("lib")).unwrap();
        fs::write(src.join("manifest.json"), serde_json::to_vec(&manifest_json("Demo Plugin", &["note.read"], "entry.js")).unwrap()).unwrap();
        fs::write(src.join("entry.js"), "// demo").unwrap();
        fs::write(src.join("lib/util.js"), "// util").unwrap();
        let plugins = dir.join("plugins");
        fs::create_dir_all(&plugins).unwrap();

        let (id, m) = install_from_dir(&src, &plugins).unwrap();
        assert_eq!(id, "demo-plugin");
        assert_eq!(m.permissions, ["note.read"]);
        assert_eq!(fs::read_to_string(plugins.join(&id).join("entry.js")).unwrap(), "// demo");
        assert_eq!(fs::read_to_string(plugins.join(&id).join("lib/util.js")).unwrap(), "// util");
        // 重复安装同名被拒
        assert!(install_from_dir(&src, &plugins).is_err());
    }

    #[test]
    fn install_from_zip_extracts_and_blocks_zip_slip() {
        use std::io::Write as _;
        let dir = test_dir("plugin-install-zip");
        let plugins = dir.join("plugins");
        fs::create_dir_all(&plugins).unwrap();

        // 正常包：唯一一级目录里的 manifest.json
        let zip_path = dir.join("demo.zip");
        {
            let file = fs::File::create(&zip_path).unwrap();
            let mut w = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("my-plugin/manifest.json", opts).unwrap();
            w.write_all(serde_json::to_vec(&manifest_json("Zipped", &["sidebar"], "e.js")).unwrap().as_slice()).unwrap();
            w.start_file("my-plugin/e.js", opts).unwrap();
            w.write_all(b"// zipped").unwrap();
            w.finish().unwrap();
        }
        let (id, m) = install_from_zip(&zip_path, &plugins).unwrap();
        assert_eq!(id, "zipped");
        assert_eq!(m.name, "Zipped");
        assert_eq!(fs::read_to_string(plugins.join(&id).join("e.js")).unwrap(), "// zipped");

        // zip-slip 包：整包拒绝，一个文件都不落
        let evil_path = dir.join("evil.zip");
        {
            let file = fs::File::create(&evil_path).unwrap();
            let mut w = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("p/manifest.json", opts).unwrap();
            w.write_all(serde_json::to_vec(&manifest_json("Evil", &[], "e.js")).unwrap().as_slice()).unwrap();
            w.start_file("p/../evil.js", opts).unwrap();
            w.write_all(b"evil").unwrap();
            w.finish().unwrap();
        }
        assert!(install_from_zip(&evil_path, &plugins).is_err(), "zip-slip 一票否决");
        assert!(!dir.join("evil.js").exists(), "越界条目不得写出插件目录");
        assert!(!plugins.join("evil").exists(), "被拒的包不落任何文件");
    }

    #[test]
    fn storage_is_isolated_per_plugin_and_uninstall_clears_data() {
        let dir = test_dir("plugin-storage");
        let data = dir.join("plugin-data");
        fs::create_dir_all(&data).unwrap();

        storage_set_raw(&data, "a", "k", serde_json::json!(1)).unwrap();
        storage_set_raw(&data, "b", "k", serde_json::json!(2)).unwrap();
        assert_eq!(storage_get_raw(&data, "a", "k").unwrap(), Some(serde_json::json!(1)));
        assert_eq!(storage_get_raw(&data, "b", "k").unwrap(), Some(serde_json::json!(2)), "按插件 id 隔离");
        assert_eq!(storage_get_raw(&data, "c", "k").unwrap(), None);

        let mut extra = extra_get_raw(&data, "a").unwrap();
        extra["journal"] = serde_json::json!({"entries": {"a.md": 1}});
        extra_set_raw(&data, "a", &extra).unwrap();
        assert_eq!(extra_get_raw(&data, "a").unwrap()["journal"]["entries"]["a.md"], 1);
        assert_eq!(load_data(&data, "a").enabled, false, "默认停用");

        set_enabled_raw(&data, "a", true).unwrap();
        assert!(load_data(&data, "a").enabled);
        fs::remove_file(data.join("a.json")).unwrap();
        assert_eq!(load_data(&data, "a"), PluginData::default(), "卸载清数据文件后回到默认");
    }

    #[test]
    fn plugin_file_resolution_rejects_traversal_and_outside_ids() {
        let dir = test_dir("plugin-resolve");
        let plugins = dir.join("plugins");
        fs::create_dir_all(plugins.join("p/sub")).unwrap();
        fs::write(plugins.join("p/e.js"), "x").unwrap();
        assert!(resolve_plugin_file(&plugins, "p", "e.js").is_ok());
        assert!(resolve_plugin_file(&plugins, "p", "../p/e.js").is_err());
        assert!(resolve_plugin_file(&plugins, "p", ".nova/index.db").is_err());
        assert!(resolve_plugin_file(&plugins, "../plugins/p", "e.js").is_err());
        assert!(resolve_plugin_file(&plugins, "missing", "e.js").is_err());
    }

    #[test]
    fn serve_returns_doc_bridge_and_files() {
        let dir = test_dir("plugin-serve");
        let plugins = dir.join("plugins");
        fs::create_dir_all(plugins.join("webdav")).unwrap();
        fs::write(plugins.join("webdav/manifest.json"), serde_json::to_vec(&manifest_json("WebDAV", &["sync.webdav"], "entry.js")).unwrap()).unwrap();
        fs::write(plugins.join("webdav/entry.js"), "// w").unwrap();

        let names = |id: &str| manifest_of(&plugins, id);
        let (doc, ty) = serve(&plugins, "/webdav/", names).unwrap();
        assert_eq!(ty, "text/html");
        let doc = String::from_utf8(doc).unwrap();
        assert!(doc.contains("/__bridge.js") && doc.contains("/webdav/entry.js"));
        let (js, ty) = serve(&plugins, "/__bridge.js", names).unwrap();
        assert_eq!(ty, "text/javascript");
        assert!(String::from_utf8(js).unwrap().contains("__nova"));
        let (entry, ty) = serve(&plugins, "/webdav/entry.js", names).unwrap();
        assert_eq!((ty, String::from_utf8(entry).unwrap().as_str()), ("text/javascript", "// w"));
        assert!(serve(&plugins, "/webdav/nope.js", names).is_err());
        assert!(serve(&plugins, "/missing/", names).is_err());
    }

    /// reviewer 修复①：协议响应（文档/桥/文件/404 全部）必须带 CSP——connect-src 'none'，
    /// 默认全禁，脚本与样式只认本协议主机，无任何 unsafe 放行口子
    #[test]
    fn every_protocol_response_carries_blocking_csp() {
        let dir = test_dir("plugin-csp");
        let plugins = dir.join("plugins");
        fs::create_dir_all(plugins.join("webdav")).unwrap();
        fs::write(plugins.join("webdav/manifest.json"), serde_json::to_vec(&manifest_json("WebDAV", &[], "entry.js")).unwrap()).unwrap();
        fs::write(plugins.join("webdav/entry.js"), "// w").unwrap();
        fs::write(plugins.join("webdav/style.css"), "body{}").unwrap();

        let names = |id: &str| manifest_of(&plugins, id);
        for path in ["/webdav/", "/__bridge.js", "/webdav/entry.js", "/webdav/style.css", "/missing/", "/webdav/nope.js"] {
            let r = respond(&plugins, path, names);
            let csp = r.csp;
            assert_eq!(csp, PLUGIN_CSP, "{path} 响应必须带统一 CSP");
            assert!(csp.contains("default-src 'none'"), "{path}: {csp}");
            assert!(csp.contains("connect-src 'none'"), "{path}: {csp}");
            assert!(
                csp.contains("script-src http://nova-plugin.localhost nova-plugin:"),
                "{path}: {csp}"
            );
            assert!(!csp.contains("unsafe"), "{path}: CSP 不得有 unsafe-* 放行：{csp}");
            // script-src 已断言为精确主机源（含全等检查），scheme 级 `http:` 放行不可能出现
        }
        // 成功与 404 的形态
        assert_eq!(respond(&plugins, "/webdav/", names).status, 200);
        assert_eq!(respond(&plugins, "/missing/", names).status, 404);
    }

    // 与命令同参的裸目录版本，测试不需要 AppHandle
    fn storage_get_raw(dir: &Path, id: &str, key: &str) -> Res<Option<serde_json::Value>> {
        Ok(load_data(dir, id).storage.get(key).cloned())
    }
    fn storage_set_raw(dir: &Path, id: &str, key: &str, value: serde_json::Value) -> Res<()> {
        let mut data = load_data(dir, id);
        data.storage.insert(key.into(), value);
        save_data(dir, id, &data)
    }
    fn extra_get_raw(dir: &Path, id: &str) -> Res<serde_json::Value> {
        Ok(load_data(dir, id).extra)
    }
    fn extra_set_raw(dir: &Path, id: &str, extra: &serde_json::Value) -> Res<()> {
        let mut data = load_data(dir, id);
        data.extra = extra.clone();
        save_data(dir, id, &data)
    }
    fn set_enabled_raw(dir: &Path, id: &str, enabled: bool) -> Res<()> {
        let mut data = load_data(dir, id);
        data.enabled = enabled;
        save_data(dir, id, &data)
    }

    #[test]
    fn market_entry_parses_index_shape_and_extra_fields_are_fine() {
        let entries: Vec<MarketEntry> = serde_json::from_str(
            r#"[{"name":"WebDAV 同步","repo":"https://github.com/nova-app/plugin-webdav","description":"整库双向同步","version":"1.0.0"},
                {"name":"极简","repo":"https://github.com/a/b"}]"#,
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "WebDAV 同步");
        assert_eq!(entries[1].description, "", "缺省字段回落空串");
    }

    #[test]
    fn open_repo_only_accepts_clean_github_urls() {
        assert!(validate_repo_url("https://github.com/nova-app/plugin-webdav").is_ok(), "合法仓库链接放行");
        assert!(validate_repo_url("https://evil.com/x").is_err(), "非 github 域拒绝");
        assert!(validate_repo_url("http://github.com/x").is_err(), "必须 https");
        assert!(validate_repo_url("https://github.com/x\"&calc").is_err(), "引号拒绝");
        assert!(validate_repo_url("https://github.com/a b").is_err(), "空白拒绝");
        assert!(validate_repo_url("https://github.com/中文/repo").is_err(), "只放 ASCII");
        assert!(validate_repo_url("").is_err());
    }
}
