//! Bots 最小版（T-52 路线 2）：库内 `bots/<名字>/SOUL.md`（人设/记忆/指令，Markdown 即配置）
//! + `.nova/bots.json` 登记（激活/频率/常驻会话绑定）。
//! 会话本体复用 ai_conversations（一 Bot 一条常驻会话，无群聊，X-03 红线）；SOUL.md 的
//! 日常读写走 notes 正路（前端 readNote / saveNote 哈希链，记忆追加经 Diff 确认后落盘），
//! 这里只管登记表与创建时的模板落盘。bots.json 与索引库同级，属可重建的派生状态：
//! 清单 = 登记表 ∪ 文件系统（`bots/*/SOUL.md` 存在的目录自动入列，缺省登记）。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::util::Res;

pub const BOTS_DIR: &str = "bots";
pub const SOUL_FILE: &str = "SOUL.md";
/// 登记文件（`.nova/bots.json`）：键 = Bot 名
const REGISTRY_FILE: &str = "bots.json";
/// Bot 名字长度上限
const NAME_MAX: usize = 40;

/// 一条登记（激活 / 唤醒频率 / 常驻会话绑定）。frequency 本版只登记不调度（手动唤醒），
/// 「manual」之外的值留给后续定时唤醒（登记面先立住，字段形状不变）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BotEntry {
    pub active: bool,
    pub frequency: String,
    /// 常驻会话 id（ai_conversations.id）；还没开过会话为 0
    pub conversation_id: i64,
}

impl Default for BotEntry {
    fn default() -> Self {
        Self { active: true, frequency: "manual".into(), conversation_id: 0 }
    }
}

/// 清单里的一条（给界面的投影）
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct BotInfo {
    pub name: String,
    pub active: bool,
    pub frequency: String,
    pub conversation_id: i64,
}

/// 登记表：键 = Bot 名（BTreeMap，清单按名字稳定排序）
type Registry = BTreeMap<String, BotEntry>;

/// SOUL.md 的库内相对路径（前端 readNote / saveNote 用同一口径）
pub fn soul_path(name: &str) -> String {
    format!("{BOTS_DIR}/{name}/{SOUL_FILE}")
}

fn registry_path(root: &str) -> PathBuf {
    Path::new(root).join(".nova").join(REGISTRY_FILE)
}

/// 读登记表：没有 / 损坏 = 空表（派生状态，重建无损失）
fn load_registry(root: &str) -> Registry {
    fs::read_to_string(registry_path(root))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_registry(root: &str, reg: &Registry) -> Res<()> {
    let path = registry_path(root);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("无法创建 .nova 目录：{e}"))?;
    }
    let json = serde_json::to_string_pretty(reg).map_err(|e| format!("登记表序列化失败：{e}"))?;
    fs::write(&path, json).map_err(|e| format!("无法写入登记表：{e}"))
}

/// 名字收紧：非空、去首尾空白、≤40 字符；禁路径分隔符 / 点开头 / 纯点（防越界与隐藏目录）
pub fn sanitize_name(raw: &str) -> Res<String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("Bot 名字不能为空".into());
    }
    if t.chars().count() > NAME_MAX {
        return Err(format!("Bot 名字过长（不超过 {NAME_MAX} 字符）"));
    }
    if t.starts_with('.') || t == "." || t == ".." || t.contains('/') || t.contains('\\') || t.contains('\0') {
        return Err("名字不能包含 / 或 \\，不能以 . 开头".into());
    }
    Ok(t.to_string())
}

/// 唤醒轮创建的 SOUL.md 模板：人设初始文本在前，指令与记忆两节留白（记忆节是自维护追加的落点）
pub fn soul_template(name: &str, persona: &str) -> String {
    format!(
        "# {name}\n\n{}\n\n## 指令\n\n（这个 Bot 每次对话都会带着这份 SOUL.md。在这里写它该遵守的指令与边界。）\n\n## 记忆\n\n（唤醒后要长期记住的点追加在这一节，每行一条。）\n",
        persona.trim()
    )
}

fn soul_abs(root: &str, name: &str) -> PathBuf {
    Path::new(root).join(BOTS_DIR).join(name).join(SOUL_FILE)
}

/// 清单：登记表里有、且 SOUL.md 还在的；加上文件系统里有 SOUL.md 但没登记的（手工建的目录，
/// Markdown 即配置——缺省登记入列）。登记残留而文件已删的条目不出列（SOUL.md 才是资产本体）
pub fn list(root: &str) -> Res<Vec<BotInfo>> {
    let mut reg = load_registry(root);
    let bots_dir = Path::new(root).join(BOTS_DIR);
    if let Ok(entries) = fs::read_dir(&bots_dir) {
        for e in entries.flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            if !e.path().is_dir() || sanitize_name(&name).is_err() || !soul_abs(root, &name).is_file() {
                continue;
            }
            reg.entry(name).or_default();
        }
    }
    Ok(reg
        .into_iter()
        .filter(|(name, _)| soul_abs(root, name).is_file())
        .map(|(name, e)| BotInfo { name, active: e.active, frequency: e.frequency, conversation_id: e.conversation_id })
        .collect())
}

/// 新建 Bot：SOUL.md 模板落盘（已存在同名即拒绝，不覆盖）+ 登记入表（已有登记保留原值）
pub fn create(root: &str, name: &str, persona: &str) -> Res<BotInfo> {
    let name = sanitize_name(name)?;
    let file = soul_abs(root, &name);
    if file.exists() {
        return Err(format!("已有同名的 Bot：{name}（SOUL.md 已存在）"));
    }
    fs::create_dir_all(file.parent().expect("soul 路径必有父目录")).map_err(|e| format!("无法创建 Bot 目录：{e}"))?;
    fs::write(&file, soul_template(&name, persona)).map_err(|e| format!("无法写入 SOUL.md：{e}"))?;
    let mut reg = load_registry(root);
    let entry = reg.entry(name.clone()).or_default();
    let info = BotInfo { name: name.clone(), active: entry.active, frequency: entry.frequency.clone(), conversation_id: entry.conversation_id };
    save_registry(root, &reg)?;
    Ok(info)
}

/// 更新登记（激活开关 / 频率 / 常驻会话绑定）。None = 保持原值
pub fn set_config(root: &str, name: &str, active: Option<bool>, frequency: Option<String>, conversation_id: Option<i64>) -> Res<BotInfo> {
    let name = sanitize_name(name)?;
    let mut reg = load_registry(root);
    let entry = reg.entry(name.clone()).or_default();
    if let Some(v) = active {
        entry.active = v;
    }
    if let Some(v) = frequency {
        let v = v.trim().to_string();
        if v.is_empty() {
            return Err("频率不能为空（manual = 只手动唤醒）".into());
        }
        entry.frequency = v;
    }
    if let Some(v) = conversation_id {
        entry.conversation_id = v;
    }
    let info = BotInfo { name: name.clone(), active: entry.active, frequency: entry.frequency.clone(), conversation_id: entry.conversation_id };
    save_registry(root, &reg)?;
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_dir;

    #[test]
    fn sanitize_rejects_escape_and_blank() {
        assert_eq!(sanitize_name("  小助手 ").unwrap(), "小助手");
        assert!(sanitize_name("").is_err());
        assert!(sanitize_name("  ").is_err());
        assert!(sanitize_name("a/b").is_err());
        assert!(sanitize_name("a\\b").is_err());
        assert!(sanitize_name("..").is_err());
        assert!(sanitize_name(".隐藏").is_err());
        assert!(sanitize_name(&"长".repeat(41)).is_err());
        assert!(sanitize_name(&"短".repeat(40)).is_ok());
    }

    #[test]
    fn create_writes_template_and_registry() {
        let root = test_dir("bots-create");
        let root_s = root.to_string_lossy().into_owned();
        let info = create(&root_s, "秘书", "你是老板的秘书。").unwrap();
        assert_eq!(info.name, "秘书");
        assert!(info.active && info.frequency == "manual" && info.conversation_id == 0);
        let soul = fs::read_to_string(root.join("bots").join("秘书").join("SOUL.md")).unwrap();
        assert!(soul.starts_with("# 秘书\n\n你是老板的秘书。"));
        assert!(soul.contains("## 指令") && soul.contains("## 记忆"));
        // 同名再建拒绝，登记不重复
        assert!(create(&root_s, "秘书", "另一个").is_err());
        assert_eq!(list(&root_s).unwrap().len(), 1);
    }

    #[test]
    fn list_adopts_unregistered_dirs_and_drops_dead_entries() {
        let root = test_dir("bots-list");
        let root_s = root.to_string_lossy().into_owned();
        create(&root_s, "甲", "人设甲").unwrap();
        // 登记残留但 SOUL.md 被删的条目（整表覆盖写入，先于 set_config）；手工建的目录（无登记）随后自动入列
        let dead = Registry::from([("亡".to_string(), BotEntry::default())]);
        save_registry(&root_s, &dead).unwrap();
        let hand = root.join("bots").join("乙");
        fs::create_dir_all(&hand).unwrap();
        fs::write(hand.join("SOUL.md"), "# 乙\n").unwrap();
        set_config(&root_s, "甲", None, None, Some(7)).unwrap();
        let bots = list(&root_s).unwrap();
        assert_eq!(bots.iter().find(|b| b.name == "甲").unwrap().conversation_id, 7);
        assert!(bots.iter().any(|b| b.name == "乙"));
        assert!(bots.iter().all(|b| b.name != "亡"));
    }

    #[test]
    fn set_config_updates_entry_and_rejects_blank_frequency() {
        let root = test_dir("bots-config");
        let root_s = root.to_string_lossy().into_owned();
        create(&root_s, "丙", "人设丙").unwrap();
        let info = set_config(&root_s, "丙", Some(false), Some("daily".into()), Some(3)).unwrap();
        assert!(!info.active && info.frequency == "daily" && info.conversation_id == 3);
        // 重读登记表：改动落了盘
        let again = list(&root_s).unwrap().pop().unwrap();
        assert_eq!(again, info);
        assert!(set_config(&root_s, "丙", None, Some("  ".into()), None).is_err());
        assert!(set_config(&root_s, "不存在", Some(true), None, None).is_ok());
    }

    #[test]
    fn soul_path_matches_contract() {
        assert_eq!(soul_path("小灵"), "bots/小灵/SOUL.md");
    }
}
