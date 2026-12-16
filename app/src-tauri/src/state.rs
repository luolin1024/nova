//! 应用共享状态与事件：连接、分词器、文件监听、自身写盘标记。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Manager;

use crate::db::Db;
use crate::util::{lock, root_key, Res, Tokenizer};
use crate::watch::Watch;

/// 自身写盘标记的有效期：期间同路径的监听事件丢弃
const SELF_WRITE_WINDOW: Duration = Duration::from_secs(1);
/// 删除中子树注册的兜底过期：begin/end 由删除方成对调用，条目崩溃残留 10 分钟自动失效
const DELETE_SUPERVISION: Duration = Duration::from_secs(600);
/// 事件桥（nova-core sidecar）：无 Tauri 句柄时事件走这里（sidecar 转 stdout 通知行）。
/// 由 sidecar 启动时登记（[`App::set_event_sink`]），桌面壳不登记、行为不变
pub type EventSink = std::sync::Arc<dyn Fn(&str, &serde_json::Value) + Send + Sync>;

/// 知识库事件负载：`{ root, done?, total?, message? }`。`message` 目前只用于向量化失败的界面提示
#[derive(Clone, Serialize)]
pub struct VaultEvent {
    pub root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl VaultEvent {
    pub fn of(root: &str) -> Self {
        Self { root: root.to_string(), done: None, total: None, message: None }
    }
}

/// 跨线程共享的应用状态
#[derive(Clone)]
pub struct App(Arc<Inner>);

struct Inner {
    db: Db,
    tokenizer: Tokenizer,
    /// Tauri 句柄；未附加（单元测试）时事件只记进 `events`
    handle: OnceLock<tauri::AppHandle>,
    /// 事件桥（nova-core sidecar）：启动时登记；有句柄优先走 Tauri emit
    sink: OnceLock<EventSink>,
    /// 单元测试里代替 Tauri 事件：按发出顺序记下，供断言
    #[cfg(test)]
    events: Mutex<Vec<(String, VaultEvent)>>,
    /// 自身写过的路径与时间
    self_writes: Mutex<HashMap<PathBuf, Instant>>,
    /// 应用正在删除的子树根（慢盘大目录删除分钟级，1s 自写窗口不够盖住逐子项事件）
    deleting: Mutex<HashMap<PathBuf, Instant>>,
    /// 后台索引任务代号：每次派发加一，旧任务在批边界退出
    index_gen: AtomicU64,
    /// AI 语义索引任务代号：换知识库或重新开始时，旧任务在批边界退出
    ai_index_gen: AtomicU64,
    /// 对话流的编号，以及用户要求取消的那一个
    ai_stream_seq: AtomicU64,
    ai_stream_cancel: AtomicU64,
    /// 非 UTF-8 跳过的首次汇总提示已发过（S15①：一次运行只提示一次）
    skip_notice_sent: AtomicBool,
    /// 在途开库扫描的库根（容量门④单飞）：同一库至多一个后台扫描，重复 open 不叠加
    scanning: Mutex<HashSet<String>>,
    /// 已登记过链接积压补跑的库根（§17）：每进程每库至多一轮，合法悬空库不反复空转
    backlog_done: Mutex<HashSet<String>>,
    /// 当前知识库的文件监听；切换知识库时整体替换
     watcher: Mutex<Option<Watch>>,
    /// 已授权的知识库（B4）：启动时从历史装载，open_vault 成功后追加。
    /// 来源只认原生文件夹对话框与历史名单，WebView 传来的 root 必须命中这里。
    authorized: Mutex<HashSet<String>>,
    /// 原生对话框刚选中的文件夹：open_vault 的一次性凭据，用后即焚
    picked: Mutex<Option<String>>,
}

/// 注册到 Tauri（setup 阶段调用）
pub fn install(app: &mut tauri::App) {
    let state = App::new();
    // 已授权知识库从历史装载（B4）：只认历史名单，WebView 传来的 root 必须命中这里
    if let Ok(s) = crate::settings::load(app.handle()) {
        for v in &s.recent_vaults {
            state.grant(v);
        }
    }
    let _ = state.0.handle.set(app.handle().clone());
    app.manage(state);
}

/// 命令的统一执行方式：放到阻塞线程池，不占主线程。
/// 工作线程崩溃也转成错误返回，不让前端的 Promise 一直挂着。
pub async fn blocking<T: Send + 'static>(
    handle: tauri::AppHandle,
    f: impl FnOnce(&App) -> Res<T> + Send + 'static,
) -> Res<T> {
    let app = match handle.try_state::<App>() {
        Some(state) => state.inner().clone(),
        None => return Err("应用状态尚未就绪".into()),
    };
    tauri::async_runtime::spawn_blocking(move || f(&app))
        .await
        .unwrap_or_else(|e| Err(format!("内部错误：{e}")))
}

impl App {
    pub fn new() -> Self {
        Self::with_db(Db::new())
    }

    /// nova-mcp --readonly（默认）：同一状态结构，Db 换成严格只读（写被拒、读不经写引导）。
    /// 其余字段与 `new` 一致——未附加句柄时事件静默丢弃，与单元测试同形态
    pub fn new_strict() -> Self {
        Self::with_db(Db::new_strict())
    }

    fn with_db(db: Db) -> Self {
        Self(Arc::new(Inner {
            db,
            tokenizer: Tokenizer::new(),
            handle: OnceLock::new(),
            sink: OnceLock::new(),
            #[cfg(test)]
            events: Mutex::new(Vec::new()),
            self_writes: Mutex::new(HashMap::new()),
            deleting: Mutex::new(HashMap::new()),
            index_gen: AtomicU64::new(0),
            ai_index_gen: AtomicU64::new(0),
            ai_stream_seq: AtomicU64::new(0),
            ai_stream_cancel: AtomicU64::new(0),
            skip_notice_sent: AtomicBool::new(false),
            scanning: Mutex::new(HashSet::new()),
            backlog_done: Mutex::new(HashSet::new()),
            watcher: Mutex::new(None),
            authorized: Mutex::new(HashSet::new()),
            picked: Mutex::new(None),
        }))
    }

    pub fn db(&self) -> &Db {
        &self.0.db
    }

    pub fn tokenizer(&self) -> &Tokenizer {
        &self.0.tokenizer
    }

    pub fn handle(&self) -> Option<&tauri::AppHandle> {
        self.0.handle.get()
    }

    pub fn index_gen(&self) -> u64 {
        self.0.index_gen.load(Ordering::SeqCst)
    }

    pub fn next_gen(&self) -> u64 {
        self.0.index_gen.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 换一代语义索引任务：旧任务在批边界退出（换知识库时也要调，免得它把连接切回原来的库）
    pub fn ai_next_index_gen(&self) -> u64 {
        self.0.ai_index_gen.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn ai_index_gen(&self) -> u64 {
        self.0.ai_index_gen.load(Ordering::SeqCst)
    }

    /// 开始一次对话流，返回它的编号
    pub fn ai_begin_stream(&self) -> u64 {
        self.0.ai_stream_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// 取消最近开始的这一次对话流
    pub fn ai_cancel_stream(&self) {
        let latest = self.0.ai_stream_seq.load(Ordering::SeqCst);
        self.0.ai_stream_cancel.store(latest, Ordering::SeqCst);
    }

    pub fn ai_stream_cancelled(&self, token: u64) -> bool {
        self.0.ai_stream_cancel.load(Ordering::SeqCst) == token
    }

    /// 发事件（Tauri 壳）；sidecar 无句柄时走事件桥，两者都没有则丢弃
    pub fn emit(&self, event: &str, payload: &VaultEvent) {
        match serde_json::to_value(payload) {
            Ok(value) => self.emit_value(event, value),
            Err(e) => tracing::warn!("encode {event}: {e}"),
        }
        #[cfg(test)]
        lock(&self.0.events).push((event.to_string(), payload.clone()));
    }

    /// 任意 JSON 负载的事件出口：句柄在走 Tauri emit（与 [`emit`] 同一序列化语义），
    /// 否则走事件桥（nova-core sidecar 的 stdout 通知行）
    pub fn emit_value(&self, event: &str, payload: serde_json::Value) {
        if let Some(handle) = self.0.handle.get() {
            if let Err(e) = tauri::Emitter::emit(handle, event, payload) {
                tracing::warn!("emit {event}: {e}");
            }
            return;
        }
        if let Some(sink) = self.0.sink.get() {
            sink(event, &payload);
        }
    }

    /// 登记事件桥（sidecar 启动时；只认第一次登记）
    pub fn set_event_sink(&self, sink: EventSink) {
        let _ = self.0.sink.set(sink);
    }

    /// 单元测试用：到目前为止发出的事件
    #[cfg(test)]
    pub fn events(&self) -> Vec<(String, VaultEvent)> {
        lock(&self.0.events).clone()
    }

    /// `vault-index-progress { root, done, total }`
    pub fn emit_progress(&self, root: &str, done: usize, total: usize) {
        self.emit(
            "vault-index-progress",
            &VaultEvent { root: root.to_string(), done: Some(done), total: Some(total), message: None },
        );
    }

    /// `vault-index-done { root }`
    pub fn emit_done(&self, root: &str) {
        self.emit("vault-index-done", &VaultEvent::of(root));
    }

    /// `vault-fs-changed { root }`
    pub fn emit_fs_changed(&self, root: &str) {
        self.emit("vault-fs-changed", &VaultEvent::of(root));
    }

    /// 非 UTF-8 文件的首次汇总提示（S15①）：文件静默跳过，但第一次出现时告知数量，
    /// 每次 应用运行 只提示一次。借 `vault-index-done` 的 `message` 字段回界面（前端 toast 展示）。
    pub fn notify_skipped_files(&self, root: &str, count: usize) {
        if count == 0 || self.0.skip_notice_sent.swap(true, Ordering::SeqCst) {
            return;
        }
        self.emit(
            "vault-index-done",
            &VaultEvent {
                root: root.to_string(),
                done: None,
                total: None,
                message: Some(format!("有 {count} 个文件不是 UTF-8 编码，已跳过索引；如需纳入请转为 UTF-8 保存")),
            },
        );
    }

    /// 记一次自身写盘（写之前调）
    pub fn mark_self_write(&self, path: &Path) {
        let mut writes = lock(&self.0.self_writes);
        writes.retain(|_, at| at.elapsed() < SELF_WRITE_WINDOW);
        writes.insert(path.to_path_buf(), Instant::now());
    }

    /// 自写判定按祖先匹配：目录级标记（trash / delete_permanent / purge / clear 的整目录操作）
    /// 必须盖住子项事件——大目录删除时逐子项事件到达，按精确路径查永远漏（切片 B 根因之一）
    pub fn is_self_write(&self, path: &Path) -> bool {
        let writes = lock(&self.0.self_writes);
        let mut cur = Some(path);
        while let Some(p) = cur {
            if writes.get(p).is_some_and(|at| at.elapsed() < SELF_WRITE_WINDOW) {
                return true;
            }
            cur = p.parent();
        }
        false
    }

    /// 登记删除中的子树根：慢盘 / Defender 下大目录删除分钟级，1s 自写窗口不够，
    /// 删除期间整个子树的 fs 事件都算应用自己的（监听器不回环成 vault-fs-changed）。
    /// 与 [`App::end_delete`] 成对调用；条目带 10 分钟兜底过期，崩溃残留不会永久压制。
    pub fn begin_delete(&self, root: &Path) {
        let mut map = lock(&self.0.deleting);
        map.retain(|_, at| at.elapsed() < DELETE_SUPERVISION);
        map.insert(root.to_path_buf(), Instant::now());
    }

    /// 解除删除中登记（删除调返回后立即调，成功失败都调）
    pub fn end_delete(&self, root: &Path) {
        lock(&self.0.deleting).remove(root);
    }

    /// path 或其任一祖先是否落在删除中的子树内
    pub fn in_deleting_subtree(&self, path: &Path) -> bool {
        let map = lock(&self.0.deleting);
        let mut cur = Some(path);
        while let Some(p) = cur {
            if map.contains_key(p) {
                return true;
            }
            cur = p.parent();
        }
        false
    }

    /// 换上新的监听；传 None 即停止。旧 Watch 被丢弃时监听线程随之退出。
    pub fn set_watcher(&self, watch: Option<Watch>) {
        *lock(&self.0.watcher) = watch;
    }
    /// 占住单飞扫描权：返回 true = 本调用获得，扫描收口后必须 end_scan
    pub fn begin_scan(&self, root: &str) -> bool {
        lock(&self.0.scanning).insert(root_key(root))
    }

    pub fn end_scan(&self, root: &str) {
        lock(&self.0.scanning).remove(&root_key(root));
    }

    /// 链接积压补跑的一次性登记（§17）：返回 true = 本进程还没补跑过，由调用方补跑一轮
    pub fn begin_backlog(&self, root: &str) -> bool {
        lock(&self.0.backlog_done).insert(root_key(root))
    }

    /// 是否有在途扫描（测试轮询后台完成用）
    pub fn scan_in_flight(&self, root: &str) -> bool {
        lock(&self.0.scanning).contains(&root_key(root))
    }


    /// 登记已授权的知识库：open_vault 成功后调用
    pub fn grant(&self, root: &str) {
        lock(&self.0.authorized).insert(root_key(root));
    }

    /// IPC 的 root 校验（B4 §3）：只认已授权名单
    pub fn authorize(&self, root: &str) -> Res<()> {
        if lock(&self.0.authorized).contains(&root_key(root)) {
            Ok(())
        } else {
            Err(format!("未授权的知识库：{root}"))
        }
    }

    /// open_vault 的信任判定：历史名单，或原生文件夹对话框刚选中的一次性凭据（用后即焚）
    pub fn authorize_open(&self, root: &str) -> Res<()> {
        if self.authorize(root).is_ok() {
            return Ok(());
        }
        let mut picked = lock(&self.0.picked);
        // ponytail: 单槽位，只记对话框选中的最后一个文件夹；未来多窗口并发选择再改队列
        if picked.as_deref() == Some(root_key(root).as_str()) {
            *picked = None;
            return Ok(());
        }
        Err(format!("未授权的知识库：{root}"))
    }

    /// 原生对话框选中后登记一次性凭据
    pub fn set_picked(&self, root: &str) {
        *lock(&self.0.picked) = Some(root_key(root));
    }
}

/// 命令层的 root 校验：AppHandle → App
pub fn authorize_root(handle: &tauri::AppHandle, root: &str) -> Res<()> {
    match handle.try_state::<App>() {
        Some(state) => state.authorize(root),
        None => Err("应用状态尚未就绪".into()),
    }
}

/// open_vault 专用：历史名单或对话框凭据
pub fn authorize_open_root(handle: &tauri::AppHandle, root: &str) -> Res<()> {
    match handle.try_state::<App>() {
        Some(state) => state.authorize_open(root),
        None => Err("应用状态尚未就绪".into()),
    }
}

/// 原生对话框选中后登记一次性凭据
pub fn set_picked_root(handle: &tauri::AppHandle, root: &str) {
    if let Some(state) = handle.try_state::<App>() {
        state.set_picked(root);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorize_only_granted_roots() {
        let app = App::new();
        assert!(app.authorize("C:\\v").is_err());
        app.grant("C:\\v");
        assert!(app.authorize("C:\\v").is_ok());
        // 末尾分隔符不影响判定
        assert!(app.authorize("C:\\v\\").is_ok());
        assert!(app.authorize("C:\\v2").is_err());
    }

    #[test]
    fn open_accepts_history_or_fresh_pick_then_burns_it() {
        let app = App::new();
        // 既不在名单也不是刚选中的：拒绝
        assert!(app.authorize_open("C:\\a").is_err());
        // 原生对话框刚选中：放行一次
        app.set_picked("C:\\b");
        assert!(app.authorize_open("C:\\b").is_ok());
        // 用后即焚
        assert!(app.authorize_open("C:\\b").is_err());
        // 名单里的：总是放行
        app.grant("C:\\c");
        assert!(app.authorize_open("C:\\c").is_ok());
        assert!(app.authorize_open("C:\\c").is_ok());
    }

    /// 切片 B：删除事件压制。目录标记经祖先匹配盖住子项（is_self_write），
    /// 删除中子树整体压制到 end_delete（in_deleting_subtree）——大目录删除不回环成 vault-fs-changed。
    #[test]
    fn delete_subtree_suppression() {
        let app = App::new();
        let dir = Path::new("C:\\v").join("big");
        let child = dir.join("f.md");
        // 未标记：不压制
        assert!(!app.is_self_write(&child));
        assert!(!app.in_deleting_subtree(&child));
        // 目录标记 → 子项经祖先命中；兄弟子树不误伤
        app.mark_self_write(&dir);
        assert!(app.is_self_write(&child));
        assert!(!app.is_self_write(&Path::new("C:\\v").join("other").join("f.md")));
        // 删除注册：覆盖期间子树全压制；end 后解除
        app.begin_delete(&dir);
        assert!(app.in_deleting_subtree(&child));
        app.end_delete(&dir);
        assert!(!app.in_deleting_subtree(&child));
    }

    /// `{` 起配对花括号，返回完整函数体
    fn braces(text: &str, open: usize) -> String {
        let mut depth = 0;
        for (i, c) in text[open..].char_indices() {
            match c {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return text[open..open + i + 1].to_string();
                    }
                }
                _ => {}
            }
        }
        panic!("花括号不配对");
    }

    /// `#[tauri::command]` 标注的 (fn 名, 签名, 函数体) 列表
    fn commands(text: &str) -> Vec<(String, String, String)> {
        const ATTR: &str = "#[tauri::command]";
        let mut out = Vec::new();
        let mut rest = text;
        while let Some(pos) = rest.find(ATTR) {
            rest = &rest[pos + ATTR.len()..];
            let Some(sig_at) = rest.find("fn ") else { continue };
            let Some(body_rel) = rest[sig_at..].find('{') else { continue };
            let body_at = sig_at + body_rel;
            let sig = rest[sig_at..body_at].trim();
            let head = sig.split('(').next().unwrap_or("");
            let name = head.split_whitespace().last().unwrap_or("").to_string();
            let body = braces(rest, body_at);
            let end = body_at + body.len();
            out.push((name, sig.to_string(), body));
            rest = &rest[end..];
        }
        out
    }

    /// B4 回归锁（阶段 3 起）：壳注册表已随 Tauri 退役，ai 命令的授权审计移至
    /// dispatch.rs（sidecar 注册表）的同名回归锁；本审计只看各模块命令体自身。
    #[test]
    fn every_root_command_authorizes_its_root() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let read = |rel: &str| std::fs::read_to_string(src.join(rel)).unwrap();

        let mut guarded = 0usize;
        for rel in ["notes.rs", "vault.rs", "search.rs", "graph.rs", "versions.rs", "attachments.rs", "ai/research.rs", "cloud_sync.rs", "projects.rs", "orchestrator.rs", "automation.rs", "todo.rs"] {
            for (name, sig, body) in commands(&read(rel)) {
                if !sig.contains("root: String") {
                    continue;
                }
                assert!(
                    body.contains("authorize_root") || body.contains("authorize_open_root"),
                    "{rel} 的命令 {name} 带 root 但未校验授权"
                );
                guarded += 1;
            }
        }
        // 注册的带 root 命令共 96 个：vault 16 + notes 2 + search 4 + graph 2 + versions 4
        // + ai/research 6 + cloud_sync 7 + projects 21（task_reorder 新增）+ orchestrator 15 + automation 12
        // + attachments 2 + todo 5（T-130③ todo_edit 入面补计；ai 13 个见 dispatch.rs 的 sidecar 面审计）
        assert_eq!(guarded, 96, "带 root 的命令数变了（新增先加校验，再更新口径）");
    }

    /// S4 骨架（IPC 契约自动生成的最小替代）：核心写路径的命令签名与返回结构在这里锁住，
    /// 字段改名 / 参数增删会让测试失败，不再「只能在运行时发现」。tauri-specta / ts-rs 的完整
    /// 生成因命令面太大（60+）暂未接入，延续项与接入建议登记在 HANDOFF §12。
    #[test]
    fn core_write_path_ipc_contract_is_locked() {
        // 命令参数：save_note 必带 expected_hash: String（S3——不再允许无哈希保存）
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let notes = std::fs::read_to_string(src.join("notes.rs")).unwrap();
        let (_, sig, _) = commands(&notes).into_iter().find(|(name, _, _)| name == "save_note").expect("save_note 命令");
        assert!(sig.contains("expected_hash: String"), "expected_hash 必填：{sig}");

        // 返回结构：SaveResult 字段集与取值形状冻结（serde 往返一致）
        let shape = serde_json::json!({ "hash": "h", "conflict": false, "current": null });
        let round: crate::notes::SaveResult = serde_json::from_value(shape.clone()).unwrap();
        assert_eq!(serde_json::to_value(&round).unwrap(), shape, "SaveResult 字段漂移");
    }


    /// ④ 依赖的懒初始化合同（jieba，util.rs LazyLock「约几百毫秒」的词典）：并发首用
    /// 只初始化一次（全线程同一 &'static 实例）、分词结果一致；关键路径（App::new）不等词典。
    #[test]
    fn lazy_jieba_concurrent_first_use_is_single_and_consistent() {
        let app = App::new();
        let q = "容量门修复④：启动懒化与并发首用的一致性验证";
        let expect = app.tokenizer().query_terms(q);
        assert!(!expect.is_empty());
        let addr = crate::util::jieba() as *const _ as usize;
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    assert_eq!(app.tokenizer().query_terms(q), expect, "并发首用结果不一致");
                    assert_eq!(crate::util::jieba() as *const _ as usize, addr, "jieba 必须全进程单例（二次初始化=懒化失效）");
                });
            }
        });
    }

    /// ④ 硬约束「懒初始化失败不吞错」：向量模型（onnx，ADR-048 首用加载）未下载时，
    /// 首次访问 embed 返回与即时初始化同一错误面（明确报错文案），并发访问同样一致。
    #[test]
    fn lazy_embed_missing_model_fails_loudly_at_first_use() {
        let dir = crate::util::test_dir("lazy_embed_missing_model");
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| {
                    let got = crate::ai::local::embed(&dir, &["一段文本".to_string()]).err().expect("未下载必须报错");
                    assert_eq!(got, "内置向量模型还没有下载：请在设置里下载", "首用失败必须原样透出，不得吞错");
                });
            }
        });
        assert!(!crate::ai::local::downloaded(&dir));
    }
}
