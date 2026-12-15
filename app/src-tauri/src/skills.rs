//! Skills 本地技能（N3b，14 号 §9 + ADR-052）：`$NOVA_HOME/skills/<id>/`，
//! SKILL.md（frontmatter：name/description/triggers/pinyin）+ manifest.json（entry 仅
//! 签名与市场按 ADR-052 后置——本期只有本地文件夹导入与设置页管理。
//! 内置技能（W2，6 个 knowledge-*）：随包分发（resources/skills/，官方插件同款），
//! 启动缺失即复制进 skills/（T-129 起：用户显式删除过的内置技能记 removed 标记，
//! 启动跳过不再补齐——升级永不复活；重新导入同名技能即清标记）。
//! 运行期零脚本：技能只产出提示词模板（变量替换）与 MCP 工具白名单（与授权取交集），
//! 所有副作用仍走 MCP 的 P5 网关（写类逐次确认不因技能放宽）。

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use ts_rs::TS;

use crate::notes;
use crate::util::{safe_join, Res};

/// entry.type 白名单（14 号 §9 规则表）：其余类型（script/wasm/…）一律拒绝加载
pub const ENTRY_TYPES: [&str; 3] = ["prompt", "workflow", "tool_allowlist"];
/// 技能参数 input.type 白名单（T-61）：其余类型拒绝加载；缺省（空）按 text 处理
pub const INPUT_TYPES: [&str; 4] = ["text", "textarea", "number", "boolean"];
/// 注入本轮的技能提示词上限（字符）：超限截断，防一个坏模板吃满上下文
const PROMPT_CAP: usize = 20_000;

/// manifest.json 的 entry 段
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// 只允许 prompt / workflow / tool_allowlist（ENTRY_TYPES）
    #[serde(rename = "type", default)]
    pub kind: String,
    /// 技能目录内的相对路径（prompt 型 = 提示词模板，支持 {{query}} / {{citations}}）
    #[serde(default)]
    pub file: String,
}

/// 技能参数声明（T-61 参数配置，manifest inputs 段）：`/` 唤起弹参数表单，值替换模板里的 {{name}}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SkillInput {
    /// 模板变量名与表单字段名（只允许字母数字与 -_，校验见 validate_manifest）
    pub name: String,
    /// 表单显示名；空 = 用 name
    #[serde(default)]
    pub label: String,
    /// text / textarea / number / boolean（INPUT_TYPES）；缺省 text
    #[serde(rename = "type", default)]
    pub kind: String,
}

/// manifest.json（14 号 §9.1 的本地子集）：签名段本期不做（ADR-052）
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Manifest {
    pub schema_version: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub entry: Entry,
    /// 允许调用的 MCP 工具名；运行时与「enabled 且已授权」的工具取交集生效
    #[serde(default)]
    pub tool_allowlist: Vec<String>,
    /// 技能参数声明（T-61）：`/` 唤起时的表单字段，值经 apply_params 进提示词变量
    #[serde(default)]
    pub inputs: Vec<SkillInput>,
}

/// SKILL.md frontmatter（name 必填；description/triggers 可省）
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SkillMd {
    pub name: String,
    pub description: String,
    pub triggers: Vec<String>,
    /// 拼音别名（T-61 `/` 拼音过滤）：全拼/首字母，如 [beifen, bf]；可省
    pub pinyin: Vec<String>,
}

/// 解析 SKILL.md：开栏 frontmatter 里取 name/description/triggers；没有 frontmatter 或缺 name 视为无效
pub fn parse_skill_md(text: &str) -> Option<SkillMd> {
    let yaml = crate::index::frontmatter_of(text)?;
    let value = serde_yaml::from_str::<serde_yaml::Value>(yaml).ok()?;
    let map = value.as_mapping()?;
    let get = |key: &str| map.get(serde_yaml::Value::String(key.into()));
    let name = get("name")?.as_str()?.trim().to_string();
    if name.is_empty() {
        return None;
    }
    // pinyin 别名（T-61）：YAML 序列，或逗号/空格分隔的裸标量（`pinyin: beifen, bf`）
    let mut pinyin = Vec::new();
    match get("pinyin") {
        Some(serde_yaml::Value::Sequence(xs)) => {
            for x in xs {
                if let Some(t) = x.as_str() {
                    let t = t.trim().to_string();
                    if !t.is_empty() {
                        pinyin.push(t);
                    }
                }
            }
        }
        Some(v) => {
            if let Some(t) = v.as_str() {
                for part in t.split([',', '，', ' ']) {
                    let part = part.trim();
                    if !part.is_empty() {
                        pinyin.push(part.to_string());
                    }
                }
            }
        }
        None => {}
    }
    let description = get("description").and_then(|v| v.as_str()).unwrap_or_default().trim().to_string();
    let mut triggers = Vec::new();
    match get("triggers") {
        Some(serde_yaml::Value::Sequence(xs)) => {
            for x in xs {
                if let Some(t) = x.as_str() {
                    let t = t.trim().to_string();
                    if !t.is_empty() {
                        triggers.push(t);
                    }
                }
            }
        }
        // 裸标量：单个触发词
        Some(v) => {
            if let Some(t) = v.as_str() {
                let t = t.trim().to_string();
                if !t.is_empty() {
                    triggers.push(t);
                }
            }
        }
        None => {}
    }
    Some(SkillMd { name, description, triggers, pinyin })
}

/// entry 与工具白名单的静态校验（不含文件存在性，便于纯函数测试）
pub fn validate_manifest(manifest: &Manifest) -> Res<()> {
    if manifest.name.trim().is_empty() {
        return Err("manifest 缺少技能名称（name）".into());
    }
    if !ENTRY_TYPES.contains(&manifest.entry.kind.as_str()) {
        return Err(format!(
            "entry.type「{}」不合法：只允许 {}（禁止脚本与 WASM）",
            manifest.entry.kind,
            ENTRY_TYPES.join(" / ")
        ));
    }
    if manifest.entry.file.trim().is_empty() {
        return Err("manifest 缺少入口文件（entry.file）".into());
    }
    safe_join(Path::new(""), &manifest.entry.file).map_err(|_| format!("entry.file 必须是技能目录内的相对路径：{}", manifest.entry.file))?;
    for tool in &manifest.tool_allowlist {
        if tool.trim().is_empty() {
            return Err("tool_allowlist 里有空白工具名".into());
        }
    }
    let mut seen_inputs = std::collections::HashSet::new();
    for input in &manifest.inputs {
        if input.name.is_empty() || !input.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(format!("inputs 里有非法参数名「{}」：只允许字母数字与 -_", input.name));
        }
        if !seen_inputs.insert(input.name.clone()) {
            return Err(format!("inputs 里有重复参数名「{}」", input.name));
        }
        if !input.kind.is_empty() && !INPUT_TYPES.contains(&input.kind.as_str()) {
            return Err(format!(
                "inputs「{}」的 type「{}」不合法：只允许 {}（缺省 text）",
                input.name,
                input.kind,
                INPUT_TYPES.join(" / ")
            ));
        }
    }
    Ok(())
}

/// 设置页的一条技能视图（`lib/skills.ts` 的 `SkillView`）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SkillView {
    /// 安装目录名
    pub id: String,
    pub name: String,
    pub description: String,
    pub triggers: Vec<String>,
    pub version: String,
    pub entry_type: String,
    pub entry_file: String,
    pub tool_allowlist: Vec<String>,
    /// 技能参数声明（T-61）：`/` 唤起弹参数表单（FloatCard），值组装进提示词变量
    pub inputs: Vec<SkillInput>,
    /// 拼音别名（T-61 `/` 拼音过滤）：SKILL.md frontmatter pinyin 段
    pub pinyin: Vec<String>,
    pub enabled: bool,
    /// 来源（PRD 字段表，只读派生）：同名 id 的优先级依据——
    /// vault_pi > vault_agent > vault_nova > global_pi > global_agent > installed/builtin（skills/ 目录）
    pub origin: String,
    /// true = 同名 id 被更高优先级来源遮蔽：仍列出（`/` 补全面板标注「被同名覆盖」），生效的永远是未遮蔽那份
    pub shadowed: bool,
}

/// `skills_list` 的返回：加载失败的目录跳过并汇总（PRD 报错口径）
#[derive(Default, Serialize)]
pub struct SkillsList {
    pub skills: Vec<SkillView>,
    pub errors: Vec<String>,
}

pub fn skills_dir(handle: &tauri::AppHandle) -> Res<PathBuf> {
    skills_dir_at(&crate::settings::config_dir(handle)?)
}

/// dir 形态的技能目录（nova-core sidecar）：`$NOVA_HOME/skills/`
pub fn skills_dir_at(home: &std::path::Path) -> Res<PathBuf> {
    let dir = home.join("skills");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建技能目录：{e}"))?;
    Ok(dir)
}

/// skills-state.json 的落盘形态（T-24 起）：enabled = 启停表；versions = 已装技能版本
/// （「包内 > 已装才覆盖升级」的判定记录，卸载同步清）。removed = 用户显式删除过的内置技能
/// （T-129：启动补齐跳过，升级永不复活）。旧形态是纯 `{id: bool}`，读取先行兼容。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SkillsState {
    #[serde(default)]
    pub enabled: HashMap<String, bool>,
    #[serde(default)]
    pub versions: HashMap<String, String>,
    #[serde(default)]
    pub removed: std::collections::BTreeSet<String>,
}

pub fn load_state(handle: &tauri::AppHandle) -> SkillsState {
    crate::settings::config_dir(handle).map(|home| load_state_dir(&home)).unwrap_or_default()
}

pub fn load_state_dir(home: &std::path::Path) -> SkillsState {
    fs::read(home.join("skills-state.json"))
        .ok()
        .and_then(|bytes| {
            // 旧形态（纯 id→bool）先试：serde 默认忽略未知字段，新形态解析不会报错，顺序不能反
            if let Ok(enabled) = serde_json::from_slice::<HashMap<String, bool>>(&bytes) {
                return Some(SkillsState { enabled, versions: HashMap::new(), removed: Default::default() });
            }
            serde_json::from_slice::<SkillsState>(&bytes).ok()
        })
        .unwrap_or_default()
}

pub fn save_state(handle: &tauri::AppHandle, state: &SkillsState) -> Res<()> {
    save_state_dir(&crate::settings::config_dir(handle)?, state)
}

pub fn save_state_dir(home: &std::path::Path, state: &SkillsState) -> Res<()> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    notes::write_atomic(&home.join("skills-state.json"), &bytes)
}

/// 扫描 skills/ 目录：逐目录加载，坏的跳过并把原因放进 errors（加载失败不阻断其余技能）
pub fn load_all(dir: &Path, enabled: &HashMap<String, bool>) -> SkillsList {
    let mut out = SkillsList::default();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    ids.sort();
    for id in ids {
        // skills/ 里只有设置安装与内置（内置 id = 随包 6 个）；同 id 遮蔽由 load_all_sources 统一标注
        let origin = if BUILTIN_IDS.contains(&id.as_str()) { "builtin" } else { "installed" };
        match load_one(&dir.join(&id)) {
            Ok((md, manifest)) => out.skills.push(SkillView {
                enabled: *enabled.get(&id).unwrap_or(&false),
                id,
                name: md.name,
                description: md.description,
                triggers: md.triggers,
                version: manifest.version,
                entry_type: manifest.entry.kind,
                entry_file: manifest.entry.file,
                tool_allowlist: manifest.tool_allowlist,
                inputs: manifest.inputs,
                pinyin: md.pinyin,
                // skills/ 里只有设置安装与内置；origin 见上方判定
                origin: origin.into(),
                shadowed: false,
            }),
            Err(reason) => out.errors.push(format!("{id}：{reason}")),
        }
    }
    out
}

// ---------- 目录自动发现（skills 交互重做 PRD 裁定 2/4） ----------

/// 目录发现装载：目录含合法 SKILL.md（frontmatter 有 name）即装载；manifest.json 可省——
/// 缺省时 entry=(prompt, SKILL.md 正文)、tool_allowlist=[]（兼容标准 Agent Skills 格式）；
/// 在场时按既有语义校验（坏 manifest / 坏 entry.file 照样汇总 errors，AC9）
fn load_discovered(dir: &Path) -> Res<(SkillMd, Manifest)> {
    let md_text = fs::read_to_string(dir.join("SKILL.md")).map_err(|_| "缺少 SKILL.md".to_string())?;
    let md = parse_skill_md(&md_text).ok_or("SKILL.md 缺少 frontmatter 或 name")?;
    let Ok(raw) = fs::read(dir.join("manifest.json")) else {
        return Ok((
            md.clone(),
            Manifest { name: md.name, entry: Entry { kind: "prompt".into(), file: "SKILL.md".into() }, ..Manifest::default() },
        ));
    };
    let manifest: Manifest = serde_json::from_slice(&raw).map_err(|e| format!("manifest.json 不是合法 JSON：{e}"))?;
    validate_manifest(&manifest)?;
    let entry = safe_join(dir, &manifest.entry.file).map_err(|_| "entry.file 必须是技能目录内的相对路径".to_string())?;
    if !entry.is_file() {
        return Err(format!("入口文件不存在：{}", manifest.entry.file));
    }
    Ok((md, manifest))
}

/// SKILL.md 正文（去头部 frontmatter）：无 manifest 技能的提示词模板（read_prompt 的 SKILL.md 入口专用）
fn skill_md_body(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("---\r\n").or_else(|| text.strip_prefix("---\n")) else {
        return text;
    };
    let mut best: Option<(usize, usize)> = None;
    for mark in ["\n---\r\n", "\n---\n", "\n...\r\n", "\n...\n"] {
        if let Some(at) = rest.find(mark) {
            if best.map_or(true, |(p, _)| at < p) {
                best = Some((at, mark.len()));
            }
        }
    }
    let Some((at, len)) = best else { return text };
    rest[at + len..].trim_start_matches(['\r', '\n'])
}

/// 把一个来源的技能并入全源清单：同名 id 先到先得（高优先级生效），后者标 shadowed（仍列出）
fn push_skill(out: &mut SkillsList, seen: &mut std::collections::HashSet<String>, mut view: SkillView) {
    view.shadowed = seen.contains(&view.id);
    seen.insert(view.id.clone());
    out.skills.push(view);
}

/// 扫描一个目录发现根（库级 / 全局的 .pi/skills、.agent/skills）：目录技能放入即装即启用（零按钮、不进 skills-state.json）
fn scan_discovered(dir: &Path, origin: &str, seen: &mut std::collections::HashSet<String>, out: &mut SkillsList) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        // 点目录是元数据（T-110 快照落 .nova/skills/.snapshots/），不是技能目录，跳过不报错
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    ids.sort();
    for id in ids {
        match load_discovered(&dir.join(&id)) {
            Ok((md, manifest)) => push_skill(out, seen, SkillView {
                enabled: true,
                shadowed: false,
                origin: origin.into(),
                id,
                name: md.name,
                description: md.description,
                triggers: md.triggers,
                version: manifest.version,
                entry_type: manifest.entry.kind,
                entry_file: manifest.entry.file,
                tool_allowlist: manifest.tool_allowlist,
                inputs: manifest.inputs,
                pinyin: md.pinyin,
            }),
            Err(reason) => out.errors.push(format!("{id}：{reason}")),
        }
    }
}

/// 全源技能清单（PRD 裁定 4 优先级）：库级 .pi/.agent/.nova → 全局 .pi/.agent → skills/（设置安装 + 内置）。
/// 同名 id 低优先级被遮蔽（shadowed=true 仍列出）；坏目录跳过并汇总（「{目录名}：{原因}」口径不变）。
/// 每次调用都是轻量重扫：vault-fs-changed 后免重启刷新
pub fn load_all_sources(skills: &Path, vault_root: Option<&str>, home: &Path, enabled: &HashMap<String, bool>) -> SkillsList {
    let mut out = SkillsList::default();
    let mut seen = std::collections::HashSet::new();
    let mut roots: Vec<(&str, PathBuf)> = Vec::new();
    if let Some(root) = vault_root {
        let base = Path::new(root);
        roots.push(("vault_pi", base.join(".pi").join("skills")));
        roots.push(("vault_agent", base.join(".agent").join("skills")));
        // T-61 跨库技能同步：库 .nova/skills/ 存用户技能副本（sync_vault_dir 落盘），切库按库加载
        roots.push(("vault_nova", base.join(".nova").join("skills")));
    }
    roots.push(("global_pi", home.join(".pi").join("skills")));
    roots.push(("global_agent", home.join(".agent").join("skills")));
    for (origin, dir) in &roots {
        scan_discovered(dir, origin, &mut seen, &mut out);
    }
    let mut installed = load_all(skills, enabled);
    for view in installed.skills.drain(..) {
        push_skill(&mut out, &mut seen, view);
    }
    out.errors.append(&mut installed.errors);
    out
}

/// 加载单个技能目录：SKILL.md + manifest.json 都要齐且合法
fn load_one(dir: &Path) -> Res<(SkillMd, Manifest)> {
    let md_text = fs::read_to_string(dir.join("SKILL.md")).map_err(|_| "缺少 SKILL.md".to_string())?;
    let md = parse_skill_md(&md_text).ok_or("SKILL.md 缺少 frontmatter 或 name")?;
    let raw = fs::read(dir.join("manifest.json")).map_err(|_| "缺少 manifest.json".to_string())?;
    let manifest: Manifest =
        serde_json::from_slice(&raw).map_err(|e| format!("manifest.json 不是合法 JSON：{e}"))?;
    validate_manifest(&manifest)?;
    // entry.file 必须真实存在（prompt 模板缺失 = 加载失败，不等运行时才炸）
    let entry = safe_join(dir, &manifest.entry.file).map_err(|_| "entry.file 必须是技能目录内的相对路径".to_string())?;
    if !entry.is_file() {
        return Err(format!("入口文件不存在：{}", manifest.entry.file));
    }
    Ok((md, manifest))
}

// ---------- 运行期（AI 面板选中技能后） ----------

/// 本轮生效的技能能力：提示词模板（prompt 型才有）+ 工具白名单
pub struct Active {
    pub prompt: Option<String>,
    pub allowlist: Vec<String>,
}

/// 技能目录还原（origin → 所在根目录）：读提示词时按来源定位（SkillView 不存绝对路径）
fn skill_base(skill: &SkillView, skills: &Path, vault_root: Option<&str>, home: &Path) -> Option<PathBuf> {
    let root = match skill.origin.as_str() {
        "vault_pi" => vault_root.map(|r| Path::new(r).join(".pi").join("skills"))?,
        "vault_agent" => vault_root.map(|r| Path::new(r).join(".agent").join("skills"))?,
        // 库级 .nova/skills（T-61 跨库同步的落点）：此前漏了这条分支，读提示词会错误落到全局 skills/
        "vault_nova" => vault_root.map(|r| Path::new(r).join(".nova").join("skills"))?,
        "global_pi" => home.join(".pi").join("skills"),
        "global_agent" => home.join(".agent").join("skills"),
        _ => skills.to_path_buf(),
    };
    Some(root.join(&skill.id))
}

/// 读本轮提示词（prompt 型才有）：SKILL.md 入口去 frontmatter（目录发现的无 manifest 约定），
/// 变量替换后超限截断（PROMPT_CAP）
fn read_prompt(base: &Path, skill: &SkillView, query: &str, citations: &[String], params: &HashMap<String, String>) -> Res<Option<String>> {
    if skill.entry_type != "prompt" {
        return Ok(None);
    }
    let text = fs::read_to_string(safe_join(base, &skill.entry_file)?).map_err(|e| format!("读取技能提示词失败：{e}"))?;
    let body = if skill.entry_file == "SKILL.md" { skill_md_body(&text) } else { text.as_str() };
    let mut text = apply_params(render_prompt(body, query, citations), &skill.inputs, params);
    if text.chars().count() > PROMPT_CAP {
        text = text.chars().take(PROMPT_CAP).collect::<String>() + "\n…（技能提示词过长，已截断）";
    }
    Ok(Some(text))
}

/// 取一个已启用技能的本轮能力（纯函数核，便于测试）：同名 id 按全源优先级取唯一生效者
/// （PRD AC5：内置/全局/库级三处并存 → 生效者=库级）；不存在/已停用/被遮蔽返回 None
pub fn active_from(
    skills: &Path,
    vault_root: Option<&str>,
    home: &Path,
    state: &HashMap<String, bool>,
    id: &str,
    query: &str,
    citations: &[String],
    params: &HashMap<String, String>,
) -> Res<Option<Active>> {
    let list = load_all_sources(skills, vault_root, home, state);
    let Some(skill) = list.skills.iter().find(|s| s.id == id && !s.shadowed && s.enabled) else {
        return Ok(None);
    };
    let Some(base) = skill_base(skill, skills, vault_root, home) else {
        return Ok(None);
    };
    let prompt = read_prompt(&base, skill, query, citations, params)?;
    Ok(Some(Active { prompt, allowlist: skill.tool_allowlist.clone() }))
}

/// 取一个已启用技能的本轮能力；技能不存在或已停用返回 None
pub fn active(handle: &tauri::AppHandle, vault_root: Option<&str>, id: &str, query: &str, citations: &[String], params: &HashMap<String, String>) -> Res<Option<Active>> {
    active_dir(&crate::settings::config_dir(handle)?, vault_root, id, query, citations, params)
}

/// dir 形态的技能能力（nova-core sidecar）：home = 配置目录（skills/ 与 skills-state.json 的基准），
/// 与 [`active`] 同一管线
pub fn active_dir(home: &std::path::Path, vault_root: Option<&str>, id: &str, query: &str, citations: &[String], params: &HashMap<String, String>) -> Res<Option<Active>> {
    let dir = home.join("skills");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建技能目录：{e}"))?;
    let state = load_state_dir(home);
    active_from(&dir, vault_root, home, &state.enabled, id, query, citations, params)
}

/// 落库消息里的紧凑引用标记（与前端 aiPanel.ts 的 withCiteMarkers 同口径）：模板变量不带它
const CITE_MARKER_RE: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"\[引用:《[^》]*》\]").unwrap());

/// 提示词模板变量替换：{{query}} = 本轮问题（去掉引用标记），{{citations}} = 引用标题（顿号连接）
pub fn render_prompt(template: &str, query: &str, citations: &[String]) -> String {
    let q = CITE_MARKER_RE.replace_all(query, "");
    template.replace("{{query}}", q.trim()).replace("{{citations}}", &citations.join("、"))
}

/// 技能参数替换（T-61 参数配置）：只替换 manifest inputs 声明的 {{name}}；声明了但本轮未提供的置空，
/// 未声明的占位不动——manifest inputs 是参数替换的唯一信任边界
pub fn apply_params(mut text: String, inputs: &[SkillInput], params: &HashMap<String, String>) -> String {
    for input in inputs {
        let value = params.get(&input.name).map(String::as_str).unwrap_or("");
        text = text.replace(&format!("{{{{{}}}}}", input.name), value);
    }
    text
}

/// 工具白名单生效（14 号 §9.2 交集规则）：只保留白名单内的工具摘要；空白名单 = 不收窄
pub fn filter_briefs(allowlist: &[String], briefs: &[crate::mcp::ToolBrief]) -> Vec<crate::mcp::ToolBrief> {
    if allowlist.is_empty() {
        return briefs.to_vec();
    }
    briefs.iter().filter(|b| allowlist.iter().any(|t| t == &b.name)).cloned().collect()
}

/// 工具白名单的生效口径（ADR-053 起）：白名单外的工具在 [`chat_prepare`](crate::ai) 组装时
/// 根本不进本轮的工具清单（模型无从调用），执行层的 P5 网关照旧默认拒绝——两层都在 Rust

// ---------- 内置技能（W2：随包分发，启动缺失即复制，官方插件同款） ----------

/// 内置技能 id（= 随包目录名 resources/skills/<id>/，运行期与其他技能无差别）
pub const BUILTIN_IDS: [&str; 6] = [
    "knowledge-research",
    "knowledge-organize",
    "knowledge-link",
    "knowledge-summary",
    "knowledge-writing",
    "knowledge-review",
];

/// 内置技能的随包目录：打包后 = 资源目录 skills/；调试构建不经 tauri CLI（plain cargo
/// build/test/CDP 冒烟）时资源不在 target 下，回落源码目录
fn builtin_src(handle: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = handle.path().resource_dir() {
        let dir = dir.join("skills");
        if dir.is_dir() {
            return Some(dir);
        }
    }
    #[cfg(debug_assertions)]
    {
        // 开发回落：plain cargo build/test 与 CDP 冒烟时资源不在 target 下；
        // 编译期门控，release 二进制不带此路径字面量
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        if dir.is_dir() {
            return Some(dir);
        }
    }
    None
}

/// 版本比较（'.' 分段取数字，缺段/非数字段按 0）：Greater = a 更新。内置技能版本是
/// x.y.z 形态，数字段够用；带 -beta 后缀的段按同数字处理（1.0.0-beta ≈ 1.0.0，不触发覆盖）。
fn version_cmp(a: &str, b: &str) -> Ordering {
    let segs = |s: &str| -> Vec<u64> {
        s.split('.').map(|p| p.split('-').next().unwrap_or("").trim().parse::<u64>().unwrap_or(0)).collect()
    };
    let (ia, ib) = (segs(a), segs(b));
    for i in 0..ia.len().max(ib.len()) {
        let ord = ia.get(i).copied().unwrap_or(0).cmp(&ib.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

/// 把缺失的内置技能复制进 skills/；已装副本只在包内版本更高时覆盖升级（T-24）——
/// 用户自装技能不在 BUILTIN_IDS 里永不触碰；同版/降版/读不出版本的坏副本都保持原样。
/// 新装的 id 置为启用（与手动安装「装上即可选」同语义）并记版本；升级不动启停。
/// 返回（新装 id 列表，升级 id 列表）。
pub fn ensure_builtin(src: &Path, skills: &Path, state: &mut SkillsState) -> (Vec<String>, Vec<String>) {
    let Ok(entries) = fs::read_dir(src) else { return (Vec::new(), Vec::new()) };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|id| BUILTIN_IDS.contains(&id.as_str()))
        .collect();
    ids.sort();
    let mut installed = Vec::new();
    let mut upgraded = Vec::new();
    for id in ids {
        // T-129：用户显式删除过的内置技能（removed 标记）启动不再补齐——升级永不复活
        if state.removed.contains(&id) {
            continue;
        }
        let dst = skills.join(&id);
        // 随包目录先校验再落盘：不完整的包不复制（不制造坏目录让设置页报错）
        let Ok((_, pkg)) = load_one(&src.join(&id)) else { continue };
        if dst.join("manifest.json").exists() {
            // 已装：包内版本更高才覆盖（读不出已装版本的坏副本不动，不靠覆盖去救）
            let Ok((_, cur)) = load_one(&dst) else { continue };
            if version_cmp(&pkg.version, &cur.version) != Ordering::Greater {
                continue;
            }
            if copy_dir_all(&src.join(&id), &dst).is_ok() {
                state.versions.insert(id.clone(), pkg.version.clone());
                upgraded.push(id);
            }
            continue;
        }
        if copy_dir_all(&src.join(&id), &dst).is_ok() {
            state.enabled.insert(id.clone(), true);
            state.versions.insert(id.clone(), pkg.version.clone());
            installed.push(id);
        }
    }
    (installed, upgraded)
}

// ---------- 安装 / 启停 / 卸载 ----------

/// 整目录复制（与 plugin.rs 的安装同语义；本地小副本，避免动插件模块）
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

/// 文件夹导入（ADR-052 本期唯一安装途径）：先完整校验源目录，再整目录复制到 skills/<id>/
pub fn install_from_dir(src: &Path, skills: &Path, state: &mut SkillsState) -> Res<SkillView> {
    let (md, manifest) = load_one(src).map_err(|e| format!("技能目录不合法：{e}"))?;
    let id = crate::plugin::slug_of(&md.name);
    let dst = skills.join(&id);
    if dst.exists() {
        return Err(format!("技能「{}」已安装（{id}），请先删除再安装", md.name));
    }
    copy_dir_all(src, &dst).map_err(|e| format!("复制技能文件失败：{e}"))?;
    state.enabled.insert(id.clone(), true);
    state.versions.insert(id.clone(), manifest.version.clone());
    state.removed.remove(&id); // 手动重装曾删除的内置 id：清标记，恢复升级通道
    Ok(SkillView {
        enabled: true,
        id,
        name: md.name,
        description: md.description,
        triggers: md.triggers,
        version: manifest.version,
        entry_type: manifest.entry.kind,
        entry_file: manifest.entry.file,
        tool_allowlist: manifest.tool_allowlist,
        inputs: manifest.inputs,
        pinyin: md.pinyin,
        origin: "installed".into(),
        shadowed: false,
    })
}

/// 卸载前置检查（T-129 起内置也可卸载 = 写 removed 标记）：id 只允许字母数字与 -_
pub fn ensure_uninstallable(id: &str) -> Res<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("非法技能 id：{id}"));
    }
    Ok(())
}

pub fn uninstall(handle: &tauri::AppHandle, id: &str) -> Res<()> {
    uninstall_dir(&crate::settings::config_dir(handle)?, id)
}

pub fn uninstall_dir(home: &std::path::Path, id: &str) -> Res<()> {
    ensure_uninstallable(id)?;
    let dir = skills_dir_at(home)?;
    let mut state = load_state_dir(home);
    fs::remove_dir_all(dir.join(id)).map_err(|e| format!("删除失败：{e}"))?;
    state.enabled.remove(id);
    state.versions.remove(id);
    // T-129：内置删除 = 写 removed 标记（启动补齐跳过，升级不复活）；普通技能不在表里，无副作用
    if BUILTIN_IDS.contains(&id) {
        state.removed.insert(id.to_string());
    }
    save_state_dir(home, &state)
}

pub fn set_enabled(handle: &tauri::AppHandle, id: &str, enabled: bool) -> Res<()> {
    set_enabled_dir(&crate::settings::config_dir(handle)?, id, enabled)
}

pub fn set_enabled_dir(home: &std::path::Path, id: &str, enabled: bool) -> Res<()> {
    let dir = skills_dir_at(home)?;
    if !dir.join(id).is_dir() {
        return Err(format!("技能未安装：{id}"));
    }
    let mut state = load_state_dir(home);
    state.enabled.insert(id.to_string(), enabled);
    save_state_dir(home, &state)
}

/// 安装 dir 形态（nova-core sidecar 的 skills_install 同管线，壳广播由调用方负责）
pub fn install_dir(src: &std::path::Path, home: &std::path::Path) -> Res<SkillView> {
    let skills = skills_dir_at(home)?;
    if !src.is_dir() {
        return Err("请选择技能文件夹".into());
    }
    let mut state = load_state_dir(home);
    let view = install_from_dir(src, &skills, &mut state)?;
    save_state_dir(home, &state)?;
    Ok(view)
}

// ---------- 外部技能商店（T-129：Claude / Agents / Codex 技能目录扫描 + 一键导入） ----------

/// 用户主目录（外部扫描源根）：Windows USERPROFILE / unix HOME；缺失 = 扫描的显式错误面
pub fn user_home() -> Res<std::path::PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "无法定位用户主目录（USERPROFILE / HOME 均未设置）".to_string())
}

/// 扫描源表（Owner 裁定①）：id 给商店分组与来源徽标，sub 为相对用户主目录的技能根；
/// 目录不存在 = 该源零候选不报错（存在才列）
pub const EXTERNAL_SOURCES: [(&str, &str); 3] =
    [("claude", ".claude/skills"), ("agents", ".agents/skills"), ("codex", ".codex/skills")];

/// 商店候选行：不含正文，导入时 Rust 端整目录复制（IPC 契约经 tests/ts_contract.rs export_all）
#[derive(Clone, Debug, PartialEq, Serialize, TS)]
pub struct SkillCandidate {
    /// 扫描源（EXTERNAL_SOURCES id：claude / agents / codex）
    pub source: String,
    /// 源目录名（导入沿用为 nova 技能 id）
    pub id: String,
    pub name: String,
    pub description: String,
    /// 源技能目录绝对路径（skills_import 的入参）
    pub path: String,
    /// manifest 版本（无 manifest = 空）
    pub version: String,
}

/// skills_scan_external 的返回：坏目录跳过并汇总（商店只列可导入的）
#[derive(Default, Serialize, TS)]
pub struct SkillsScan {
    pub candidates: Vec<SkillCandidate>,
    pub errors: Vec<String>,
}

/// skills_import 的返回：新导入 id 列表 + 逐条失败文案（前端导入后整表刷新，不用回传视图）
#[derive(Default, Serialize, TS)]
pub struct SkillsImported {
    pub imported: Vec<String>,
    pub errors: Vec<String>,
}

/// 单源扫描：目录在 = 逐子目录按目录发现语义装载（manifest 可省）；坏目录汇总跳过
fn scan_one_source(dir: &Path, source: &str) -> (Vec<SkillCandidate>, Vec<String>) {
    let mut candidates = Vec::new();
    let mut errors = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return (candidates, errors); // 源不存在：零候选（存在才列）
    };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    ids.sort();
    for id in ids {
        let path = dir.join(&id);
        match load_discovered(&path) {
            Ok((md, manifest)) => candidates.push(SkillCandidate {
                source: source.into(),
                id,
                name: md.name,
                description: md.description,
                path: path.to_string_lossy().into_owned(),
                version: manifest.version,
            }),
            Err(reason) => errors.push(format!("{source}/{id}：{reason}")),
        }
    }
    (candidates, errors)
}

/// 外部技能扫描（T-114 scan_agents 同范式：每源一线程并发探测，按源序收齐）。
/// 同 id 多源重复时先到源胜出（商店去重展示；以 nova 内是否已装为准标「已导入」）
pub fn scan_external_dir(user: &std::path::Path) -> SkillsScan {
    let mut out = SkillsScan::default();
    let mut seen = std::collections::HashSet::new();
    let handles: Vec<_> = EXTERNAL_SOURCES
        .iter()
        .map(|(source, sub)| {
            let (source, dir) = (source.to_string(), user.join(sub));
            std::thread::Builder::new()
                .name(format!("skills-scan-{source}"))
                .spawn(move || scan_one_source(&dir, &source))
                .map_err(|e| e.to_string())
        })
        .collect();
    for h in handles {
        // spawn 失败（线程起不来）与 join 失败（线程 panic）都按整源失败汇总，不拖垮其他源
        let (mut found, mut errs) = match h.and_then(|j| j.join().map_err(|_| "扫描线程崩溃".to_string())) {
            Ok(pair) => pair,
            Err(e) => (Vec::new(), vec![format!("技能扫描：{e}")]),
        };
        out.errors.append(&mut errs);
        for c in std::mem::take(&mut found) {
            if seen.insert(c.id.clone()) {
                out.candidates.push(c);
            }
        }
    }
    out
}

/// 技能导入（T-129 ②）：整目录复制进 nova 托管 skills/<id>（id = 源目录名，非合法 id 字符
/// 回落名称 slug）。重复导入 = 整目录覆盖更新（nova 内删除不回写源文件）。源可无 manifest
/// （外部 Agent Skills 标准形态）→ 补一份缺省清单（entry = prompt/SKILL.md，目录发现同语义），
/// 让副本走既有 load_one 管线。启用态：首次导入启用（装上即可选），重复导入保留现有启停；
/// 曾删除的内置 id 重新导入 = 清 removed 标记恢复升级通道。
pub fn import_dir(src: &Path, skills: &Path, state: &mut SkillsState) -> Res<SkillView> {
    let (md, manifest) = load_discovered(src).map_err(|e| format!("技能目录不合法：{e}"))?;
    let raw = src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let id = if raw.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        raw
    } else {
        crate::plugin::slug_of(&md.name)
    };
    if id.is_empty() {
        return Err("无法确定技能 id（目录名与技能名称都不可用）".into());
    }
    let dst = skills.join(&id);
    if src == dst {
        return Err(format!("技能「{id}」已在 nova 内，无需导入"));
    }
    if dst.exists() {
        fs::remove_dir_all(&dst).map_err(|e| format!("清理旧版技能失败：{e}"))?;
    }
    copy_dir_all(src, &dst).map_err(|e| format!("复制技能文件失败：{e}"))?;
    if !dst.join("manifest.json").exists() {
        let manifest = Manifest {
            schema_version: "1.0".into(),
            id: id.clone(),
            name: md.name.clone(),
            version: String::new(),
            entry: Entry { kind: "prompt".into(), file: "SKILL.md".into() },
            tool_allowlist: Vec::new(),
            inputs: Vec::new(),
        };
        let bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        notes::write_atomic(&dst.join("manifest.json"), bytes.as_slice())?;
    }
    let enabled = state.enabled.get(&id).copied().unwrap_or(true);
    state.enabled.insert(id.clone(), enabled);
    state.versions.insert(id.clone(), manifest.version.clone());
    state.removed.remove(&id);
    Ok(SkillView {
        enabled,
        shadowed: false,
        origin: "installed".into(),
        id,
        name: md.name,
        description: md.description,
        triggers: md.triggers,
        version: manifest.version,
        entry_type: manifest.entry.kind,
        entry_file: manifest.entry.file,
        tool_allowlist: manifest.tool_allowlist,
        inputs: manifest.inputs,
        pinyin: md.pinyin,
    })
}

/// 批量导入（商店「全部导入」同管线）：单条失败不阻断其余，逐条汇总文案
pub fn import_paths(paths: &[String], skills: &Path, state: &mut SkillsState) -> SkillsImported {
    let mut out = SkillsImported::default();
    for path in paths {
        match import_dir(Path::new(path), skills, state) {
            Ok(view) => out.imported.push(view.id),
            Err(e) => out.errors.push(e),
        }
    }
    out
}

/// 跨库技能同步（T-61）：把全局 skills/ 里已启用的用户技能复制进 `<root>/.nova/skills/`，
/// 切库时 load_all_sources 按库加载（vault_nova 源）。已存在的同名副本不覆盖——库内副本自此独立
/// 演进（全局卸载/停用不回收库内副本，删库内目录即移除）；内置技能不复制（全局常在）。
/// 返回新同步的 id 列表。
pub fn sync_vault_dir(home: &std::path::Path, root: &str) -> Res<Vec<String>> {
    let skills = home.join("skills");
    let state = load_state_dir(home);
    let dst_root = Path::new(root).join(".nova").join("skills");
    let mut synced = Vec::new();
    let Ok(entries) = fs::read_dir(&skills) else {
        return Ok(synced);
    };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    ids.sort();
    for id in ids {
        if BUILTIN_IDS.contains(&id.as_str()) || !state.enabled.get(&id).copied().unwrap_or(false) {
            continue;
        }
        let dst = dst_root.join(&id);
        if dst.exists() {
            continue;
        }
        copy_dir_all(&skills.join(&id), &dst).map_err(|e| format!("同步技能 {id} 到库失败：{e}"))?;
        synced.push(id);
    }
    Ok(synced)
}

// ---------- copy-on-edit（T-110：内置/已装技能只读模板 → 库级用户副本，编辑落副本） ----------

/// 内置技能随包目录（nova-core sidecar `__bootstrap` 登记，同 ai::local 的 dll 路径口径）：
/// copy-on-edit 的「有新版」判定依据与 skills/ 缺失时的兜底复制源
static PKG_SRC: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_pkg_src(dir: PathBuf) {
    let _ = PKG_SRC.set(dir);
}

/// dispatch 层取参用（纯函数本体收显式参数，便于测试）
pub fn pkg_src() -> Option<&'static Path> {
    PKG_SRC.get().map(|p| p.as_path())
}

/// 库级用户副本根：`<root>/.nova/skills/`（load_all_sources 的 vault_nova 源，同名遮蔽天然生效）
fn vault_skills_dir(root: &str) -> PathBuf {
    Path::new(root).join(".nova").join("skills")
}

/// 副本操作的 id 白名单（与 ensure_uninstallable 同规则，但允许内置——正是编辑的主要对象）
fn ensure_copy_id(id: &str) -> Res<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("非法技能 id：{id}"));
    }
    Ok(())
}

/// skills_edit_copy：技能目录 → 库级用户副本（整目录复制）；已有副本直接返回（幂等，不覆盖用户改动）。
/// 源优先级：全局 skills/<id>（内置随启动补齐、用户自装同在此）→ 随包目录（skills/ 缺失时兜底）。
/// 返回副本目录路径（编辑器据此列文件）。
pub fn edit_copy_dir(pkg: Option<&Path>, home: &Path, root: &str, id: &str) -> Res<PathBuf> {
    ensure_copy_id(id)?;
    let copy = vault_skills_dir(root).join(id);
    if copy.is_dir() {
        return Ok(copy);
    }
    let installed = skills_dir_at(home)?.join(id);
    let src = if installed.is_dir() {
        installed
    } else {
        pkg.map(|b| b.join(id)).filter(|p| p.is_dir()).ok_or_else(|| format!("技能未安装：{id}"))?
    };
    copy_dir_all(&src, &copy).map_err(|e| format!("创建技能副本失败：{e}"))?;
    Ok(copy)
}

/// manifest.json 的 version（读不出 = None：无 manifest / 坏 JSON / 空版本都不参与比较）
fn manifest_version(dir: &Path) -> Option<String> {
    let raw = fs::read(dir.join("manifest.json")).ok()?;
    let manifest: Manifest = serde_json::from_slice(&raw).ok()?;
    if manifest.version.is_empty() { None } else { Some(manifest.version) }
}

/// skills_newer_version：内置包版本是否高于库级副本（行尾「有新版」徽标的唯一依据）。
/// 非内置 / 无包 / 无副本 / 任一侧读不出版本 → false（徽标只在「包 > 副本」时出现）
pub fn newer_version_dir(pkg: Option<&Path>, root: &str, id: &str) -> Res<bool> {
    ensure_copy_id(id)?;
    let Some(pkg_version) = pkg.and_then(|b| manifest_version(&b.join(id))) else { return Ok(false) };
    let Some(copy_version) = manifest_version(&vault_skills_dir(root).join(id)) else { return Ok(false) };
    Ok(version_cmp(&pkg_version, &copy_version) == Ordering::Greater)
}

/// skills_files：副本内文件清单（相对路径，'/' 分隔，递归排序）
pub fn files_dir(root: &str, id: &str) -> Res<Vec<String>> {
    ensure_copy_id(id)?;
    let copy = vault_skills_dir(root).join(id);
    if !copy.is_dir() {
        return Err(format!("技能副本不存在：{id}（先点「编辑」创建副本）"));
    }
    let mut files = Vec::new();
    collect_rel_files(&copy, &copy, &mut files).map_err(|e| format!("列出文件失败：{e}"))?;
    files.sort();
    Ok(files)
}

fn collect_rel_files(base: &Path, dir: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            collect_rel_files(base, &entry.path(), out)?;
        } else {
            out.push(crate::util::rel_path(base, &entry.path()));
        }
    }
    Ok(())
}

/// 副本内文件落点：rel 只允许副本目录内的普通相对路径（safe_join 拒绝绝对 / `..` / 盘符 / 点段，
/// `.snapshots` 因此天然不可写）；canonicalize 兜底符号链接逃逸——落点解析后必须仍在副本目录内
fn copy_file_path(root: &str, id: &str, rel: &str) -> Res<PathBuf> {
    ensure_copy_id(id)?;
    let copy = vault_skills_dir(root).join(id);
    let path = safe_join(&copy, rel)?;
    if let (Ok(resolved), Ok(base)) = (path.canonicalize(), copy.canonicalize()) {
        if !resolved.starts_with(&base) {
            return Err(format!("路径越界：{rel}"));
        }
    }
    Ok(path)
}

/// 首次写副本前的整目录快照（一次）：`.snapshots/<id>-<时间戳>/`。判据 = .snapshots 下已有
/// 该 id 的快照目录——快照保护的是「改前原貌」，拍过一次就永不再拍
fn snapshot_once(copy: &Path, root: &str, id: &str) -> Res<()> {
    let snapshots = vault_skills_dir(root).join(".snapshots");
    let prefix = format!("{id}-");
    let taken = fs::read_dir(&snapshots)
        .map(|es| es.filter_map(|e| e.ok()).any(|e| e.file_name().to_string_lossy().starts_with(&prefix)))
        .unwrap_or(false);
    if taken || !copy.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(&snapshots).map_err(|e| format!("创建快照目录失败：{e}"))?;
    copy_dir_all(copy, &snapshots.join(format!("{id}-{}", crate::util::now_secs())))
        .map_err(|e| format!("快照失败：{e}"))
}

/// skills_read_file：读副本内一个文件（UTF-8）
pub fn read_file_dir(root: &str, id: &str, rel: &str) -> Res<String> {
    let path = copy_file_path(root, id, rel)?;
    fs::read_to_string(&path).map_err(|e| format!("读取失败：{rel}：{e}"))
}

/// skills_write_file：写副本内文件。SKILL.md 写入前校验 frontmatter 含 name（校验失败整笔不落盘）；
/// 首次写该副本前整目录快照（一次）
pub fn write_file_dir(root: &str, id: &str, rel: &str, content: &str) -> Res<()> {
    let path = copy_file_path(root, id, rel)?;
    if rel == "SKILL.md" {
        parse_skill_md(content).ok_or_else(|| "SKILL.md 校验失败：缺少 frontmatter 或 name，未保存".to_string())?;
    }
    snapshot_once(&vault_skills_dir(root).join(id), root, id)?;
    notes::write_atomic(&path, content.as_bytes())
}

/// skills_new：模板骨架（SKILL.md，无 manifest —— 目录发现语义 entry = SKILL.md 正文，版本空）
/// 落 `<库>/.nova/skills/<新id>`。id = slug_of(name)；中文名（slug 落到 plugin）/撞名时追加时间戳。
/// 返回新 id。frontmatter 经 serde_yaml 序列化，名称/描述里的冒号换行等字符不会被 YAML 吃掉。
pub fn new_dir(root: &str, name: &str, description: &str) -> Res<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("请填写技能名称".into());
    }
    let description = description.trim();
    let base = crate::plugin::slug_of(name);
    let vault = vault_skills_dir(root);
    // 唯一化：撞名 / 中文名（slug 落到 plugin）追加时间戳递增后缀，同一秒连建也不撞
    let mut id = base.clone();
    let mut n = crate::util::now_secs();
    while vault.join(&id).exists() || id == "plugin" {
        id = format!("{base}-{n}");
        n += 1;
    }
    let mut map = serde_yaml::Mapping::new();
    map.insert("name".into(), name.into());
    map.insert("description".into(), description.into());
    map.insert("triggers".into(), vec![name.to_string()].into());
    let frontmatter = serde_yaml::to_string(&map).map_err(|e| format!("生成 frontmatter 失败：{e}"))?;
    let sk = format!(
        "---\n{frontmatter}---\n\n在这里写技能提示词。{{{{query}}}} 会替换为用户本轮输入，{{{{citations}}}} 为引用笔记标题。\n"
    );
    fs::create_dir_all(vault.join(&id)).map_err(|e| format!("创建技能目录失败：{e}"))?;
    notes::write_atomic(&vault.join(&id).join("SKILL.md"), sk.as_bytes())?;
    Ok(id)
}

/// skills_discard_copy：删除库级用户副本（「弃用副本跟新版」）。load_all_sources 随即回落
/// 全局 skills/ 原版；无副本时静默成功（幂等）
pub fn discard_copy_dir(root: &str, id: &str) -> Res<()> {
    ensure_copy_id(id)?;
    let copy = vault_skills_dir(root).join(id);
    if copy.is_dir() {
        fs::remove_dir_all(&copy).map_err(|e| format!("删除副本失败：{e}"))?;
    }
    Ok(())
}

/// 启动扫描（lib.rs setup）：加载失败只留日志，不弹窗打断启动；列表页随时能看到汇总
pub fn autostart(handle: &tauri::AppHandle) {
    let Ok(home) = crate::settings::config_dir(handle) else { return };
    autostart_dir(builtin_src(handle).as_deref(), &home);
}

/// dir 形态的启动扫描（nova-core sidecar __bootstrap）：src = 内置技能资源根（None 跳过补齐，
/// 资源根同 plugin 的 ensure_official_dir 口径）。加载失败只留日志，不弹窗打断启动
pub fn autostart_dir(src: Option<&std::path::Path>, home: &std::path::Path) {
    let Ok(dir) = skills_dir_at(home) else { return };
    // 内置技能缺失即补齐、包内版本更高即升级（升级不动启停）；只有新装的置为启用，手动停过的保持停用
    if let Some(src) = src {
        let mut state = load_state_dir(home);
        let (installed, upgraded) = ensure_builtin(src, &dir, &mut state);
        if !installed.is_empty() || !upgraded.is_empty() {
            // 病类 D：新装/升级的启停态落盘失败 → 重启回弹，error 留痕（docs/error-handling.md）
            if let Err(e) = save_state_dir(home, &state) {
                tracing::error!("skills 启停状态落盘失败：{e}");
            }
        }
    }
    let list = load_all(&dir, &load_state_dir(home).enabled);
    for e in &list.errors {
        tracing::warn!("skill load skipped: {e}");
    }
    if !list.errors.is_empty() {
        tracing::info!("skills: {} 个技能加载失败，已在设置 → 扩展 → 技能里汇总", list.errors.len());
    }
}

// ---------- Tauri 命令 ----------

/// 来源选择对话框（主线程，同 vault::pick_folder）
#[tauri::command]
pub fn skills_pick_folder(_handle: tauri::AppHandle) -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择技能文件夹（内含 SKILL.md 与 manifest.json）")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string())
}

/// 全源技能清单（`root` = 当前库根，None 只回全局与 skills/）：目录发现的坏目录汇总进 errors（设置页口径）
#[tauri::command]
pub async fn skills_list(handle: tauri::AppHandle, root: Option<String>) -> Result<SkillsList, String> {
    crate::state::blocking(handle.clone(), move |_| {
        let state = load_state(&handle);
        let home = crate::settings::config_dir(&handle)?;
        Ok(load_all_sources(&skills_dir(&handle)?, root.as_deref(), &home, &state.enabled))
    })
    .await
}

/// 技能清单变化（装/停/卸成功后广播）：AI 坞补全面板与设置页订阅重建（0m CR① 同一刷新通道）
fn notify_changed(handle: &tauri::AppHandle) {
    let _ = handle.emit("skills-changed", ());
}

#[tauri::command]
pub async fn skills_install(handle: tauri::AppHandle, path: String) -> Result<SkillView, String> {
    crate::state::blocking(handle.clone(), move |_| {
        let skills = skills_dir(&handle)?;
        let src = PathBuf::from(&path);
        if !src.is_dir() {
            return Err("请选择技能文件夹".into());
        }
        let mut state = load_state(&handle);
        let view = install_from_dir(&src, &skills, &mut state)?;
        save_state(&handle, &state)?;
        notify_changed(&handle);
        Ok(view)
    })
    .await
}

#[tauri::command]
pub async fn skills_set_enabled(handle: tauri::AppHandle, id: String, enabled: bool) -> Result<(), String> {
    crate::state::blocking(handle.clone(), move |_| {
        set_enabled(&handle, &id, enabled)?;
        notify_changed(&handle);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn skills_uninstall(handle: tauri::AppHandle, id: String) -> Result<(), String> {
    crate::state::blocking(handle.clone(), move |_| {
        uninstall(&handle, &id)?;
        notify_changed(&handle);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn skills_sync_vault(handle: tauri::AppHandle, root: String) -> Result<Vec<String>, String> {
    crate::state::blocking(handle.clone(), move |_| {
        let home = crate::settings::config_dir(&handle)?;
        sync_vault_dir(&home, &root)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    /// 摆一个完整技能目录：SKILL.md + manifest.json + prompts/main.md
    fn write_skill(dir: &Path, id: &str, entry_type: &str, allow: &[&str]) {
        let root = dir.join(id);
        fs::create_dir_all(root.join("prompts")).unwrap();
        fs::write(
            root.join("SKILL.md"),
            "---\nname: Weekly Review\ndescription: 汇总本周变更\ntriggers:\n  - 周报\n  - weekly\n---\n\n# Weekly Review\n",
        )
        .unwrap();
        fs::write(root.join("prompts/main.md"), "请以 {{query}} 为题、引用 {{citations}} 写周报。").unwrap();
        fs::write(
            root.join("manifest.json"),
            serde_json::json!({
                "schemaVersion": "1.0", "id": id, "name": "Weekly Review", "version": "1.0.0",
                "entry": { "type": entry_type, "file": "prompts/main.md" },
                "tool_allowlist": allow
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn skill_md_parses_frontmatter_and_requires_name() {
        let md = parse_skill_md("---\nname: 甲\ndescription: 说明\ntriggers: [x, y]\n---\n正文").unwrap();
        assert_eq!((md.name.as_str(), md.description.as_str()), ("甲", "说明"));
        assert_eq!(md.triggers, ["x", "y"]);
        let md = parse_skill_md("---\nname: 单触发\ntriggers: 周报\n---\n").unwrap();
        assert_eq!(md.triggers, ["周报"], "裸标量触发词也算一个");
        assert!(parse_skill_md("没有 frontmatter").is_none(), "无 frontmatter 拒绝");
        assert!(parse_skill_md("---\ndescription: 缺 name\n---\n").is_none(), "缺 name 拒绝");
        assert!(parse_skill_md("---\nname: \"  \"\n---\n").is_none(), "空 name 拒绝");
    }

    #[test]
    fn manifest_validation_rejects_unknown_entry_types_and_bad_paths() {
        let ok = Manifest {
            name: "甲".into(),
            entry: Entry { kind: "prompt".into(), file: "prompts/main.md".into() },
            tool_allowlist: vec!["search_notes".into()],
            ..Manifest::default()
        };
        validate_manifest(&ok).unwrap();
        for kind in ["script", "wasm", ""] {
            let bad = Manifest { entry: Entry { kind: kind.into(), file: "p.md".into() }, ..ok.clone() };
            let e = validate_manifest(&bad).err().unwrap();
            assert!(e.contains("不合法"), "{kind} 应被拒绝：{e}");
        }
        // workflow 与 tool_allowlist 是合法 entry 类型（本期无 workflow 引擎，只声明不执行）
        for kind in ["workflow", "tool_allowlist"] {
            validate_manifest(&Manifest { entry: Entry { kind: kind.into(), file: "p.md".into() }, ..ok.clone() }).unwrap();
        }
        assert!(validate_manifest(&Manifest { name: "  ".into(), ..ok.clone() }).is_err(), "空 name 拒绝");
        assert!(validate_manifest(&Manifest { entry: Entry { kind: "prompt".into(), file: "".into() }, ..ok.clone() }).is_err(), "缺 entry.file 拒绝");
        assert!(
            validate_manifest(&Manifest { entry: Entry { kind: "prompt".into(), file: "../outside.md".into() }, ..ok.clone() }).is_err(),
            "entry.file 穿越拒绝"
        );
        assert!(
            validate_manifest(&Manifest { tool_allowlist: vec!["  ".into()], ..ok }).is_err(),
            "空白工具名拒绝"
        );
    }

    #[test]
    fn load_all_skips_broken_skills_and_collects_reasons() {
        let dir = test_dir("skills-load-all");
        fs::create_dir_all(&dir).unwrap();
        write_skill(&dir, "good", "prompt", &["search_notes"]);
        // 缺 SKILL.md
        let no_md = dir.join("no-md");
        fs::create_dir_all(&no_md).unwrap();
        fs::write(no_md.join("manifest.json"), r#"{"name":"x","entry":{"type":"prompt","file":"p.md"}}"#).unwrap();
        // manifest.json 损坏
        let broken = dir.join("broken-json");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join("SKILL.md"), "---\nname: 乙\n---\n").unwrap();
        fs::write(broken.join("manifest.json"), "{ not json").unwrap();
        // 非法 entry 类型
        let bad_type = dir.join("bad-type");
        fs::create_dir_all(&bad_type).unwrap();
        fs::write(bad_type.join("SKILL.md"), "---\nname: 丙\n---\n").unwrap();
        fs::write(bad_type.join("manifest.json"), r#"{"name":"丙","entry":{"type":"script","file":"run.js"}}"#).unwrap();
        // 入口文件不存在
        let no_entry = dir.join("no-entry-file");
        fs::create_dir_all(&no_entry).unwrap();
        fs::write(no_entry.join("SKILL.md"), "---\nname: 丁\n---\n").unwrap();
        fs::write(no_entry.join("manifest.json"), r#"{"name":"丁","entry":{"type":"prompt","file":"prompts/main.md"}}"#).unwrap();

        let list = load_all(&dir, &Default::default());
        assert_eq!(list.skills.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["good"], "坏的跳过、好的加载");
        assert_eq!(list.skills[0].name, "Weekly Review");
        assert_eq!(list.skills[0].triggers, ["周报", "weekly"]);
        assert!(!list.skills[0].enabled, "默认停用");
        assert_eq!(list.errors.len(), 4, "四类坏目录各汇总一条：{:?}", list.errors);
        assert!(list.errors.iter().any(|e| e.contains("缺少 SKILL.md")));
        assert!(list.errors.iter().any(|e| e.contains("不是合法 JSON")));
        assert!(list.errors.iter().any(|e| e.contains("script")));
        assert!(list.errors.iter().any(|e| e.contains("入口文件不存在")));
    }

    #[test]
    fn render_prompt_replaces_variables_and_strips_cite_markers() {
        let out = render_prompt("问题：{{query}}\n引用：{{citations}}", "[引用:《甲》]帮我写周报", &["甲".into(), "乙".into()]);
        assert_eq!(out, "问题：帮我写周报\n引用：甲、乙");
        // 无变量占位：模板原样；无引用：变量替换为空串
        assert_eq!(render_prompt("固定模板", "q", &[]), "固定模板");
        assert_eq!(render_prompt("引用：{{citations}}", "q", &[]), "引用：", "无引用替换为空");
        // 未知占位符不动
        assert_eq!(render_prompt("{{other}} {{query}}", "q", &[]), "{{other}} q");
    }

    #[test]
    fn tool_allowlist_intersects_available_mcp_tools() {
        let brief = |name: &str| crate::mcp::ToolBrief { server: "s".into(), name: name.into(), description: String::new(), parameters: serde_json::json!({}) };
        let briefs = vec![brief("search_notes"), brief("get_note"), brief("append_note")];
        let allow = ["search_notes".to_string(), "get_note".to_string(), "not_connected".to_string()];
        let out = filter_briefs(&allow, &briefs);
        assert_eq!(out.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(), ["search_notes", "get_note"], "交集生效，未连接的工具自然落空");
        assert_eq!(filter_briefs(&[], &briefs).len(), 3, "空白名单不收窄");
        assert_eq!(filter_briefs(&["ghost".to_string()], &briefs).len(), 0);
    }

    #[test]
    fn install_copies_validated_dir_and_state_round_trips() {
        let dir = test_dir("skills-install");
        write_skill(&dir, "src", "prompt", &[]);
        let src = dir.join("src");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let mut state = SkillsState::default();

        let view = install_from_dir(&src, &skills, &mut state).unwrap();
        assert_eq!(view.id, "weekly-review", "id = 名称的 slug");
        assert!(view.enabled, "安装即启用（面板能直接选到）");
        assert!(skills.join("weekly-review/prompts/main.md").is_file(), "整目录复制");
        assert_eq!(state.enabled["weekly-review"], true);
        assert_eq!(state.versions["weekly-review"], "1.0.0", "安装即记版本");
        // 重复安装被拒
        assert!(install_from_dir(&src, &skills, &mut state).is_err());

        // 启停与卸载（不经 handle，直接走目录与状态表）
        assert!(skills.join("weekly-review").is_dir());
        state.enabled.insert("weekly-review".into(), false);
        assert_eq!(state.enabled["weekly-review"], false);
        fs::remove_dir_all(skills.join("weekly-review")).unwrap();
        state.enabled.remove("weekly-review");
        state.versions.remove("weekly-review");
        assert!(!skills.join("weekly-review").exists());
    }

    /// 纯中文名称的技能也能装：slug 回落「skill」兜底 id，不丢目录
    #[test]
    fn install_with_cjk_name_falls_back_to_fallback_slug() {
        let dir = test_dir("skills-install-cjk");
        let src = dir.join("src");
        fs::create_dir_all(src.join("prompts")).unwrap();
        fs::write(src.join("SKILL.md"), "---\nname: 纯中文技能\n---\n").unwrap();
        fs::write(src.join("manifest.json"), r#"{"name":"纯中文技能","entry":{"type":"prompt","file":"prompts/main.md"}}"#).unwrap();
        fs::write(src.join("prompts/main.md"), "x").unwrap();
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let view = install_from_dir(&src, &skills, &mut SkillsState::default()).unwrap();
        assert_eq!(view.id, crate::plugin::slug_of("纯中文技能"));
        assert!(skills.join(view.id).join("SKILL.md").is_file());
    }

    /// W2 内置 6 技能：随包目录逐个过表（manifest / 白名单 / 模板渲染），一张表锁全部
    #[test]
    fn builtin_six_skills_pass_manifest_allowlist_render_table() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        // (id, name, description 前缀, 触发词, 模板是否带 {{citations}})
        const TABLE: [(&str, &str, &str, &[&str], bool); 6] = [
            ("knowledge-research", "知识研究", "联网深度研究", &["调研", "研究", "深度分析", "research"], false),
            ("knowledge-organize", "结构整理", "给当前笔记或引用文档提结构建议", &["整理结构", "大纲建议", "结构优化", "分段"], true),
            ("knowledge-link", "双链建议", "检索库内相关笔记", &["双链建议", "相关笔记", "关联笔记"], true),
            ("knowledge-summary", "摘要提炼", "给当前笔记或引用文档出 TL;DR", &["摘要", "总结", "TL;DR", "tldr"], true),
            ("knowledge-writing", "写作起草", "基于引用文档起草", &["帮我写", "续写", "起草", "重写"], true),
            ("knowledge-review", "审阅挑错", "审读笔记的逻辑、事实、结构与错字", &["审阅", "校对", "错别字", "挑错"], true),
        ];
        assert_eq!(TABLE.len(), BUILTIN_IDS.len());
        for (id, name, desc, triggers, has_citations) in TABLE {
            let (md, manifest) = load_one(&src.join(id)).unwrap_or_else(|e| panic!("{id} 应可装载：{e}"));
            assert_eq!((md.name.as_str(), manifest.version.as_str()), (name, "1.1.0"), "{id}");
            assert!(!md.pinyin.is_empty(), "{id} 拼音别名在场（T-61 `/` 拼音过滤）");
            assert!(md.description.starts_with(desc), "{id} 描述一行看懂：{}", md.description);
            assert_eq!(md.triggers, triggers, "{id} 触发词");
            assert_eq!(manifest.entry.kind, "prompt", "{id} 只许 prompt 型");
            assert_eq!(manifest.entry.file, "prompts/main.md", "{id} 入口");
            // 最小读集：只有内置只读检索工具，写类一律不授
            assert_eq!(manifest.tool_allowlist, ["search_notes"], "{id} 白名单");
            let template = fs::read_to_string(src.join(id).join("prompts/main.md")).unwrap();
            let out = render_prompt(&template, "测试问题", &["甲".into(), "乙".into()]);
            assert!(!out.contains("{{"), "{id} 模板变量应全部替换：{out}");
            assert!(out.contains("测试问题"), "{id} 模板要引用问题");
            assert_eq!(out.contains("甲、乙"), has_citations, "{id} 引用变量替换");
            // 触发词命中的语义在前端（lib/skills.ts matchesTriggers），这里锁触发词非空即真实存在
            assert!(md.triggers.iter().all(|t| !t.trim().is_empty()), "{id} 空触发词");
        }
    }

    /// W2 内置技能装载即用：load_all 全量零错误、id 集合 = BUILTIN_IDS（含全部启用态）
    #[test]
    fn builtin_skills_load_through_existing_loader() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        let enabled = BUILTIN_IDS.iter().map(|id| (id.to_string(), true)).collect::<HashMap<_, _>>();
        let list = load_all(&src, &enabled);
        assert!(list.errors.is_empty(), "内置目录不允许有坏技能：{:?}", list.errors);
        let mut ids = list.skills.iter().map(|s| s.id.as_str()).collect::<Vec<_>>();
        ids.sort_unstable();
        let mut expect = BUILTIN_IDS.to_vec();
        expect.sort_unstable();
        assert_eq!(ids, expect);
        assert!(list.skills.iter().all(|s| s.enabled));
        assert!(list.skills.iter().all(|s| s.tool_allowlist == ["search_notes"]));
    }

    /// ensure_builtin：缺失即补、补上默认启用、已有副本（含用户改过的）不动、非内置目录无视
    #[test]
    fn ensure_builtin_copies_missing_only_and_seeds_enabled() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        let dir = test_dir("skills-builtin");
        let skills = dir.join("skills");
        fs::remove_dir_all(&skills).ok();
        fs::create_dir_all(&skills).unwrap();
        let mut state = SkillsState::default();

        let (installed, _upgraded) = ensure_builtin(&src, &skills, &mut state);
        let mut expect = BUILTIN_IDS.to_vec();
        expect.sort_unstable();
        assert_eq!(installed, expect, "六个全补齐");
        for id in &installed {
            assert_eq!(state.enabled[id], true, "新装的默认启用（面板能直接选到）");
            assert!(skills.join(id).join("prompts/main.md").is_file(), "整目录复制");
        }
        // 已存在不再复制；用户改过的副本保持原样
        let probe = skills.join("knowledge-review/prompts/main.md");
        fs::write(&probe, "用户自己的定制").unwrap();
        let (again, upgraded) = ensure_builtin(&src, &skills, &mut state);
        assert!(again.is_empty() && upgraded.is_empty(), "同版不再复制也不升级");
        assert_eq!(fs::read_to_string(&probe).unwrap(), "用户自己的定制");
        // 非内置目录无视（BUILTIN_IDS 之外的随包目录不装）
        let rogue = dir.join("rogue-src");
        fs::create_dir_all(rogue.join("knowledge-rogue")).unwrap();
        let (again, upgraded) = ensure_builtin(&rogue, &skills, &mut state);
        assert!(again.is_empty() && upgraded.is_empty(), "非内置目录无视");
        // 只停用未删除：目录还在就不复制，启停状态不被启动补齐覆盖
        state.enabled.clear();
        state.versions.clear();
        state.enabled.insert("knowledge-review".into(), false);
        let (again, upgraded) = ensure_builtin(&src, &skills, &mut state);
        assert!(again.is_empty() && upgraded.is_empty(), "停用的已装副本不复制不升级");
        assert_eq!(state.enabled["knowledge-review"], false, "停用状态不受启动补齐影响");
    }
    /// T-24：包内版本更高 → 覆盖升级并把版本记进 skills-state.json；同版/旧版包不动；
    /// 升级不翻动启停（停用的升级后仍停用），用户改过的正文被包内版替换
    #[test]
    fn ensure_builtin_upgrades_newer_package_and_records_version() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        let dir = test_dir("skills-builtin-upgrade");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let mut state = SkillsState::default();
        let (installed, _) = ensure_builtin(&src, &skills, &mut state);
        let mut expect = BUILTIN_IDS.to_vec();
        expect.sort_unstable();
        assert_eq!(installed, expect, "首次全装");
        assert_eq!(state.versions["knowledge-review"], "1.1.0", "安装即记版本");

        // 用户改过内容并停用（SKILL.md 保持合法——读不出版本的坏副本按「不动」口径，不靠升级去救）
        let probe = skills.join("knowledge-review/prompts/main.md");
        fs::write(&probe, "用户自己的定制").unwrap();
        state.enabled.insert("knowledge-review".into(), false);

        // 包内出 9.9.9 新版：覆盖升级，版本记录刷新，启停不动，正文被包内版替换
        let newer = dir.join("newer");
        copy_dir_all(&src.join("knowledge-review"), &newer.join("knowledge-review")).unwrap();
        let manifest_path = newer.join("knowledge-review/manifest.json");
        let manifest = fs::read_to_string(&manifest_path).unwrap().replace("\"1.1.0\"", "\"9.9.9\"");
        fs::write(&manifest_path, manifest).unwrap();
        let (again, upgraded) = ensure_builtin(&newer, &skills, &mut state);
        assert!(again.is_empty());
        assert_eq!(upgraded, ["knowledge-review".to_string()]);
        assert_eq!(state.versions["knowledge-review"], "9.9.9", "版本记录进 skills-state.json");
        assert_eq!(state.enabled["knowledge-review"], false, "升级不翻动启停");
        assert!(!fs::read_to_string(&probe).unwrap().contains("用户自己的定制"), "包内版覆盖用户副本");
        assert_eq!(load_one(&skills.join("knowledge-review")).unwrap().1.version, "9.9.9");
        // 同版再跑：不再升级；旧版包不降级
        let (again, upgraded) = ensure_builtin(&newer, &skills, &mut state);
        assert!(again.is_empty() && upgraded.is_empty());
        let (again, upgraded) = ensure_builtin(&src, &skills, &mut state);
        assert!(again.is_empty() && upgraded.is_empty(), "包内版本更低不回滚");
        assert_eq!(state.versions["knowledge-review"], "9.9.9");
    }

    /// T-24：skills-state.json 旧形态（纯 id→bool）照读不丢启停；新形态往返保留版本
    #[test]
    fn state_file_reads_legacy_map_and_keeps_versions() {
        let dir = test_dir("skills-state-legacy");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("skills-state.json"), r#"{"knowledge-review": false, "weekly-review": true}"#).unwrap();
        let mut st = load_state_dir(&dir);
        assert_eq!(st.enabled["knowledge-review"], false, "旧形态启停不丢");
        assert_eq!(st.enabled["weekly-review"], true);
        assert!(st.versions.is_empty(), "旧形态无版本记录");

        st.versions.insert("knowledge-review".into(), "2.0.0".into());
        st.removed.insert("knowledge-link".into());
        save_state_dir(&dir, &st).unwrap();
        let reloaded = load_state_dir(&dir);
        assert_eq!(reloaded.enabled["knowledge-review"], false);
        assert_eq!(reloaded.versions["knowledge-review"], "2.0.0", "新形态版本往返");
        assert!(reloaded.removed.contains("knowledge-link"), "removed 标记往返（T-129）");
    }

    /// T-24：版本比较——逐数字段比，缺段补 0，非数字段按 0（后缀不算版本差）
    #[test]
    fn version_cmp_compares_numeric_segments() {
        use std::cmp::Ordering::{Equal, Greater, Less};
        assert_eq!(version_cmp("1.0.0", "1.0.0"), Equal);
        assert_eq!(version_cmp("1.2.0", "1.10.0"), Less, "数字段不是字典序");
        assert_eq!(version_cmp("2.0", "1.9.9"), Greater, "缺段补 0");
        assert_eq!(version_cmp("1.0.0-beta", "1.0.0"), Equal, "后缀不参与");
        assert_eq!(version_cmp("", "0.0.1"), Less);
    }

    /// T-129：内置技能可卸载（写 removed 标记，启动不再补齐，升级不复活）；非法 id 照旧拒绝
    #[test]
    fn builtin_uninstall_writes_removed_marker_and_bootstrap_skips() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("skills");
        let dir = test_dir("skills-builtin-removed");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        assert!(ensure_uninstallable("knowledge-research").is_ok(), "内置现在可卸载");
        assert!(ensure_uninstallable("../逃逸").is_err());
        let mut state = SkillsState::default();
        ensure_builtin(&src, &skills, &mut state);
        assert_eq!(state.removed.len(), 0);

        // 删除内置 → 标记落盘；重启补齐跳过该 id（其余照常），目录不再出现
        uninstall_dir(&home, "knowledge-research").unwrap();
        let state = load_state_dir(&home);
        assert!(state.removed.contains("knowledge-research"), "删除内置写 removed 标记");
        assert!(!skills.join("knowledge-research").exists());
        let mut state = load_state_dir(&home);
        let (installed, upgraded) = ensure_builtin(&src, &skills, &mut state);
        assert!(installed.is_empty() && upgraded.is_empty(), "已删除的内置不补齐不升级：{installed:?}");
        assert!(!skills.join("knowledge-research").exists(), "升级永不复活");
        assert_eq!(
            BUILTIN_IDS.iter().filter(|id| skills.join(id).is_dir()).count(),
            BUILTIN_IDS.len() - 1,
            "其余内置照常在场"
        );

        // 手动重装同名 id（导入语义）→ 标记清除，升级通道恢复（包内版本更高即覆盖升级）
        let mut state = load_state_dir(&home);
        import_dir(&src.join("knowledge-research"), &skills, &mut state).unwrap();
        save_state_dir(&home, &state).unwrap();
        assert!(!load_state_dir(&home).removed.contains("knowledge-research"), "重新导入清标记");
        let (installed, upgraded) = ensure_builtin(&src, &skills, &mut state);
        assert!(installed.is_empty() && upgraded.is_empty(), "重装来源即包内同版：{installed:?} {upgraded:?}");
    }

    // ---------- 目录自动发现（skills 交互重做 PRD 裁定 2/4） ----------

    /// 摆一个目录发现技能：仅 SKILL.md（无 manifest，正文带标记）
    fn write_discovered(dir: &Path, id: &str, body: &str) {
        let root = dir.join(id);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), format!("---\nname: {id}\ndescription: 目录发现\ntriggers:\n  - 周报\n---\n\n{body}")).unwrap();
    }

    /// 目录发现装载（AC4/AC9）：.pi 与 .agent 两目录形状、无 manifest 即装载（entry=SKILL.md 正文）、
    /// 带 manifest 走既有语义、坏目录跳过并按「{目录名}：{原因}」汇总、目录技能恒启用
    #[test]
    fn discovery_loads_pi_and_agent_dirs_without_manifest() {
        let dir = test_dir("skills-discovery");
        let vault = dir.join("vault");
        let home = dir.join("home");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_discovered(&vault.join(".pi").join("skills"), "demo", "【PI_DEMO】{{query}}");
        // .agent 形状：带 manifest 的完整技能（既有 loader 语义不变）
        write_skill(&vault.join(".agent").join("skills"), "agently", "prompt", &[]);
        // 坏目录：SKILL.md 缺 name
        let broken = vault.join(".pi").join("skills").join("broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join("SKILL.md"), "---\ndescription: 缺 name\n---\n").unwrap();

        let list = load_all_sources(&skills, Some(vault.to_str().unwrap()), &home, &Default::default());
        assert_eq!(
            list.skills.iter().map(|s| (s.id.as_str(), s.origin.as_str())).collect::<Vec<_>>(),
            [("demo", "vault_pi"), ("agently", "vault_agent")]
        );
        assert!(list.skills.iter().all(|s| s.enabled && !s.shadowed), "目录技能放入即装即启用");
        let demo = &list.skills[0];
        assert_eq!(
            (demo.entry_type.as_str(), demo.entry_file.as_str(), demo.version.as_str()),
            ("prompt", "SKILL.md", ""),
            "无 manifest：entry=(prompt, SKILL.md 正文)、版本空"
        );
        assert!(demo.tool_allowlist.is_empty(), "无 manifest：白名单空");
        assert_eq!(list.errors, ["broken：SKILL.md 缺少 frontmatter 或 name"], "坏目录跳过并汇总（PRD 报错口径）");
    }

    /// 同名 id 优先级（PRD 裁定 4 / AC5）：库级 > 全局 > skills/，同层 .pi 先于 .agent；
    /// 低优先级标 shadowed 仍列出（面板标注「被同名覆盖」），active_from 生效者随目录删除逐级顶上
    #[test]
    fn same_id_resolves_by_priority_and_marks_shadowed() {
        let dir = test_dir("skills-shadow");
        let vault = dir.join("vault");
        let home = dir.join("home");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_skill(&skills, "demo", "prompt", &[]);
        write_discovered(&vault.join(".agent").join("skills"), "demo", "【AGENT】{{query}}");
        write_discovered(&vault.join(".pi").join("skills"), "demo", "【PI】{{query}}");
        write_discovered(&home.join(".agent").join("skills"), "demo", "【GLOBAL_AGENT】{{query}}");
        write_discovered(&home.join(".pi").join("skills"), "demo", "【GLOBAL_PI】{{query}}");
        let root = vault.to_str().unwrap();
        // skills/ 副本沿 N3b 语义默认停用：启用它，专测「目录源全删后 skills/ 副本兜底」
        let state = [("demo".to_string(), true)].into_iter().collect::<HashMap<_, _>>();

        let list = load_all_sources(&skills, Some(root), &home, &Default::default());
        assert_eq!(
            list.skills.iter().map(|s| (s.origin.as_str(), s.shadowed)).collect::<Vec<_>>(),
            [("vault_pi", false), ("vault_agent", true), ("global_pi", true), ("global_agent", true), ("installed", true)],
            "低优先级全部标 shadowed 且仍列出"
        );
        let active_prompt = || {
            active_from(&skills, Some(root), &home, &state, "demo", "周报", &[], &Default::default())
                .unwrap()
                .unwrap()
                .prompt
                .unwrap()
        };
        assert_eq!(active_prompt(), "【PI】周报", "AC5：库级生效，SKILL.md 正文去 frontmatter + 变量替换");
        // 无库根（None）：库级不参与解析，全局 > skills/
        let list = load_all_sources(&skills, None, &home, &Default::default());
        assert_eq!(
            list.skills.iter().map(|s| (s.origin.as_str(), s.shadowed)).collect::<Vec<_>>(),
            [("global_pi", false), ("global_agent", true), ("installed", true)]
        );
        assert_eq!(
            active_from(&skills, None, &home, &Default::default(), "demo", "周报", &[], &Default::default()).unwrap().unwrap().prompt.as_deref(),
            Some("【GLOBAL_PI】周报")
        );
        fs::remove_dir_all(vault.join(".pi").join("skills")).unwrap();
        assert_eq!(active_prompt(), "【AGENT】周报", "同层 .pi 删除 → .agent 顶上");
        fs::remove_dir_all(vault.join(".agent").join("skills")).unwrap();
        assert_eq!(active_prompt(), "【GLOBAL_PI】周报", "库级删完 → 全局顶上");
        fs::remove_dir_all(home.join(".pi").join("skills")).unwrap();
        assert_eq!(active_prompt(), "【GLOBAL_AGENT】周报");
        fs::remove_dir_all(home.join(".agent").join("skills")).unwrap();
        assert!(active_prompt().contains("请以 周报 为题"), "全部目录源删除 → skills/ 副本生效");
    }

    /// 停用 / 未知 id：active_from 返回 None（本轮零注入，AC6/AC7 后端口径）；workflow 型无 prompt 但白名单生效
    #[test]
    fn active_from_is_none_for_disabled_and_unknown() {
        let dir = test_dir("skills-active-none");
        let home = dir.join("home");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_skill(&skills, "paused", "prompt", &[]);
        let mut state = HashMap::new();
        state.insert("paused".to_string(), false);
        assert!(active_from(&skills, None, &home, &state, "paused", "q", &[], &Default::default()).unwrap().is_none(), "停用不生效");
        state.insert("paused".to_string(), true);
        assert!(active_from(&skills, None, &home, &state, "paused", "q", &[], &Default::default()).unwrap().is_some());
        assert!(active_from(&skills, None, &home, &state, "ghost", "q", &[], &Default::default()).unwrap().is_none(), "未知 id 不生效");
        write_skill(&skills, "wf", "workflow", &["search_notes"]);
        state.insert("wf".to_string(), true);
        let act = active_from(&skills, None, &home, &state, "wf", "q", &[], &Default::default()).unwrap().unwrap();
        assert_eq!(act.prompt, None, "workflow 型无提示词");
        assert_eq!(act.allowlist, ["search_notes"], "白名单照常收窄");
    }

    /// SKILL.md 正文剥离 frontmatter（无 manifest 技能的提示词口径），含 CRLF 变体与无/未闭合 frontmatter 原样
    #[test]
    fn skill_md_body_strips_frontmatter() {
        assert_eq!(skill_md_body("---\nname: 甲\n---\n\n正文一"), "正文一");
        assert_eq!(skill_md_body("---\r\nname: 甲\r\n---\r\n正文二\r\n"), "正文二\r\n");
        assert_eq!(skill_md_body("没有 frontmatter 的正文"), "没有 frontmatter 的正文");
        assert_eq!(skill_md_body("---\n未闭合的 frontmatter"), "---\n未闭合的 frontmatter");
    }

    // ---------- T-61：参数配置 / 拼音别名 / 跨库同步 ----------

    /// manifest inputs 校验：合法过；非法参数名/重复名/未知 type 拒；type 缺省放行（按 text）
    #[test]
    fn manifest_inputs_validation() {
        let ok = Manifest {
            name: "甲".into(),
            entry: Entry { kind: "prompt".into(), file: "p.md".into() },
            inputs: vec![
                SkillInput { name: "tone".into(), label: "语气".into(), kind: "textarea".into() },
                SkillInput { name: "rounds".into(), label: String::new(), kind: String::new() },
            ],
            ..Manifest::default()
        };
        validate_manifest(&ok).unwrap();
        let bad_name = Manifest {
            inputs: vec![SkillInput { name: "空 格".into(), ..Default::default() }],
            ..ok.clone()
        };
        assert!(validate_manifest(&bad_name).is_err(), "非法参数名拒绝");
        assert!(
            validate_manifest(&Manifest {
                inputs: vec![
                    SkillInput { name: "tone".into(), ..Default::default() },
                    SkillInput { name: "tone".into(), ..Default::default() },
                ],
                ..ok.clone()
            })
            .err()
            .unwrap()
            .contains("重复"),
            "重复参数名拒绝"
        );
        let bad_type = Manifest {
            inputs: vec![SkillInput { name: "tone".into(), label: String::new(), kind: "script".into() }],
            ..ok.clone()
        };
        assert!(validate_manifest(&bad_type).err().unwrap().contains("不合法"), "未知 type 拒绝");
    }

    /// 技能参数替换：只替换声明的 {{name}}；声明了但未提供置空；未声明的占位与多余参数不动
    #[test]
    fn apply_params_replaces_declared_and_blanks_missing() {
        let inputs = [SkillInput { name: "tone".into(), label: String::new(), kind: "text".into() }];
        let mut params = HashMap::new();
        params.insert("tone".to_string(), "正式".to_string());
        params.insert("ghost".to_string(), "不该出现".to_string());
        let out = apply_params("用{{tone}}语气写{{undeclared}}".into(), &inputs, &params);
        assert_eq!(out, "用正式语气写{{undeclared}}", "声明变量替换、未声明占位不动");
        let out = apply_params("用{{tone}}语气".into(), &inputs, &HashMap::new());
        assert_eq!(out, "用语气", "声明了但未提供的参数置空，模板变量不漏进提示词");
    }

    /// frontmatter pinyin 别名：YAML 序列与逗号/空格分隔的裸标量都收，可省
    #[test]
    fn skill_md_parses_pinyin_aliases() {
        let md = parse_skill_md("---\nname: 备份\npinyin: [beifen, bf]\n---\n正文").unwrap();
        assert_eq!(md.pinyin, ["beifen", "bf"]);
        let md = parse_skill_md("---\nname: 备份\npinyin: beifen， bf\n---\n正文").unwrap();
        assert_eq!(md.pinyin, ["beifen", "bf"], "逗号/空格分隔的裸标量");
        let md = parse_skill_md("---\nname: 备份\n---\n正文").unwrap();
        assert!(md.pinyin.is_empty(), "可省");
    }

    /// 跨库技能同步：已启用的用户技能复制进库 .nova/skills（内置/停用/已存在不复制）；重跑幂等
    #[test]
    fn sync_vault_copies_enabled_user_skills_idempotently() {
        let dir = test_dir("skills-sync-vault");
        let home = dir.join("home");
        let vault = dir.join("vault");
        let skills = home.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_skill(&skills, "userskill", "prompt", &[]);
        write_skill(&skills, "paused-skill", "prompt", &[]);
        write_skill(&skills, "knowledge-review", "prompt", &[]); // 内置 id：不复制
        let mut state = SkillsState::default();
        state.enabled.insert("userskill".into(), true);
        state.enabled.insert("knowledge-review".into(), true);
        state.versions.insert("userskill".into(), "1.0.0".into());
        save_state_dir(&home, &state).unwrap();

        let synced = sync_vault_dir(&home, vault.to_str().unwrap()).unwrap();
        assert_eq!(synced, ["userskill".to_string()], "内置与停用（默认 false）不复制");
        assert!(vault.join(".nova").join("skills").join("userskill").join("SKILL.md").is_file(), "整目录复制");
        assert!(!vault.join(".nova").join("skills").join("paused-skill").exists());
        assert!(!vault.join(".nova").join("skills").join("knowledge-review").exists(), "内置不进库");
        // 幂等：已有副本不覆盖
        fs::write(vault.join(".nova").join("skills").join("userskill").join("SKILL.md"), "---\nname: 库内改版\n---\n").unwrap();
        let again = sync_vault_dir(&home, vault.to_str().unwrap()).unwrap();
        assert!(again.is_empty(), "重跑不再复制");
        assert_eq!(
            load_one(&vault.join(".nova").join("skills").join("userskill")).unwrap().0.name,
            "库内改版",
            "库内副本独立演进，不被全局覆盖"
        );
    }

    /// vault_nova 源参与全源优先级：库级 .pi > .agent > .nova，同名低优先级标 shadowed
    #[test]
    fn vault_nova_source_joins_priority() {
        let dir = test_dir("skills-vault-nova");
        let vault = dir.join("vault");
        let home = dir.join("home");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_discovered(&vault.join(".pi").join("skills"), "demo", "【PI】{{query}}");
        write_discovered(&vault.join(".nova").join("skills"), "demo", "【NOVA】{{query}}");
        let list = load_all_sources(&skills, Some(vault.to_str().unwrap()), &home, &Default::default());
        assert_eq!(
            list.skills.iter().map(|s| (s.origin.as_str(), s.shadowed)).collect::<Vec<_>>(),
            [("vault_pi", false), ("vault_nova", true)]
        );
        let state: HashMap<String, bool> = Default::default();
        assert_eq!(
            active_from(&skills, Some(vault.to_str().unwrap()), &home, &state, "demo", "周报", &[], &Default::default())
                .unwrap()
                .unwrap()
                .prompt
                .as_deref(),
            Some("【PI】周报")
        );
    }

    /// 回归（T-61 冒烟暴露）：vault_nova 源的技能要能读到提示词——skill_base 此前缺 .nova/skills
    /// 分支，读提示词错误落到全局 skills/（「系统找不到指定的路径」）
    #[test]
    fn vault_nova_skill_prompt_reads_from_vault_dir() {
        let dir = test_dir("skills-vault-nova-prompt");
        let vault = dir.join("vault");
        let home = dir.join("home");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        write_discovered(&vault.join(".nova").join("skills"), "digest", "【NOVA】{{query}}");
        let state: HashMap<String, bool> = Default::default();
        let act = active_from(&skills, Some(vault.to_str().unwrap()), &home, &state, "digest", "周报", &[], &Default::default())
            .unwrap()
            .unwrap();
        assert_eq!(act.prompt.as_deref(), Some("【NOVA】周报"));
    }

    // ---------- T-110：copy-on-edit（内置只读模板 → 库级用户副本） ----------

    /// edit_copy：源优先级（已装 > 随包）与幂等——已有副本直接返回，用户改动不被覆盖
    #[test]
    fn edit_copy_prefers_installed_and_is_idempotent() {
        let dir = test_dir("skills-edit-copy");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        write_skill(&skills, "demo", "prompt", &[]);
        let vault = dir.join("vault");
        let root = vault.to_str().unwrap();
        let vault_skills = vault.join(".nova").join("skills");
        // 随包目录（版本更新但 skills/ 已装在先）：源取已装副本
        let pkg = dir.join("pkg");
        write_skill(&pkg, "demo", "prompt", &[]);
        let copy = edit_copy_dir(Some(&pkg), &home, root, "demo").unwrap();
        assert_eq!(copy, vault_skills.join("demo"), "副本落在 <库>/.nova/skills/<id>");
        // 副本生效：load_all_sources 里 vault_nova 排最前（同名遮蔽全局已装）
        let state: HashMap<String, bool> = [("demo".to_string(), true)].into_iter().collect();
        let list = load_all_sources(&skills, Some(root), &home, &state);
        assert_eq!(
            list.skills.iter().map(|s| (s.origin.as_str(), s.shadowed)).collect::<Vec<_>>(),
            [("vault_nova", false), ("installed", true)]
        );
        // 幂等：改过副本再 copy，改动原样保留
        fs::write(copy.join("prompts/main.md"), "用户自己的定制").unwrap();
        let again = edit_copy_dir(Some(&pkg), &home, root, "demo").unwrap();
        assert_eq!(again, copy, "已有副本直接返回");
        assert_eq!(fs::read_to_string(again.join("prompts/main.md")).unwrap(), "用户自己的定制");
        // skills/ 缺失时回落随包目录；非法 id 拒绝
        fs::remove_dir_all(skills.join("demo")).unwrap();
        fs::remove_dir_all(&copy).unwrap();
        let copy = edit_copy_dir(Some(&pkg), &home, root, "demo").unwrap();
        assert_eq!(manifest_version(&copy).as_deref(), Some("1.0.0"), "回落随包源复制成功");
        assert!(edit_copy_dir(Some(&pkg), &home, root, "../逃逸").is_err());
        assert!(edit_copy_dir(None, &home, root, "ghost").is_err(), "无源可复制报「未安装」");
    }

    /// write/read：路径穿越拒绝（../、嵌套 ../、点段）；SKILL.md 缺 name 整笔不落盘；合法写读往返
    #[test]
    fn write_file_rejects_escapes_and_bad_skill_md() {
        let dir = test_dir("skills-write-guard");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        write_skill(&skills, "demo", "prompt", &[]);
        let vault = dir.join("vault");
        let root = vault.to_str().unwrap();
        edit_copy_dir(None, &home, root, "demo").unwrap();

        let original = read_file_dir(root, "demo", "SKILL.md").unwrap();
        for rel in ["../evil.md", "prompts/../../evil.md", "C:/boot.ini", ".snapshots/evil.md", ""] {
            assert!(write_file_dir(root, "demo", rel, "x").is_err(), "穿越/点段/空路径拒绝：{rel}");
            assert!(read_file_dir(root, "demo", rel).is_err());
        }
        // SKILL.md 缺 name：报错且文件原样
        let e = write_file_dir(root, "demo", "SKILL.md", "---\ndescription: 缺 name\n---\n").unwrap_err();
        assert!(e.contains("校验失败"), "报错口径：{e}");
        assert_eq!(read_file_dir(root, "demo", "SKILL.md").unwrap(), original);
        // 合法写：落盘且可读回
        write_file_dir(root, "demo", "SKILL.md", "---\nname: 改名\ndescription: d\n---\n正文").unwrap();
        assert_eq!(read_file_dir(root, "demo", "SKILL.md").unwrap(), "---\nname: 改名\ndescription: d\n---\n正文");
        // 非法 id 在读写两路都拒绝
        assert!(read_file_dir(root, "../逃逸", "SKILL.md").is_err());
        assert!(write_file_dir(root, "../逃逸", "SKILL.md", "x").is_err());
    }

    /// 快照：首次写前整目录快照（含未动文件），只拍一次；快照目录不进清单也不报错
    #[test]
    fn snapshot_once_captures_pre_edit_state_exactly_once() {
        let dir = test_dir("skills-snapshot");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        write_skill(&skills, "demo", "prompt", &[]);
        let vault = dir.join("vault");
        let root = vault.to_str().unwrap();
        let vault_skills = vault.join(".nova").join("skills");
        edit_copy_dir(None, &home, root, "demo").unwrap();
        write_file_dir(root, "demo", "SKILL.md", "---\nname: 改版\n---\n").unwrap();
        write_file_dir(root, "demo", "prompts/main.md", "再改").unwrap();

        let snapshots = vault_skills.join(".snapshots");
        let mut taken: Vec<PathBuf> = fs::read_dir(&snapshots).unwrap().filter_map(|e| e.ok()).map(|e| e.path()).collect();
        assert_eq!(taken.len(), 1, "两次写只拍一次：{:?}", taken);
        let snap = taken.pop().unwrap();
        assert!(snap.file_name().unwrap().to_string_lossy().starts_with("demo-"), "目录名 <id>-<时间戳>");
        assert_eq!(
            fs::read_to_string(snap.join("SKILL.md")).unwrap(),
            "---\nname: Weekly Review\ndescription: 汇总本周变更\ntriggers:\n  - 周报\n  - weekly\n---\n\n# Weekly Review\n",
            "快照保存改前原貌（prompts 改动不影响它）"
        );
        assert!(!fs::read_to_string(snap.join("prompts/main.md")).unwrap().is_empty(), "整目录拷贝");
        // 清单不含快照、无报错行
        let files = files_dir(root, "demo").unwrap();
        assert!(files.iter().all(|f| !f.contains(".snapshots")));
        let state: HashMap<String, bool> = Default::default();
        let list = load_all_sources(&skills, Some(root), &home, &state);
        assert!(list.errors.iter().all(|e| !e.contains(".snapshots")), "点目录不进发现扫描：{:?}", list.errors);
    }

    /// skills_new：骨架可被目录发现装载（vault_nova 源、enabled、entry=SKILL.md 正文、版本空）；
    /// 中文名唯一化；description 里冒号/换行等字符不被 YAML 吃掉
    #[test]
    fn new_creates_discoverable_skeleton_with_yaml_safe_frontmatter() {
        let dir = test_dir("skills-new");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        let vault = dir.join("vault");
        let root = vault.to_str().unwrap();
        let vault_skills = vault.join(".nova").join("skills");

        let id = new_dir(root, "周报: 助手", "描述一\n描述二").unwrap();
        assert!(id != "plugin" && vault_skills.join(&id).join("SKILL.md").is_file(), "中文名时间戳唯一化：{id}");
        let state: HashMap<String, bool> = Default::default();
        let list = load_all_sources(&skills, Some(root), &home, &state);
        let row = list.skills.iter().find(|s| s.id == id).unwrap();
        assert_eq!((row.origin.as_str(), row.name.as_str(), row.enabled, row.version.as_str()), ("vault_nova", "周报: 助手", true, ""));
        assert!(list.errors.is_empty(), "{:?}", list.errors);
        // 生效可读：正文模板 + 变量替换
        let act = active_from(&skills, Some(root), &home, &state, &id, "周一", &[], &Default::default()).unwrap().unwrap();
        assert!(act.prompt.unwrap().starts_with("在这里写技能提示词。周一"));
        // ASCII 名直接用 slug；撞名自动加后缀不报错
        assert_eq!(new_dir(root, "daily-notes", "描述").unwrap(), "daily-notes");
        let second = new_dir(root, "daily-notes", "描述").unwrap();
        assert!(second != "daily-notes" && second.starts_with("daily-notes-"), "撞名后缀化：{second}");
        assert!(new_dir(root, "   ", "").is_err(), "空名拒绝");
    }

    /// discard：删副本后 load_all_sources 回落全局已装（内置/原版）；重删幂等；有新版判定只认「包 > 副本」
    #[test]
    fn discard_copy_falls_back_and_newer_version_compares() {
        let dir = test_dir("skills-discard");
        let home = dir.join("home");
        let skills = skills_dir_at(&home).unwrap();
        write_skill(&skills, "demo", "prompt", &[]); // 已装 1.0.0
        let pkg = dir.join("pkg");
        write_skill(&pkg, "demo", "prompt", &[]);
        let manifest = fs::read_to_string(pkg.join("demo/manifest.json")).unwrap().replace("1.0.0", "2.0.0");
        fs::write(pkg.join("demo/manifest.json"), manifest).unwrap();
        let vault = dir.join("vault");
        let root = vault.to_str().unwrap();
        let vault_skills = vault.join(".nova").join("skills");
        let state: HashMap<String, bool> = [("demo".to_string(), true)].into_iter().collect();

        // 无副本：无新版（包版本与谁比？没有副本就没有「更新」一说）
        assert_eq!(newer_version_dir(Some(&pkg), root, "demo"), Ok(false));
        edit_copy_dir(None, &home, root, "demo").unwrap();
        assert_eq!(newer_version_dir(Some(&pkg), root, "demo"), Ok(true), "包 2.0.0 > 副本 1.0.0");
        assert_eq!(newer_version_dir(None, root, "demo"), Ok(false), "无随包源不判定");
        assert_eq!(newer_version_dir(Some(&pkg), root, "ghost"), Ok(false), "无副本不判定");

        // 副本版本追平包：徽标消失
        let copied = fs::read_to_string(vault_skills.join("demo/manifest.json")).unwrap().replace("1.0.0", "2.0.0");
        fs::write(vault_skills.join("demo/manifest.json"), copied).unwrap();
        assert_eq!(newer_version_dir(Some(&pkg), root, "demo"), Ok(false));

        // 弃用副本：回落全局已装（生效者回到 installed），重删幂等
        discard_copy_dir(root, "demo").unwrap();
        discard_copy_dir(root, "demo").unwrap();
        let list = load_all_sources(&skills, Some(root), &home, &state);
        assert_eq!(
            list.skills.iter().map(|s| (s.id.as_str(), s.origin.as_str(), s.shadowed)).collect::<Vec<_>>(),
            [("demo", "installed", false)],
            "弃用后只剩全局已装，不再有库级副本"
        );
        assert!(discard_copy_dir(root, "../逃逸").is_err(), "非法 id 拒绝");
        assert!(files_dir(root, "demo").is_err(), "副本已删，列文件报「不存在」");
    }

    // ---------- 外部技能商店（T-129：扫描 + 一键导入） ----------

    /// 扫描：存在的源逐目录列候选（无 manifest 的标准 Agent Skills 形态照列）、坏目录汇总、
    /// 不存在的源零候选不报错、同 id 多源去重先到源胜出
    #[test]
    fn external_scan_lists_candidates_and_dedups_by_id() {
        let dir = test_dir("skills-scan-external");
        let user = dir.join("user");
        write_discovered(&user.join(".claude").join("skills"), "pdf", "【CLAUDE】{{query}}");
        let broken = user.join(".claude").join("skills").join("broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join("SKILL.md"), "---\ndescription: 缺 name\n---\n").unwrap();
        write_discovered(&user.join(".agents").join("skills"), "pdf", "【AGENTS】{{query}}");
        write_discovered(&user.join(".agents").join("skills"), "weekly", "【AGENTS】{{query}}");
        // .codex/skills 不存在：整源跳过，不进 errors

        let scan = scan_external_dir(&user);
        let by_source: Vec<(&str, &str)> = scan.candidates.iter().map(|c| (c.source.as_str(), c.id.as_str())).collect();
        assert_eq!(by_source, [("claude", "pdf"), ("agents", "weekly")], "同 id 先到源胜出，坏目录不列");
        assert!(scan.candidates.iter().all(|c| c.path.contains("skills") && c.version.is_empty()), "候选带源路径与版本");
        assert_eq!(scan.errors, ["claude/broken：SKILL.md 缺少 frontmatter 或 name"], "坏目录汇总");
    }

    /// 导入：无 manifest 源补缺省清单（load_one 管线可装载、id = 源目录名）、首次导入启用、
    /// 重复导入 = 覆盖更新且保留启停、删除不回写源文件、导入 nova 内自身目录被拒
    #[test]
    fn import_copies_synthesizes_manifest_and_updates_idempotently() {
        let dir = test_dir("skills-import");
        let user = dir.join("user");
        let src = user.join(".claude").join("skills").join("weekly");
        write_discovered(&src.parent().unwrap(), "weekly", "【SRC】{{query}}");
        // 源带附属文件（导入 = 整目录复制）
        fs::write(src.join("extra.txt"), "keep me").unwrap();
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let mut state = SkillsState::default();

        let view = import_dir(&src, &skills, &mut state).unwrap();
        assert_eq!((view.id.as_str(), view.origin.as_str(), view.enabled), ("weekly", "installed", true));
        assert!(load_one(&skills.join("weekly")).is_ok(), "补的缺省清单让副本走既有装载管线");
        assert!(skills.join("weekly/extra.txt").is_file(), "整目录复制");
        // 源文件原样保留（nova 内删除不动源）
        fs::remove_dir_all(skills.join("weekly")).unwrap();
        assert!(src.join("SKILL.md").is_file(), "删除副本不回写源");

        // 重复导入 = 更新：先停用再导，启停保留；源内容变更后导入拿到新版
        fs::write(src.join("SKILL.md"), "---\nname: weekly\ndescription: v2\n---\n【SRC2】{{query}}").unwrap();
        state.enabled.insert("weekly".into(), false);
        let view = import_dir(&src, &skills, &mut state).unwrap();
        assert!(!view.enabled, "重复导入保留现有启停");
        assert_eq!(load_one(&skills.join("weekly")).unwrap().0.description, "v2", "覆盖更新拿到新版");

        // 导入 nova 内自身目录 = 显式拒绝；坏目录（缺 SKILL.md）报不合法
        assert!(import_dir(&skills.join("weekly"), &skills, &mut state).is_err());
        assert!(import_dir(&user, &skills, &mut state).is_err());
    }

    /// 批量导入：成功与失败逐条汇总，失败不阻断其余
    #[test]
    fn import_paths_collects_errors_without_blocking() {
        let dir = test_dir("skills-import-paths");
        let user = dir.join("user");
        write_discovered(&user.join(".claude").join("skills"), "one", "【ONE】{{query}}");
        write_discovered(&user.join(".claude").join("skills"), "two", "【TWO】{{query}}");
        let skills = dir.join("skills");
        fs::create_dir_all(&skills).unwrap();
        let mut state = SkillsState::default();
        let out = import_paths(
            &[user.join(".claude").join("skills").join("one").to_string_lossy().into_owned(), user.to_string_lossy().into_owned(), user.join(".claude").join("skills").join("two").to_string_lossy().into_owned()],
            &skills,
            &mut state,
        );
        assert_eq!(out.imported, ["one", "two"], "中间失败不阻断其余");
        assert_eq!(out.errors.len(), 1, "失败逐条汇总：{:?}", out.errors);
    }
}
