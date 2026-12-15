//! 官方云同步 HTTP 适配（W3c / ADR-050 / 16 号 §6）：push/pull/state/blobs 全在 Rust 侧执行
//! （复用 account::authed_call 的 401 刷新重试，WebView 不发跨域请求，CSP 不动）。
//! 命令携带知识库 root 过 B4 授权；未登录直接报「需登录」。
//! 对账决策、游标推进、冲突双副本的编排在前端 `lib/sync/cloud.ts`，这里只做端点适配与账本落盘
//! （账本 `<root>/.nova/cloud-sync.json`：.nova 以点开头被 safe_join 拒绝，与 .trash 同样手工拼接）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::account::{self, AccountError, Transport};
use crate::notes;
use crate::state;
use crate::util::Res;

/// 单批事件上限（16 号 §5.2）：与服务端 MAX_BATCH 一致，客户端先拦
pub const MAX_BATCH: usize = 100;

/// push 的一条修订（与服务端 PushRevision 字段一一对应）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushRevision {
    pub path: String,
    /// `put` | `delete`
    pub op: String,
    #[serde(default)]
    pub base_revision: i64,
    #[serde(default)]
    pub content_hash: String,
    #[serde(default)]
    pub size_bytes: i64,
    #[serde(default)]
    pub blob_id: String,
}

/// blob_id 进 URL 路径，先按服务端 validate_blob_id 同规则预检（拒绝穿越/非法字符外发）
pub fn blob_id_ok(raw: &str) -> bool {
    let ok_len = (8..=128).contains(&raw.len());
    let ok_chars = raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'));
    ok_len && ok_chars && !raw.contains("..")
}

pub fn require_login() -> Result<(), AccountError> {
    if account::get_state().state == "logged_in" {
        Ok(())
    } else {
        Err(AccountError::new("NEED_LOGIN", "云同步需要登录：请先在设置中登录账号。"))
    }
}

// ---------- 端点适配（Transport 注入，命令层薄包装；409/410 携带业务语义不走 expect_ok） ----------

/// POST /v1/sync/push（幂等键头 + ≤100 批）。200 与 409 都带逐项结果，原样解析返回
pub fn do_push(t: &dyn Transport, base: &str, key: &str, revisions: &[PushRevision]) -> Result<Value, AccountError> {
    if key.is_empty() || key.len() > 200 {
        return Err(AccountError::new("INVALID_ARGUMENT", "幂等键需为 1..=200 字节。"));
    }
    if revisions.is_empty() || revisions.len() > MAX_BATCH {
        return Err(AccountError::new("INVALID_ARGUMENT", format!("单批事件数需在 1..={MAX_BATCH}。")));
    }
    let body = serde_json::json!({ "revisions": revisions }).to_string();
    let resp = account::authed_call(
        t,
        base,
        "POST",
        "/v1/sync/push",
        vec![("Idempotency-Key", key.to_string())],
        Some(body),
    )?;
    // 批内任一冲突整体 409，但结果逐项给出（含已受理项），不得当错误丢掉
    if resp.status == 200 || resp.status == 409 {
        account::parse_body(&resp)
    } else {
        Err(account::map_status(resp.status, &resp.body))
    }
}

/// GET /v1/sync/pull（游标翻页）。410 SYNC_CURSOR_EXPIRED 透传错误码，前端转 state 对账
pub fn do_pull(t: &dyn Transport, base: &str, cursor: Option<&str>) -> Result<Value, AccountError> {
    let mut path = String::from("/v1/sync/pull");
    if let Some(c) = cursor.filter(|c| !c.trim().is_empty()) {
        path.push_str(&format!("?cursor={c}"));
    }
    let resp = account::authed_call(t, base, "GET", &path, Vec::new(), None)?;
    account::parse_body(&account::expect_ok(resp)?)
}

/// GET /v1/sync/state（全量清单 + 水位游标，首同步对账）
pub fn do_state(t: &dyn Transport, base: &str) -> Result<Value, AccountError> {
    let resp = account::authed_call(t, base, "GET", "/v1/sync/state", Vec::new(), None)?;
    account::parse_body(&account::expect_ok(resp)?)
}

/// 单文件上传上限（T-121 客户端预检，契约 §4 遗留6；与服务端 sync_blob_max_bytes 默认一致。分片上传上线前 >100MiB 不同步）
pub const SYNC_BLOB_MAX_BYTES: i64 = 104_857_600;

fn blob_too_large() -> AccountError {
    AccountError::new("SYNC_BLOB_TOO_LARGE", "文件超过 100MiB 上限，暂不支持同步（分片上传上线后支持）。")
}

/// 客户端预检（契约 §4 遗留6）：字节长超上限即拒，不发请求
fn check_blob_size(len: i64) -> Result<(), AccountError> {
    if len > SYNC_BLOB_MAX_BYTES {
        Err(blob_too_large())
    } else {
        Ok(())
    }
}

/// PUT /v1/sync/blobs/{blob_id}（内容上传；同账号去重幂等）。>100MiB 客户端预检拒绝（不发请求）
pub fn do_blob_put(t: &dyn Transport, base: &str, blob_id: &str, content: &str) -> Result<Value, AccountError> {
    if !blob_id_ok(blob_id) {
        return Err(AccountError::new("INVALID_ARGUMENT", "blob_id 需为 8..=128 位字母数字及 . _ : -，且不含连续点。"));
    }
    check_blob_size(content.len() as i64)?;
    let resp = account::authed_call(t, base, "PUT", &format!("/v1/sync/blobs/{blob_id}"), Vec::new(), Some(content.to_string()))?;
    account::parse_body(&account::expect_ok(resp)?)
}

/// 库内相对路径 → 绝对路径（B4 授权已在命令层过 root；这里再走 safe_join 防穿越）
fn vault_path(root: &str, path: &str) -> Res<PathBuf> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    crate::util::safe_join(dir, path)
}

/// 非 md 文件哈希（T-121）：blake3 hex + 字节数。Rust 直读文件，二进制不经 JS 文本 IPC
pub fn file_hash(root: &str, path: &str) -> Res<Value> {
    let abs = vault_path(root, path)?;
    let bytes = std::fs::read(&abs).map_err(|e| format!("无法读取文件：{e}"))?;
    Ok(serde_json::json!({ "hash": crate::util::blake3_hex(&bytes), "size": bytes.len() }))
}

/// 非 md 上传（T-121）：Rust 直读文件字节 PUT（>100MiB 预检拒绝，复用既有鉴权与 blob_id 校验）
pub fn do_blob_put_file(t: &dyn Transport, base: &str, root: &str, path: &str, blob_id: &str) -> Result<Value, AccountError> {
    if !blob_id_ok(blob_id) {
        return Err(AccountError::new("INVALID_ARGUMENT", "blob_id 需为 8..=128 位字母数字及 . _ : -，且不含连续点。"));
    }
    let abs = vault_path(root, path).map_err(|e| AccountError::new("INVALID_ARGUMENT", e))?;
    let meta = std::fs::metadata(&abs).map_err(|_| AccountError::new("INVALID_ARGUMENT", "本地文件不存在，无法上传"))?;
    check_blob_size(meta.len() as i64)?;
    let bytes = std::fs::read(&abs).map_err(|e| AccountError::new("IO", format!("无法读取文件：{e}")))?;
    let resp = account::authed_call_bytes(t, base, "PUT", &format!("/v1/sync/blobs/{blob_id}"), Some(bytes))?;
    account::parse_body_bytes(&account::expect_ok_bytes(resp)?)
}

/// 非 md 下载（T-121）：字节直落目标文件（原子写；LWW 覆盖语义在引擎层）
pub fn do_blob_get_to_file(t: &dyn Transport, base: &str, root: &str, blob_id: &str, path: &str) -> Result<Value, AccountError> {
    if !blob_id_ok(blob_id) {
        return Err(AccountError::new("INVALID_ARGUMENT", "blob_id 需为 8..=128 位字母数字及 . _ : -，且不含连续点。"));
    }
    let abs = vault_path(root, path).map_err(|e| AccountError::new("INVALID_ARGUMENT", e))?;
    let resp = account::authed_call_bytes(t, base, "GET", &format!("/v1/sync/blobs/{blob_id}"), None)?;
    let resp = account::expect_ok_bytes(resp)?;
    notes::write_atomic(&abs, &resp.body).map_err(|e| AccountError::new("IO", format!("写入文件失败：{e}")))?;
    Ok(serde_json::json!({ "size": resp.body.len(), "status": "written" }))
}

/// 非 md 同步清单（T-121）：库根递归 stat。过滤语义与 index::scan 同款（点段/`index::skip_dir`/符号链接），
/// 含 .md（引擎侧按扩展名分流到文本路径）。mtime 秒（与 listNotes 口径一致）。
pub fn list_files(root: &str) -> Res<Vec<Value>> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let prefix = d.strip_prefix(dir).unwrap_or(Path::new("")).to_string_lossy().replace('\\', "/");
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if ft.is_dir() {
                if !crate::index::skip_dir(&name) {
                    stack.push(entry.path());
                }
            } else if ft.is_file() && !name.starts_with('.') {
                if let Ok(md) = entry.metadata() {
                    let mtime = md.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
                    out.push(serde_json::json!({ "path": rel, "mtime": mtime, "size": md.len() }));
                }
            }
        }
    }
    Ok(out)
}

/// GET /v1/sync/blobs/{blob_id}（内容下载；本期 .md 文本，直接回正文）
pub fn do_blob_get(t: &dyn Transport, base: &str, blob_id: &str) -> Result<String, AccountError> {
    if !blob_id_ok(blob_id) {
        return Err(AccountError::new("INVALID_ARGUMENT", "blob_id 需为 8..=128 位字母数字及 . _ : -，且不含连续点。"));
    }
    let resp = account::authed_call(t, base, "GET", &format!("/v1/sync/blobs/{blob_id}"), Vec::new(), None)?;
    Ok(account::expect_ok(resp)?.body)
}

// ---------- 账本落盘：`<root>/.nova/cloud-sync.json` ----------

fn ledger_path(root: &str) -> Res<PathBuf> {
    let dir = Path::new(root);
    if !dir.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    Ok(dir.join(".nova").join("cloud-sync.json"))
}

/// 账本缺失返回 None；损坏时（F4）把坏文件改名 `.bak` 留档（尽力而为）后同样按缺失处理——
/// 走 /v1/sync/state 全量重建对账，不带着坏账本跑。仅尽力抢救 `enabled` 开关（损坏不该丢用户开关），
/// 其余字段（游标/entries/墓碑）随重建重算：空账本的 reconcileState 无删除路径，重建安全。
pub fn read_ledger(root: &str) -> Res<Option<Value>> {
    let path = ledger_path(root)?;
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法读取云同步账本：{e}")),
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(v) => Ok(Some(v)),
        Err(e) => {
            let _ = std::fs::rename(&path, path.with_extension("json.bak"));
            eprintln!("[nova] cloud-sync 账本损坏（{e}），已留档 .bak 并将重新全量对账");
            Ok(salvage_enabled(&bytes).map(|b| serde_json::json!({ "enabled": b })))
        }
    }
}

/// 从损坏的 JSON 文本里尽力抢救 `enabled` 布尔值
fn salvage_enabled(bytes: &[u8]) -> Option<bool> {
    let raw = String::from_utf8_lossy(bytes);
    let at = raw.find("\"enabled\"")?;
    let rest = raw[at + "\"enabled\"".len()..].trim_start().strip_prefix(':')?.trim_start();
    if rest.starts_with("true") {
        Some(true)
    } else if rest.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

pub fn write_ledger(root: &str, value: &Value) -> Res<()> {
    let path = ledger_path(root)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建 .nova 目录：{e}"))?;
    }
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| format!("账本序列化失败：{e}"))?;
    notes::write_atomic(&path, &bytes)
}

// ---------- IPC 命令 ----------
// 云同步命令携带知识库 root，过 B4 授权；HTTP 类命令未登录直接报「需登录」。
// 全部 spawn_blocking 执行（沿 account::run 模式）。

pub(crate) async fn run<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, AccountError> + Send + 'static,
) -> Result<T, AccountError> {
    tauri::async_runtime::spawn_blocking(f).await.unwrap_or_else(|_| Err(AccountError::internal()))
}

#[tauri::command]
pub async fn cloud_sync_push(
    handle: tauri::AppHandle,
    root: String,
    revisions: Vec<PushRevision>,
    idempotency_key: String,
) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_push(&account::transport(), &base, &idempotency_key, &revisions)
    })
    .await
}

#[tauri::command]
pub async fn cloud_sync_pull(handle: tauri::AppHandle, root: String, cursor: Option<String>) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_pull(&account::transport(), &base, cursor.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn cloud_sync_state(handle: tauri::AppHandle, root: String) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_state(&account::transport(), &base)
    })
    .await
}

#[tauri::command]
pub async fn cloud_blob_put(handle: tauri::AppHandle, root: String, blob_id: String, content: String) -> Result<Value, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_blob_put(&account::transport(), &base, &blob_id, &content)
    })
    .await
}

#[tauri::command]
pub async fn cloud_blob_get(handle: tauri::AppHandle, root: String, blob_id: String) -> Result<String, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        require_login()?;
        let base = account::api_base(&handle)?;
        do_blob_get(&account::transport(), &base, &blob_id)
    })
    .await
}

/// 读本库同步账本；没有则返回 null（账本属本地数据：不要求登录、离线可用）
#[tauri::command]
pub async fn cloud_ledger_get(handle: tauri::AppHandle, root: String) -> Result<Option<Value>, AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        read_ledger(&root).map_err(|e| AccountError::new("INTERNAL", e))
    })
    .await
}

#[tauri::command]
pub async fn cloud_ledger_set(handle: tauri::AppHandle, root: String, value: Value) -> Result<(), AccountError> {
    state::authorize_root(&handle, &root).map_err(|e| AccountError::new("INTERNAL", e))?;
    run(move || {
        write_ledger(&root, &value).map_err(|e| AccountError::new("INTERNAL", e))
    })
    .await
}

// ---------- 测试（无数据库、无真实 server：请求形状 + 响应解析 + 账本落盘） ----------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::{test_reset_session, test_set_session, ApiReq, ApiResp};
    use crate::util::{lock, test_dir};
    use std::sync::Mutex;

    /// 与 account 测试的 SESSION 串行化共用一把语义（各自持锁会死锁不了，但可能互踩：
    /// account 测试结束时都会 reset，这里独立加锁仅保证本模块内串行）
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct Fake {
        script: Mutex<Vec<Result<ApiResp, String>>>,
        calls: Mutex<Vec<ApiReq>>,
    }

    impl Fake {
        fn new(script: Vec<Result<(u16, &str), String>>) -> Self {
            Self {
                script: Mutex::new(script.into_iter().map(|r| r.map(|(status, body)| ApiResp { status, body: body.to_string() })).collect()),
                calls: Mutex::new(Vec::new()),
            }
        }
        fn calls(&self) -> Vec<ApiReq> {
            lock(&self.calls).clone()
        }
    }

    impl Transport for Fake {
        fn call(&self, req: ApiReq) -> Result<ApiResp, String> {
            lock(&self.calls).push(req);
            let mut s = lock(&self.script);
            if s.is_empty() {
                return Err("脚本耗尽".into());
            }
            s.remove(0)
        }
    }

    #[test]
    fn blob_put_prechecks_oversize_client_side() {
        assert!(check_blob_size(0).is_ok());
        assert!(check_blob_size(SYNC_BLOB_MAX_BYTES).is_ok(), "恰好上限放行");
        let err = check_blob_size(SYNC_BLOB_MAX_BYTES + 1).unwrap_err();
        assert_eq!(err.code, "SYNC_BLOB_TOO_LARGE", "契约 §4 遗留6：客户端预检拒绝");
    }

    #[test]
    fn file_hash_and_list_files_walk_with_skip_dirs() {
        let dir = test_dir("cloud-files");
        let root = dir.to_string_lossy().into_owned();
        std::fs::write(dir.join("note.md"), "# md").unwrap();
        std::fs::write(dir.join("pic.png"), [1u8, 2, 3]).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git").join("config"), "x").unwrap();
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(dir.join("node_modules").join("junk.bin"), "x").unwrap();
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets").join("logo.svg"), "<svg/>").unwrap();

        let h = file_hash(&root, "pic.png").unwrap();
        assert_eq!(h["size"], 3);
        assert_eq!(h["hash"].as_str().unwrap().len(), 64, "blake3 hex");
        assert!(file_hash(&root, "../outside.png").is_err(), "safe_join 拒穿越");
        assert!(file_hash(&root, ".git/config").is_err(), "点段拒读");

        let files = list_files(&root).unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f["path"].as_str().unwrap()).collect();
        assert!(paths.contains(&"note.md"), "含 .md（引擎分流）");
        assert!(paths.contains(&"pic.png"));
        assert!(paths.contains(&"assets/logo.svg"));
        assert!(!paths.iter().any(|p| p.contains(".git")), "SKIP_DIRS 排除");
        assert!(!paths.iter().any(|p| p.contains("node_modules")), "SKIP_DIRS 排除");
        let pic = files.iter().find(|f| f["path"] == "pic.png").unwrap();
        assert_eq!(pic["size"], 3);
        assert!(pic["mtime"].as_u64().unwrap() > 0);
    }

    fn put_item(path: &str, base: i64) -> PushRevision {
        PushRevision {
            path: path.into(),
            op: "put".into(),
            base_revision: base,
            content_hash: "h1".into(),
            size_bytes: 3,
            blob_id: "h1".into(),
        }
    }

    #[test]
    fn blob_id_rule_matches_server_validation() {
        assert!(blob_id_ok("blake3:0123456789abcdef"));
        assert!(blob_id_ok(&"a".repeat(64)));
        assert!(!blob_id_ok("short"), "过短拒");
        assert!(!blob_id_ok(&"a".repeat(129)), "过长拒");
        assert!(!blob_id_ok("../escape"), "穿越拒（进 URL 前必须拦下）");
        assert!(!blob_id_ok("a..b"), "连续点拒");
        assert!(!blob_id_ok("空格 id"), "非法字符拒");
    }

    #[test]
    fn push_sends_batch_shape_and_idempotency_header() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let resp = r#"{"status":200,"results":[{"path":"a.md","op":"put","status":"accepted","revision":7}]}"#;
        let fake = Fake::new(vec![Ok((200, resp))]);
        let v = do_push(&fake, "http://x", "key-1", &[put_item("a.md", 6)]).unwrap();
        assert_eq!(v["results"][0]["revision"], 7);
        let calls = fake.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].method, "POST");
        assert_eq!(calls[0].url, "http://x/v1/sync/push");
        assert_eq!(calls[0].bearer.as_deref(), Some("a1"));
        assert_eq!(
            calls[0].headers,
            vec![("Idempotency-Key", "key-1".to_string())],
            "幂等键必须进 Idempotency-Key 头"
        );
        let body: Value = serde_json::from_str(calls[0].body.as_ref().unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "revisions": [{ "path": "a.md", "op": "put", "base_revision": 6, "content_hash": "h1", "size_bytes": 3, "blob_id": "h1" }] }),
            "请求体与服务端 PushRevision 字段一一对应"
        );
        test_reset_session();
    }

    #[test]
    fn push_conflict_409_returns_per_item_results() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let body = r#"{"status":409,"results":[
            {"path":"a.md","op":"put","status":"conflict","current_revision":9},
            {"path":"b.md","op":"put","status":"accepted","revision":3}]}"#;
        let fake = Fake::new(vec![Ok((409, body))]);
        let v = do_push(&fake, "http://x", "key-2", &[put_item("a.md", 6), put_item("b.md", 2)]).unwrap();
        assert_eq!(v["results"][0]["status"], "conflict", "409 不是错误：逐项结果必须保留");
        assert_eq!(v["results"][0]["current_revision"], 9);
        assert_eq!(v["results"][1]["revision"], 3);
        test_reset_session();
    }

    #[test]
    fn push_rejects_bad_key_and_batch_size_before_any_http() {
        let fake = Fake::new(vec![]);
        assert_eq!(do_push(&fake, "http://x", "", &[put_item("a.md", 0)]).unwrap_err().code, "INVALID_ARGUMENT");
        let big: Vec<PushRevision> = (0..=MAX_BATCH).map(|i| put_item(&format!("{i}.md"), 0)).collect();
        assert_eq!(do_push(&fake, "http://x", "k", &big).unwrap_err().code, "INVALID_ARGUMENT");
        assert!(fake.calls().is_empty(), "本地预检不发货");
    }

    #[test]
    fn push_other_error_maps_verbatim_and_authed_retry_applies() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("stale", "r1", "user@x.com");
        // 原请求 401 → 刷新 → 重试成功：authed_call 的既有语义对云同步同样生效
        let fake = Fake::new(vec![
            Ok((401, r#"{"code":"AUTH_TOKEN_EXPIRED","message":"登录已过期。","request_id":"r"}"#)),
            Ok((200, r#"{"access_token":"a2","refresh_token":"r2","user":{"id":"u","email":"e@x.com"}}"#)),
            Ok((413, r#"{"code":"SYNC_BLOB_TOO_LARGE","message":"内容超过大小上限。","request_id":"r"}"#)),
        ]);
        let err = do_push(&fake, "http://x", "key-3", &[put_item("a.md", 0)]).unwrap_err();
        assert_eq!(err.code, "SYNC_BLOB_TOO_LARGE");
        assert_eq!(err.message, "内容超过大小上限。", "服务端文案原样透传（即 PRD 文案）");
        assert_eq!(fake.calls()[2].bearer.as_deref(), Some("a2"));
        test_reset_session();
    }

    #[test]
    fn pull_builds_cursor_query_and_parses_page() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let page = r#"{"cursor":"c1:0000000000000009","more":false,"events":[
            {"seq":9,"device_id":"d1","path":"a.md","op":"put","revision":2,"content_hash":"h","size_bytes":3,"blob_id":"h","created_at":"2026-12-02T00:00:00Z"}]}"#;
        let fake = Fake::new(vec![Ok((200, page))]);
        let v = do_pull(&fake, "http://x", Some("c1:0000000000000005")).unwrap();
        assert_eq!(v["cursor"], "c1:0000000000000009");
        assert_eq!(v["events"][0]["op"], "put");
        assert_eq!(fake.calls()[0].url, "http://x/v1/sync/pull?cursor=c1:0000000000000005");
        // 无游标 = 首拉
        let fake2 = Fake::new(vec![Ok((200, page))]);
        do_pull(&fake2, "http://x", None).unwrap();
        assert_eq!(fake2.calls()[0].url, "http://x/v1/sync/pull");
        test_reset_session();
    }

    #[test]
    fn pull_cursor_expired_maps_to_error_code_for_state_fallback() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((410, r#"{"code":"SYNC_CURSOR_EXPIRED","message":"游标已过期，请重新对账。","request_id":"r"}"#))]);
        let err = do_pull(&fake, "http://x", Some("c1:0000000000000001")).unwrap_err();
        assert_eq!(err.code, "SYNC_CURSOR_EXPIRED", "前端按此码转 /v1/sync/state 对账");
        test_reset_session();
    }

    #[test]
    fn state_hits_exact_path() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let fake = Fake::new(vec![Ok((200, r#"{"cursor":"c1:0000000000000004","documents":[]}"#))]);
        let v = do_state(&fake, "http://x").unwrap();
        assert_eq!(v["cursor"], "c1:0000000000000004");
        assert_eq!(fake.calls()[0].url, "http://x/v1/sync/state");
        assert_eq!(fake.calls()[0].method, "GET");
        test_reset_session();
    }

    #[test]
    fn blob_put_and_get_hit_paths_and_carry_content() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        test_set_session("a1", "r1", "user@x.com");
        let id = "blake3:0123456789abcdef";
        let fake = Fake::new(vec![
            Ok((201, r#"{"blob_id":"blake3:0123456789abcdef","size_bytes":3,"status":"created"}"#)),
            Ok((200, "正文")),
        ]);
        let v = do_blob_put(&fake, "http://x", id, "abc").unwrap();
        assert_eq!(v["status"], "created");
        assert_eq!(fake.calls()[0].method, "PUT");
        assert_eq!(fake.calls()[0].url, format!("http://x/v1/sync/blobs/{id}"));
        assert_eq!(fake.calls()[0].body.as_deref(), Some("abc"));
        let text = do_blob_get(&fake, "http://x", id).unwrap();
        assert_eq!(text, "正文");
        assert_eq!(fake.calls()[1].url, format!("http://x/v1/sync/blobs/{id}"));
        test_reset_session();
    }

    #[test]
    fn blob_commands_reject_invalid_id_without_http() {
        let fake = Fake::new(vec![]);
        assert!(do_blob_put(&fake, "http://x", "../evil", "x").is_err());
        assert!(do_blob_get(&fake, "http://x", "short").is_err());
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn push_without_login_fails_fast() {
        let _g = lock(&TEST_LOCK);
        test_reset_session();
        let fake = Fake::new(vec![]);
        let err = do_push(&fake, "http://x", "k", &[put_item("a.md", 0)]).unwrap_err();
        assert_eq!(err.code, "NEED_RELOGIN", "authed_call 无令牌直接报需登录");
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn ledger_roundtrip_and_missing() {
        let dir = test_dir("cloud-ledger");
        let root = dir.to_string_lossy().into_owned();
        assert!(read_ledger(&root).unwrap().is_none(), "没有账本 → None");
        write_ledger(&root, &serde_json::json!({ "cursor": "c1:0000000000000001", "enabled": true })).unwrap();
        let v = read_ledger(&root).unwrap().unwrap();
        assert_eq!(v["cursor"], "c1:0000000000000001");
        assert!(dir.join(".nova").join("cloud-sync.json").exists(), "账本落在 .nova/cloud-sync.json");
        assert!(ledger_path("C:\\不存在的库\\路径").is_err(), "库不存在时报错");
    }

    #[test]
    fn corrupted_ledger_is_archived_and_rebuilt_from_state() {
        let dir = test_dir("cloud-ledger-corrupt");
        let root = dir.to_string_lossy().into_owned();
        let path = dir.join(".nova").join("cloud-sync.json");
        // 损坏且含开关：改名 .bak 留档、抢救 enabled、按缺失处理（走 state 全量重建对账）
        std::fs::create_dir_all(dir.join(".nova")).unwrap();
        std::fs::write(&path, "{ broken json,,, \"enabled\": true }").unwrap();
        let v = read_ledger(&root).unwrap().unwrap();
        assert_eq!(v, serde_json::json!({ "enabled": true }), "损坏账本丢弃，仅抢救 enabled 开关");
        assert!(!path.exists(), "坏账本已让位（重建写回时直接覆盖）");
        assert!(dir.join(".nova").join("cloud-sync.json.bak").exists(), "坏账本留档 .bak");
        // 损坏且无开关：返回 None（引擎按首同步全量对账）
        std::fs::write(&path, "totally not json").unwrap();
        assert_eq!(read_ledger(&root).unwrap(), None);
        assert!(dir.join(".nova").join("cloud-sync.json.bak").exists(), ".bak 被最新坏文件覆盖，不留旧档");
        // 空文件同为损坏
        std::fs::write(&path, "").unwrap();
        assert_eq!(read_ledger(&root).unwrap(), None);
    }
}
