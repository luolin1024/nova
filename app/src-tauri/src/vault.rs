//! 知识库：打开 / 同步 / 清单 / 目录树 / 新建 / 重命名 / 删除。

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;

use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

use rusqlite::OptionalExtension;
use ts_rs::TS;
use serde::Serialize;

use crate::graph;
use crate::index::{self, NoteMeta, Scanned};
use crate::notes;
use crate::settings;
use crate::state::{self, App};
use crate::util::{blake3_hex, is_md, mtime_millis, no_ext, par_map, rel_path, safe_join, stem_of, Res};
use crate::versions;
use crate::watch;

/// 变化文件不超过这个数时，同步索引完再返回；否则交后台、立即返回
const SYNC_INLINE_MAX: usize = 20;

/// 开库计划（清单留在进程内：计数进 [`OpenSummary`] 回传，路径集供快照对账）
pub struct OpenResult {
    /// 全量清单——仅测试/计时口径构建（`open()` 摘要路径不物化，只用 notes/latest）
    pub metas: Vec<NoteMeta>,
    /// 库内文件数（与 metas.len() 同值；metas 未构建时是唯一口径）
    pub notes: usize,
    /// 交给后台索引的文件数；进度见 `vault-index-progress` 事件
    pub indexing: usize,
    /// 清单首项（updated_at 倒序、path 升序），增量比对时单件跟踪，不依赖全量排序
    pub latest: Option<NoteMeta>,
}

/// 开库回传摘要（容量门：协议铁律「无全量端点」——全量清单不再随 open 过协议，
/// 前端按 list_notes 分页 + get_tree 游标按需拉取，这里只回计数与清单首项）。
/// `latest` = 磁盘清单的最新一篇（updated_at 倒序首项）：首次索引未完时库里还没有行，
/// 开库兜底标签（last_doc 失效 → 最新一篇）靠它，不等待索引。
/// 容量门④：`scan_in_progress=true` 时增量/全量扫描已转后台单飞，notes/latest 是行态近似
/// （上次收口真值；冷库 0/None），扫描完成发 `vault-scan-done` 回真值摘要，随后索引照发
/// `vault-index-progress/done`（前端补拉链路已有）。
#[derive(Serialize)]
pub struct OpenSummary {
    /// 库内笔记数（在途扫描时 = 行态近似）
    pub notes: usize,
    /// 交给后台索引的文件数；进度见 `vault-index-progress` 事件（在途扫描时未知，回 0）
    pub indexing: usize,
    /// 清单首项（最新更新的笔记）；空库为 None（在途扫描时未知，回 None）
    pub latest: Option<NoteMeta>,
    /// 增量/全量扫描在后台单飞在途；完成事件 `vault-scan-done`
    pub scan_in_progress: bool,
    /// 存量项目五表迁移导出失败的原因（T-162）：旧表已保留只读，重启自动重试；成功/无存量 = 空
    #[serde(default)]
    pub migration_error: String,
}

/// 打开结果与其后台索引任务
pub struct Opened {
    pub result: OpenResult,
    /// 测试与计时用它等待后台索引完成；正式代码直接丢弃，线程照常跑完
    #[allow(dead_code)]
    pub job: Option<JoinHandle<()>>,
}

/// 同步回传增量（协议铁律「无全量端点」：清单不再整份回传，前端按增量并回本地清单）
#[derive(Serialize)]
pub struct SyncDelta {
    /// 新增 / 变化 / touch 的清单项（后台索引未完时标题=文件名，与旧整份回传同口径）
    pub upserted: Vec<NoteMeta>,
    /// 已消失的路径（外部删除，stale 清行）
    pub removed: Vec<String>,
}

#[derive(Serialize)]
pub struct RenameResult {
    /// 被改写双链的源文件数
    pub rewritten: usize,
}

#[derive(Serialize)]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    /// `dir` | `file`
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
}

/// 由 stat 构造清单项（文件尚未入库时用）
fn meta_from_stat(s: &Scanned, title: String) -> NoteMeta {
    let at = s.mtime / 1000;
    NoteMeta { path: s.rel.clone(), title, size: s.size, mtime: at, created_at: at, updated_at: at }
}

/// 打开知识库：登记到设置与监听、入授权名单后立即返回摘要；增量/全量扫描转后台单飞
/// （容量门④：300k 冷扫描 3.8s / 1M 4.6-6.6s 不再占开库关键路径，open 返回 <2s）。
/// 单飞：同一库至多一个扫描在途（重复 open 不叠加，只回行态摘要）；关库/切库不终止在途
/// 扫描，完成后再应用（数据面按库隔离，快照只在成功应用后写、收口对账自愈——2026-12-10 裁定登记）。
pub fn open(app: &App, root: &str) -> Res<OpenSummary> {
    if !Path::new(root).is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    spawn_clean_temp(root);
    // 上一个库的语义索引任务不能再跑：它会把共享的连接切回原来的库
    app.ai_next_index_gen();
    if let Some(handle) = app.handle() {
        if let Err(e) = settings::remember_vault(handle, root) {
            tracing::warn!("settings: {e}");
        }
        watch::switch(app, root);
    }
    // B4：打开成功即入授权名单，后续命令的 root 校验以它为准
    app.grant(root);
    // 存量项目五表迁移导出（T-162 / AC6）：写在扫描之前——卡片落盘即被首扫收进索引。
    // 失败不阻塞开库：旧表保留只读，错误随 OpenSummary 带给前端提示，重启自动重试
    let config = app.handle().and_then(|h| settings::load(h).ok()).unwrap_or_default();
    let migration_error = match crate::projects::migrate_legacy(app, root, &config) {
        Ok(_) => String::new(),
        Err(e) => {
            tracing::warn!("项目迁移导出失败（旧数据已保留）：{e}");
            format!("项目数据迁移失败：{e}。旧数据已保留，重启后自动重试")
        }
    };
    // 单飞：同一库已有扫描在途（重复 open）不叠加
    let mut scan_in_progress = true;
    if app.begin_scan(root) {
        let task = app.clone();
        let task_root = root.to_string();
        let spawned =
            std::thread::Builder::new().name("nova-open-scan".into()).spawn(move || {
                scan_and_finish(&task, &task_root);
                task.end_scan(&task_root);
            });
        if spawned.is_err() {
            // 线程起不来（极端环境）：收回单飞权当场扫完，语义与旧同步路径一致
            app.end_scan(root);
            scan_in_progress = false;
            let plan = scan_plan(app, root, false)?;
            finish_in_background(app, root, plan);
        }
    }
    Ok(OpenSummary { notes: count_rows(app.db(), root), indexing: 0, latest: None, scan_in_progress, migration_error })
}

/// 测试与计时入口：同步扫描（FixOpenScan 全语义）+ 全量清单随开库回传。
/// 正式 open（摘要路径）已把扫描转后台单飞，这里保留同步口径供存量测试与 bench 逐步断言。
pub fn open_with_job(app: &App, root: &str) -> Res<Opened> {
    spawn_clean_temp(root);
    // 容量门③：有快照走增量 stat 扫描（未变文件零读取零分词），无快照/快照损坏回落全量 plan
    let plan = scan_plan(app, root, true)?;
    // 上一个库的语义索引任务不能再跑：它会把共享的连接切回原来的库
    app.ai_next_index_gen();
    if let Some(handle) = app.handle() {
        if let Err(e) = settings::remember_vault(handle, root) {
            tracing::warn!("settings: {e}");
        }
        watch::switch(app, root);
    }
    let (result, job) = finish_in_background(app, root, plan);
    // B4：打开成功即入授权名单，后续命令的 root 校验以它为准
    app.grant(root);
    Ok(Opened { result, job })
}

/// S15③（18 §5 第 4 条）：上次崩溃残留的原子写临时文件（超 24 小时的孤儿）清一遍。
/// 临时文件是点文件：不进索引、不进目录树（children 只认 .md 与可见类型），清理放后台跑，
/// 不再占开库关键路径（300k 库的全库 walk ≈ 0.4-3s）；失败只记日志，不阻断打开
fn spawn_clean_temp(root: &str) {
    let clean_root = root.to_string();
    let _ = std::thread::Builder::new().name("nova-clean-temp".into()).spawn(move || {
        if let Err(e) = notes::clean_orphan_temp(Path::new(&clean_root), std::time::Duration::from_secs(24 * 3600)) {
            tracing::warn!("clean temp {clean_root}: {e}");
        }
    });
}

/// 开库扫描计划：有快照走增量 stat 扫描（未变文件零读取零分词），无快照/快照损坏回落全量
fn scan_plan(app: &App, root: &str, with_metas: bool) -> Res<IncPlan> {
    match snapshot_load(root) {
        Some(snap) => plan_incremental(app, root, snap, with_metas),
        None => plan_full(app, root, with_metas),
    }
}

/// 后台单飞扫描线程（容量门④）：plan 全语义（快照增量 / 全量回落，FixOpenScan 不变）→
/// 既有收口（后台索引 + progress/done 事件 + 快照收口 + 图谱预热）→ join 收口后发
/// `vault-scan-done` 回真值摘要（冷库首屏兜底标签的 latest 靠它落位）。
/// 关库/切库不终止在途扫描：save_note/watch 并发走既有锁序（按库连接 + 收口对账），无新锁。
fn scan_and_finish(app: &App, root: &str) {
    let plan = match scan_plan(app, root, false) {
        Ok(plan) => plan,
        Err(e) => {
            // open 已回过摘要（scan_in_progress=true）：失败只记日志，行态照旧，下次开库/同步重试
            tracing::warn!("open scan {root}: {e}");
            return;
        }
    };
    let (result, job) = finish_in_background(app, root, plan);
    if let Some(job) = job {
        let _ = job.join();
    }
    let summary = match serde_json::to_value(ScanDone {
        root,
        summary: OpenSummary { notes: result.notes, indexing: result.indexing, latest: result.latest, scan_in_progress: false, migration_error: String::new() },
    }) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("scan-done encode {root}: {e}");
            return;
        }
    };
    app.emit_value("vault-scan-done", summary);
}

/// `vault-scan-done` 负载：root + 与 open 摘要同形（scan_in_progress 恒 false）
#[derive(Serialize)]
struct ScanDone<'a> {
    root: &'a str,
    #[serde(flatten)]
    summary: OpenSummary,
}

/// 行态近似口径的笔记计数（在途扫描完成前 = 上次收口真值；冷库 0）
fn count_rows(db: &crate::db::Db, root: &str) -> usize {
    db.with_read(root, |c| c.query_row("SELECT COUNT(*) FROM notes", [], |r| r.get::<_, i64>(0)))
        .map(|n| n as usize)
        .unwrap_or(0)
}

/// 增量同步：stat 比对。变化文件少就当场索引完再回增量，否则交后台并立即返回
pub fn sync(app: &App, root: &str) -> Res<SyncDelta> {
    let mut plan = match snapshot_load(root) {
        Some(snap) => plan_incremental(app, root, snap, false)?,
        None => plan_full(app, root, false)?,
    };
    let changed = plan.changed.len();
    let removed = plan.stale.clone();
    // 增量路径集：快照口径=本轮全部候选（变化+touch，行已内联刷新）；全量回落=全部变化文件
    let delta_paths = if plan.from_snapshot {
        plan.refreshed.clone()
    } else {
        plan.changed.iter().map(|s| s.rel.clone()).collect()
    };
    if changed > SYNC_INLINE_MAX {
        let delta = std::mem::take(&mut plan.delta);
        let _ = finish_in_background(app, root, plan);
        return Ok(SyncDelta { upserted: delta, removed });
    }
    if changed == 0 && plan.stale.is_empty() {
        // touch 的清单口径已在 plan 里（updated_at=本次 mtime），行里的旧值下次开库自然对齐
        sync_ghost_check(app, root, &plan);
        return Ok(SyncDelta { upserted: plan.delta.clone(), removed });
    }
    index::run(app, root, &plan.changed, &plan.stale, None)?;
    let disk: HashSet<String> = plan.disk.iter().cloned().collect();
    let IncPlan { entries, refreshed, from_snapshot, .. } = plan;
    if from_snapshot {
        snapshot_finalize(app, root, entries, &refreshed, &disk);
    } else if let Err(e) = snapshot_write_full(app.db(), root) {
        tracing::warn!("scan-snapshot rebuild {root}: {e}");
    }
    let paths = if from_snapshot { refreshed } else { delta_paths };
    Ok(SyncDelta { upserted: metas_of_rows(app.db(), root, &paths)?, removed })
}


// ---- 开库扫描快照（容量门③：open_vault 增量 stat 扫描）----
// `<root>/.nova/scan-snapshot.jsonl`：上次索引收口后 notes 表的行镜像（只收 indexed=1 的行，
// 每行一个 JSON 数组 `[path, title, size, mtime, created_at, updated_at]`）。暖开用它代替
// 全表行加载：磁盘 walk 与快照做 size+mtime 双验（mtime 粒度陷阱：同毫秒内改写 mtime 不动，
// size 兜住），未变的直接用快照条目回清单——零读取零分词；变化/新增的走候选，点查该行做
// 内容哈希比对：同内容只刷 stat（touch），不同或无行才进索引；快照有而磁盘无 → stale 清行。
//
// 可靠性：快照只在索引收口后整体重写（后台任务 join 之后 / 同步内联之后）——半途崩溃丢的
// 只是快照（下次回落全量扫描），绝不会把没索引完的文件误标为已索引。行与快照的任何漂移
// （外部流程动库、他进程同库写）由每轮收口的行数对账兜住：COUNT(*) 与条目数不等 → 清幽灵行
// 后整份按库重建。快照损坏/缺失 → 回落 index::plan 全量，语义与旧路径逐行一致。
//
// ponytail: 并行 walk 只切到顶层目录（≤8 线程）；顶层少数巨目录时并行度封顶，1M 档真不够
// 再二级切。快照收口对并发 plan 不加锁——交错写各自都是一致的库镜像，_last-write-wins_，
// 漂移由下轮对账自愈。

/// 快照格式版本（首行）；任何对不上一律按损坏处理（回落全量）。
/// v2 = TSV：`mtime\tsize\tcreated_at\tupdated_at\trel\ttitle`。Win32 文件名禁 0x01-0x31 控制符，
/// rel/title 不可能含制表符——字段无需转义（NTFS 允许但 API 层禁，本产品只走 Windows 客户端）。
const SNAPSHOT_VERSION: &str = "v2";
/// 候选行点查的 IN 批大小（SQLite 变量数留足余量）
const SNAP_QUERY_CHUNK: usize = 400;

/// 增量扫描的结论。与 `index::plan` 同语义，检出改走快照比对：
/// metas 里未变文件直接用快照条目（=行值），候选按 plan 口径（标题=文件名，touch 用行元数据 + 本次 mtime）。
struct IncPlan {
    /// 全量清单（open_with_job 的测试/计时口径；摘要路径不构建）
    metas: Vec<NoteMeta>,
    /// 库内文件数（= metas.len()；metas 未构建时是唯一口径）
    notes: usize,
    /// 清单首项（updated_at 倒序、path 升序），比对时单件跟踪
    latest: Option<NoteMeta>,
    /// 本轮候选（变化 + touch）的清单项——sync 的增量回传，与旧 delta_metas 同值同序
    delta: Vec<NoteMeta>,
    /// 计划时的 indexed=1 行数（暖开对账口径；一次扫描全流程复用，不再重复全表计）
    row_count: usize,
    /// 收口对账用的磁盘路径集（只在有变化时构建；无变化的异常对账由收口方现算）
    disk: Vec<String>,
    changed: Vec<Scanned>,
    stale: Vec<String>,
    /// 收口时要点查重记的路径（本轮全部候选：变化 + touch）
    refreshed: Vec<String>,
    /// 仍有效的快照条目（磁盘命中且 stat 未变；收口重写文件用）
    entries: HashMap<String, SnapEntry>,
    /// 本轮是否来自快照（false = 全量回落，收口走整份重建）
    from_snapshot: bool,
}

/// 快照条目：notes 行的镜像（只收 indexed=1 的行），暖开时与磁盘 stat 双验比对
#[derive(Clone)]
struct SnapEntry {
    title: String,
    size: i64,
    /// 毫秒
    mtime: i64,
    created_at: i64,
    updated_at: i64,
}

struct Snapshot {
    entries: HashMap<String, SnapEntry>,
}

/// 磁盘 stat（不物化每文件 PathBuf：未变文件只用到 rel/size/mtime，候选按需 join 回全路径）
struct DiskStat {
    rel: String,
    /// 毫秒
    mtime: i64,
    size: u64,
}

/// 候选点查到的行（哈希比对的基线）
struct SnapRow {
    title: String,
    mtime: i64,
    size: i64,
    created_at: i64,
    updated_at: i64,
    hash: String,
    indexed: bool,
}

fn entry_from_row(r: &SnapRow) -> SnapEntry {
    SnapEntry { title: r.title.clone(), size: r.size, mtime: r.mtime, created_at: r.created_at, updated_at: r.updated_at }
}

fn snapshot_path(root: &str) -> PathBuf {
    Path::new(root).join(".nova").join("scan-snapshot.jsonl")
}

/// 快照任何一行解析失败都算损坏 → None（回落全量），绝不半信半疑地用
fn snapshot_load(root: &str) -> Option<Snapshot> {
    let text = fs::read_to_string(snapshot_path(root)).ok()?;
    if text.lines().next()? != SNAPSHOT_VERSION {
        return None;
    }
    let body = &text[text.find('\n').map(|p| p + 1).unwrap_or(text.len())..];
    // 行解析并行：按字节段（对齐到行尾）分 16 段，par_map 各自成局部表，最后并入。
    // 段内任何一行解析失败 → 整份作废（回落全量），与串行语义一致。
    let mut bounds = Vec::new();
    let mut start = 0;
    while start < body.len() {
        let mut end = (start + text.len() / 16).min(body.len());
        while end < body.len() && !body.is_char_boundary(end) {
            end += 1;
        }
        let cut = body[end..].find('\n').map(|p| end + p + 1).unwrap_or(body.len());
        bounds.push((start, cut));
        start = cut;
    }
    let parts: Vec<Option<HashMap<String, SnapEntry>>> = par_map(bounds.len(), |k: usize| {
        let (a, b) = bounds[k];
        let mut map = HashMap::with_capacity((b - a) / 80);
        for line in body[a..b].lines() {
            let mut f = line.splitn(6, '\t');
            let mtime: i64 = f.next()?.parse().ok()?;
            let size: i64 = f.next()?.parse().ok()?;
            let created_at: i64 = f.next()?.parse().ok()?;
            let updated_at: i64 = f.next()?.parse().ok()?;
            let rel = f.next()?.to_string();
            let title = f.next()?.to_string();
            map.insert(rel, SnapEntry { title, size, mtime, created_at, updated_at });
        }
        Some(map)
    });
    let mut entries = HashMap::with_capacity(text.len() / 80);
    for p in parts {
        entries.extend(p?);
    }
    Some(Snapshot { entries })
}

/// 磁盘 stat 清单：与 `index::scan` 同一文件集（点目录/点文件/SKIP_DIRS/符号链接/非 .md 全跳过），
/// 但不物化每文件 PathBuf。顶层子目录各自一个作用域线程并行（顶层只有几个巨目录时也吃满并行度；
/// par_map 的 len<64 串行护栏在这里不适用）。遍历过滤语义与 index::scan（index.rs，跨属主不改）
/// 必须两边同步：改过滤规则先改那边。
fn scan_stat(root: &str) -> Vec<DiskStat> {
    let mut out = Vec::new();
    let mut top_dirs = Vec::new();
    let Ok(rd) = fs::read_dir(root) else { return out };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            if !index::skip_dir(&name) {
                top_dirs.push((entry.path(), name));
            }
        } else if ft.is_file() && is_md(&name) && !name.starts_with('.') {
            if let Ok(md) = entry.metadata() {
                out.push(DiskStat { rel: name, mtime: mtime_millis(&md), size: md.len() });
            }
        }
    }
    let mut parts = Vec::new();
    if !top_dirs.is_empty() {
        let threads = top_dirs.len().min(16);
        let chunk = top_dirs.len().div_ceil(threads);
        parts = std::thread::scope(|s| -> Vec<Vec<DiskStat>> {
            top_dirs
                .chunks(chunk)
                .map(|group| {
                    s.spawn(move || {
                        let mut sub = Vec::new();
                        for (dir, prefix) in group {
                            walk_dir(dir, prefix, &mut sub);
                        }
                        sub
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|h| h.join().ok())
                .collect()
        });
    }
    for p in parts {
        out.extend(p);
    }
    out
}

/// 单个子树的串行 walk；`prefix` = 库内相对目录（`''` = 根层不经过这里）
fn walk_dir(dir: &Path, prefix: &str, out: &mut Vec<DiskStat>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_dir() {
            if !index::skip_dir(&name) {
                let sub = format!("{prefix}/{name}");
                walk_dir(&entry.path(), &sub, out);
            }
        } else if ft.is_file() && is_md(&name) && !name.starts_with('.') {
            if let Ok(md) = entry.metadata() {
                out.push(DiskStat { rel: format!("{prefix}/{name}"), mtime: mtime_millis(&md), size: md.len() });
            }
        }
    }
}

/// 候选行点查（分批 IN）。只查候选——代价与变更数成正比，与库大小无关
fn fetch_rows(db: &crate::db::Db, root: &str, rels: &[String]) -> Res<HashMap<String, SnapRow>> {
    let mut out = HashMap::with_capacity(rels.len());
    for chunk in rels.chunks(SNAP_QUERY_CHUNK) {
        let sql = format!(
            "SELECT path, title, mtime, size, created_at, updated_at, content_hash, indexed FROM notes WHERE path IN ({})",
            vec!["?"; chunk.len()].join(","),
        );
        db.with_read(root, |c| -> rusqlite::Result<()> {
            let mut stmt = c.prepare(&sql)?;
            let it = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    SnapRow {
                        title: r.get(1)?,
                        mtime: r.get(2)?,
                        size: r.get(3)?,
                        created_at: r.get(4)?,
                        updated_at: r.get(5)?,
                        hash: r.get(6)?,
                        indexed: r.get::<_, i64>(7)? != 0,
                    },
                ))
            })?;
            for row in it {
                let (k, v) = row?;
                out.insert(k, v);
            }
            Ok(())
        })?;
    }
    Ok(out)
}

/// 增量计划：快照与磁盘 stat 双验，未变零读取；候选点查哈希比对（同 plan 语义）。
/// touch 的 stat 刷新在本函数内联落库（与 index::plan 同一条 UPDATE）。
fn plan_incremental(app: &App, root: &str, snap: Snapshot, with_metas: bool) -> Res<IncPlan> {
    let root_dir = Path::new(root);
    if !root_dir.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    let mut entries = snap.entries;
    // 行比条目还少：镜像被破坏（.nova 被整体替换 / 行被外部清掉）——快照不可信，回落全量重建。
    // 反方向（行比条目多 = 幽灵行）由收口对账廉价拉平，不在这拦。
    let row_count = count_indexed_rows(app.db(), root);
    if row_count < entries.len() {
        return plan_full(app, root, with_metas);
    }
    let files = scan_stat(root);

    // 快照命中（size+mtime 双验）的直接回清单，条目保留在表里供收口重写；
    // 未命中的进候选；没被磁盘认领的键就是消失的 stale
    let mut candidates: Vec<DiskStat> = Vec::new();
    let mut metas = if with_metas { Vec::with_capacity(files.len()) } else { Vec::new() };
    let mut delta: Vec<NoteMeta> = Vec::new();
    let mut latest: Option<NoteMeta> = None;
    for f in &files {
        let hit = match entries.get(&f.rel) {
            Some(e) if e.mtime == f.mtime && e.size == f.size as i64 => Some(e),
            _ => None,
        };
        match hit {
            Some(e) => {
                // latest 单件跟踪（meta_order 同序：updated_at 倒序、path 升序），不物化全量清单
                if latest
                    .as_ref()
                    .is_none_or(|l| l.updated_at < e.updated_at || (l.updated_at == e.updated_at && l.path.as_str() > f.rel.as_str()))
                {
                    latest = Some(NoteMeta {
                        title: e.title.clone(),
                        created_at: e.created_at,
                        updated_at: e.updated_at,
                        path: f.rel.clone(),
                        size: f.size,
                        mtime: f.mtime / 1000,
                    });
                }
                if with_metas {
                    metas.push(NoteMeta {
                        title: e.title.clone(),
                        created_at: e.created_at,
                        updated_at: e.updated_at,
                        path: f.rel.clone(),
                        size: f.size,
                        mtime: f.mtime / 1000,
                    });
                }
            }
            None => candidates.push(DiskStat { rel: f.rel.clone(), mtime: f.mtime, size: f.size }),
        }
    }
    let on_disk: HashSet<&str> = files.iter().map(|f| f.rel.as_str()).collect();
    let stale: Vec<String> = entries.keys().filter(|k| !on_disk.contains(k.as_str())).cloned().collect();
    for rel in &stale {
        entries.remove(rel);
    }

    // 哈希比对只对「有行的候选」读文件：没有行的结果必然是变化，连读都不用读（plan 也只是读了再扔）
    let rels: Vec<String> = candidates.iter().map(|f| f.rel.clone()).collect();
    let rows = fetch_rows(app.db(), root, &rels)?;
    let hashes: Vec<Option<String>> = par_map(candidates.len(), |k: usize| {
        if rows.contains_key(&candidates[k].rel) {
            index::read_content(&root_dir.join(&candidates[k].rel)).map(|c| blake3_hex(c.as_bytes()))
        } else {
            None
        }
    });

    let mut changed: Vec<Scanned> = Vec::new();
    let mut touched: Vec<(String, i64, i64)> = Vec::new();
    let mut refreshed: Vec<String> = Vec::new();
    for (k, f) in candidates.into_iter().enumerate() {
        let at = f.mtime / 1000;
        let row = rows.get(&f.rel);
        let same = match (row, &hashes[k]) {
            (Some(r), Some(h)) => r.indexed && r.hash == *h,
            _ => false,
        };
        let meta = if same {
            let r = row.unwrap();
            touched.push((f.rel.clone(), f.mtime, f.size as i64));
            NoteMeta { path: f.rel.clone(), title: r.title.clone(), size: f.size, mtime: at, created_at: r.created_at, updated_at: at }
        } else {
            changed.push(Scanned { full: root_dir.join(&f.rel), rel: f.rel.clone(), mtime: f.mtime, size: f.size });
            NoteMeta {
                created_at: row.map(|r| r.created_at).unwrap_or(at),
                title: stem_of(&f.rel),
                path: f.rel.clone(),
                size: f.size,
                mtime: at,
                updated_at: at,
            }
        };
        refreshed.push(f.rel.clone());
        if latest.as_ref().is_none_or(|l| meta_order(&meta, l) == std::cmp::Ordering::Less) {
            latest = Some(meta.clone());
        }
        delta.push(meta.clone());
        if with_metas {
            metas.push(meta);
        }
    }
    if !touched.is_empty() {
        app.db().with(root, |c| {
            let tx = c.unchecked_transaction()?;
            for (rel, mtime, size) in &touched {
                tx.execute("UPDATE notes SET mtime=?1, size=?2 WHERE path=?3", rusqlite::params![mtime, size, rel])?;
            }
            tx.commit()
        })?;
    }
    metas.sort_by(meta_order);
    delta.sort_by(meta_order);
    // 收口对账用的磁盘路径集：只在有变化时构建（无变化的异常对账由收口方现算 disk_set）
    let disk = if changed.is_empty() && stale.is_empty() {
        Vec::new()
    } else {
        files.iter().map(|f| f.rel.clone()).collect()
    };
    Ok(IncPlan {
        metas,
        notes: files.len(),
        latest,
        delta,
        row_count,
        disk,
        changed,
        stale,
        refreshed,
        entries,
        from_snapshot: true,
    })
}

/// 全量计划（无快照回落）：`index::plan` 原语义，收口走整份按库重建
fn plan_full(app: &App, root: &str, with_metas: bool) -> Res<IncPlan> {
    let plan = index::plan(app.db(), root)?;
    // index::plan 的清单已按 meta_order 同序排好（updated_at 倒序、path 升序），首项即 latest
    let mut metas = plan.metas;
    let set: HashSet<&str> = plan.changed.iter().map(|s| s.rel.as_str()).collect();
    let mut delta: Vec<NoteMeta> = metas.iter().filter(|m| set.contains(m.path.as_str())).cloned().collect();
    delta.sort_by(meta_order);
    let latest = metas.first().cloned();
    let notes = metas.len();
    if !with_metas {
        metas = Vec::new();
    }
    Ok(IncPlan {
        metas,
        notes,
        latest,
        delta,
        row_count: 0,
        disk: Vec::new(),
        changed: plan.changed,
        stale: plan.stale,
        refreshed: Vec::new(),
        entries: HashMap::new(),
        from_snapshot: false,
    })
}

/// 派发后台索引任务并在收口后重写快照。返回开库摘要（调用方还要用）与收口任务句柄；
/// 无事发生的暖开返回 None（与旧行为一致：不派任务）。
/// 三个收口出口都顺手登记 §17 积压补跑（见 [`index::spawn_backlog_resolve`]）。
fn finish_in_background(app: &App, root: &str, plan: IncPlan) -> (OpenResult, Option<JoinHandle<()>>) {
    // refreshed 已含本轮全部候选（含 touch——它们的行 stat 已被内联刷过，收口按行重记条目）
    let IncPlan { metas, notes, latest, delta: _, disk, changed, stale, refreshed, entries, from_snapshot, row_count } = plan;
    let pending = !changed.is_empty() || !stale.is_empty();
    let indexing = changed.len();
    if from_snapshot && !pending && refreshed.is_empty() {
        // 无事发生的暖开：只做行数对账（外部流程动过库就清幽灵行），一致则零写入返回。
        // 对账的磁盘集现算（异常分支，不占开库关键路径）
        if row_count != entries.len() {
            snapshot_finalize(app, root, entries, &[], &disk_set(root));
        }
        index::spawn_backlog_resolve(app, root);
        prewarm_graph(app, &root);
        return (OpenResult { metas, notes, indexing, latest }, None);
    }
    let inner = if pending { index::spawn(app, root, changed, stale) } else { None };
    if !from_snapshot && inner.is_none() {
        // 全量回落且无事可索引：快照重建内联。放后台的话，sidecar 一关快照就没了，
        // 下次开库还得全量（冷启动永远走回落路径的教训：写快照必须活过进程生命周期）。
        if let Err(e) = snapshot_write_full(app.db(), root) {
            tracing::warn!("scan-snapshot rebuild {root}: {e}");
        }
        index::spawn_backlog_resolve(app, root);
        prewarm_graph(app, &root);
        return (OpenResult { metas, notes, indexing, latest }, None);
    }
    // from_snapshot 收口才需要对账磁盘集；全量回落收口走整份重建，用不上
    let disk_set: HashSet<String> = if from_snapshot { disk.into_iter().collect() } else { HashSet::new() };
    let app = app.clone();
    let root = root.to_string();
    let job = std::thread::Builder::new()
        .name("nova-snapshot".into())
        .spawn(move || {
            if let Some(j) = inner {
                if let Err(e) = j.join() {
                    tracing::warn!("index job: {e:?}");
                }
            }
            index::spawn_backlog_resolve(&app, &root);
            if from_snapshot {
                snapshot_finalize(&app, &root, entries, &refreshed, &disk_set);
            } else if let Err(e) = snapshot_write_full(app.db(), &root) {
                tracing::warn!("scan-snapshot rebuild {root}: {e}");
            }
            prewarm_graph(&app, &root);
        })
        .ok();
    (OpenResult { metas, notes, indexing, latest }, job)
}

/// 收口（索引任务 join 后 / 同步内联后）：本轮涉及路径按行的最新值重记条目，行数对不上
/// （外部流程动过库）就清幽灵行再整份按库重建。失败只记日志——快照缺失回落全量，不损语义。
fn snapshot_finalize(
    app: &App,
    root: &str,
    mut entries: HashMap<String, SnapEntry>,
    refreshed: &[String],
    disk: &HashSet<String>,
) {
    if let Err(e) = snapshot_finalize_inner(app, &app.db(), root, &mut entries, refreshed, disk) {
        tracing::warn!("scan-snapshot finalize {root}: {e}");
    }
}

fn snapshot_finalize_inner(
    app: &App,
    db: &crate::db::Db,
    root: &str,
    entries: &mut HashMap<String, SnapEntry>,
    refreshed: &[String],
    disk: &HashSet<String>,
) -> Res<()> {
    let rows = fetch_rows(db, root, refreshed)?;
    for rel in refreshed {
        match rows.get(rel) {
            Some(r) => {
                entries.insert(rel.clone(), entry_from_row(r));
            }
            None => {
                entries.remove(rel);
            }
        }
    }
    let counted: usize = db.with_read(root, |c| -> rusqlite::Result<usize> {
        let mut stmt = c.prepare("SELECT COUNT(*) FROM notes WHERE indexed=1")?;
        Ok(stmt.query_row([], |r| r.get::<_, i64>(0))? as usize)
    })?;
    if counted != entries.len() {
        reconcile_ghost_rows(app, db, root, disk)?;
        return snapshot_write_full(db, root);
    }
    snapshot_write_entries(root, entries)
}

/// 对账：磁盘上已不存在的行（外部流程删文件没走应用）清掉——幽灵行会让清单出现打不开的笔记。
/// 反向漂移（行在、条目没了）由随后的整份重建吸收。
fn reconcile_ghost_rows(app: &App, db: &crate::db::Db, root: &str, disk: &HashSet<String>) -> Res<Vec<String>> {
    let ghosts: Vec<String> = db
        .with_read(root, |c| -> rusqlite::Result<Vec<String>> {
            let mut stmt = c.prepare("SELECT path FROM notes")?;
            Ok(stmt.query_map([], |r| r.get(0))?.filter_map(|p| p.ok()).collect())
        })?
        .into_iter()
        .filter(|p| !disk.contains(p))
        .collect();
    if !ghosts.is_empty() {
        let mut todos_touched = 0usize;
        db.with(root, |c| -> rusqlite::Result<()> {
            let tx = c.unchecked_transaction()?;
            for p in &ghosts {
                todos_touched += index::remove_tree(&tx, p, false)?;
            }
            tx.commit()
        })?;
        // T-142 缺陷 A：对账提交了删行 → 提交后发 todos-changed（UI 在数据变更后再 refetch）
        if todos_touched > 0 {
            app.emit_value("todos-changed", serde_json::json!({ "root": root }));
        }
    }
    Ok(ghosts)
}

fn snapshot_write_entries(root: &str, entries: &HashMap<String, SnapEntry>) -> Res<()> {
    let mut out = String::with_capacity(16 + entries.len() * 80);
    out.push_str(SNAPSHOT_VERSION);
    out.push('\n');
    for (rel, e) in entries {
        let _ = writeln!(out, "{}\t{}\t{}\t{}\t{}\t{}", e.mtime, e.size, e.created_at, e.updated_at, rel, e.title);
    }
    notes::write_atomic(&snapshot_path(root), out.as_bytes())
}

/// 整份按库重建（全量回落收口 / 对账后）。只收 indexed=1 的行，与快照命中口径一致
fn snapshot_write_full(db: &crate::db::Db, root: &str) -> Res<()> {
    let mut out = String::new();
    out.push_str(SNAPSHOT_VERSION);
    out.push('\n');
    db.with_read(root, |c| -> rusqlite::Result<()> {
        let mut stmt = c.prepare("SELECT mtime, size, created_at, updated_at, path, title FROM notes WHERE indexed=1")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })?;
        for row in rows {
            let (mtime, size, created_at, updated_at, rel, title) = row?;
            let _ = writeln!(out, "{}\t{}\t{}\t{}\t{}\t{}", mtime, size, created_at, updated_at, rel, title);
        }
        Ok(())
    })?;
    notes::write_atomic(&snapshot_path(root), out.as_bytes())
}


/// 清单排序口径（与 index::plan / list_notes 同序：updated_at 倒序、path 升序）
fn meta_order(a: &NoteMeta, b: &NoteMeta) -> std::cmp::Ordering {
    b.updated_at.cmp(&a.updated_at).then_with(|| a.path.cmp(&b.path))
}

/// 行值回清单项（内联同步的增量回传：索引已完成，行值即真值）。排序与清单口径一致
fn metas_of_rows(db: &crate::db::Db, root: &str, rels: &[String]) -> Res<Vec<NoteMeta>> {
    let rows = fetch_rows(db, root, rels)?;
    let mut out: Vec<NoteMeta> = rels
        .iter()
        .filter_map(|rel| {
            rows.get(rel).map(|r| NoteMeta {
                path: rel.clone(),
                title: r.title.clone(),
                size: r.size as u64,
                mtime: r.mtime / 1000,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
        })
        .collect();
    out.sort_by(meta_order);
    Ok(out)
}

/// 图谱预热开关（`settings.graph_prewarm`，默认开）：sidecar 无设置句柄，恒开（bench 口径）
fn graph_prewarm_enabled(app: &App) -> bool {
    app.handle().and_then(|h| settings::load(h).ok()).map(|s| s.graph_prewarm).unwrap_or(true)
}

/// 收口后的图谱预热（FixGraphStream 遗留）：后台把 top 图缓存填上，首次打开图谱即命中；
/// 失败静默（prewarm 内部只记日志，绝不影响开库主流程）
fn prewarm_graph(app: &App, root: &str) {
    if graph_prewarm_enabled(app) {
        graph::prewarm(app, root);
    }
}
/// 磁盘路径集（收口对账用）：条目对不上这类异常分支现算，不占开库关键路径
fn disk_set(root: &str) -> HashSet<String> {
    scan_stat(root).into_iter().map(|s| s.rel).collect()
}

/// indexed 行数（对账基线）；读不出来按不可能相等处理，触发收口回落
fn count_indexed_rows(db: &crate::db::Db, root: &str) -> usize {
    db.with_read(root, |c| -> rusqlite::Result<usize> {
        let mut stmt = c.prepare("SELECT COUNT(*) FROM notes WHERE indexed=1")?;
        Ok(stmt.query_row([], |r| r.get::<_, i64>(0))? as usize)
    })
    .unwrap_or(usize::MAX)
}

/// 同步早退路径的行数对账：外部流程动过库（幽灵行 / 丢条目）时按收口逻辑拉平
fn sync_ghost_check(app: &App, root: &str, plan: &IncPlan) {
    if !plan.from_snapshot || plan.row_count == plan.entries.len() {
        return;
    }
    snapshot_finalize(app, root, plan.entries.clone(), &[], &disk_set(root));
}

/// 单层目录子项（懒树分页协议，nova-core dispatch.rs 同合同：树按目录懒加载，一次一层；
/// 协议铁律「无全量端点」，整树不再全量下发）。目录不再递归展开（`children` 恒 `None`）。
/// `dir` 空 = 库根
pub fn children(root: &str, dir: &str, visible: &[String]) -> Res<Vec<TreeNode>> {
    let base = Path::new(root);
    if !base.is_dir() {
        return Err("知识库文件夹不存在".into());
    }
    let rel = dir.trim().trim_matches('/');
    let target = if rel.is_empty() { base.to_path_buf() } else { crate::util::safe_join(base, rel)? };
    let mut nodes = Vec::new();
    let Ok(entries) = fs::read_dir(&target) else {
        return Ok(nodes);
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if ft.is_dir() {
            if index::skip_dir(&name) {
                continue;
            }
            nodes.push(TreeNode { name, path, kind: "dir", children: None });
        } else if ft.is_file() && (is_md(&name) || is_visible_file(&name, visible)) {
            nodes.push(TreeNode { name, path, kind: "file", children: None });
        }
    }
    nodes.sort_by(|a, b| (a.kind == "file").cmp(&(b.kind == "file")).then_with(|| a.name.cmp(&b.name)));
    Ok(nodes)
}

/// 可见类型分类的扩展名表（PRD 范围 5：图片八种 + pdf + txt + docx + xlsx；pptx 不做）
fn visible_exts(kind: &str) -> &'static [&'static str] {
    match kind {
        "image" => &["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"],
        "pdf" => &["pdf"],
        "txt" => &["txt"],
        "docx" => &["docx"],
        "xlsx" => &["xlsx"],
        _ => &[],
    }
}

/// 文件名是否属于启用的可见类型（.md 不走这里：md 永远可见）
fn is_visible_file(name: &str, visible: &[String]) -> bool {
    let ext = name.rsplit('.').next().unwrap_or("");
    if ext.eq_ignore_ascii_case("md") || name.rsplit_once('.').is_none() {
        return false;
    }
    visible.iter().any(|k| visible_exts(k).iter().any(|e| ext.eq_ignore_ascii_case(e)))
}

/// 可见类型文件的预览类别与 MIME（读取命令回传给前端选择预览器）
fn preview_kind_of(name: &str, visible: &[String]) -> Option<(&'static str, &'static str)> {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    for kind in visible {
        let (kind, mime) = match (kind.as_str(), ext.as_str()) {
            ("image", "png") => ("image", "image/png"),
            ("image", "jpg") | ("image", "jpeg") => ("image", "image/jpeg"),
            ("image", "gif") => ("image", "image/gif"),
            ("image", "webp") => ("image", "image/webp"),
            ("image", "svg") => ("image", "image/svg+xml"),
            ("image", "avif") => ("image", "image/avif"),
            ("pdf", "pdf") => ("pdf", "application/pdf"),
            ("txt", "txt") => ("txt", "text/plain"),
            ("docx", "docx") => ("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            ("xlsx", "xlsx") => ("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            _ => continue,
        };
        return Some((kind, mime));
    }
    None
}

/// 预览读取的大小上限（PRD 实施要点：20MB）
pub const VISIBLE_READ_CAP: u64 = 20 * 1024 * 1024;


fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// 日志日期形状锁（YYYY-MM-DD 且为真实日期）：日期组件建指定日（修订七）与 journal_dates 清单过滤共用
fn is_journal_date(s: &str) -> bool {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

/// 重名追加「 2」「 3」…（文件保留扩展名）
pub fn unique_path(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let parent = path.parent().map(Path::to_path_buf).unwrap_or_default();
    (2..).map(|n| parent.join(format!("{stem} {n}{ext}"))).find(|candidate| !candidate.exists()).unwrap_or(path)
}

/// 新建：`page` 落到笔记文件夹（重名追加序号），`journal` 落到日志文件夹的日期文件
/// （`journal_date` 缺省今日；日期组件传任意一天，已有则直接返回它）。
/// 正文 `# <标题>\n\n`；索引后返回清单项。
pub fn create(app: &App, root: &str, kind: &str, journal_date: Option<&str>) -> Res<NoteMeta> {
    let config = app.handle().and_then(|h| settings::load(h).ok()).unwrap_or_default();
    create_with(app, root, kind, journal_date, &config)
}

/// 显式配置形态的新建（nova-core sidecar）：文件夹解析用传入设置——[`create`] 的句柄分支
/// 拆到这里，行为逐行一致
pub fn create_with(app: &App, root: &str, kind: &str, journal_date: Option<&str>, config: &settings::AppSettings) -> Res<NoteMeta> {
    let (folder, title) = match kind {
        "page" => (config.pages_folder.clone(), "未命名".to_string()),
        "journal" => (
            config.journal_folder.clone(),
            match journal_date {
                Some(d) if is_journal_date(d) => d.to_string(),
                Some(d) => return Err(format!("日志日期不合法：{d}")),
                None => today(),
            },
        ),
        _ => return Err(format!("未知的笔记类型：{kind}")),
    };
    let root_dir = Path::new(root);
    let rel = format!("{folder}/{title}.md");
    let full = safe_join(root_dir, &rel)?;
    let full = if kind == "journal" && full.exists() {
        if let Some(meta) = index::meta_of(app.db(), root, &rel)? {
            return Ok(meta);
        }
        let title = index::title_of(&rel, &index::read_content(&full).unwrap_or_default());
        return index::stat(root_dir, &rel)
            .map(|s| meta_from_stat(&s, title))
            .ok_or_else(|| format!("无法读取：{rel}"));
    } else {
        unique_path(full)
    };
    app.mark_self_write(&full);
    notes::write_atomic(&full, &notes::encode(notes::Style::default(), &format!("# {title}\n\n")))?;
    let rel = rel_path(root_dir, &full);
    index::index_paths(app, root, &[rel.clone()])?;
    match (index::meta_of(app.db(), root, &rel)?, index::stat(root_dir, &rel)) {
        (Some(meta), _) => Ok(meta),
        (None, Some(s)) => Ok(meta_from_stat(&s, title)),
        (None, None) => Err(format!("已创建但无法读取：{rel}")),
    }
}

/// 日志日历清单（修订七日期组件）：journal 文件夹下 stem 恰为 YYYY-MM-DD 且命中本月前缀的 .md。
/// 纯读、零索引写入；缺目录返回空清单；`2026-12-08 2.md` 这类重名副本不算日志日。
pub fn list_journal_dates(root: &str, folder: &str, year: i32, month: u32) -> Res<Vec<String>> {
    let prefix = format!("{year}-{month:02}-");
    let dir = safe_join(Path::new(root), folder)?;
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("读取日志目录失败：{e}")),
    };
    let mut days: Vec<String> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter_map(|name| {
            let stem = name.strip_suffix(".md")?;
            if stem.starts_with(&prefix) && is_journal_date(stem) { Some(stem.to_string()) } else { None }
        })
        .collect();
    days.sort();
    Ok(days)
}

/// 新建子文件夹（目录树右键菜单）：过 safe_join 防越界，重名追加序号；目录不进索引，树即时可见
pub fn create_subdir(root: &str, dir: &str, name: &str) -> Res<String> {
    let safe = name.trim();
    if safe.is_empty() || safe == "." || safe == ".." || safe.contains(['/', '\\']) {
        return Err("目录名不合法".into());
    }
    let root_dir = Path::new(root);
    let rel = if dir.is_empty() { safe.to_string() } else { format!("{dir}/{safe}") };
    let full = unique_path(safe_join(root_dir, &rel)?);
    fs::create_dir_all(&full).map_err(|e| format!("新建文件夹失败：{e}"))?;
    Ok(rel_path(root_dir, &full))
}

/// md 链接目标的百分号编码（写入侧）：只编码会破坏 md 链接形状或归一化的字符——
/// 空格、`(`、`)`、`#`、`%`；其余字符（含中文）原样保留，与 Rust/前端解析侧同一最小集合。
pub(crate) fn md_encode_target(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for c in path.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '#' => out.push_str("%23"),
            '%' => out.push_str("%25"),
            _ => out.push(c),
        }
    }
    out
}

/// 把正文中指向 `old`（旧路径，无扩展名）的双链目标改成 `new`。目标按「文件名」或「完整相对路径」匹配
/// （与链接解析一致）；`|别名`、`#标题` 与原有空白原样保留。没有改动返回 None。
/// `rename_stem`：按文件名写的链接（`[[旧文件名]]`）也确实指向这一篇。同名笔记有多篇时未必如此，
/// 为 false 时只改按完整路径写的链接。
/// 行内 md 链接（ADR-058）各按原语法原地重写：`[文字](old.md)` → `[文字](new.md)`，互不转换语法。
pub fn rewrite_links_in(content: &str, old: &str, new: &str, rename_stem: bool) -> Option<String> {
    let (old_stem, new_stem) = (stem_of(old), stem_of(new));
    /// 一处待重写的 span（原文坐标）与替换文本；wiki 重写整个链接，md 只换目标段
    struct Edit {
        start: usize,
        end: usize,
        text: String,
    }
    let mut edits: Vec<Edit> = Vec::new();

    let pick = |bare: &str| -> Option<&str> {
        if bare == old {
            Some(new)
        } else if rename_stem && bare == old_stem {
            Some(new_stem.as_str())
        } else {
            None
        }
    };

    for caps in index::WIKILINK_RE.captures_iter(content) {
        let (whole, raw) = (caps.get(0)?, caps.get(1)?);
        let target = &content[raw.start()..raw.end()];
        let (head, tail) = target.split_once('#').map_or((target, ""), |(h, _)| (h, &target[h.len()..]));
        let core = head.trim();
        let bare = if is_md(core) { &core[..core.len() - 3] } else { core };
        let Some(new_core) = pick(bare) else { continue };
        let lead = head.len() - head.trim_start().len();
        let mut piece = String::with_capacity(whole.len() + new_core.len());
        piece.push_str("[[");
        piece.push_str(&head[..lead]);
        piece.push_str(new_core);
        if is_md(core) {
            piece.push_str(".md");
        }
        piece.push_str(&head[lead + core.len()..]);
        piece.push_str(tail);
        if let Some(alias) = caps.get(2) {
            piece.push('|');
            piece.push_str(alias.as_str());
        }
        piece.push_str("]]");
        // 文字没变（例如只挪了目录）：不动这个链接，免得把没变的文件重写一遍
        if piece == whole.as_str() {
            continue;
        }
        edits.push(Edit { start: whole.start(), end: whole.end(), text: piece });
    }

    // md 链接（ADR-058）：按原语法原地重写目标段，文字 / 锚点 / 标题串互不转换
    for caps in index::MD_LINK_RE.captures_iter(content) {
        if caps.get(1).is_some() {
            continue;
        }
        let Some(raw) = caps.get(3) else { continue };
        let target = &content[raw.start()..raw.end()];
        let (head, tail) = target.split_once('#').map_or((target, ""), |(h, _)| (h, &target[h.len()..]));
        let decoded = index::percent_decode(head);
        let trimmed = decoded.trim();
        if !is_md(trimmed) {
            continue;
        }
        let stripped = &trimmed[..trimmed.len() - 3];
        let Some(new_core) = pick(stripped) else { continue };
        let new_head = md_encode_target(new_core) + ".md";
        if new_head == head {
            continue;
        }
        let mut piece = String::with_capacity(new_head.len() + tail.len());
        piece.push_str(&new_head);
        piece.push_str(tail);
        edits.push(Edit { start: raw.start(), end: raw.end(), text: piece });
    }

    if edits.is_empty() {
        return None;
    }
    // 原文坐标排序后一次拼接（两种语法的匹配互不重叠）
    edits.sort_by_key(|e| e.start);
    let mut out = String::with_capacity(content.len());
    let mut last = 0;
    for e in &edits {
        out.push_str(&content[last..e.start]);
        out.push_str(&e.text);
        last = e.end;
    }
    out.push_str(&content[last..]);
    Some(out)
}

/// 全库按文件名写的 `[[<文件名>]]` 现在解析到的是不是 `path` 这一篇（解析规则与链接入库时一致）。
/// 这一篇还没入库时，只要没有别的笔记占用这个文件名，就算指向它。
fn stem_links_point_here(c: &rusqlite::Connection, path: &str) -> rusqlite::Result<bool> {
    let mine = c.query_row("SELECT id FROM notes WHERE path=?1", [path], |r| r.get::<_, i64>(0)).optional()?;
    Ok(index::resolve_target(c, &stem_of(path))? == mine)
}

/// 扫描全库，把指向 `old` 的双链改成 `new`，写回有改动的源文件。
/// 直接读磁盘而不查库：尚未索引的新文件里的链接也要跟上。
/// 写盘走 `notes::save`——哈希比对 + 原子写 + 覆盖前快照，与普通保存同一入口（F3，架构审阅 S2/S11）；
/// 读取与写盘之间又被外部改过的源文件跳过不动（它的链接保持悬空态，恢复旧路径后自动接回）。
fn rewrite_backlinks(app: &App, root: &str, old: &str, new: &str, rename_stem: bool) -> Res<usize> {
    let mut count = 0;
    for f in index::scan(Path::new(root)) {
        let Ok(text) = notes::read_text(&f.full) else { continue };
        let Some(out) = rewrite_links_in(&text.content, old, new, rename_stem) else { continue };
        let result = notes::save(app, root, &f.rel, &out, Some(&text.hash), Some(versions::AUTO_KIND));
        match result {
            Ok(r) if !r.conflict => count += 1,
            Ok(_) => tracing::warn!("rewrite {}: 文件被外部修改，跳过改写", f.rel),
            Err(e) => tracing::warn!("rewrite {}: {e}", f.rel),
        }
    }
    Ok(count)
}

/// 移动 / 重命名（建父目录，目标已存在则拒绝）。`.md` 的主路径变了时重写全库指向它的双链
/// （按文件名写的链接只在它确实是这些链接的目标时才改）；库里保持 id 不变只改路径，历史版本跟着走。
/// 返回被改写的源文件数。
pub fn rename(app: &App, root: &str, path: &str, new_path: &str) -> Res<RenameResult> {
    let root_dir = Path::new(root);
    let src = safe_join(root_dir, path)?;
    let dst = safe_join(root_dir, new_path)?;
    if !src.exists() {
        return Err("文件不存在".into());
    }
    if dst.exists() {
        return Err("目标已存在".into());
    }
    let is_dir = src.is_dir();
    // B4：IPC 只能落 .md 文件（save_note 同一限制）
    if !is_dir && !is_md(new_path) {
        return Err(format!("笔记只能是 .md 文件：{new_path}"));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("移动失败：{e}"))?;
    }
    app.mark_self_write(&src);
    fs::rename(&src, &dst).map_err(|e| format!("移动失败：{e}"))?;
    app.mark_self_write(&dst);

    let md = !is_dir && is_md(path);
    // `[[旧文件名]]` 平时解析到的是不是这一篇：要在库里改路径之前判断
    let rename_stem = md && app.db().with(root, |c| stem_links_point_here(c, path))?;
    let (old_prefix, new_prefix) = (
        format!("{}/", path.trim_end_matches(['/', '\\'])),
        format!("{}/", new_path.trim_end_matches(['/', '\\'])),
    );
    // S1 表主人：改名在同一个事务里过每张表的主人——notes（index）、历史版本（versions）、
    // 切片与其账目（ai::store）。缺任何一张都会留下指向旧路径的衍生行（AI 检索与引用落空）。
    app.db().with(root, |c| {
        let tx = c.unchecked_transaction()?;
        if is_dir {
            index::rename_tree(&tx, &old_prefix, &new_prefix)?;
            versions::rename_tree(&tx, &old_prefix, &new_prefix)?;
            crate::ai::store::rename_tree(&tx, &old_prefix, &new_prefix)?;
        } else if md {
            index::rename_document(&tx, path, new_path)?;
            versions::rename_document(&tx, path, new_path)?;
            crate::ai::store::rename_document(&tx, path, new_path)?;
        }
        tx.commit()
    })?;

    let mut reindex: Vec<String> = Vec::new();
    let mut rewritten = 0;
    if md {
        let (old_rel, new_rel) = (no_ext(path), no_ext(new_path));
        if old_rel != new_rel {
            rewritten = rewrite_backlinks(app, root, &old_rel, &new_rel, rename_stem)?;
        }
        // 改写过的源文件已由 notes::save 顺手重新索引，这里只需补被移动的这一篇
        let rel = rel_path(root_dir, &dst);
        if !reindex.contains(&rel) {
            reindex.push(rel);
        }
    }
    if !reindex.is_empty() {
        index::index_paths(app, root, &reindex)?;
    }
    // 被改写的源文件可能正开在编辑器里：通知前端重新读取
    if rewritten > 0 {
        app.emit_fs_changed(root);
    }
    Ok(RenameResult { rewritten })
}

/// 移到 `<root>/.trash/<相对路径>`（重名追加序号），并从索引库删除。
/// 删除前为正文存一条「删除前」快照（F4）；指向它的链接由迁移 V8 的 SET NULL 语义退回待解析（悬空）。
pub fn trash(app: &App, root: &str, path: &str) -> Res<()> {
    let src = safe_join(Path::new(root), path)?;
    if !src.exists() {
        return Err("文件不存在".into());
    }
    let is_dir = src.is_dir();
    // 删除前快照（F4）：界面只对单个 .md 提供删除，目录删除不逐篇快照。
    // 失败不阻断删除（.trash 里仍有删除前的文件本体）。
    if !is_dir && is_md(path) {
        if let Ok(text) = notes::read_text(&src) {
            let result = app.db().with(root, |c| versions::push_version(c, path, &text.content, versions::DELETE_KIND));
            if let Err(e) = result {
                tracing::warn!("snapshot {path}: {e}");
            }
        }
    }
    // 回收站目录以点开头，safe_join 会拒绝，这里手工拼：path 已通过校验
    let dst = unique_path(Path::new(root).join(".trash").join(path));
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("移入 .trash 失败：{e}"))?;
    }
    app.mark_self_write(&src);
    fs::rename(&src, &dst).map_err(|e| format!("移入 .trash 失败：{e}"))?;
    app.mark_self_write(&dst);
    app.db().with(root, |c| {
        let tx = c.unchecked_transaction()?;
        index::remove_tree(&tx, path, is_dir)?;
        // 应用内删除是明确意图：其勾选任务随笔记清理（外部删除才保留为孤儿候选，AC8）
        crate::todo::forget(&tx, path, is_dir)?;
        tx.commit()
    })
}

/// 永久删除（负责人 2026-12-11 语义裁定）：移入**系统回收站**（Windows，可系统还原），
/// 不进应用 .trash。与 [`trash`] 同一条授权与索引清理路径，但不快照、不挪目录。
/// 系统回收站不可用（网络盘策略等）时退回物理删除，行为与旧版一致。
pub fn delete_permanent(app: &App, root: &str, path: &str) -> Res<()> {
    let full = safe_join(Path::new(root), path)?;
    if !full.exists() {
        return Err("文件不存在".into());
    }
    let is_dir = full.is_dir();
    app.mark_self_write(&full);
    // 删除期间登记子树：大目录逐子项事件不回环成 vault-fs-changed（切片 B；1s 窗口盖不住分钟级删除）
    app.begin_delete(&full);
    let res = recycle_or_delete(&full, is_dir);
    app.end_delete(&full);
    res.map_err(|e| format!("永久删除失败：{e}"))?;
    app.db().with(root, |c| {
        let tx = c.unchecked_transaction()?;
        index::remove_tree(&tx, path, is_dir)?;
        // 同 trash：应用内明确意图删除，勾选任务随笔记清理
        crate::todo::forget(&tx, path, is_dir)?;
        tx.commit()
    })
}

/// 移入系统回收站；失败（网络盘策略 / 无回收站卷）退回物理删除。Windows 专用实现 +
/// 非 Windows 兜底（开发环境 Linux/macOS 行为不变）。
#[cfg(windows)]
fn recycle_or_delete(full: &Path, is_dir: bool) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
        SHFILEOPSTRUCTW, FO_DELETE,
    };
    let mut from: Vec<u16> = full.as_os_str().encode_wide().collect();
    from.push(0);
    from.push(0); // pFrom 双零终止
    let mut op = SHFILEOPSTRUCTW {
        hwnd: std::ptr::null_mut(),
        wFunc: FO_DELETE as u32,
        pFrom: from.as_ptr(),
        pTo: std::ptr::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI) as u16,
        fAnyOperationsAborted: 0,
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: std::ptr::null(),
    };
    let code = unsafe { SHFileOperationW(&mut op) };
    if code == 0 && op.fAnyOperationsAborted == 0 {
        return Ok(());
    }
    // 回收站通道失败 → 物理删除兜底
    physical_delete(full, is_dir)
}

#[cfg(not(windows))]
fn recycle_or_delete(full: &Path, is_dir: bool) -> std::io::Result<()> {
    physical_delete(full, is_dir)
}

fn physical_delete(full: &Path, is_dir: bool) -> std::io::Result<()> {
    if is_dir {
        fs::remove_dir_all(full)
    } else {
        fs::remove_file(full)
    }
}

/// 预览读取（六项打磨 2026-12-06）：可见类型文件的只读通道（IPC 写路径仍锁 .md 不动）。
/// 扩展名必须在启用清单内、大小 ≤ 20MB；正文 base64 回传（前端按 kind 选预览器）
#[derive(TS, Serialize, Debug)]
pub struct VisibleFile {
    pub name: String,
    /// 预览类别：image / pdf / txt / docx / xlsx
    pub kind: String,
    pub mime: String,
    pub size: u64,
    pub data: String,
}

pub fn read_visible(root: &str, path: &str, visible: &[String]) -> Res<VisibleFile> {
    let full = safe_join(Path::new(root), path)?;
    let name = full.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if !full.is_file() {
        return Err(format!("无法预览该文件：文件不存在（{path}）"));
    }
    let Some((kind, mime)) = preview_kind_of(&name, visible) else {
        return Err("无法预览该文件：这个类型未在「文件树显示的文件类型」里启用".into());
    };
    let meta = fs::metadata(&full).map_err(|e| format!("无法预览该文件：{e}"))?;
    if meta.len() > VISIBLE_READ_CAP {
        return Err(format!("无法预览该文件：超过 20MB 上限（{}MB）", meta.len() / 1024 / 1024));
    }
    let bytes = fs::read(&full).map_err(|e| format!("无法预览该文件：{e}"))?;
    use base64::Engine as _;
    Ok(VisibleFile { name, kind: kind.to_string(), mime: mime.to_string(), size: meta.len(), data: base64::engine::general_purpose::STANDARD.encode(&bytes) })
}

// ---- 回收站（.trash，B11）：列出 / 恢复 / 彻底删除 / 清空。----
// `.trash` 以点开头，`safe_join` 会拒绝，路径校验在这里手工做等价检查（不信任 WebView 传来的字符串）。

#[derive(TS, Serialize)]
pub struct TrashEntry {
    /// .trash 内相对路径（恢复 / 彻底删除时原样传回）
    pub path: String,
    pub is_dir: bool,
    /// 该条目的 mtime（秒）＝删除时保留下来的最后修改时间，列表按它展示
    pub mtime: i64,
    pub size: u64,
}

/// 校验 .trash 内相对路径并定位：拒绝绝对路径、反斜杠、盘符、空段与 `..`；条目必须存在
fn trash_join(root: &str, rel: &str) -> Res<PathBuf> {
    let rel = rel.trim();
    let bad = rel.is_empty()
        || rel.starts_with('/')
        || rel.contains('\\')
        || rel.contains(':')
        || rel.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..");
    if bad {
        return Err("回收站路径不合法".into());
    }
    let full = Path::new(root).join(".trash").join(rel);
    if !full.symlink_metadata().is_ok_and(|m| m.is_file() || m.is_dir()) {
        return Err("回收站里没有这个条目".into());
    }
    Ok(full)
}

/// 列出回收站全部条目（递归；.trash 不存在视为空）。按 mtime 倒序，新的在前
pub fn list_trash(root: &str) -> Res<Vec<TrashEntry>> {
    let dir = Path::new(root).join(".trash");
    let mut out = Vec::new();
    if dir.is_dir() {
        trash_walk(&dir, "", &mut out)?;
        out.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.path.cmp(&b.path)));
    }
    Ok(out)
}

fn trash_walk(dir: &Path, prefix: &str, out: &mut Vec<TrashEntry>) -> Res<()> {
    let read = fs::read_dir(dir).map_err(|e| format!("无法读取回收站：{e}"))?;
    for entry in read {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            out.push(TrashEntry { path: rel.clone(), is_dir: true, mtime: mtime_millis(&meta) / 1000, size: 0 });
            trash_walk(&entry.path(), &rel, out)?;
        } else {
            out.push(TrashEntry { path: rel, is_dir: false, mtime: mtime_millis(&meta) / 1000, size: meta.len() });
        }
    }
    Ok(())
}

/// 恢复：移回原相对路径；目标已被占用（或原目录已不在）时由 `unique_path` 追加「 2」「 3」，
/// 目录一并自动创建。返回实际落点的库内相对路径（重名时会带后缀）。
pub fn restore_trash(app: &App, root: &str, rel: &str) -> Res<String> {
    let src = trash_join(root, rel)?;
    let dst = unique_path(Path::new(root).join(rel));
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("恢复失败：无法创建目录：{e}"))?;
    }
    app.mark_self_write(&src);
    fs::rename(&src, &dst).map_err(|e| format!("恢复失败：{e}"))?;
    app.mark_self_write(&dst);
    let new_rel = rel_path(Path::new(root), &dst);
    // 单篇 .md 精确补索引；整目录（或非 .md）走一次 stat 增量同步，新增文件自动入库
    if src.is_dir() {
        sync(app, root)?;
    } else if is_md(&new_rel) {
        index::index_paths(app, root, &[new_rel.clone()])?;
    }
    Ok(new_rel)
}

/// 彻底删除单条（用户显式确认后的不可逆操作，不快照）。
/// 删除前记 self_write：应用自己删的不能回环成「外部变化」事件——大回收站逐条慢删期间，
/// 每条删除都会被监听器当成外部改动发 vault-fs-changed，前端反复全量同步+重渲染（卡死感的来源之一）。
pub fn purge_trash(app: &App, root: &str, rel: &str) -> Res<()> {
    let full = trash_join(root, rel)?;
    app.mark_self_write(&full);
    // 删除期间登记子树：目录条目的子项事件同样不回环（1s 窗口只盖顶层精确路径，盖不住子项）
    app.begin_delete(&full);
    let res = recycle_or_delete(&full, full.is_dir());
    app.end_delete(&full);
    res.map_err(|e| format!("彻底删除失败：{e}"))
}

/// 清空回收站（删除 .trash 下的全部顶层条目，保留目录本身）。返回删除的条目数。
/// 与 purge_trash 同理：逐条在删除前记 self_write（1s 窗口紧贴各自的 remove 调用），
/// 不然清空期间每条删除都被监听器当外部改动，前端同步+整列表重渲染循环（负责人报的「卡死」）。
/// 目录条目的子项事件由删除中子树登记（begin_delete）压制，不再依赖防抖兜底（切片 B）。
pub fn clear_trash(app: &App, root: &str) -> Res<usize> {
    let dir = Path::new(root).join(".trash");
    if !dir.is_dir() {
        return Ok(0);
    }
    let read = fs::read_dir(&dir).map_err(|e| format!("无法读取回收站：{e}"))?;
    let mut n = 0;
    for entry in read {
        let Ok(entry) = entry else { continue };
        let Ok(meta) = entry.metadata() else { continue };
        app.mark_self_write(&entry.path());
        app.begin_delete(&entry.path());
        let res = if meta.is_dir() { fs::remove_dir_all(entry.path()) } else { fs::remove_file(entry.path()) };
        app.end_delete(&entry.path());
        if res.is_ok() {
            n += 1;
        }
    }
    Ok(n)
}

/// 一键重建（F4）：点击悬空链接时，按目标文本新建同名笔记并恢复链接语义。
/// 目标按「相对路径」理解（与链接解析一致，如 `[[g/丙]]` → `g/丙.md`）；已存在则拒绝。返回新笔记的相对路径。
pub fn recreate(app: &App, root: &str, target: &str) -> Res<String> {
    let target = target.trim();
    if target.is_empty() {
        return Err("链接目标为空".into());
    }
    let rel = if is_md(target) { target.to_string() } else { format!("{target}.md") };
    let full = safe_join(Path::new(root), &rel)?;
    if full.exists() {
        return Err(format!("笔记已存在：{rel}"));
    }
    // 走 notes::save：原子写 + 同步索引，与普通保存同一入口
    notes::save(app, root, &rel, &format!("# {}\n\n", stem_of(&rel)), None, None)?;
    Ok(rel)
}

#[tauri::command]
pub fn pick_folder(handle: tauri::AppHandle, title: Option<String>) -> Option<String> {
    let mut dialog = rfd::FileDialog::new();
    if let Some(t) = title.as_deref() {
        if !t.trim().is_empty() {
            dialog = dialog.set_title(t.trim());
        }
    }
    let picked = dialog.pick_folder().map(|p| p.to_string_lossy().to_string());
    // B4：对话框选中的文件夹登记为一次性 open 凭据；WebView 不能凭空拿到它
    if let Some(p) = &picked {
        state::set_picked_root(&handle, p);
    }
    picked
}

#[tauri::command]
pub async fn open_vault(handle: tauri::AppHandle, root: String) -> Result<OpenSummary, String> {
    state::authorize_open_root(&handle, &root)?;
    state::blocking(handle, move |app| open(app, &root)).await
}

#[tauri::command]
pub async fn sync_vault(handle: tauri::AppHandle, root: String) -> Result<SyncDelta, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| sync(app, &root)).await
}

#[tauri::command]
pub async fn list_notes(handle: tauri::AppHandle, root: String) -> Result<Vec<NoteMeta>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| index::list_notes(app.db(), &root)).await
}

#[tauri::command]
pub async fn get_tree(handle: tauri::AppHandle, root: String, dir: Option<String>) -> Result<Vec<TreeNode>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |_| {
        let visible = crate::settings::load(&handle).map(|s| s.visible_types).unwrap_or_default();
        // 单层游标（协议铁律「无全量端点」，与 nova-core dispatch.rs 同合同）：目录层按需拉，
        // 整树不再全量下发——前端懒树把整树并进单层缓存会自环爆栈（s23b）
        children(&root, &dir.unwrap_or_default(), &visible)
    })
    .await
}

#[tauri::command]
pub async fn create_note(
    handle: tauri::AppHandle,
    root: String,
    kind: String,
    journal_date: Option<String>,
) -> Result<NoteMeta, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| create(app, &root, &kind, journal_date.as_deref())).await
}

/// 右槽日期组件的月历高亮数据（修订七）：某月有日志文件的日期清单（纯读）
#[tauri::command]
pub async fn journal_dates(handle: tauri::AppHandle, root: String, year: i32, month: u32) -> Result<Vec<String>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |_| {
        let folder =
            settings::load(&handle).map(|s| s.journal_folder).unwrap_or_else(|_| settings::AppSettings::default().journal_folder);
        list_journal_dates(&root, &folder, year, month)
    })
    .await
}

#[tauri::command]
pub async fn create_dir(handle: tauri::AppHandle, root: String, dir: String, name: String) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |_| create_subdir(&root, &dir, &name)).await
}

#[tauri::command]
pub async fn rename_path(handle: tauri::AppHandle, root: String, path: String, new_path: String) -> Result<RenameResult, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| rename(app, &root, &path, &new_path)).await
}

#[tauri::command]
pub async fn trash_path(handle: tauri::AppHandle, root: String, path: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| trash(app, &root, &path)).await
}

/// 永久删除（删除方式=permanent 的弹窗确认走这里）：authorize_root + 物理删除 + 索引清理
#[tauri::command]
pub async fn delete_permanent_path(handle: tauri::AppHandle, root: String, path: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| delete_permanent(app, &root, &path)).await
}

/// 可见类型文件的只读预览通道（写路径仍锁 .md；这里只读且按设置启用清单放行）
#[tauri::command]
pub async fn read_visible_file(handle: tauri::AppHandle, root: String, path: String) -> Result<VisibleFile, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle.clone(), move |_| {
        let visible = crate::settings::load(&handle).map(|s| s.visible_types).unwrap_or_default();
        read_visible(&root, &path, &visible)
    })
    .await
}

// ---- 回收站（B11）：全部过 authorize_root，与 trash_path 同一授权面 ----

#[tauri::command]
pub async fn trash_list(handle: tauri::AppHandle, root: String) -> Result<Vec<TrashEntry>, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |_| list_trash(&root)).await
}

#[tauri::command]
pub async fn trash_restore(handle: tauri::AppHandle, root: String, path: String) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| restore_trash(app, &root, &path)).await
}

#[tauri::command]
pub async fn trash_purge(handle: tauri::AppHandle, root: String, path: String) -> Result<(), String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| purge_trash(app, &root, &path)).await
}

#[tauri::command]
pub async fn trash_clear(handle: tauri::AppHandle, root: String) -> Result<usize, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| clear_trash(app, &root)).await
}

/// 递归复制目录（std 没有稳定版 copy_dir_all；示例库层级浅、量小，不值得加依赖）
fn copy_dir_all(src: &Path, dst: &Path) -> Res<()> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let to = dst.join(entry.file_name());
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            copy_dir_all(&entry.path(), &to)?;
        } else {
            fs::copy(entry.path(), &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 载入示例库（首启第三选项，`04-sample-library.md`）：安装目录不可写（`.nova/` 要建在库内），
/// 先把包内资源整体复制到用户配置目录再打开。已存在则整体重建——每次载入都是干净的 38 篇
/// （US-02「可反复载入」）。只返回路径，打开动作由前端走既有 openVault（登记最近库、监听、后台索引）。
pub fn load_sample(handle: &tauri::AppHandle) -> Res<String> {
    let src = tauri::Manager::path(handle)
        .resource_dir()
        .map_err(|e| format!("无法定位资源目录：{e}"))?
        .join("sample-library");
    if !src.is_dir() {
        return Err("示例库资源不存在（未随包分发，或开发构建缺 target/<profile>/sample-library）".into());
    }
    let dst = settings::config_dir(handle)?.join("sample-library");
    if dst.is_dir() {
        fs::remove_dir_all(&dst).map_err(|e| e.to_string())?;
    }
    copy_dir_all(&src, &dst)?;
    // 开发运行可能把运行态 `.nova/`（索引/扫描快照）写进仓库资源目录——示例库载入契约是
    // 「每次都是干净的 38 篇」，快照/索引随拷会骗过增量扫描（全跳过）。载入副本永不带 `.nova`。
    let copied_nova = dst.join(".nova");
    if copied_nova.is_dir() {
        fs::remove_dir_all(&copied_nova).map_err(|e| e.to_string())?;
    }
    // B4 授权（02b §6.3.1）：WebView 不能对任意新路径 open_vault。路径是这条 Rust 命令自己
    // 造出来的，由它登记一次性 open 凭据（与原生对话框同级信任，用后即焚）；
    // open_vault 成功后进 grant 名单与 recent_vaults，后续打开照常走历史名单。
    state::set_picked_root(handle, &dst.to_string_lossy().as_ref());
    Ok(dst.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn load_sample_library(handle: tauri::AppHandle) -> Result<String, String> {
    let h = handle.clone();
    state::blocking(handle, move |_app| load_sample(&h)).await
}

#[tauri::command]
pub async fn recreate_note(handle: tauri::AppHandle, root: String, target: String) -> Result<String, String> {
    state::authorize_root(&handle, &root)?;
    state::blocking(handle, move |app| recreate(app, &root, &target)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::note_info;
    use crate::util::test_dir;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    #[test]
    fn copy_dir_all_copies_tree_recursively() {
        let dir = test_dir("copy-dir-all");
        let src = dir.join("src");
        write(&src, "a.md", "# 甲\n");
        write(&src, "sub/b.md", "# 乙\n");
        let dst = dir.join("dst");
        copy_dir_all(&src, &dst).unwrap();
        assert_eq!(fs::read_to_string(dst.join("a.md")).unwrap(), "# 甲\n");
        assert_eq!(fs::read_to_string(dst.join("sub/b.md")).unwrap(), "# 乙\n");
        // 幂等：重复复制（同名文件覆盖）不报错
        write(&src, "a.md", "# 甲改\n");
        copy_dir_all(&src, &dst).unwrap();
        assert_eq!(fs::read_to_string(dst.join("a.md")).unwrap(), "# 甲改\n", "同名文件覆盖");
    }

    fn write(root: &Path, rel: &str, content: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn root_of(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    fn note_id(app: &App, root: &str, rel: &str) -> Option<i64> {
        app.db()
            .with(root, |c| c.query_row("SELECT id FROM notes WHERE path=?1", [rel], |r| r.get(0)).optional())
            .unwrap()
    }

    /// 发出的事件序列，形如 `vault-index-progress 5/5`
    fn events(app: &App) -> Vec<String> {
        app.events()
            .into_iter()
            .map(|(name, e)| match e.done {
                Some(done) => format!("{name} {done}/{}", e.total.unwrap_or(0)),
                None => name,
            })
            .collect()
    }

    #[test]
    fn rewrite_keeps_alias_anchor_and_unrelated_links() {
        let src = "[[Old]] [[Old|别名]] [[Old#标题]] [[a/b/Old#标题|别名]] [[Old.md#x|y]] [[Old2]] [[ a/b/Old ]] [[Other]]";
        let out = rewrite_links_in(src, "a/b/Old", "c/d/New", true).unwrap();
        assert_eq!(
            out,
            "[[New]] [[New|别名]] [[New#标题]] [[c/d/New#标题|别名]] [[New.md#x|y]] [[Old2]] [[ c/d/New ]] [[Other]]"
        );
        assert_eq!(rewrite_links_in("[[Old2]] [[Other]]", "a/b/Old", "c/d/New", true), None);
        // 目标里 .md 与 # 前后的空白原样保留
        let spaced = rewrite_links_in("[[ Old.md ]] [[Old #x]] [[\tOld\t]]", "Old", "New", true).unwrap();
        assert_eq!(spaced, "[[ New.md ]] [[New #x]] [[\tNew\t]]");
        // 只挪目录：按完整路径写的链接跟着改，按文件名写的不动
        let moved = rewrite_links_in("[[a/b/Old]] [[Old]]", "a/b/Old", "z/Old", true).unwrap();
        assert_eq!(moved, "[[z/Old]] [[Old]]");
        // 同名笔记不止一篇、[[Old]] 指向别的笔记：按文件名写的不动，只有按完整路径写的才改
        let kept = rewrite_links_in("[[Old]] [[a/b/Old]]", "a/b/Old", "c/d/New", false).unwrap();
        assert_eq!(kept, "[[Old]] [[c/d/New]]");
        assert_eq!(rewrite_links_in("[[Old]]", "a/b/Old", "c/d/New", false), None);
    }

    /// ADR-058：行内 md 链接随改名重写且保持原语法（不转成 wiki），文字 / 锚点 / 标题串原样保留
    #[test]
    fn rewrite_md_links_in_place_keeping_their_shape() {
        // 基本形 + 标题串 + 编码目标；wiki 与 md 混排时各自保持语法
        let src = "[文字](Old.md) [带标题](Old.md \"标题\") [[Old]] [文字2](Old2.md)";
        let out = rewrite_links_in(src, "Old", "New", true).unwrap();
        assert_eq!(out, "[文字](New.md) [带标题](New.md \"标题\") [[New]] [文字2](Old2.md)");
        // 路径形：按完整路径写的 md 链接跟自己的目标走（与 wiki 同语义；指向别篇的不动）
        assert_eq!(rewrite_links_in("[参](a/b/Old.md#标题)", "Old", "New", true), None);
        assert_eq!(rewrite_links_in("[参](a/b/Old.md#标题)", "a/b/Old", "c/d/New", true).unwrap(), "[参](c/d/New.md#标题)");
        // 图片与排除目标不动；无关链接不动返回 None
        assert_eq!(rewrite_links_in("![占位](Old.md) [图](img.png) [外部](https://x/Old.md)", "Old", "New", true), None);
        // 文件名带空格：改写后重新编码，解析回来同形
        let spaced = rewrite_links_in("[文字](Old%20Name.md)", "Old Name", "New", true).unwrap();
        assert_eq!(spaced, "[文字](New.md)");
        // 只挪目录：按完整路径写的 md 链接跟着改，按文件名写的不动
        let moved = rewrite_links_in("[a](x/Old.md) [b](Old.md)", "x/Old", "z/Old", true).unwrap();
        assert_eq!(moved, "[a](z/Old.md) [b](Old.md)");
        // 同名歧义：rename_stem=false 时按文件名写的 md 链接不动
        assert_eq!(rewrite_links_in("[a](Old.md)", "x/Old", "z/New", false), None);
        // 中文路径混排 wiki 与 md，逐个按原语法改写
        let mixed = "[甲](目录/Old.md) [[目录/Old#标|别]]";
        let out = rewrite_links_in(mixed, "目录/Old", "目录/New", true).unwrap();
        assert_eq!(out, "[甲](目录/New.md) [[目录/New#标|别]]");
    }

    #[test]
    fn rename_leaves_same_name_links_pointing_to_another_note() {
        let dir = test_dir("rename-dup");
        let root = root_of(&dir);
        write(&dir, "a/Old.md", "# 甲\n");
        write(&dir, "x/Old.md", "# 乙\n");
        write(&dir, "src.md", "# 源\n[[Old]]\n");
        write(&dir, "path.md", "# 路径\n[[x/Old]]\n");
        let app = App::new();
        // 先入库 a/Old：此后 [[Old]] 都解析到它
        let scan = |rel: &str| index::stat(&dir, rel).unwrap();
        index::run(&app, &root, &[scan("a/Old.md")], &[], None).unwrap();
        index::run(&app, &root, &[scan("x/Old.md"), scan("src.md"), scan("path.md")], &[], None).unwrap();
        let forwards = |rel: &str| {
            note_info(&app, &root, rel).unwrap().forward.iter().map(|r| r.path.clone()).collect::<Vec<_>>()
        };
        assert_eq!(forwards("src.md"), ["a/Old.md"]);

        // 改另一篇的文件名：[[Old]] 指的是 a/Old，不动；[[x/Old]] 按完整路径写，跟着改
        let res = rename(&app, &root, "x/Old.md", "x/New.md").unwrap();
        assert_eq!(res.rewritten, 1);
        assert_eq!(fs::read_to_string(dir.join("src.md")).unwrap(), "# 源\n[[Old]]\n");
        assert_eq!(fs::read_to_string(dir.join("path.md")).unwrap(), "# 路径\n[[x/New]]\n");

        // 再改 [[Old]] 解析到的那一篇：跟着改
        let res = rename(&app, &root, "a/Old.md", "a/Final.md").unwrap();
        assert_eq!(res.rewritten, 1);
        assert_eq!(fs::read_to_string(dir.join("src.md")).unwrap(), "# 源\n[[Final]]\n");
    }

    #[test]
    fn moving_a_file_keeps_stem_links_and_does_not_rewrite_sources() {
        let dir = test_dir("rename-move");
        let root = root_of(&dir);
        write(&dir, "a/Old.md", "# 甲\n");
        write(&dir, "src.md", "# 源\n[[Old]]\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let before = fs::metadata(dir.join("src.md")).unwrap().modified().unwrap();

        let res = rename(&app, &root, "a/Old.md", "z/Old.md").unwrap();
        assert_eq!(res.rewritten, 0, "只挪目录：[[Old]] 的文字没变，不重写源文件");
        assert_eq!(fs::metadata(dir.join("src.md")).unwrap().modified().unwrap(), before);
        assert_eq!(note_info(&app, &root, "z/Old.md").unwrap().backlinks.len(), 1, "链接仍然接得上");
        assert!(app.events().is_empty(), "没有改写源文件就不发文件变化事件");
    }

    /// F4-B3-01/02：删除有反链的目标 → 删除前快照保留、指向它的链接悬空（外链区与图谱可见）、恢复后自愈
    #[test]
    fn trash_snapshots_and_leaves_links_dangling_then_self_heals() {
        let dir = test_dir("trash-dangling");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n[[乙]] [[b#标题|别名]]\n");
        write(&dir, "b.md", "# 乙\n\n正文\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        assert_eq!(note_info(&app, &root, "b.md").unwrap().backlinks.len(), 1);
        // 删除前：[[乙]]（H1 形）与 [[b#标题|别名]]（路径形）解析到同一篇，只算一条
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(fwd.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["b.md"], "同一目标的两种写法只算一条");

        trash(&app, &root, "b.md").unwrap();
        assert!(!dir.join("b.md").exists());
        assert!(dir.join(".trash").join("b.md").exists(), "文件进了回收站");
        let snap = app
            .db()
            .with(&root, |c| {
                c.query_row(
                    "SELECT kind, content FROM versions WHERE note_path='b.md' ORDER BY id DESC LIMIT 1",
                    [],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
            })
            .unwrap();
        assert_eq!(snap, ("删除前".into(), "# 乙\n\n正文\n".into()), "删除前自动快照保留");

        // 悬空态：别名 / 锚点随链接行保留，外链按目标文本展示（每种写法各一条，与 Obsidian 一致；
        // 这样「一键重建」按文本新建后，H1 / 路径两种写法都能重新解析），图谱里有悬空节点与边
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(
            fwd.iter().map(|r| (r.path.as_str(), r.dangling)).collect::<Vec<_>>(),
            [("b", true), ("乙", true)],
            "解析不到的目标按文本追加，全部悬空"
        );
        let g = crate::graph::graph(&app, &root).unwrap();
        let dangling = g.nodes.iter().filter(|n| n.dangling).cloned().collect::<Vec<_>>();
        assert_eq!(dangling.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), ["b", "乙"]);
        assert_eq!(g.edges.len(), 2, "甲 → 两个悬空节点的边保留");

        // 恢复自愈（B3-03）：从 .trash 移回，下次同步反链与图谱自动接回
        fs::rename(dir.join(".trash").join("b.md"), dir.join("b.md")).unwrap();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(fwd.iter().map(|r| (r.path.as_str(), r.dangling)).collect::<Vec<_>>(), [("b.md", false)]);
        assert_eq!(note_info(&app, &root, "b.md").unwrap().backlinks.len(), 1, "反链自动接回");
    }

    /// F4-B3-04：点击悬空链接一键重建——按目标文本新建笔记，原链接恢复语义，反链计数更新
    #[test]
    fn recreate_rebuilds_note_and_relinks() {
        let dir = test_dir("recreate");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n[[乙]]\n");
        write(&dir, "c.md", "# 丙源\n\n[[g/丙]]\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        assert!(note_info(&app, &root, "a.md").unwrap().forward.iter().all(|r| r.dangling));

        let rel = recreate(&app, &root, "乙").unwrap();
        assert_eq!(rel, "乙.md");
        assert_eq!(fs::read_to_string(dir.join("乙.md")).unwrap(), "# 乙\n\n");
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(fwd.iter().map(|r| (r.path.as_str(), r.dangling)).collect::<Vec<_>>(), [("乙.md", false)]);
        assert_eq!(note_info(&app, &root, "乙.md").unwrap().backlinks.len(), 1, "反链计数恢复");

        // 按路径写的链接：父目录自动创建
        let rel = recreate(&app, &root, "g/丙").unwrap();
        assert_eq!(rel, "g/丙.md");
        assert!(dir.join("g").join("丙.md").exists());
        assert_eq!(note_info(&app, &root, "c.md").unwrap().forward[0].path, "g/丙.md");

        assert!(recreate(&app, &root, "乙").is_err(), "已存在：拒绝，不覆盖");
        assert!(recreate(&app, &root, "../outside").is_err(), "不能建到库外");
        assert!(recreate(&app, &root, "  ").is_err());
    }

    /// F3（架构审阅 S2/S11）：改名改写反链走与普通保存同一写盘入口——哈希比对、原子写、覆盖前快照
    #[test]
    fn rename_rewrite_uses_the_save_protocol() {
        let dir = test_dir("rewrite-save");
        let root = root_of(&dir);
        write(&dir, "a/Old.md", "# 旧\n");
        // CRLF 行尾的源文件：改写后行尾保持
        write(&dir, "src.md", "# 源\r\n\r\n[[Old]]\r\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();

        let res = rename(&app, &root, "a/Old.md", "a/New.md").unwrap();
        assert_eq!(res.rewritten, 1);
        assert_eq!(
            fs::read_to_string(dir.join("src.md")).unwrap(),
            "# 源\r\n\r\n[[New]]\r\n",
            "改写后的内容落盘且保持原行尾"
        );
        let snaps: i64 = app
            .db()
            .with(&root, |c| {
                c.query_row("SELECT COUNT(*) FROM versions WHERE note_path='src.md' AND kind='自动'", [], |r| r.get(0))
            })
            .unwrap();
        assert!(snaps >= 1, "改写前有覆盖前自动快照");
    }

    /// 大库行为回归（打磨轮 C 档）：随包示例库（38 篇互链笔记）整链路——打开、搜索、图谱、
    /// 局部图谱、改名、保存、AI 切片与改名后的向量保留。资源从仓库 `resources/sample-library`
    /// 复制到隔离临时目录，动的全是副本。
    #[test]
    fn sample_library_full_chain_on_an_isolated_copy() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/sample-library");
        let dir = test_dir("sample-library-chain");
        copy_dir_all(&src, &dir).unwrap();
        let root = root_of(&dir);
        let app = App::new();

        // 打开：38 篇全部交给后台索引
        let opened = open_with_job(&app, &root).unwrap();
        assert_eq!((opened.result.metas.len(), opened.result.indexing), (38, 38));
        opened.job.unwrap().join().unwrap();

        // 搜索
        let hits = crate::search::find(&app, &root, "反向链接").unwrap();
        assert!(hits.iter().any(|h| h.path == "双链与图谱/双链入门.md"), "{:?}", hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>());

        // 图谱与局部图谱
        let g = crate::graph::graph(&app, &root).unwrap();
        assert!(g.edges.len() >= 20, "示例库互链丰富：{} 条边", g.edges.len());
        let local = app
            .db()
            .with_read(&root, |c| crate::graph::local_graph(c, "双链与图谱/双链入门.md", crate::graph::DEFAULT_DEPTH, crate::graph::DEFAULT_MAX))
            .unwrap()
            .unwrap();
        assert!(local.nodes.len() >= 2, "局部图谱有邻居：{}", local.nodes.len());

        // AI 切片落库（检索的第一步）
        app.db().with(&root, |c| crate::ai::store::sync_stale(c, &|t| app.tokenizer().tokenize(t))).unwrap();
        let chunk_rows = |sql: &str| -> i64 {
            app.db().with(&root, |c| c.query_row(sql, [], |r| r.get::<_, i64>(0))).unwrap()
        };
        let before = chunk_rows("SELECT COUNT(*) FROM chunks WHERE doc_path = '双链与图谱/双链入门.md'");
        assert!(before > 0);

        // 改名：链接改写、衍生表一致（C3/C4）
        let res = rename(&app, &root, "双链与图谱/双链入门.md", "双链与图谱/双链是什么.md").unwrap();
        assert!(res.rewritten >= 1, "指向它的双链被改写：{}", res.rewritten);
        let leftover = index::scan(Path::new(&root))
            .into_iter()
            .filter(|f| match notes::read_text(&f.full) {
                Ok(text) => text.content.contains("[[双链入门]]") || text.content.contains("[[双链与图谱/双链入门"),
                Err(_) => false,
            })
            .count();
        assert_eq!(leftover, 0, "全库不再有指向旧路径的链接");
        assert_eq!(
            chunk_rows("SELECT COUNT(*) FROM chunks WHERE doc_path = '双链与图谱/双链是什么.md'"),
            before,
            "切片跟着新路径"
        );
        assert_eq!(
            chunk_rows("SELECT COUNT(*) FROM chunks WHERE doc_path = '双链与图谱/双链入门.md'"),
            0,
            "不留旧路径的切片"
        );
        assert!(
            !note_info(&app, &root, "双链与图谱/双链是什么.md").unwrap().backlinks.is_empty(),
            "反链按 id 接得上（同一篇源笔记的多种写法按笔记去重，可以少于改写文件数）"
        );

        // 保存协议照常（读 → 改 → 带哈希写回）
        let read = notes::read(&root, "双链与图谱/双链是什么.md").unwrap();
        let saved = notes::save(
            &app,
            &root,
            "双链与图谱/双链是什么.md",
            &format!("{}\n\n追加一段。\n", read.content),
            Some(&read.hash),
            Some("自动"),
        )
        .unwrap();
        assert!(!saved.conflict);
    }

    #[test]
    fn tree_puts_dirs_first_then_sorts_by_name() {
        let dir = test_dir("tree");
        write(&dir, "zeta.md", "");
        write(&dir, "b/2.md", "");
        write(&dir, "A/1.md", "");
        write(&dir, "a.md", "");
        write(&dir, "empty/.keep", "");
        write(&dir, ".hidden/x.md", "");
        write(&dir, "node_modules/x.md", "");
        write(&dir, "b/image.png", "");
        // 单层游标（懒树协议）：根层一次一层，任何节点都不带 children（s23b 与 sidecar 同合同）
        let layer = children(&root_of(&dir), "", &["image".to_string()]).unwrap();
        let names: Vec<&str> = layer.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["A", "b", "empty", "a.md", "zeta.md"], "目录在前，各组按名排序；空目录也显示");
        assert!(layer.iter().all(|n| n.children.is_none()), "单层语义：目录不递归（children 恒 None）");
        let sub = children(&root_of(&dir), "b", &["image".to_string()]).unwrap();
        let sub_names: Vec<&str> = sub.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(sub_names, ["2.md", "image.png"], "子层拉取：md + 启用的可见类型");
        assert!(children(&root_of(&dir), "empty", &[]).unwrap().is_empty(), "空目录返回空层");
    }

    /// 六项打磨 2026-12-06：可见类型只进树展示——md 永远可见；未启用类型不出现；索引仍 md-only
    #[test]
    fn visible_types_appear_in_tree_only() {
        let dir = test_dir("visible-types");
        let root = root_of(&dir);
        write(&dir, "img.png", "");
        write(&dir, "doc.docx", "");
        write(&dir, "note.txt", "");
        write(&dir, "book.pdf", "");
        write(&dir, "sheet.xlsx", "");
        write(&dir, "slide.pptx", "");
        write(&dir, "page.md", "");

        let defaults = ["image".to_string(), "pdf".to_string(), "txt".to_string()];
        // 单层游标（fixture 都在库根，文件是顶层节点；排序目录在前但本库无目录）
        let paths = |v: &[String]| -> Vec<String> {
            let mut files: Vec<String> = children(&root, "", v).unwrap().into_iter().map(|n| n.path).collect();
            files.sort();
            files
        };
        assert_eq!(paths(&defaults), ["book.pdf", "img.png", "note.txt", "page.md"], "默认档：图片/pdf/txt/md 可见，docx/xlsx/pptx 不见");
        let all = ["image".to_string(), "pdf".to_string(), "txt".to_string(), "docx".to_string(), "xlsx".to_string()];
        let got = paths(&all);
        assert!(got.contains(&"doc.docx".to_string()) && got.contains(&"sheet.xlsx".to_string()), "勾选 docx/xlsx 后可见：{got:?}");
        assert!(!got.iter().any(|p| p.contains(".pptx")), "pptx 不在枚举，永不显示");
        // 索引 / 搜索仍 md-only：png 存在且被一篇 md 引用也不进库
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        let metas = index::list_notes(app.db(), &root).unwrap();
        assert_eq!(metas.iter().map(|m| m.path.as_str()).collect::<Vec<_>>(), ["page.md"], "索引只收 md");
        let hits = crate::search::find(&app, &root, "png").unwrap();
        assert!(hits.is_empty(), "搜索不收非 md");
    }

    /// 预览只读通道：启用类型放行、未启用拒绝、越界与大小上限拦截
    #[test]
    fn read_visible_follows_enabled_types_and_caps() {
        use base64::Engine as _;
        let dir = test_dir("read-visible");
        let root = root_of(&dir);
        write(&dir, "img.png", "png字节");
        write(&dir, "doc.docx", "docx字节");
        write(&dir, "页.md", "# md\n");
        let defaults = ["image".to_string(), "pdf".to_string(), "txt".to_string()];

        let f = read_visible(&root, "img.png", &defaults).unwrap();
        assert_eq!((f.kind.as_str(), f.mime.as_str()), ("image", "image/png"));
        assert_eq!(String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&f.data).unwrap()).unwrap(), "png字节");
        assert!(read_visible(&root, "doc.docx", &defaults).is_err(), "未启用类型拒绝");
        assert!(read_visible(&root, "页.md", &defaults).is_err(), "md 走 read_note，不进预览通道");
        assert!(read_visible(&root, "../outside.png", &defaults).is_err(), "越界被 safe_join 拒绝");
        assert!(read_visible(&root, "没有.png", &defaults).is_err());

        // 大小上限 20MB
        let big = dir.join("big.png");
        std::fs::write(&big, vec![0u8; (VISIBLE_READ_CAP + 1) as usize]).unwrap();
        let e = read_visible(&root, "big.png", &defaults).unwrap_err();
        assert!(e.contains("20MB"), "{e}");
    }

    /// 永久删除（删除方式=permanent）：物理消失、无 .trash 残留、索引行清理；目录递归
    #[test]
    fn delete_permanent_removes_without_trash() {
        let dir = test_dir("delete-permanent");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n[[乙]]\n");
        write(&dir, "乙.md", "# 乙\n\n正文\n");
        write(&dir, "pics/x.png", "");
        write(&dir, "pics/y.md", "# y\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();

        delete_permanent(&app, &root, "乙.md").unwrap();
        assert!(!dir.join("乙.md").exists(), "文件物理消失");
        assert!(!dir.join(".trash").exists(), "不经过 .trash");
        assert!(index::list_notes(app.db(), &root).unwrap().iter().all(|m| m.path != "乙.md"), "索引行清理");
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert!(fwd.iter().all(|r| r.dangling), "指向它的链接悬空");

        delete_permanent(&app, &root, "pics").unwrap();
        assert!(!dir.join("pics").exists(), "目录递归删除");
        assert!(index::list_notes(app.db(), &root).unwrap().iter().all(|m| m.path != "pics/y.md"));
        assert!(delete_permanent(&app, &root, "乙.md").is_err(), "已不存在：拒绝");
        assert!(delete_permanent(&app, &root, "../outside.md").is_err(), "越界拒绝");
    }

    #[test]
    fn open_returns_metas_then_indexes_in_background() {
        let dir = test_dir("open");
        let root = root_of(&dir);
        for i in 0..5 {
            write(&dir, &format!("n{i}.md"), &format!("# 笔记 {i}\n\n[[笔记 0]] #t{}\n", i % 2));
        }
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        assert_eq!(first.result.indexing, 5, "全部交给后台");
        let titles: Vec<&str> = first.result.metas.iter().map(|m| m.title.as_str()).collect();
        let mut sorted = titles.clone();
        sorted.sort_unstable();
        assert_eq!(sorted, ["n0", "n1", "n2", "n3", "n4"], "返回时标题已取出 = 文件名");
        assert!(
            first
                .result
                .metas
                .windows(2)
                .all(|w| w[0].updated_at > w[1].updated_at || (w[0].updated_at == w[1].updated_at && w[0].path < w[1].path)),
            "按 updated_at 倒序"
        );
        first.job.unwrap().join().unwrap();
        assert_eq!(
            events(&app),
            ["vault-index-progress 0/5", "vault-index-progress 5/5", "vault-index-done"],
            "后台索引开始即报 0/n（状态栏只由事件驱动），逐批更新，最后发完成"
        );

        let n1 = note_info(&app, &root, "n1.md").unwrap();
        assert_eq!(n1.forward.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["n0.md"]);
        assert_eq!(note_info(&app, &root, "n0.md").unwrap().backlinks.len(), 4, "指向自己的链接不算反链");

        // 删掉两个文件再打开：清单只剩 3 篇，库里的旧行被清掉
        fs::remove_file(dir.join("n3.md")).unwrap();
        fs::remove_file(dir.join("n4.md")).unwrap();
        let second = open_with_job(&app, &root).unwrap();
        assert_eq!((second.result.metas.len(), second.result.indexing), (3, 0));
        second.job.unwrap().join().unwrap();
        assert_eq!(index::list_notes(app.db(), &root).unwrap().len(), 3);
        assert_eq!(events(&app).len(), 4, "只有文件消失要清理时不发进度，仍发一次完成");
    }

    #[test]
    fn sync_indexes_small_change_sets_inline() {
        let dir = test_dir("sync");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n[[乙]]\n");
        let app = App::new();
        let res = sync(&app, &root).unwrap();
        assert_eq!(res.upserted.len(), 1);
        assert_eq!(res.upserted[0].title, "a");
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(fwd.iter().map(|r| r.dangling).collect::<Vec<_>>(), [true], "目标「乙」还不存在：悬空");

        write(&dir, "b.md", "# 乙\n");
        assert_eq!(sync(&app, &root).unwrap().upserted.len(), 1);
        assert_eq!(note_info(&app, &root, "b.md").unwrap().backlinks.len(), 1, "新文件出现后，此前的待解析链接接上");
        let fwd = note_info(&app, &root, "a.md").unwrap().forward;
        assert_eq!(fwd.iter().map(|r| (r.path.as_str(), r.dangling)).collect::<Vec<_>>(), [("b.md", false)]);
        assert!(sync(&app, &root).unwrap().upserted.is_empty());
        assert!(app.events().is_empty(), "变化很少时同步当场索引完，不发事件");
    }

    #[test]
    fn sync_hands_large_change_sets_to_the_background() {
        let dir = test_dir("sync-bg");
        let root = root_of(&dir);
        for i in 0..SYNC_INLINE_MAX + 1 {
            write(&dir, &format!("n{i}.md"), &format!("# 笔记 {i}\n"));
        }
        let app = App::new();
        let res = sync(&app, &root).unwrap();
        assert_eq!(res.upserted.len(), SYNC_INLINE_MAX + 1, "后台路径回增量：本轮全部新增路径");
        assert!(res.removed.is_empty());
        let deadline = Instant::now() + Duration::from_secs(60);
        while index::list_notes(app.db(), &root).unwrap().len() < SYNC_INLINE_MAX + 1 {
            assert!(Instant::now() < deadline, "后台索引没有完成");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// 容量门③（增量扫描）：增/改/删/重命名四形态全检出；未变文件在快照命中时零重解
    #[test]
    fn incremental_open_detects_all_four_kinds_and_skips_unchanged_files() {
        let dir = test_dir("incremental-open");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n[[乙]]\n");
        write(&dir, "b.md", "# 乙\n");
        write(&dir, "sub/c.md", "# 丙\n");
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        assert_eq!(first.result.indexing, 3, "首开无快照：全量回落进后台");
        first.job.unwrap().join().unwrap();
        let indexed = app.tokenizer().tokenized.load(Ordering::Relaxed);
        assert_eq!(indexed, 3);

        // 暖开：无变化不派任务、不分词
        let warm = open_with_job(&app, &root).unwrap();
        assert!(warm.job.is_none(), "快照命中且无变化：不派任务");
        assert_eq!(warm.result.metas.len(), 3);
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), indexed, "未变零重解");

        // 四形态：增（d）、改（b）、删（sub/c）、外部重命名（a→a2 = 旧路径删 + 新路径增）
        write(&dir, "d.md", "# 丁\n");
        write(&dir, "b.md", "# 乙改\n\n内容不同\n");
        fs::remove_file(dir.join("sub/c.md")).unwrap();
        fs::rename(dir.join("a.md"), dir.join("a2.md")).unwrap();

        let second = open_with_job(&app, &root).unwrap();
        assert_eq!(second.result.indexing, 3, "增/改/重命名三项进索引，删除走 stale 清行");
        second.job.unwrap().join().unwrap();
        let mut paths: Vec<String> = second.result.metas.iter().map(|m| m.path.clone()).collect();
        paths.sort();
        assert_eq!(paths, ["a2.md", "b.md", "d.md"]);
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), indexed + 3);
        assert!(note_id(&app, &root, "sub/c.md").is_none(), "删除的行被清掉");
        assert!(note_id(&app, &root, "a.md").is_none(), "改名旧路径的行被清掉");
        assert!(note_id(&app, &root, "a2.md").is_some() && note_id(&app, &root, "d.md").is_some());

        // 变化已入快照：再开仍零重解
        let third = open_with_job(&app, &root).unwrap();
        assert!(third.job.is_none());
        assert_eq!(third.result.metas.len(), 3);
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), indexed + 3, "第三轮仍零重解");
    }

    /// 容量门③（快照损坏回落全量）：任何一行解析失败都整份作废，回落 index::plan 语义，
    /// 清单与索引不缺不漏；收口后快照恢复可用
    #[test]
    fn corrupt_snapshot_falls_back_to_full_scan() {
        let dir = test_dir("snapshot-corrupt");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        write(&dir, "b.md", "# 乙\n");
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        first.job.unwrap().join().unwrap();

        // 破坏快照：一条长度不对的合法行 + 一条截断残行（旧 v1 头本身也让 v2 加载失败）
        fs::write(snapshot_path(&root), "v2\n0\t0\t0\t0\ta.md\t甲\n{\"trunc").unwrap();
        let second = open_with_job(&app, &root).unwrap();
        assert_eq!(second.result.metas.len(), 2, "损坏回落全量，清单完整");
        assert_eq!(second.result.indexing, 0, "磁盘与行都无变化：不重索引");
        if let Some(job) = second.job {
            job.join().unwrap();
        }

        let warm = open_with_job(&app, &root).unwrap();
        assert!(warm.job.is_none(), "收口已重建可用快照");
        assert_eq!(warm.result.metas.len(), 2);
    }

    /// 容量门③（mtime 粒度陷阱）：同毫秒内改写使 mtime 毫位不动时，size 差异仍要检出
    /// （双验口径：mtime 或 size 任一不等即候选）
    #[test]
    fn same_millisecond_rewrite_is_caught_by_size_check() {
        let dir = test_dir("snapshot-size-check");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n\n正文长一点好区分大小\n");
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        first.job.unwrap().join().unwrap();

        write(&dir, "a.md", "短");
        let second = open_with_job(&app, &root).unwrap();
        assert_eq!(second.result.indexing, 1, "size+mtime 双验：同毫秒改写也检出");
        second.job.unwrap().join().unwrap();
        assert_eq!(index::list_notes(app.db(), &root).unwrap()[0].size, 3, "行 stat 已刷新");
    }

    /// 容量门③（行数对账）：库里指向已消失文件的幽灵行（外部流程写库没走应用）
    /// 在下一轮开库被清掉——清单不再出现打不开的笔记
    #[test]
    fn ghost_rows_are_reconciled_away_on_open() {
        let dir = test_dir("snapshot-ghost");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        first.job.unwrap().join().unwrap();

        app.db()
            .with(&root, |c| {
                c.execute(
                    "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
                     VALUES ('ghost.md', 'ghost', 0, 0, '', 0, 0, '', '', '', 1)",
                    [],
                )
            })
            .unwrap();

        let second = open_with_job(&app, &root).unwrap();
        assert!(second.job.is_none(), "磁盘无变化：对账在返回前内联完成");
        assert!(note_id(&app, &root, "ghost.md").is_none(), "幽灵行被对账清掉");
        assert_eq!(second.result.metas.len(), 1);
    }

    /// 容量门④（开库异步化）：摘要立即返回（行态近似 + scan_in_progress），扫描后台单飞，
    /// 完成发 vault-scan-done 真值摘要 + 既有 progress/done 事件，行/快照收口一致；暖开零重解
    #[test]
    fn open_returns_summary_immediately_and_scans_in_background() {
        let dir = test_dir("open-async");
        let root = root_of(&dir);
        write(&dir, "b.md", "# 乙\n");
        std::thread::sleep(Duration::from_millis(60)); // mtime 拉开：a.md 稳为 updated_at 最新
        write(&dir, "a.md", "# 甲\n");
        let app = App::new();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, serde_json::Value)>::new()));
        let sink = seen.clone();
        app.set_event_sink(std::sync::Arc::new(move |name, value| {
            sink.lock().unwrap().push((name.to_string(), value.clone()));
        }));

        let first = open(&app, &root).unwrap();
        if first.scan_in_progress {
            assert_eq!((first.notes, first.indexing), (0, 0), "冷库摘要 = 行态近似（0 行）");
            assert!(first.latest.is_none(), "冷库无行，latest 未知");
        } else {
            // --release/高负载机器上后台扫描可能在 open 返回前完成：真值直接落摘要（契约兼容）
            assert_eq!(first.notes, 2, "扫描已即时完成 → 真值行数");
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        while app.scan_in_flight(&root) {
            assert!(Instant::now() < deadline, "后台扫描没有完成");
            std::thread::sleep(Duration::from_millis(10));
        }
        // end_scan 在 scan-done 之后：单飞权释放即事件已在
        let (_, done) = seen.lock().unwrap().iter().find(|(n, _)| n == "vault-scan-done").expect("scan-done 事件").clone();
        assert_eq!(done["notes"], serde_json::json!(2), "真值摘要带行数");
        assert_eq!(done["root"], serde_json::json!(root));
        assert_eq!(done["latest"]["path"], "a.md", "真值摘要带最新一篇");
        assert_eq!(
            events(&app),
            ["vault-index-progress 0/2", "vault-index-progress 2/2", "vault-index-done"],
            "既有事件管线照发"
        );
        assert_eq!(index::list_notes(app.db(), &root).unwrap().len(), 2, "行已收口");

        // 暖开：同样后台扫描（零重解），无事可索引也发 scan-done，但不发 index 事件
        let tokenized = app.tokenizer().tokenized.load(Ordering::Relaxed);
        let warm = open(&app, &root).unwrap();
        assert!(warm.scan_in_progress);
        assert_eq!(warm.notes, 2, "暖开摘要 = 行态真值");
        while app.scan_in_flight(&root) {
            assert!(Instant::now() < deadline, "暖开扫描没有完成");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), tokenized, "未变零重解");
        assert_eq!(events(&app).len(), 3, "无事可索引不发 index 事件");
        assert_eq!(seen.lock().unwrap().iter().filter(|(n, _)| n == "vault-scan-done").count(), 2);
    }

    /// 容量门④（单飞）：同一库扫描在途时重复 open 不叠加——只回摘要，不派第二个扫描
    #[test]
    fn repeated_open_while_scan_in_flight_does_not_stack() {
        let dir = test_dir("open-single-flight");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        write(&dir, "b.md", "# 乙\n");
        let app = App::new();
        assert!(app.begin_scan(&root), "占住单飞权（模拟首轮扫描在途）");
        let second = open(&app, &root).unwrap();
        assert!(second.scan_in_progress);
        assert!(app.scan_in_flight(&root), "重复 open 未抢走/未新增扫描");
        std::thread::sleep(Duration::from_millis(200));
        assert!(app.scan_in_flight(&root), "没有第二个扫描在跑（在跑的话守卫已被收口清掉）");
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), 0, "在途期间不索引");

        // 释放后开库恢复扫描能力，正常收口
        app.end_scan(&root);
        let third = open(&app, &root).unwrap();
        assert!(third.scan_in_progress);
        let deadline = Instant::now() + Duration::from_secs(30);
        while app.scan_in_flight(&root) {
            assert!(Instant::now() < deadline, "释放后的扫描没有完成");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(index::list_notes(app.db(), &root).unwrap().len(), 2);
    }

    /// 容量门④（中途关库恢复）：扫描在途时「关库」（进程退出 = 线程随之消失）不写半份快照、
    /// 半途行变更不损语义——快照仍是旧态；下次开库重扫把变化全量检出并收口
    #[test]
    fn interrupted_scan_leaves_snapshot_stale_and_next_open_recovers() {
        let dir = test_dir("open-interrupted");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        write(&dir, "b.md", "# 乙\n");
        let app = App::new();
        let first = open_with_job(&app, &root).unwrap();
        first.job.unwrap().join().unwrap();
        let stale = fs::read_to_string(snapshot_path(&root)).unwrap();

        write(&dir, "a.md", "# 甲改\n");
        write(&dir, "c.md", "# 丙\n");
        // 占住单飞权（模拟在途扫描未完成即退出：线程被杀不留快照、不留守卫）
        assert!(app.begin_scan(&root));
        assert_eq!(fs::read_to_string(snapshot_path(&root)).unwrap(), stale, "半途退出不写快照");
        app.end_scan(&root);

        // 下次开库：重扫全量检出（a 改 + c 增）并收口
        let again = open(&app, &root).unwrap();
        assert!(again.scan_in_progress);
        let deadline = Instant::now() + Duration::from_secs(30);
        while app.scan_in_flight(&root) {
            assert!(Instant::now() < deadline, "重扫没有完成");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(note_id(&app, &root, "c.md").is_some(), "新增文件入库");
        let body: String = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT body FROM notes WHERE path='a.md'", [], |r| r.get(0)))
            .unwrap();
        assert!(body.contains("甲改"), "改动文件重索引（标题恒为文件名，看正文口径）");
        let snap = fs::read_to_string(snapshot_path(&root)).unwrap();
        assert_ne!(snap, stale, "收口后快照更新");
        assert!(snap.contains("c.md"));
    }


    /// C3（S1/S2）：改名的单个事务覆盖全部衍生表——改名后 chunks / chunk_docs / 反链 / FTS / 版本全一致
    #[test]
    fn rename_updates_every_derived_table() {
        let dir = test_dir("rename-derived");
        let root = root_of(&dir);
        write(&dir, "a/Old.md", "# 旧\n\n检索正文甲。\n");
        write(&dir, "src.md", "# 源\n\n[[a/Old]]\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        // AI 切片落库（生产由检索 / 后台索引触发）
        app.db().with(&root, |c| crate::ai::store::sync_stale(c, &|t| app.tokenizer().tokenize(t))).unwrap();
        let counts = |sql: &str| -> i64 {
            app.db().with(&root, |c| c.query_row(sql, [], |r| r.get::<_, i64>(0))).unwrap()
        };
        let before = counts("SELECT COUNT(*) FROM chunks WHERE doc_path = 'a/Old.md'");
        assert_eq!(before, 1);

        rename(&app, &root, "a/Old.md", "b/New.md").unwrap();
        assert_eq!(counts("SELECT COUNT(*) FROM chunks WHERE doc_path = 'b/New.md'"), before, "切片跟着新路径");
        assert_eq!(counts("SELECT COUNT(*) FROM chunks WHERE doc_path = 'a/Old.md'"), 0, "不留旧路径的切片");
        assert_eq!(counts("SELECT COUNT(*) FROM chunk_docs WHERE doc_path = 'b/New.md'"), 1, "切片账目跟着走");
        assert_eq!(note_info(&app, &root, "b/New.md").unwrap().backlinks.len(), 1, "反链按 id 引用，完好");
        let hits = crate::search::find(&app, &root, "检索正文").unwrap();
        assert_eq!(hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["b/New.md"], "FTS 行按 id 引用，仍命中新路径");

        // 整目录改名：前缀替换覆盖 notes / versions / chunks 三张表
        app.db().with(&root, |c| crate::versions::push_version(c, "b/New.md", "v", "手动")).unwrap();
        rename(&app, &root, "b", "c").unwrap();
        assert_eq!(counts("SELECT COUNT(*) FROM notes WHERE path = 'c/New.md'"), 1);
        assert_eq!(counts("SELECT COUNT(*) FROM versions WHERE note_path = 'c/New.md'"), 1, "历史版本跟着目录走");
        assert_eq!(counts("SELECT COUNT(*) FROM chunks WHERE doc_path = 'c/New.md'"), before, "切片跟着目录走");
    }

    #[test]
    fn rename_rewrites_backlinks_and_keeps_id_and_history() {
        let dir = test_dir("rename");
        let root = root_of(&dir);
        write(&dir, "a/Old.md", "# 旧标题\n");
        write(&dir, "b/src.md", "# 源\n[[Old]] [[Old|别名]] [[a/Old#标题|别名]] [[Old2]]\n");
        write(&dir, "b/other.md", "# 无关\n[[Other]]\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        app.db().with(&root, |c| crate::versions::push_version(c, "a/Old.md", "v1", "手动")).unwrap();
        let id_before = note_id(&app, &root, "a/Old.md");
        assert_eq!(
            note_info(&app, &root, "a/Old.md").unwrap().backlinks.len(),
            1,
            "同一篇源笔记用两种写法指向它：只算一条反链"
        );

        let res = rename(&app, &root, "a/Old.md", "c/New.md").unwrap();
        assert_eq!(res.rewritten, 1);
        assert_eq!(events(&app), ["vault-fs-changed"], "源文件被改写：通知前端重新读取");
        assert!(!dir.join("a/Old.md").exists());
        assert_eq!(fs::read_to_string(dir.join("c/New.md")).unwrap(), "# 旧标题\n");
        assert_eq!(
            fs::read_to_string(dir.join("b/src.md")).unwrap(),
            "# 源\n[[New]] [[New|别名]] [[c/New#标题|别名]] [[Old2]]\n"
        );
        assert_eq!(fs::read_to_string(dir.join("b/other.md")).unwrap(), "# 无关\n[[Other]]\n");

        assert_eq!(note_id(&app, &root, "c/New.md"), id_before, "库里保持 id 不变");
        assert_eq!(note_id(&app, &root, "a/Old.md"), None);
        assert_eq!(note_info(&app, &root, "c/New.md").unwrap().backlinks.len(), 1);
        let versions: i64 = app.db().with(&root, |c| c.query_row("SELECT COUNT(*) FROM versions WHERE note_path='c/New.md'", [], |r| r.get(0))).unwrap();
        assert_eq!(versions, 1, "历史版本跟着笔记走");

        // 目标已存在：拒绝，原文件不动
        write(&dir, "c/Taken.md", "");
        assert!(rename(&app, &root, "c/New.md", "c/Taken.md").is_err());
        assert!(dir.join("c/New.md").exists());
        assert!(rename(&app, &root, "c/New.md", "../outside.md").is_err(), "不能移出库");
    }

    #[test]
    fn rename_moves_directories_and_updates_paths() {
        let dir = test_dir("rename-dir");
        let root = root_of(&dir);
        write(&dir, "日志/旧/一.md", "# 一\n");
        write(&dir, "日志/旧/二.md", "# 二\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        rename(&app, &root, "日志/旧", "日志/新").unwrap();
        assert!(dir.join("日志/新/一.md").exists() && !dir.join("日志/旧").exists());
        let paths: Vec<String> = index::list_notes(app.db(), &root).unwrap().into_iter().map(|m| m.path).collect();
        assert_eq!(paths, ["日志/新/一.md", "日志/新/二.md"]);
    }

    #[test]
    fn trash_moves_into_dot_trash_and_drops_index_rows() {
        let dir = test_dir("trash");
        let root = root_of(&dir);
        write(&dir, "notes/a.md", "# A\n");
        write(&dir, "notes/b.md", "# B\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        trash(&app, &root, "notes/a.md").unwrap();
        write(&dir, "notes/a.md", "# A2\n");
        trash(&app, &root, "notes/a.md").unwrap();
        assert_eq!(fs::read_to_string(dir.join(".trash/notes/a.md")).unwrap(), "# A\n");
        assert_eq!(fs::read_to_string(dir.join(".trash/notes/a 2.md")).unwrap(), "# A2\n");
        assert_eq!(index::list_notes(app.db(), &root).unwrap().len(), 1);

        // 整个目录：回收站里已经有同名目录（之前删的单篇），整目录挪到「notes 2」，不合并
        trash(&app, &root, "notes").unwrap();
        assert!(dir.join(".trash/notes 2/b.md").exists());
        assert!(index::list_notes(app.db(), &root).unwrap().is_empty());
        assert_eq!(index::scan(&dir).len(), 0, ".trash 不进索引");
        assert!(trash(&app, &root, ".trash/notes/b.md").is_err(), "点目录下的路径不接受");
    }

    /// B11 回收站：列表（递归、目录条目）、恢复到原位、重名自动加后缀、彻底删除与清空、路径校验
    #[test]
    fn trash_restore_purge_and_clear_round_trip() {
        let dir = test_dir("trash-bin");
        let root = root_of(&dir);
        write(&dir, "a.md", "# A\n");
        write(&dir, "notes/b.md", "# B\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();

        trash(&app, &root, "a.md").unwrap();
        trash(&app, &root, "notes/b.md").unwrap();
        let mut paths: Vec<(String, bool)> = list_trash(&root).unwrap().into_iter().map(|e| (e.path, e.is_dir)).collect();
        paths.sort();
        // 目录本身也是条目（整目录删除后按目录恢复用）；其内容递归列出
        assert_eq!(
            paths,
            [("a.md".to_string(), false), ("notes".to_string(), true), ("notes/b.md".to_string(), false)],
            "递归列出，路径是 .trash 内相对路径"
        );

        // 恢复到原位置并入库
        assert_eq!(restore_trash(&app, &root, "notes/b.md").unwrap(), "notes/b.md");
        assert_eq!(fs::read_to_string(dir.join("notes/b.md")).unwrap(), "# B\n");
        assert!(
            index::list_notes(app.db(), &root).unwrap().iter().any(|m| m.path == "notes/b.md"),
            "恢复的笔记已重新入库"
        );
        assert!(!dir.join(".trash/notes/b.md").exists(), "回收站里不再有它");

        // 目标重名：自动追加「 2」，库里的同名文件不动
        write(&dir, "a.md", "# 新的 A\n");
        assert_eq!(restore_trash(&app, &root, "a.md").unwrap(), "a 2.md");
        assert_eq!(fs::read_to_string(dir.join("a.md")).unwrap(), "# 新的 A\n");
        assert_eq!(fs::read_to_string(dir.join("a 2.md")).unwrap(), "# A\n");

        // 目录条目：整目录恢复（换一个目录，避开上面留下的空 .trash/notes）
        write(&dir, "pics/x.md", "# 图\n");
        trash(&app, &root, "pics").unwrap();
        let entry = list_trash(&root).unwrap().into_iter().find(|e| e.path == "pics").unwrap();
        assert!(entry.is_dir, "目录条目带 is_dir");
        assert_eq!(restore_trash(&app, &root, "pics").unwrap(), "pics");
        assert!(dir.join("pics/x.md").exists(), "目录整体回到原位");

        // 彻底删除单条；路径校验拒绝越出回收站与不存在的条目
        trash(&app, &root, "a 2.md").unwrap();
        purge_trash(&app, &root, "a 2.md").unwrap();
        assert!(!dir.join(".trash/a 2.md").exists());
        assert!(app.is_self_write(&dir.join(".trash/a 2.md")), "自己删的要记 self_write：监听器不当外部变化");
        assert!(purge_trash(&app, &root, "../escape.md").is_err());
        assert!(purge_trash(&app, &root, "不存在.md").is_err());

        // 清空：剩余条目全删（含恢复后残留的空 .trash/notes），.trash 目录本身保留
        trash(&app, &root, "a.md").unwrap();
        assert_eq!(clear_trash(&app, &root).unwrap(), 2, "a.md + 空的 notes 目录");
        assert!(
            !dir.join(".trash").exists() || fs::read_dir(dir.join(".trash")).unwrap().next().is_none(),
            "清空后回收站为空"
        );
    }

    #[test]
    fn create_follows_folder_settings_and_dedupes_names() {
        let dir = test_dir("create");
        let root = root_of(&dir);
        let app = App::new();
        let page = create(&app, &root, "page", None).unwrap();
        assert_eq!((page.path.as_str(), page.title.as_str()), ("pages/未命名.md", "未命名"));
        assert_eq!(page.size, "# 未命名\n\n".len() as u64);
        assert_eq!(create(&app, &root, "page", None).unwrap().path, "pages/未命名 2.md");
        assert_eq!(create(&app, &root, "page", None).unwrap().path, "pages/未命名 3.md");

        let today = today();
        let journal = create(&app, &root, "journal", None).unwrap();
        assert_eq!(journal.path, format!("journal/{today}.md"));
        assert_eq!(fs::read_to_string(dir.join("journal").join(format!("{today}.md"))).unwrap(), format!("# {today}\n\n"));
        assert_eq!(create(&app, &root, "journal", None).unwrap().path, journal.path, "今日日志已存在则直接返回它");
        assert!(create(&app, &root, "bogus", None).is_err());
        assert_eq!(index::list_notes(app.db(), &root).unwrap().len(), 4);
    }

    #[test]
    fn journal_date_create_and_calendar_listing() {
        let dir = test_dir("journal-dates");
        let root = root_of(&dir);
        let app = App::new();
        // 指定日建日志：落 journal/2026-12-01.md，已有则直接返回；非法日期拒绝（IPC 信任边界）
        let d1 = create(&app, &root, "journal", Some("2026-12-01")).unwrap();
        assert_eq!((d1.path.as_str(), d1.title.as_str()), ("journal/2026-12-01.md", "2026-12-01"));
        assert_eq!(create(&app, &root, "journal", Some("2026-12-01")).unwrap().path, d1.path, "指定日已存在则直接返回它");
        assert!(create(&app, &root, "journal", Some("2026-13-01")).is_err(), "月份越界拒绝");
        assert!(create(&app, &root, "journal", Some("../evil")).is_err(), "非日期形状拒绝");
        // 日历清单：只列本月、恰为日期形状的 .md；重名副本与非 md 不算
        write(&dir, "journal/2026-12-15.md", "# 十五\n");
        write(&dir, "journal/2026-12-08 2.md", "# 副本\n");
        write(&dir, "journal/2026-11-30.md", "# 上月\n");
        write(&dir, "journal/手记.txt", "非 md\n");
        assert_eq!(list_journal_dates(&root, "journal", 2026, 12).unwrap(), ["2026-12-01", "2026-12-15"]);
        assert_eq!(list_journal_dates(&root, "journal", 2026, 11).unwrap(), ["2026-11-30"]);
        // 日志目录不存在 → 空清单不报错
        assert!(list_journal_dates(&root, "没有日志", 2026, 12).unwrap().is_empty());
    }

    #[test]
    fn rename_rejects_non_md_target() {
        let dir = test_dir("rename-ext");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        let app = App::new();
        // 文件只能改成 .md（B4：IPC 不得借改名落任意扩展名）
        assert!(rename(&app, &root, "a.md", "a.txt").is_err());
        assert!(rename(&app, &root, "a.md", "sub/a.md").is_ok());
        // 目录改名不受 .md 限制
        fs::create_dir_all(dir.join("d")).unwrap();
        assert!(rename(&app, &root, "d", "e").is_ok());
    }

    #[test]
    fn create_dir_unique_and_safe() {
        let dir = test_dir("create-dir");
        let root = root_of(&dir);
        write(&dir, "a.md", "# 甲\n");
        // 根下与子目录下各建一个
        assert_eq!(create_subdir(&root, "", "新目录").unwrap(), "新目录");
        assert_eq!(create_subdir(&root, "新目录", "子目录").unwrap(), "新目录/子目录");
        assert!(dir.join("新目录").join("子目录").is_dir());
        // 重名追加序号
        assert_eq!(create_subdir(&root, "", "新目录").unwrap(), "新目录 2");
        // 非法名拒绝：空、点、路径分隔、越界
        assert!(create_subdir(&root, "", "").is_err());
        assert!(create_subdir(&root, "", ".").is_err());
        assert!(create_subdir(&root, "", "..").is_err());
        assert!(create_subdir(&root, "", "a/b").is_err());
        assert!(create_subdir(&root, "", "a\\b").is_err());
        assert!(create_subdir(&root, "..", "逃逸").is_err(), "越出库根被 safe_join 拒绝");
        assert!(create_subdir(&root, ".nova", "隐藏").is_err(), "点目录不可作为落点（safe_join 同口径）");
        // children 单层游标里目录即时可见
        let names: Vec<String> = children(&root, "", &[]).unwrap().into_iter().map(|n| n.path).collect();
        assert!(names.contains(&"新目录".to_string()));
        assert!(names.contains(&"新目录 2".to_string()));
    }

    /// 计时：2,000 篇合成笔记的首次打开返回耗时（扫描取标题 + 写设置 + 启动监听，即正式命令 `open_vault`
    /// 返回前做的全部事情，不含 IPC 与前端渲染）、后台索引耗时、第二次打开耗时、改 1 篇后的同步与保存耗时。
    /// 运行：`cargo test --release --test unit -- --ignored --nocapture bench_open`
    #[test]
    #[ignore]
    fn bench_open_vault_2000() {
        const N: usize = 2000;
        let base = test_dir("bench-2000");
        let dir = base.join("vault");
        fs::create_dir_all(&dir).unwrap();
        let root = root_of(&dir);
        for i in 0..N {
            write(&dir, &format!("notes/{:04}/笔记-{i:05}.md", i / 200), &format!(
                "# 笔记 {i}\n\n{}\n\n{}#标签{}\n\n相关：[[笔记 {}]]、[[笔记 {}]]\n",
                "本地知识库的索引应当在文件变化后增量更新，未变化的文件不应重新分词。".repeat(10),
                "The quick brown fox jumps over the lazy dog. ".repeat(10),
                i % 50,
                (i + 1) % N,
                (i + 7) % N
            ));
        }
        let bytes: u64 = (0..N).map(|i| fs::metadata(dir.join(format!("notes/{:04}/笔记-{i:05}.md", i / 200))).unwrap().len()).sum();
        let app = App::new();

        let started = Instant::now();
        let first = open_with_job(&app, &root).unwrap();
        let scan_ms = started.elapsed().as_millis();
        assert_eq!((first.result.metas.len(), first.result.indexing), (N, N));

        // 正式命令返回前的另外两件事（需要 Tauri 句柄，这里各做一次等价的操作）
        let started = Instant::now();
        notes::write_atomic(&base.join("settings.json"), b"{}").unwrap();
        let settings_ms = started.elapsed().as_millis();
        let started = Instant::now();
        watch::switch(&app, &root);
        let watch_ms = started.elapsed().as_millis();
        app.set_watcher(None);

        let started = Instant::now();
        first.job.unwrap().join().unwrap();
        let index_ms = started.elapsed().as_millis();
        let tokenized = app.tokenizer().tokenized.load(Ordering::Relaxed);
        assert_eq!(tokenized, N as u64);

        let started = Instant::now();
        let second = open_with_job(&app, &root).unwrap();
        let reopen_ms = started.elapsed().as_millis();
        assert!(second.job.is_none(), "第二次打开不应派发索引任务");
        assert_eq!((second.result.metas.len(), second.result.indexing), (N, 0));
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), tokenized, "第二次打开不应分词");

        // 改一篇再同步：只重新索引这一篇
        write(&dir, "notes/0000/笔记-00000.md", "# 笔记 0\n\n改过了\n");
        let started = Instant::now();
        let resync = sync(&app, &root).unwrap();
        let sync_ms = started.elapsed().as_millis();
        assert_eq!(resync.upserted.len(), 1);
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), tokenized + 1, "同步只分词变化的那一篇");

        // 保存一篇（自动快照 + 原子写 + 同步重建该文件的索引）
        let started = Instant::now();
        notes::save(&app, &root, "notes/0001/笔记-00200.md", "# 笔记 200\n\n保存过了\n", None, Some("自动")).unwrap();
        let save_ms = started.elapsed().as_millis();

        let (notes, links): (i64, i64) = app
            .db()
            .with(&root, |c| {
                c.query_row(
                    "SELECT (SELECT COUNT(*) FROM notes), (SELECT COUNT(*) FROM links WHERE dst_note IS NOT NULL)",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        // 每篇两条链接：→「笔记 (i+1)%N」与 →「笔记 (i+7)%N」，按标题解析，都不指向自己；
        // 上面改掉的第 0 篇与保存的第 200 篇各带走 2 条边
        assert_eq!((notes, links), (N as i64, (2 * N - 4) as i64));
        let open_ms = scan_ms + settings_ms + watch_ms;
        eprintln!(
            "\n[bench] {N} 篇 / 平均 {} B：首次打开返回 {open_ms} ms（扫描取标题 {scan_ms} + 写设置 {settings_ms} + 启动监听 {watch_ms}）| 后台索引 {index_ms} ms | 第二次打开 {reopen_ms} ms（indexing=0，未分词）| 改 1 篇后同步 {sync_ms} ms | 保存 1 篇 {save_ms} ms | 已解析链接 {links}\n",
            bytes / N as u64
        );
    }

    /// 在字节缓冲里找子序列（假 embeddings 端点解析请求头用）
    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    /// 计时（W4，R28 收口）：50,000 篇合成笔记（平均 ~1.5KB，含双链/标签/两级标题）：首次 open_vault
    /// 返回、后台索引完成、FTS 搜索（n=3）、全局图谱 get_graph、AI 切片（全库补切片）+ 向量化 100 篇
    /// 抽样（远端端点 = 本机假 /embeddings，走 Provider::embed 与 SqliteVectors.upsert 生产路径）+
    /// 一次混合检索 + 第二次打开。语料落在 test_dir（不入库）。
    /// 运行：`cargo test --release --test unit -- --ignored --nocapture bench_50`
    #[test]
    #[ignore]
    fn bench_open_vault_50000() {
        use crate::ai::provider::Provider;
        use crate::ai::store as ai_store;
        use crate::ai::vector::{SqliteVectors, Vector, VectorStore};
        use std::net::TcpListener;

        const N: usize = 50_000;
        const SAMPLE: usize = 100;
        const MODEL: &str = "bench-mock-embed";

        let base = test_dir("bench-50000");
        let dir = base.join("vault");
        fs::create_dir_all(&dir).unwrap();
        let root = root_of(&dir);
        for i in 0..N {
            write(&dir, &format!("notes/{:03}/笔记-{i:05}.md", i / 250), &format!(
                "# 笔记 {i}\n\n{}\n\n## 小节 {i}\n\n{}\n\n{}#标签{}\n\n相关：[[笔记 {}]]、[[笔记 {}]]\n",
                "本地知识库的索引应当在文件变化后增量更新，未变化的文件不应重新分词。".repeat(8),
                "段落二级标题下的正文参与切片，标题路径会进向量文本。".repeat(4),
                "The quick brown fox jumps over the lazy dog. ".repeat(6),
                i % 500,
                (i + 1) % N,
                (i + 7) % N
            ));
        }
        let bytes: u64 = (0..N).map(|i| fs::metadata(dir.join(format!("notes/{:03}/笔记-{i:05}.md", i / 250))).unwrap().len()).sum();
        let app = App::new();

        // 1. 首次打开返回（扫描取标题 + 写设置 + 启动监听）
        let started = Instant::now();
        let first = open_with_job(&app, &root).unwrap();
        let scan_ms = started.elapsed().as_millis();
        assert_eq!((first.result.metas.len(), first.result.indexing), (N, N));
        let started = Instant::now();
        notes::write_atomic(&base.join("settings.json"), b"{}").unwrap();
        let settings_ms = started.elapsed().as_millis();
        let started = Instant::now();
        watch::switch(&app, &root);
        let watch_ms = started.elapsed().as_millis();
        app.set_watcher(None);

        // 2. 后台索引完成（FTS 全量索引）
        let started = Instant::now();
        first.job.unwrap().join().unwrap();
        let index_ms = started.elapsed().as_millis();
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), N as u64);

        // 3. FTS 搜索（search_notes 的同一查询路径）：中文 / 英文 / 标签词各一次
        let mut fts = Vec::new();
        for q in ["增量更新", "quick brown", "标签7"] {
            let started = Instant::now();
            let hits = crate::search::find(&app, &root, q).unwrap();
            fts.push((q, started.elapsed().as_millis(), hits.len()));
            assert!(!hits.is_empty(), "{q} 应有命中");
        }

        // 3b. 查询计划（P-29b）：FTS 搜索的执行计划随报告登记，回归时便于对照
        let plan: Vec<String> = app
            .db()
            .with_read(&root, |c| {
                let mut stmt = c.prepare(
                    "EXPLAIN QUERY PLAN SELECT n.path, n.title, n.body FROM \
                       (SELECT rowid AS id, bm25(notes_fts) AS score FROM notes_fts WHERE notes_fts MATCH ?1 ORDER BY score LIMIT 20) \
                     t JOIN notes n ON n.id = t.id ORDER BY t.score",
                )?;
                let rows = stmt.query_map(["\"增量\" OR \"更新\""], |r| r.get::<_, String>(3))?;
                rows.collect::<rusqlite::Result<_>>()
            })
            .unwrap();
        let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(8));
        eprintln!("[fts-plan] {plan:?} | 切片并行准备 = {threads} 线程（par_map 上限 8）");

        // 4. 全局图谱（get_graph 的执行端）
        let started = Instant::now();
        let g = crate::graph::graph(&app, &root).unwrap();
        let graph_ms = started.elapsed().as_millis();

        // 5a. AI 切片：生产索引 upsert 已把全部文档登记进 chunk_pending，这里补切片（同步、全库）
        let started = Instant::now();
        let sliced = app.db().with(&root, |c| ai_store::sync_stale(c, &|t| app.tokenizer().tokenize(t))).unwrap();
        let slice_ms = started.elapsed().as_millis();
        assert_eq!(sliced, N);

        // 5b. 向量化 100 篇抽样：本机假 /embeddings（按 input 长度回同数向量，dim=2），
        //     embed + upsert 与 spawn_index 后台批同一存储路径
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop2 = stop.clone();
        let server = std::thread::spawn(move || {
            use std::io::{Read as _, Write as _};
            loop {
                if stop2.load(Ordering::Relaxed) {
                    break;
                }
                let Ok((mut s, _)) = listener.accept() else { continue };
                let mut raw = Vec::new();
                let mut buf = [0u8; 8192];
                loop {
                    let n = s.read(&mut buf).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    let Some(pos) = find_subslice(&raw, b"\r\n\r\n") else { continue };
                    let len: usize = String::from_utf8_lossy(&raw[..pos]).split("Content-Length:").nth(1).and_then(|x| x.split("\r\n").next()).and_then(|x| x.trim().parse().ok()).unwrap_or(0);
                    let body_start = pos + 4;
                    if raw.len() < body_start + len {
                        continue;
                    }
                    let body = &raw[body_start..body_start + len];
                    let count = serde_json::from_slice::<serde_json::Value>(body).ok().and_then(|v| v["input"].as_array().map(|a| a.len())).unwrap_or(1);
                    let data: Vec<String> = (0..count).map(|i| format!(r#"{{"index":{i},"embedding":[1.0,0.0]}}"#)).collect();
                    let payload = format!(r#"{{"data":[{}]}}"#, data.join(","));
                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len());
                    s.write_all(resp.as_bytes()).ok();
                    break;
                }
            }
        });
        let provider = Provider::new(&format!("http://127.0.0.1:{port}/v1"), None).unwrap();
        let started = Instant::now();
        let mut vectorized = 0usize;
        for i in (0..N).step_by(N / SAMPLE) {
            let path = format!("notes/{:03}/笔记-{i:05}.md", i / 250);
            let rows: Vec<(String, String)> = app
                .db()
                .with_read(&root, |c| {
                    let mut stmt = c.prepare("SELECT chunk_id, text FROM chunks WHERE doc_path = ?1")?;
                    let rows = stmt.query_map([&path], |r| Ok((r.get(0)?, r.get(1)?)))?;
                    rows.collect::<rusqlite::Result<_>>()
                })
                .unwrap();
            let texts: Vec<String> = rows.iter().map(|(_, t)| t.clone()).collect();
            let vectors = provider.embed(MODEL, &texts).unwrap();
            app.db()
                .with(&root, |c| SqliteVectors.upsert(c, MODEL, &vectors.iter().zip(&rows).map(|(v, (id, _))| Vector { chunk_id: id.clone(), vec: v.clone() }).collect::<Vec<_>>()))
                .unwrap();
            vectorized += rows.len();
        }
        let embed_ms = started.elapsed().as_millis();
        stop.store(true, Ordering::Relaxed);
        let _ = std::net::TcpStream::connect(("127.0.0.1", port)); // 唤醒 accept 让收尾线程退出
        server.join().unwrap();

        // 5c. 混合检索一次（向量 + FTS 两路都在场，R28 的检索口径）
        let question = "增量更新";
        let terms = app.tokenizer().query_terms(question);
        let match_query = terms.join(" OR ");
        let started = Instant::now();
        let hybrid = app
            .db()
            .with_read(&root, |c| ai_store::hybrid_search(c, MODEL, &match_query, Some(&[1.0, 0.0]), &terms, 8))
            .unwrap();
        let hybrid_ms = started.elapsed().as_millis();
        assert!(!hybrid.is_empty(), "混合检索应有命中");

        // 6. 第二次打开（切片阶段为补 FTS 已再分词，基线取切片后计数）
        let tokenized_after_slice = app.tokenizer().tokenized.load(Ordering::Relaxed);
        let started = Instant::now();
        let second = open_with_job(&app, &root).unwrap();
        let reopen_ms = started.elapsed().as_millis();
        assert!(second.job.is_none(), "第二次打开不应派发索引任务");
        assert_eq!((second.result.metas.len(), second.result.indexing), (N, 0));
        assert_eq!(app.tokenizer().tokenized.load(Ordering::Relaxed), tokenized_after_slice, "第二次打开不应再分词");

        let (chunks, have_vec): (i64, i64) = app
            .db()
            .with_read(&root, |c| {
                c.query_row(
                    "SELECT (SELECT COUNT(*) FROM chunks), (SELECT COUNT(*) FROM chunk_vectors WHERE model = ?1)",
                    [MODEL],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!(have_vec, vectorized as i64, "抽样向量都已入库");
        let db_bytes = fs::metadata(dir.join(".nova").join("index.db")).map(|m| m.len()).unwrap_or(0);
        let open_ms = scan_ms + settings_ms + watch_ms;
        eprintln!(
            "\n[bench-50k] {N} 篇 / 平均 {} B：首次打开返回 {open_ms} ms（扫描 {scan_ms} + 写设置 {settings_ms} + 启动监听 {watch_ms}）| 后台索引 {index_ms} ms | FTS 搜索 {:?} ms | get_graph {graph_ms} ms（{} 节点 {} 边）| 切片全库 {slice_ms} ms（{chunks} chunks）| 向量化 {SAMPLE} 篇 {embed_ms} ms（{vectorized} chunks）| 混合检索 {hybrid_ms} ms（{} 命中）| 第二次打开 {reopen_ms} ms | index.db {} MB\n",
            bytes / N as u64,
            fts,
            g.nodes.len(),
            g.edges.len(),
            hybrid.len(),
            db_bytes / 1_048_576
        );
    }
    /// 计时（容量门③归因，300k 档；库不存在时跳过）：旧路径（index::scan 串行 walk / 全表行加载 /
    /// 全量 plan / metas 全量 JSON / list_notes 全量物化）vs 新路径（scan_stat 并行 walk /
    /// 快照暖开 / list_notes_page 分页下沉）。收尾把快照留在库里（暖开即生效）。
    /// 运行：`cargo test --release --test unit -- --ignored --nocapture probe_open`
    #[test]
    #[ignore]
    fn probe_open_300k_attribution() {
        let root = "C:/nova-bench-1209/vault-300k";
        if !Path::new(root).is_dir() {
            eprintln!("[probe] 跳过：{root} 不存在");
            return;
        }
        let app = App::new();

        let t = Instant::now();
        let files = index::scan(Path::new(root));
        let scan_old_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let files2 = index::scan(Path::new(root));
        let scan_old2_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let stat1 = scan_stat(root);
        let scan_new_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let stat2 = scan_stat(root);
        let scan_new2_ms = t.elapsed().as_millis();

        let t = Instant::now();
        let n_rows: i64 = app
            .db()
            .with_read(root, |c| -> rusqlite::Result<i64> {
                let mut stmt = c.prepare("SELECT count(*) FROM notes")?;
                stmt.query_row([], |r| r.get(0))
            })
            .unwrap();
        let count_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let rows_loaded: usize = app
            .db()
            .with_read(root, |c| -> rusqlite::Result<usize> {
                let mut stmt = c.prepare("SELECT path, mtime, size FROM notes")?;
                let it = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?;
                Ok(it.collect::<rusqlite::Result<Vec<_>>>()?.len())
            })
            .unwrap();
        let rows_ms = t.elapsed().as_millis();

        // 旧路径全程（快照移开不影响 index::plan 本身，这里直接量它）
        let t = Instant::now();
        let plan = index::plan(app.db(), root).unwrap();
        let plan_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let json = serde_json::to_string(&plan.metas).unwrap();
        let json_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let metas = index::list_notes(app.db(), root).unwrap();
        let list_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let page_old = serde_json::to_string(&metas[..200.min(metas.len())]).unwrap();
        let page_old_json_ms = t.elapsed().as_millis();

        // 新路径：先删快照走一次全量回落（含收口重建快照），再量两次暖开 + 分页下沉
        let _ = fs::remove_file(snapshot_path(root));
        let t = Instant::now();
        let first = open_with_job(&app, root).unwrap();
        let open_fallback_ms = t.elapsed().as_millis();
        if let Some(job) = first.job {
            job.join().unwrap();
        }
        let snap_bytes = fs::metadata(snapshot_path(root)).map(|m| m.len()).unwrap_or(0);
        let t = Instant::now();
        let warm = open_with_job(&app, root).unwrap();
        let open_warm_ms = t.elapsed().as_millis();
        assert!(warm.job.is_none(), "暖开无变化不派任务");
        let t = Instant::now();
        let warm2 = open_with_job(&app, root).unwrap();
        let open_warm2_ms = t.elapsed().as_millis();
        assert!(warm2.job.is_none());
        let t = Instant::now();
        let page_new = notes::list_notes_page(app.db(), root, 200, 0).unwrap();
        let page_new_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let page_new_json = serde_json::to_string(&page_new).unwrap();
        let page_new_json_ms = t.elapsed().as_millis();

        // 冷启动残量归因：clean_orphan_temp / snapshot_load / plan_incremental / finish 分段计时
        let t = Instant::now();
        notes::clean_orphan_temp(Path::new(root), std::time::Duration::from_secs(24 * 3600)).unwrap();
        let clean_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let _ = snapshot_load(root);
        let snap_load_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let snap2 = snapshot_load(root);
        let snap_load2_ms = t.elapsed().as_millis();
        let inc = plan_incremental(&app, root, snap2.unwrap(), true).unwrap();
        let inc_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let finish_count = count_indexed_rows(app.db(), root);
        let finish_count_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let (res2, job2) = finish_in_background(&app, root, inc);
        let finish_ms = t.elapsed().as_millis();
        if let Some(job) = job2 {
            job.join().unwrap();
        }
        assert_eq!(finish_count, res2.notes, "行数对账口径一致");
        assert_eq!(res2.notes, warm.result.notes, "分段归因清单同长");
        let t = Instant::now();
        let gate1 = open(&app, root).unwrap();
        let gate1_ms = t.elapsed().as_millis();
        let t = Instant::now();
        let gate2 = open(&app, root).unwrap();
        let gate2_ms = t.elapsed().as_millis();
        assert_eq!(gate1.notes, warm.result.notes, "摘要口径同长（行态=已收口行数）");
        assert!(gate1.scan_in_progress, "摘要开库已转后台单飞（容量门④），latest 不再随摘要回传");
        eprintln!(
            "\n[probe] files={} rows={n_rows} | 旧 walk {scan_old_ms}/{scan_old2_ms} ms | 新 walk {scan_new_ms}/{scan_new2_ms} ms | count {count_ms} ms | 全表行加载 {rows_ms} ms ({rows_loaded}) | 旧 plan {plan_ms} ms | metas-json {} B {json_ms} ms | 旧 list_notes 全量 {list_ms} ms（截 200 json {page_old_json_ms} ms）| 回落开库 {open_fallback_ms} ms（含快照重建 {} B）| 暖开 {open_warm_ms} / {open_warm2_ms} ms | 分页下沉 {page_new_ms} ms（json {page_new_json_ms} ms）| 清临时 {clean_ms} ms | 快照载入 {snap_load_ms}/{snap_load2_ms} ms | 增量计划 {inc_ms} ms | 收口count {finish_count_ms} ms | 收口 {finish_ms} ms | 摘要开库 {gate1_ms}/{gate2_ms} ms\n",
            files.len(),
            json.len(),
            snap_bytes,
        );
        assert_eq!(files.len(), stat1.len(), "新旧 walk 文件集一致");
        assert_eq!(stat1.len(), stat2.len());
        assert_eq!(plan.metas.len(), warm.result.metas.len(), "增量与全量清单同长");
        let _ = (files2, page_old, page_new_json);
    }

    /// §17 复现+修复：resolve 收尾段被中断（进程被杀）→ 重开库行已最新「无事可索引」，
    /// 旧路径 pending 行永久滞留；现在全量回落收口触发补跑——可解析的转正、真悬空保持。
    #[test]
    fn interrupted_resolve_backlog_is_repaired_on_open() {
        let dir = test_dir("backlog-resolve");
        let root = root_of(&dir);
        write(&dir, "乙.md", "# 乙\n");
        write(&dir, "甲.md", "# 甲\n\n[[乙]]\n\n[[没有这篇]]\n");
        let app = App::new();
        index::run(&app, &root, &index::scan(&dir), &[], None).unwrap();
        // 构造中断残留（1M bench 同形态：pending 远超悬空设计值）——行已 indexed=1、快照缺失，
        // resolve 收尾段没跑：已解析的链接退回 pending，再种一批指向未建笔记的占位链接
        let jia: i64 = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT id FROM notes WHERE path='甲.md'", [], |r| r.get(0)))
            .unwrap();
        app.db()
            .with(&root, |c| -> rusqlite::Result<()> {
                c.execute("UPDATE links SET dst_note = NULL", [])?;
                for i in 0..index::BACKLOG_PENDING_MAX {
                    c.execute(
                        "INSERT INTO links (src_note, target, anchor) VALUES (?1, ?2, '')",
                        rusqlite::params![jia, format!("占位{i}")],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let resolved: i64 = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT COUNT(dst_note) FROM links", [], |r| r.get(0)))
            .unwrap();
        assert_eq!(resolved, 0, "中断现场：全部链接滞留 pending");

        // 重开库（无快照 → 全量回落且无事可索引 → 快照重建收口补跑）；补跑收尾以 done 事件为准
        let reopen = open_with_job(&app, &root).unwrap();
        assert_eq!(reopen.result.indexing, 0, "行已最新：无事可索引");
        let deadline = Instant::now() + Duration::from_secs(30);
        while !events(&app).iter().any(|e| e == "vault-index-done") {
            assert!(Instant::now() < deadline, "补跑没有完成");
            std::thread::sleep(Duration::from_millis(20));
        }
        let healed: Option<i64> = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT dst_note FROM links WHERE target='乙'", [], |r| r.get(0)))
            .unwrap();
        assert!(healed.is_some(), "可解析的滞留行被补跑转正（pending 清零）");
        let dangling: Option<i64> = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT dst_note FROM links WHERE target='没有这篇'", [], |r| r.get(0)))
            .unwrap();
        assert_eq!(dangling, None, "真悬空保持待解析");
        let evs = events(&app);
        assert!(evs.iter().any(|e| *e == format!("vault-index-progress 0/{}", index::BACKLOG_PENDING_MAX + 2)), "{evs:?}");
        assert_eq!(evs.iter().filter(|e| *e == "vault-index-done").count(), 1, "每进程只补一轮：{evs:?}");
        assert!(index::spawn_backlog_resolve(&app, &root).is_none(), "登记后不再重复补跑");
    }

    /// 补跑门控：pending 未超悬空设计值不补跑（不消耗一次性登记）；超过则补跑一轮且同进程不重复。
    #[test]
    fn backlog_resolve_gated_by_dangling_design_value_and_runs_once() {
        let dir = test_dir("backlog-gate");
        let root = root_of(&dir);
        let app = App::new();
        // 直接种行（模拟 1M bench 的滞留态）：s.md 带着 BACKLOG_PENDING_MAX 条真悬空占位链接
        let s_id: i64 = app
            .db()
            .with(&root, |c| -> rusqlite::Result<i64> {
                c.execute(
                    "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at) VALUES ('s.md', 's', 0, 0, '', 0, 0)",
                    [],
                )?;
                let src = c.last_insert_rowid();
                for i in 0..index::BACKLOG_PENDING_MAX {
                    c.execute(
                        "INSERT INTO links (src_note, target, anchor) VALUES (?1, ?2, '')",
                        rusqlite::params![src, format!("占位{i}")],
                    )?;
                }
                Ok(src)
            })
            .unwrap();
        assert!(index::spawn_backlog_resolve(&app, &root).is_none(), "pending 未超设计值：不补跑");
        // 再种一篇可解析目标 + 一条指向它的滞留链接 → 超过设计值 → 补跑
        app.db()
            .with(&root, |c| -> rusqlite::Result<()> {
                c.execute(
                    "INSERT INTO notes (path, title, mtime, size, content_hash, created_at, updated_at, body, tokens, h1, indexed) \
                     VALUES ('乙.md', '乙', 0, 0, '', 0, 0, '', '', '', 1)",
                    [],
                )?;
                let dst = c.last_insert_rowid();
                c.execute("INSERT INTO links (src_note, target, anchor) VALUES (?1, '乙', '')", [s_id])?;
                Ok(())
            })
            .unwrap();
        let job = index::spawn_backlog_resolve(&app, &root).expect("超过设计值：补跑一轮");
        job.join().unwrap();
        let healed: Option<i64> = app
            .db()
            .with_read(&root, |c| c.query_row("SELECT dst_note FROM links WHERE target='乙'", [], |r| r.get(0)))
            .unwrap();
        assert!(healed.is_some(), "可解析的滞留行被补跑转正");
        let evs = events(&app);
        assert!(
            evs.iter().any(|e| *e == format!("vault-index-progress 0/{}", index::BACKLOG_PENDING_MAX + 1)),
            "{evs:?}"
        );
        assert!(index::spawn_backlog_resolve(&app, &root).is_none(), "同进程不重复补跑");
    }
}
