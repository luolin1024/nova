//! 反馈收口基座（T-106）：feedback_submit 落 outbox（`$NOVA_HOME/feedback-outbox.jsonl`），
//! 后台 flush 走飞书开放平台：tenant_access_token → Bitable 追加记录 → 群机器人 webhook 通知。
//! 零采集红线：载荷只有 content / version / created_at，外加用户显式选填的称呼/邮箱（T-117；
//! 空则整字段不出现）——无日志、文件名、路径、机器信息。
//! 凭据默认全空常量（真实值负责人后填 DEFAULT_JSON），NOVA_FEEDBACK_CONFIG_JSON 整体覆盖（测试口）；
//! 未配置凭据 = flush 零网络安全跳过。离线不丢：outbox 常驻，失败 attempts+1 下轮重试。

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::notes::write_atomic;
use crate::util::{self, Res};

const OPEN_BASE: &str = "https://open.feishu.cn/open-apis";
/// 默认凭据常量：真实值负责人后填；未填 = 反馈只在本地排队，不出网
const DEFAULT_JSON: &str = r#"{"app_id":"","app_secret":"","bitable_app_token":"","bitable_table_id":"","group_webhook":""}"#;
/// outbox 文件名（`$NOVA_HOME/` 下）
const OUTBOX_FILE: &str = "feedback-outbox.jsonl";
/// 提交内容长度上限（trim 后，字符数）
const MAX_CHARS: usize = 2000;
/// 单轮 flush 最多发送条数
const FLUSH_BATCH: usize = 3;
/// 定时补送间隔
const FLUSH_INTERVAL: Duration = Duration::from_secs(600);
/// token 缓存时长：飞书签发约 2h 过期，提前 20 分钟刷新避开边界 401
const TOKEN_TTL: Duration = Duration::from_secs(100 * 60);

/// 解析 JSON 响应体（crate 的 ureq 未开 json 特性，统一走字符串中转）
fn parse_json(resp: ureq::Response) -> Res<Value> {
    let text = resp.into_string().map_err(|e| format!("响应读取失败：{e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("响应解析失败：{e}"))
}

fn client() -> &'static ureq::Agent {
    static AGENT: LazyLock<ureq::Agent> =
        LazyLock::new(|| ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).build());
    &AGENT
}

/// 反馈通道凭据（负责人后填真实值；NOVA_FEEDBACK_CONFIG_JSON 整体覆盖）
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct FeedbackConfig {
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub app_secret: String,
    #[serde(default)]
    pub bitable_app_token: String,
    #[serde(default)]
    pub bitable_table_id: String,
    #[serde(default)]
    pub group_webhook: String,
    /// API 根覆盖（默认官方端点；测试用假服务时指过来）
    #[serde(default)]
    pub open_base: String,
}

impl FeedbackConfig {
    fn api_base(&self) -> &str {
        let base = self.open_base.trim();
        if base.is_empty() {
            OPEN_BASE
        } else {
            base
        }
    }
}

impl FeedbackConfig {
    /// Bitable 通道齐备（webhook 独立可选，缺省只不发群通知）
    fn bitable_ready(&self) -> bool {
        !self.app_id.trim().is_empty()
            && !self.app_secret.trim().is_empty()
            && !self.bitable_app_token.trim().is_empty()
            && !self.bitable_table_id.trim().is_empty()
    }
}

fn load_config() -> Res<FeedbackConfig> {
    let src = std::env::var("NOVA_FEEDBACK_CONFIG_JSON")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_JSON.into());
    serde_json::from_str(&src).map_err(|e| format!("反馈凭据配置（NOVA_FEEDBACK_CONFIG_JSON）解析失败：{e}"))
}

/// outbox 一行：id 用于剔行定位；attempts 只做簿记，不设上限（队列常驻重试）
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct OutboxItem {
    pub id: String,
    pub content: String,
    pub version: String,
    pub created_at: String,
    pub attempts: u32,
    /// 用户选填称呼（T-117）：空 = 序列化时整字段省略，载荷回落三字段
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub contact_name: String,
    /// 用户选填邮箱（T-117）：同上
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub contact_email: String,
}

fn outbox_path(home: &Path) -> PathBuf {
    home.join(OUTBOX_FILE)
}

static SEQ: AtomicU64 = AtomicU64::new(1);
/// flush 单飞闸：同一时刻只允许一条 flush 管线（提交触发 + 定时触发竞争时后来者让路）
static FLUSHING: AtomicBool = AtomicBool::new(false);
/// outbox 文件操作互斥：append 与整文件重写串行，防丢行
static OUTBOX_LOCK: Mutex<()> = Mutex::new(());

/// 提交反馈：trim 后 1..=2000 字校验 → 追加 outbox → 异步 flush（命令立即返回，不打断用户）
pub fn submit(home: &Path, content: &str, contact_name: Option<&str>, contact_email: Option<&str>) -> Res<()> {
    let content = content.trim();
    let n = content.chars().count();
    if n == 0 {
        return Err("反馈内容不能为空".into());
    }
    if n > MAX_CHARS {
        return Err(format!("反馈内容不能超过 {MAX_CHARS} 字"));
    }
    // 选填联系方式（T-117）：只做轻校验——邮箱需含 @（否则回访信必退，白白让用户等）；称呼去首尾空白
    let name = contact_name.map(str::trim).unwrap_or_default();
    let name = name.chars().take(40).collect::<String>();
    let email = contact_email.map(str::trim).unwrap_or_default();
    if !email.is_empty() && !email.contains('@') {
        return Err("邮箱格式看起来少了 @：补上或留空都可以".into());
    }
    let email = email.chars().take(120).collect::<String>();
    let item = OutboxItem {
        id: format!("fb-{}-{}", chrono::Utc::now().timestamp_millis(), SEQ.fetch_add(1, Ordering::Relaxed)),
        content: content.to_string(),
        version: env!("CARGO_PKG_VERSION").into(),
        created_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        attempts: 0,
        contact_name: name,
        contact_email: email,
    };
    append_item(home, &item)?;
    let home = home.to_path_buf();
    let _ = std::thread::Builder::new().name("feedback-flush-once".into()).spawn(move || flush_logged(&home));
    Ok(())
}

/// 装配（__bootstrap 调一次）：先拉一次补送历史队列，之后每 10 分钟定时拉
pub fn start_background(home: PathBuf) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::Relaxed) {
        return;
    }
    let _ = std::thread::Builder::new().name("feedback-flush-loop".into()).spawn(move || {
        flush_logged(&home);
        loop {
            std::thread::sleep(FLUSH_INTERVAL);
            flush_logged(&home);
        }
    });
}

fn flush_logged(home: &Path) {
    if let Err(e) = flush(home) {
        tracing::warn!("feedback flush: {e}");
    }
}

/// 一轮 flush：未配置凭据 = 零网络安全跳过；成功剔行，失败 attempts+1 即停（下轮再来）；
/// 单轮最多 FLUSH_BATCH 条。已在跑的 flush 让后来者直接返回（当轮/定时会补齐）。
pub fn flush(home: &Path) -> Res<()> {
    if FLUSHING.swap(true, Ordering::Relaxed) {
        return Ok(());
    }
    let result = load_config().and_then(|cfg| flush_with(&cfg, home));
    FLUSHING.store(false, Ordering::Relaxed);
    result
}

/// 注入凭据的 flush 管线（测试直接调，绕开环境变量，零网络确定性）
fn flush_with(cfg: &FeedbackConfig, home: &Path) -> Res<()> {
    if !cfg.bitable_ready() {
        return Ok(()); // 未配置：整体 no-op（零网络）
    }
    let mut sent: Vec<OutboxItem> = Vec::new();
    let mut result = Ok(());
    for _ in 0..FLUSH_BATCH {
        let Some(item) = read_items(home).into_iter().next() else {
            break; // 队列空
        };
        match push_bitable(&cfg, &item) {
            Ok(()) => {
                rewrite_without(home, &[&item.id])?;
                sent.push(item);
            }
            Err(e) => {
                let _ = bump_attempts(home, &item.id);
                result = Err(e);
                break; // 失败即停：同一网络面，后续大概率同样失败
            }
        }
    }
    if !sent.is_empty() {
        notify_webhook(&cfg, &sent);
    }
    result
}

/// Bitable 记录字段：content / version / created_at + 非空的选填称呼/邮箱（T-117）。
/// 多维表格需建「称呼」「邮箱」两列（负责人侧建表时）；空选填不携带 = 零采集默认保持三字段
fn bitable_fields(item: &OutboxItem) -> Value {
    let mut fields = serde_json::Map::from_iter([
        ("content".to_string(), json!(item.content)),
        ("version".to_string(), json!(item.version)),
        ("created_at".to_string(), json!(item.created_at)),
    ]);
    if !item.contact_name.is_empty() {
        fields.insert("称呼".into(), json!(item.contact_name));
    }
    if !item.contact_email.is_empty() {
        fields.insert("邮箱".into(), json!(item.contact_email));
    }
    json!({ "fields": fields })
}

/// tenant_access_token：进程内缓存，约 2h 过期前刷新
fn tenant_token(cfg: &FeedbackConfig) -> Res<String> {
    static TOKEN: Mutex<Option<(String, Instant)>> = Mutex::new(None);
    {
        let slot = util::lock(&TOKEN);
        if let Some((t, at)) = slot.as_ref() {
            if at.elapsed() < TOKEN_TTL {
                return Ok(t.clone());
            }
        }
    }
    let body = json!({ "app_id": cfg.app_id, "app_secret": cfg.app_secret });
    let resp = client()
        .post(&format!("{}/auth/v3/tenant_access_token/internal", cfg.api_base()))
        .send_string(&body.to_string())
        .map_err(|e| format!("飞书 token 请求失败：{e}"))?;
    let v: Value = parse_json(resp).map_err(|e| format!("飞书 token 响应解析失败：{e}"))?;
    if v.get("code").and_then(Value::as_i64) != Some(0) {
        return Err(format!(
            "飞书 token 获取失败：{}",
            v.get("msg").and_then(Value::as_str).unwrap_or("未知错误")
        ));
    }
    let token = v
        .get("tenant_access_token")
        .and_then(Value::as_str)
        .ok_or("飞书 token 响应缺 tenant_access_token")?
        .to_string();
    *util::lock(&TOKEN) = Some((token.clone(), Instant::now()));
    Ok(token)
}

/// Bitable 追加一条记录
fn push_bitable(cfg: &FeedbackConfig, item: &OutboxItem) -> Res<()> {
    let token = tenant_token(cfg)?;
    let url = format!("{}/bitable/v1/apps/{}/tables/{}/records", cfg.api_base(), cfg.bitable_app_token, cfg.bitable_table_id);
    let resp = client()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_string(&bitable_fields(item).to_string())
        .map_err(|e| format!("Bitable 请求失败：{e}"))?;
    let v: Value = parse_json(resp).map_err(|e| format!("Bitable 响应解析失败：{e}"))?;
    (v.get("code").and_then(Value::as_i64) == Some(0))
        .then_some(())
        .ok_or_else(|| format!("Bitable 返回错误：{}", v.get("msg").and_then(Value::as_str).unwrap_or("未知")))
}

/// 群自定义机器人 webhook 文本通知（摘要 ≤200 字；尽力而为，失败不影响主链路）
fn notify_webhook(cfg: &FeedbackConfig, sent: &[OutboxItem]) {
    if cfg.group_webhook.trim().is_empty() || sent.is_empty() {
        return;
    }
    let body = json!({ "msg_type": "text", "content": { "text": notify_text(sent) } });
    let _ = client().post(cfg.group_webhook.trim()).send_string(&body.to_string());
}

/// 群通知文本（T-117）：带最新一条的选填称呼/邮箱（留了才带），方便群里直接回访
fn notify_text(sent: &[OutboxItem]) -> String {
    let latest = &sent[0];
    let mut who = String::new();
    if !latest.contact_name.is_empty() || !latest.contact_email.is_empty() {
        who = format!("（{}", latest.contact_name.clone());
        if !latest.contact_email.is_empty() {
            if !who.is_empty() && who != "（" {
                who.push_str("，");
            }
            who.push_str(&latest.contact_email);
        }
        who.push('）');
    }
    let head = truncate(&latest.content, 180);
    if sent.len() == 1 {
        format!("收到 1 条 Nova 反馈{who}：{head}")
    } else {
        format!("收到 {} 条 Nova 反馈（最新{}）：{head}", sent.len(), who)
    }
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn append_item(home: &Path, item: &OutboxItem) -> Res<()> {
    let _guard = util::lock(&OUTBOX_LOCK);
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(outbox_path(home))
        .map_err(|e| format!("无法打开反馈队列：{e}"))?;
    let line = serde_json::to_string(item).map_err(|e| format!("反馈队列行序列化失败：{e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写入反馈队列失败：{e}"))
}

/// 读全部队列行；坏行（非本产品写入的手工改动）直接丢弃，不堵整个队列
fn read_items(home: &Path) -> Vec<OutboxItem> {
    let Ok(text) = fs::read_to_string(outbox_path(home)) else {
        return Vec::new();
    };
    text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// 剔除指定 id 的行后原子重写（成功补送即消费）
fn rewrite_without(home: &Path, ids: &[&str]) -> Res<()> {
    let _guard = util::lock(&OUTBOX_LOCK);
    let items = read_items(home);
    let rest: Vec<_> = items.iter().filter(|i| !ids.contains(&i.id.as_str())).collect();
    if rest.len() == items.len() {
        return Ok(());
    }
    write_items(home, rest.into_iter().cloned())
}

/// 失败簿记：attempts+1 后整文件重写
fn bump_attempts(home: &Path, id: &str) -> Res<()> {
    let _guard = util::lock(&OUTBOX_LOCK);
    let mut items = read_items(home);
    let mut changed = false;
    for i in &mut items {
        if i.id == id {
            i.attempts += 1;
            changed = true;
        }
    }
    if changed {
        write_items(home, items.into_iter())?;
    }
    Ok(())
}

/// 调用方持 OUTBOX_LOCK：整文件原子重写
fn write_items(home: &Path, items: impl Iterator<Item = OutboxItem>) -> Res<()> {
    let lines: Vec<_> = items.filter_map(|i| serde_json::to_string(&i).ok()).collect();
    let bytes = if lines.is_empty() {
        Vec::new()
    } else {
        format!("{}\n", lines.join("\n")).into_bytes()
    };
    write_atomic(&outbox_path(home), &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(id: &str) -> OutboxItem {
        OutboxItem {
            id: id.into(),
            content: "内容".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            created_at: "2026-12-14 10:00:00".into(),
            attempts: 0,
            contact_name: String::new(),
            contact_email: String::new(),
        }
    }

    #[test]
    fn payload_carries_only_content_version_created_at() {
        let fields = bitable_fields(&item("a"))["fields"].as_object().unwrap().clone();
        assert_eq!(fields.len(), 3, "零采集红线：未填联系方式时字段面恰 content/version/created_at");

        // T-117 选填联系方式：填了才携带（用户显式披露）；webhook 通知文本带称呼
        let mut with_contact = item("b");
        with_contact.contact_name = "小张".into();
        with_contact.contact_email = "z@example.com".into();
        let fields = bitable_fields(&with_contact)["fields"].as_object().unwrap().clone();
        assert_eq!(fields.len(), 5);
        assert_eq!((fields["称呼"].as_str(), fields["邮箱"].as_str()), (Some("小张"), Some("z@example.com")));
        let text = notify_text(std::slice::from_ref(&with_contact));
        assert!(text.contains("小张") && text.contains("z@example.com"));
        let bare = notify_text(&[item("c")]);
        assert!(bare.contains('：'), "未留联系方式时通知不带括号段：{bare}");
        assert!(!bare.contains('（'));
        assert_eq!(fields["content"], json!("内容"));
        assert_eq!(fields["version"], json!(env!("CARGO_PKG_VERSION")));
        assert_eq!(fields["created_at"], json!("2026-12-14 10:00:00"));
    }

    #[test]
    fn outbox_appends_and_rotates() {
        let home = crate::util::test_dir("feishu-outbox");
        append_item(&home, &item("a")).unwrap();
        append_item(&home, &item("b")).unwrap();
        assert_eq!(read_items(&home).len(), 2);
        rewrite_without(&home, &["a"]).unwrap();
        let rest = read_items(&home);
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].id, "b");
        bump_attempts(&home, "b").unwrap();
        assert_eq!(read_items(&home)[0].attempts, 1);
        rewrite_without(&home, &["b"]).unwrap();
        assert!(read_items(&home).is_empty(), "消费空队列后文件应清空");
    }

    #[test]
    fn submit_validates_length_and_enqueues() {
        let home = crate::util::test_dir("feishu-validate");
        assert!(submit(&home, "   ", None, None).is_err());
        assert!(submit(&home, &"字".repeat(MAX_CHARS + 1), None, None).is_err());
        // 选填邮箱轻校验（T-117）：不含 @ 拒绝（回访信必退，不入队）；trim 后联系方式落库
        assert!(submit(&home, "正文", None, Some("zhang example.com")).is_err());
        assert!(submit(&home, "带联系方式的反馈", Some(" 小张 "), Some(" z@example.com ")).is_ok());
        // 关闸：submit 的异步 flush 立即让路，测试零网络、无文件竞态
        FLUSHING.store(true, Ordering::Relaxed);
        submit(&home, "  正常反馈  ", None, None).unwrap();
        FLUSHING.store(false, Ordering::Relaxed);
        let items = read_items(&home);
        assert_eq!(items.len(), 2);
        assert_eq!((items[0].contact_name.as_str(), items[0].contact_email.as_str()), ("小张", "z@example.com"), "trim 后落库");
        assert_eq!(items[1].content, "正常反馈", "trim 后入库");
        assert_eq!(items[1].version, env!("CARGO_PKG_VERSION"));
        assert!(items[1].contact_name.is_empty() && items[1].contact_email.is_empty(), "空选填 = 字段不落");
    }

    #[test]
    fn flush_skips_entirely_when_unconfigured() {
        let home = crate::util::test_dir("feishu-skip");
        append_item(&home, &item("x")).unwrap();
        // 默认全空凭据：直接安全返回——零网络、不动队列（不依赖环境变量，测试确定性）
        flush_with(&FeedbackConfig::default(), &home).unwrap();
        assert_eq!(read_items(&home).len(), 1);
    }
}
